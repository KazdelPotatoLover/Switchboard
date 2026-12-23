import { randomUUID } from 'node:crypto';
import { contractSchema } from '../domain/acceptance.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema, type Tool } from '@modelcontextprotocol/sdk/types.js';
import { canonical, modelNameSchema } from '../domain/contracts.js';
import { readConnection, sanitizeSecret, type ConnectionConfig } from './connection.js';
import {
  SAFE_OUTBOX_TOOLS,
  anonymousBacklog,
  matchesRegistration,
  countMismatchedPendingJournals,
  lockJournal,
  stripRuntimeArgs,
  enqueueOutbox,
  loadOrCreateJournal,
  markOutbox,
  pendingOutbox,
  removeLease,
  saveJournal,
  upsertLease,
  type BridgeJournal,
} from './journal.js';
import { BRIDGE_CAPABILITIES, BridgeLifecycle } from './lifecycle.js';
import { receiveAdminControl } from './admin-control.js';
import { loadOrchestrationConfig, startWritePathsSchema } from '../orchestration/config.js';
import { loadRunJournal, matchesRunConnection } from '../orchestration/journal.js';
import {
  applyLocalRunControl,
  getLocalRunStatus,
  isOrchestrationSubagentProcess,
  launchLocalOrchestrationRun,
} from '../orchestration/controller.js';
import { syncOfflineRunCancellation } from '../orchestration/control-sync.js';
import { WORKFLOW_TEMPLATES, type WorkflowTemplateName } from '../orchestration/types.js';

const LOCAL_ORCHESTRATION_TOOLS: Tool[] = [
  {
    name: 'switchboard_run_start',
    description: 'Start a local multi-model orchestration workflow for a registered change_id (local bridge only; returns run_id immediately). Once delegated, stop editing code directly in this conversation.',
    inputSchema: {
      type: 'object',
      properties: {
        change_id: { type: 'string', description: 'UUID of the change registered via switchboard_begin_work' },
        allowed_write_paths: { type:'array', minItems:1, maxItems:100, items:{type:'string'},
          description:'Explicit user-approved write ceiling only. Never infer from likely_scope or a model proposal.' },
        template: { type: 'string', enum: [...WORKFLOW_TEMPLATES], description: 'Workflow template (standard, quick_fix, audit_only, parallel_split)' },
        implementer_role: { type: 'string', description: 'Optional implementer role override (e.g., implementer_backend or implementer_frontend)' },
        role_overrides: { type: 'object', additionalProperties: { type: 'string' }, description: 'Optional role -> model_profile overrides' },
        expected_requirement_version: { type: 'integer', minimum: 1 },
        request_id: { type: 'string', description: 'Idempotency UUID' },
      },
      required: ['change_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'switchboard_run_status',
    description: '查询当前阶段、已核实的模型、最近观测活动、耗时、重试、预算和恢复建议。只汇报观测事实，不推断内部进度。委派后可在原对话跟踪至交付或等待输入，无须重复启动。',
    inputSchema: {
      type: 'object',
      properties: {
        run_id: { type: 'string', description: 'Optional run UUID (omit to list recent runs)' },
        since_seq: { type: 'integer', minimum: 0, description: 'Return only events with seq > since_seq' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'switchboard_run_control',
    description: 'Pause, resume, cancel, correct scope/requirements, or switch a role model on a local multi-model orchestration run.',
    inputSchema: {
      type: 'object',
      properties: {
        run_id: { type: 'string' },
        action: { type: 'string', enum: ['pause', 'resume', 'cancel', 'correct', 'switch_role_model'] },
        expected_control_version: { type: 'integer', minimum: 1 },
        request_id: { type: 'string' },
        reason: { type: 'string' },
        correction: {
          type: 'object',
          properties: {
            objective: { type: 'string' },
            acceptance: { type: 'array', items: { type: 'string' } },
            conversation_key: { type: 'string' },
            confirm_upgrade: { type: 'boolean', description: '仅用户看过旧记录诊断并确认升级后设为 true' },
            acceptance_contract: { type: 'object', description: '完整的版本 2 验收定义' },
            allowed_write_paths: { type: 'array', items: { type: 'string' } },
            prohibited_changes: { type: 'array', items: { type: 'string' } },
            replan: { type: 'boolean' },
          },
          additionalProperties: false,
        },
        role_override: {
          type: 'object',
          properties: {
            role: { type: 'string' },
            model_profile: { type: 'string' },
          },
          required: ['role', 'model_profile'],
          additionalProperties: false,
        },
      },
      required: ['run_id', 'action', 'expected_control_version'],
      additionalProperties: false,
    },
  },
];

const LOCAL_ORCHESTRATION_TOOL_NAMES = new Set(LOCAL_ORCHESTRATION_TOOLS.map(t => t.name));

const READ_TOOLS = new Set([
  'switchboard_get_project',
  'switchboard_get_context',
  'switchboard_search_findings',
  'switchboard_get_updates',
]);

export type BridgeOptions = {
  cwd: string;
  token: string;
  // In the managed transport cwd is a private journal namespace, never the
  // selected checkout. Only the trusted service can supply this connection.
  managed?: { connection: ConnectionConfig; check: () => Promise<void> };
  clientId?: string;
  modelName?: string;
  heartbeatMs?: number;
  inactivityTimeoutMs?: number;
  leaseRenewThresholdMs?: number;
  log?: (msg: string) => void;
};

type UpstreamResult = {
  isError?: boolean;
  content: { type: 'text'; text: string }[];
  structuredContent?: Record<string, unknown>;
};

export class SwitchboardStdioBridge {
  public readonly connection: ConnectionConfig;
  public readonly journal: BridgeJournal;
  private upstream: Client | null = null;
  private cachedTools: Tool[] = [];
  private lifecycle: BridgeLifecycle;
  private log: (msg: string) => void;
  private leaseRenewThresholdMs: number;
  private readonly unlock: () => void;
  private queue: Promise<void> = Promise.resolve();
  private closing?: Promise<void>;
  private backlog?: string[];
  private updates?: { updates: unknown[]; has_more: boolean };

  // Serialize calls, lifecycle ticks and shutdown, including journal transitions.
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work);
    this.queue = next.then(() => {}, () => {});
    return next;
  }

  constructor(private options: BridgeOptions) {
    this.connection = options.managed?.connection ?? readConnection(options.cwd);
    if (options.modelName !== undefined) options.modelName = modelNameSchema.parse(options.modelName);
    if (!options.token.trim()) {
      throw new Error(`Missing token in environment variable ${this.connection.token_env_var}`);
    }
    this.log = (msg) => (options.log ?? ((m) => process.stderr.write(`[switchboard-bridge] ${m}\n`)))(sanitizeSecret(msg, options.token));
    const clientId = options.clientId ?? randomUUID();
    this.unlock = lockJournal(options.cwd, clientId);
    try {
      this.journal = loadOrCreateJournal(options.cwd, {
        clientId,
        anonymous: !options.clientId,
        serverUrl: this.connection.server_url,
        instanceId: this.connection.instance_id,
        userId: this.connection.user_id,
        membershipId: this.connection.membership_id,
        credentialId: this.connection.credential_id,
        repoBindingVersion: this.connection.repo_binding_version,
        projectId: this.connection.project_id,
        repo: this.connection.repo,
        member: this.connection.member,
      });
      for (const entry of pendingOutbox(this.journal)) entry.state = 'queued';
      const mismatched = countMismatchedPendingJournals(options.cwd, this.journal);
      if (mismatched.entries > 0) {
        this.log(`Found ${mismatched.entries} pending outbox entry/entries in ${mismatched.journals} journal(s) from a different account, credential, or server; automatic replay skipped.`);
      }
    } catch (error) {
      this.unlock();
      throw error;
    }
    this.leaseRenewThresholdMs = options.leaseRenewThresholdMs ?? 180000;
    this.lifecycle = new BridgeLifecycle({
      heartbeatMs: options.heartbeatMs ?? 25000,
      inactivityTimeoutMs: options.inactivityTimeoutMs ?? 600000,
      onTick: () => this.closing ?? this.serial(() => this.maintainOnline()),
      onIdleRelease: () => this.serial(async () => { if (this.lifecycle.isIdle()) await this.releaseAllLeases('idle_timeout'); }),
      onClose: () => this.serial(() => this.closeUpstreamRuntime()),
      onDiagnostic: (msg) => this.log(msg),
    });
  }

  private isTransportError(error: unknown): boolean {
    const msg = error instanceof Error ? error.message : String(error);
    return /ECONNREFUSED|ECONNRESET|ETIMEDOUT|EPIPE|fetch failed|network|socket|aborted|HTTP 5\d\d|upstream|not connected|connection closed|terminated|streamable http|other side closed/i.test(msg);
  }

  private async connectUpstream(): Promise<Client> {
    if (this.upstream) return this.upstream;
    const client = new Client({ name: 'switchboard-stdio-bridge', version: '0.1.0' });
    try {
      const transport = new StreamableHTTPClientTransport(new URL(this.connection.server_url), {
        requestInit: { headers: { Authorization: `Bearer ${this.options.token}` }, redirect: 'error' },
      });
      await client.connect(transport);
      const listed = await client.listTools();
      this.cachedTools = listed.tools.filter(t => t.name !== 'switchboard_manage_session');
      if (this.connection.instance_id) {
        const probeRes = await this.rawCall(client, 'switchboard_get_project', {});
        if (probeRes.isError) {
          throw new Error(`Credential/context verification failed: ${this.parseErrorCode(probeRes)}`);
        }
        const meta = (probeRes.structuredContent as { meta?: Record<string, unknown> })?.meta;
        if (
          meta?.instance_id !== this.connection.instance_id ||
          meta?.user_id !== this.connection.user_id ||
          meta?.membership_id !== this.connection.membership_id ||
          meta?.project_id !== this.connection.project_id ||
          (this.connection.credential_id && meta?.credential_id !== this.connection.credential_id) ||
          (this.connection.repo_binding_version && meta?.repo_binding_version !== this.connection.repo_binding_version)
        ) {
          const pendingCount = pendingOutbox(this.journal).length;
          throw new Error(`Account, membership, credential, or server instance changed; automatic replay halted (${pendingCount} pending). Re-run npm run client:setup -- --force.`);
        }
      }
      await this.ensureRuntime(client);
      this.upstream = client;
      return client;
    } catch (error) {
      await client.close().catch(() => {});
      throw error;
    }
  }

  // Anonymous clients have no durable conversation identity. Drain abandoned
  // summaries under their original lock/session, never into the new conversation.
  private async recoverAnonymous(): Promise<void> {
    if (this.options.clientId) return;
    this.backlog ??= anonymousBacklog(this.options.cwd, this.journal);
    for (const clientId of [...this.backlog]) {
      let previous: SwitchboardStdioBridge | undefined;
      try {
        previous = new SwitchboardStdioBridge({ ...this.options, clientId, modelName: undefined });
        if (pendingOutbox(previous.journal).length) {
          const client = await previous.connectUpstream();
          const result = await previous.replayPending(client);
          if (result.remaining) continue;
          if (result.conflicts) this.log(`Check conflicts in journal ${clientId}`);
        }
        this.backlog = this.backlog.filter(id => id !== clientId);
      } catch (error) {
        this.log(`Journal recovery deferred: ${String(error)}`);
      } finally {
        await previous?.shutdown();
      }
    }
  }

  private resetUpstream(): void {
    const old = this.upstream;
    this.upstream = null;
    if (old) void old.close().catch(() => {});
  }

  private async rawCall(client: Client, name: string, args: Record<string, unknown>): Promise<UpstreamResult> {
    const res = await client.callTool({ name, arguments: args });
    return res as UpstreamResult;
  }

  private parseErrorCode(res: UpstreamResult): string | null {
    if (!res.isError) return null;
    try {
      const parsed = JSON.parse(res.content[0]?.text ?? '{}') as { error?: { code?: string } };
      return parsed.error?.code ?? 'UPSTREAM_ERROR';
    } catch {
      return 'UPSTREAM_ERROR';
    }
  }

  private async ensureRuntime(client: Client): Promise<void> {
    if (!this.journal.session_id) {
      const instanceId = randomUUID();
      const opened = await this.rawCall(client, 'switchboard_manage_session', {
        request_id: randomUUID(),
        operation: 'open',
        project_id: this.connection.project_id,
        instance_id: instanceId,
        agent_type: 'stdio-bridge',
        model_name: this.options.modelName,
        capabilities: BRIDGE_CAPABILITIES,
      });
      if (opened.isError) throw new Error(`Failed to open runtime session: ${this.parseErrorCode(opened)}`);
      const data = (opened.structuredContent as { data?: { session: { id: string }; runtime: { instance_id: string; epoch: number; version: number } } })?.data;
      if (!data?.session?.id || !data.runtime) throw new Error('Invalid manage_session open response');
      this.journal.session_id = data.session.id;
      this.journal.runtime_id = data.runtime.instance_id;
      this.journal.runtime_epoch = data.runtime.epoch;
      this.journal.runtime_version = data.runtime.version;
      saveJournal(this.options.cwd, this.journal);
      return;
    }

    // Recover only an expired instance. A stale epoch means another owner took over.
    if (this.journal.runtime_id && this.journal.runtime_epoch) {
      const hb = await this.rawCall(client, 'switchboard_manage_session', {
        request_id: randomUUID(),
        operation: 'heartbeat',
        session_id: this.journal.session_id,
        runtime_id: this.journal.runtime_id,
        runtime_epoch: this.journal.runtime_epoch,
        state: 'waiting',
      });
      if (!hb.isError) {
        const data = (hb.structuredContent as { data?: { runtime?: { version: number } } })?.data;
        if (data?.runtime?.version) {
          this.journal.runtime_version = data.runtime.version;
          saveJournal(this.options.cwd, this.journal);
        }
        return;
      }
      const code = this.parseErrorCode(hb);
      if (code !== 'RUNTIME_EXPIRED') throw new Error(`Cannot resume runtime: ${code}`);
    }

    const snap = await this.rawCall(client, 'switchboard_get_project', { project_id: this.connection.project_id });
    if (snap.isError) throw new Error('Cannot read runtime snapshot');
    const runtimes = (snap.structuredContent as { data?: { reliability?: { runtimes?: { session_id: string; version: number }[] } } })?.data?.reliability?.runtimes ?? [];
    const current = runtimes.find((r) => r.session_id === this.journal.session_id);
    if (!current) throw new Error('Previous runtime not found');
    const recovered = await this.rawCall(client, 'switchboard_manage_session', {
      request_id: randomUUID(),
      operation: 'recover',
      session_id: this.journal.session_id,
      instance_id: randomUUID(),
      expected_version: current.version,
      capabilities: BRIDGE_CAPABILITIES,
    });
    if (recovered.isError) {
      const code = this.parseErrorCode(recovered);
      throw new Error(`Runtime recovery deferred (${code})`);
    }
    const data = (recovered.structuredContent as { data?: { runtime: { instance_id: string; epoch: number; version: number } } })?.data;
    if (!data?.runtime) throw new Error('Invalid runtime recovery response');
    this.journal.runtime_id = data.runtime.instance_id;
    this.journal.runtime_epoch = data.runtime.epoch;
    this.journal.runtime_version = data.runtime.version;
    // An expired runtime is not proof of a current primary claim. Never renew a stale lease.
    this.journal.leases = this.journal.leases.filter(l => Date.parse(l.expires_at) > Date.now());
    saveJournal(this.options.cwd, this.journal);
  }

  private enrichArgs(name: string, rawArgs: Record<string, unknown>): Record<string, unknown> {
    const args: Record<string, unknown> = { ...rawArgs };
    if (['switchboard_begin_work','switchboard_update_intent'].includes(name) && args.acceptance_contract !== undefined) {
      args.acceptance_contract = contractSchema.parse(args.acceptance_contract);
    }
    if (name === 'switchboard_get_project' && !args.project_id) {
      args.project_id = this.connection.project_id;
    }
    if (name === 'switchboard_begin_work' && !args.project_id) {
      args.project_id = this.connection.project_id;
    }
    if (this.journal.session_id) {
      if (args.session_id && args.session_id !== this.journal.session_id) throw new Error('Session belongs to another bridge');
      if (['switchboard_begin_work', 'switchboard_start_work', 'switchboard_manage_claim', 'switchboard_get_updates', 'switchboard_ack_updates'].includes(name)) {
        args.session_id = this.journal.session_id;
      }
      if (name === 'switchboard_get_context' && args.change_id && !args.session_id) {
        args.session_id = this.journal.session_id;
      }
    }
    if (this.journal.runtime_id && this.journal.runtime_epoch) {
      if (!READ_TOOLS.has(name) || name === 'switchboard_get_updates') {
        args.runtime_id = this.journal.runtime_id;
        args.runtime_epoch = this.journal.runtime_epoch;
      }
    }
    if (!READ_TOOLS.has(name) && !args.request_id) {
      args.request_id = randomUUID();
    }
    return args;
  }

  public flushOutbox() {
    return this.serial(async () => {
      if (!pendingOutbox(this.journal).length) return { flushed: 0, conflicts: 0, remaining: 0 };
      try {
        return await this.replayPending(await this.connectUpstream());
      } catch (error) {
        if (!this.isTransportError(error)) throw error;
        return { flushed: 0, conflicts: 0, remaining: pendingOutbox(this.journal).length };
      }
    });
  }

  private async replayPending(client: Client) {
    let flushed = 0;
    let conflicts = 0;
    for (const entry of pendingOutbox(this.journal)) {
      if (entry.state !== 'queued') continue;
      if (!SAFE_OUTBOX_TOOLS.has(entry.tool)) {
        markOutbox(this.options.cwd, this.journal, entry.id, 'conflict', 'REFRESH_CONTEXT_REQUIRED');
        conflicts++;
        continue;
      }
      try {
        const replayArgs = this.enrichArgs(entry.tool, { ...entry.args, request_id: entry.request_id });
        const res = await this.rawCall(client, entry.tool, replayArgs);
        if (!res.isError) {
          this.rememberRegistration(entry, res);
          markOutbox(this.options.cwd, this.journal, entry.id, 'acked');
          flushed++;
        } else {
          const code = this.parseErrorCode(res) ?? 'UPSTREAM_ERROR';
          if (code === 'RUNTIME_EXPIRED' || code === 'RUNTIME_STALE') {
            await this.ensureRuntime(client);
            continue;
          }
          if (code === 'UPSTREAM_UNAVAILABLE') {
            continue;
          }
          markOutbox(this.options.cwd, this.journal, entry.id, 'conflict', code);
          conflicts++;
        }
      } catch (error) {
        if (this.isTransportError(error)) {
          this.resetUpstream();
          throw error;
        }
        markOutbox(this.options.cwd, this.journal, entry.id, 'conflict', sanitizeSecret(String(error), this.options.token));
        conflicts++;
      }
    }
    return { flushed, conflicts, remaining: pendingOutbox(this.journal).length };
  }

  private trackLeaseFromResult(name: string, args: Record<string, unknown>, res: UpstreamResult): void {
    if (res.isError) return;
    const data = (res.structuredContent as { data?: Record<string, unknown> })?.data;
    if (!data) return;
    if (name === 'switchboard_manage_claim' || name === 'switchboard_start_work') {
      const op = args.operation ?? args.mode;
      const claim = data.claim as { id: string; epoch: number; change_id: string; expires_at: string } | undefined;
      if ((op === 'claim' || op === 'renew') && claim) {
        upsertLease(this.options.cwd, this.journal, {
          change_id: claim.change_id,
          lease_id: claim.id,
          lease_epoch: claim.epoch,
          expires_at: claim.expires_at,
        });
      } else if (op === 'release' && typeof args.change_id === 'string') {
        removeLease(this.options.cwd, this.journal, args.change_id);
      }
    }
    if (name === 'switchboard_report_progress' && (args.status === 'completed' || args.status === 'abandoned') && typeof args.change_id === 'string') {
      removeLease(this.options.cwd, this.journal, args.change_id);
    }
  }

  private isLocalOrchestrationEnabled(): boolean {
    if (this.options.managed || isOrchestrationSubagentProcess()) return false;
    try {
      return loadOrchestrationConfig(this.options.cwd).enabled;
    } catch {
      return false;
    }
  }

  private async handleLocalOrchestrationTool(name: string, rawArgs: Record<string, unknown>): Promise<UpstreamResult> {
    if (this.options.managed || isOrchestrationSubagentProcess()) {
      return {
        isError: true,
        content: [{ type: 'text', text: JSON.stringify({ error: { code: 'POLICY_BLOCKED', message: 'Subagents cannot invoke local orchestration control tools' } }) }],
      };
    }
    try {
      if (canonical(readConnection(this.options.cwd)) !== canonical(this.connection)) throw new Error('IDENTITY_MISMATCH');
      if (name === 'switchboard_run_start') {
        const changeId = String(rawArgs.change_id ?? '');
        if (!changeId) throw new Error('change_id is required');
        // Entry bridge must NOT hold an active primary lease on this change before delegating
        const held = this.journal.leases.find(l => l.change_id === changeId);
        if (held) {
          throw new Error(`HANDOFF_REQUIRED: This conversation currently holds the primary lease on ${changeId}. Release the lease via switchboard_manage_claim before delegating to multi-model orchestration.`);
        }
        const data = launchLocalOrchestrationRun({
          cwd: this.options.cwd,
          change_id: changeId,
          allowed_write_paths: startWritePathsSchema.optional().parse(rawArgs.allowed_write_paths),
          template: typeof rawArgs.template === 'string' ? rawArgs.template as WorkflowTemplateName : undefined,
          implementer_role: typeof rawArgs.implementer_role === 'string' ? rawArgs.implementer_role : undefined,
          role_overrides: rawArgs.role_overrides && typeof rawArgs.role_overrides === 'object'
            ? rawArgs.role_overrides as Record<string, string>
            : undefined,
          expected_requirement_version: typeof rawArgs.expected_requirement_version === 'number' ? rawArgs.expected_requirement_version : undefined,
          request_id: typeof rawArgs.request_id === 'string' ? rawArgs.request_id : randomUUID(),
        }, {
          token: this.options.token,
          spawnWorker: process.env.SWITCHBOARD_ORCH_NO_SPAWN !== '1',
        });
        const payload = { data, meta: { source: 'switchboard-bridge-local', repo: this.connection.repo } };
        return { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload };
      }

      if (name === 'switchboard_run_status') {
        const runId = typeof rawArgs.run_id === 'string' ? rawArgs.run_id : undefined;
        const sinceSeq = typeof rawArgs.since_seq === 'number' ? rawArgs.since_seq : 0;
        const data = getLocalRunStatus(this.options.cwd, runId, sinceSeq, this.connection);
        const payload = { data, meta: { source: 'switchboard-bridge-local', repo: this.connection.repo } };
        return { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload };
      }

      if (name === 'switchboard_run_control') {
        const runId = String(rawArgs.run_id ?? '');
        const action = String(rawArgs.action ?? '') as 'pause' | 'resume' | 'cancel' | 'correct' | 'switch_role_model';
        const expectedControlVersion = Number(rawArgs.expected_control_version);
        if (!runId || !action || !Number.isInteger(expectedControlVersion) || expectedControlVersion < 1) {
          throw new Error('run_id, action, and positive expected_control_version are required');
        }
        const run = loadRunJournal(this.options.cwd, runId);
        if (!run || !matchesRunConnection(run, this.connection)) throw new Error('IDENTITY_MISMATCH');
        const data = applyLocalRunControl({
          cwd: this.options.cwd,
          run_id: runId,
          action,
          expected_control_version: expectedControlVersion,
          request_id: typeof rawArgs.request_id === 'string' ? rawArgs.request_id : randomUUID(),
          reason: typeof rawArgs.reason === 'string' ? rawArgs.reason : undefined,
          correction: rawArgs.correction && typeof rawArgs.correction === 'object'
            ? rawArgs.correction as { objective?: string; acceptance?: string[]; allowed_write_paths?: string[]; prohibited_changes?: string[]; replan?: boolean }
            : undefined,
          role_override: rawArgs.role_override && typeof rawArgs.role_override === 'object'
            ? rawArgs.role_override as { role: string; model_profile: string }
            : undefined,
          token: this.options.token,
          spawnWorker: action !== 'cancel',
        });
        if (action === 'cancel' && data.state === 'cancelling') {
          const synced = await syncOfflineRunCancellation({ cwd: this.options.cwd, runId, token: this.options.token });
          data.state = synced.state as typeof data.state;
        }
        const payload = { data, meta: { source: 'switchboard-bridge-local', repo: this.connection.repo } };
        return { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload };
      }

      throw new Error(`Unknown local orchestration tool ${name}`);
    } catch (error) {
      const msg = sanitizeSecret(error instanceof Error ? error.message : String(error), this.options.token);
      return {
        isError: true,
        content: [{ type: 'text', text: JSON.stringify({ error: { code: 'ORCHESTRATION_LOCAL_ERROR', message: msg } }) }],
      };
    }
  }

  public handleListTools(): Promise<{ tools: Tool[] }> {
    return this.serial(async () => {
      try {
        const client = await this.connectUpstream();
        await this.recoverAnonymous();
        await this.replayPending(client);
      } catch (error) {
        if (this.options.managed) throw error;
        this.log(String(error));
      }
      const localTools = this.isLocalOrchestrationEnabled() ? LOCAL_ORCHESTRATION_TOOLS : [];
      return { tools: [...this.cachedTools, ...localTools] };
    });
  }

  private async pollUpdates(client: Client) {
    const result = await this.rawCall(client, 'switchboard_get_updates', this.enrichArgs('switchboard_get_updates', { limit: 10 }));
    if (result.isError) return;
    this.updates = result.structuredContent?.data as typeof this.updates;
  }

  public handleCallTool(name: string, rawArgs: Record<string, unknown>): Promise<UpstreamResult> {
    return this.serial(() => this.forward(name, rawArgs));
  }

  private rememberRegistration(entry: BridgeJournal['outbox'][number], res: UpstreamResult) {
    if (entry.tool !== 'switchboard_begin_work') return;
    const data = res.structuredContent?.data as { change?: { id: string }; session_id?: string } | undefined;
    if (data?.session_id === this.journal.session_id && data?.change?.id) entry.registered_change_id = data.change.id;
  }

  private async restoreConversation(name: string, args: Record<string, unknown>): Promise<UpstreamResult | undefined> {
    if (this.options.clientId || (!SAFE_OUTBOX_TOOLS.has(name) && name !== 'switchboard_get_context')) return;
    if ((args.session_id && args.session_id === this.journal.session_id) || (!args.session_id && name !== 'switchboard_begin_work')) return;
    if (matchesRegistration(this.journal, name, args)) return;
    const match = (j: BridgeJournal) => j.server_url === this.connection.server_url && matchesRegistration(j, name, args);
    const ids = anonymousBacklog(this.options.cwd, this.journal, match);
    if (!ids.length) return;
    let owner: SwitchboardStdioBridge | undefined;
    try {
      if (ids.length !== 1) throw new Error('Ambiguous conversation');
      // Reopen the ORIGINAL journal under its exclusive lock. Its own heartbeat/recover,
      // epoch, participant checks and request ledger apply; never transplant a session_id.
      owner = new SwitchboardStdioBridge({ ...this.options, clientId: ids[0] });
      if (!match(owner.journal) || owner.journal.leases.some(l => Date.parse(l.expires_at) > Date.now())) {
        throw new Error('Original bridge is not available');
      }
      const result = await owner.handleCallTool(name, args);
      this.backlog = undefined;
      return result;
    } catch {
      return { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: {
        code: 'BRIDGE_RECOVERY_BLOCKED', message: '旧对话身份不唯一、仍在使用或持有有效租约；请在原客户端确认后重试',
      } }) }] };
    } finally { await owner?.shutdown(); }
  }

  private async forward(name: string, rawArgs: Record<string, unknown>): Promise<UpstreamResult> {
    this.lifecycle.touch();
    if (LOCAL_ORCHESTRATION_TOOL_NAMES.has(name)) {
      return this.handleLocalOrchestrationTool(name, rawArgs);
    }
    const restored = await this.restoreConversation(name, rawArgs);
    if (restored) return restored;
    const requestId = typeof rawArgs.request_id === 'string' ? rawArgs.request_id : randomUUID();
    const isSafe = SAFE_OUTBOX_TOOLS.has(name);
    // Persist the chosen model with the original operation, including offline writes.
    const business = READ_TOOLS.has(name) ? rawArgs : {
      ...(this.options.modelName ? { model_name: this.options.modelName } : {}),
      ...rawArgs, request_id: requestId,
    };
    const existing = isSafe && this.journal.outbox.find(e => e.tool === name && e.request_id === requestId);
    if (existing && canonical(existing.args) !== canonical(stripRuntimeArgs(business))) {
      return { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: { code: 'IDEMPOTENCY_CONFLICT', message: 'Request ID reused with different input' } }) }] };
    }
    const outboxEntry = isSafe ? enqueueOutbox(this.options.cwd, this.journal, name, requestId, business) : null;

    try {
      if (name === 'switchboard_manage_session') throw new Error('The bridge manages its own session');
      const client = await this.connectUpstream();
      await this.recoverAnonymous();
      await this.replayPending(client);
      const enriched = this.enrichArgs(name, outboxEntry?.args ?? business);
      const res = await this.rawCall(client, name, enriched);

      if (outboxEntry) {
        if (!res.isError) {
          this.rememberRegistration(outboxEntry, res);
          markOutbox(this.options.cwd, this.journal, outboxEntry.id, 'acked');
        } else {
          const code = this.parseErrorCode(res) ?? 'UPSTREAM_ERROR';
          if (code === 'UPSTREAM_UNAVAILABLE' || code === 'RUNTIME_EXPIRED') {
            this.resetUpstream();
            markOutbox(this.options.cwd, this.journal, outboxEntry.id, 'queued', code);
            return this.queuedResponse(name, requestId, 'Upstream temporarily unavailable; queued for durable replay');
          }
          markOutbox(this.options.cwd, this.journal, outboxEntry.id, 'conflict', code);
        }
      }
      this.trackLeaseFromResult(name, enriched, res);
      if (name === 'switchboard_ack_updates') this.updates = undefined;
      if (!res.isError && name !== 'switchboard_get_updates' && name !== 'switchboard_ack_updates') {
        // A failed notification read must never turn a committed write into an offline retry.
        await this.pollUpdates(client).catch(() => this.log('Update check deferred'));
        if (this.updates?.updates.length && res.structuredContent) {
          const payload = { ...res.structuredContent, pending_updates: this.updates };
          return { structuredContent: payload, content: [{ type: 'text', text: JSON.stringify(payload) }] };
        }
      }
      return res;
    } catch (error) {
      const msg = sanitizeSecret(error instanceof Error ? error.message : String(error), this.options.token);
      if (this.isTransportError(error)) {
        this.resetUpstream();
        if (outboxEntry) {
          markOutbox(this.options.cwd, this.journal, outboxEntry.id, 'queued', msg);
          return this.queuedResponse(name, requestId, 'Upstream unreachable; saved summary to private journal for automatic replay');
        }
        return {
          isError: true,
          content: [{
            type: 'text',
            text: JSON.stringify({
              error: {
                code: 'OFFLINE_STATEFUL_REJECTED',
                message: `Switchboard server is unreachable. Cannot verify lease/version for ${name}; continue local coding safely and refresh context before retrying.`,
              },
            }),
          }],
        };
      }
      if (outboxEntry) markOutbox(this.options.cwd, this.journal, outboxEntry.id, 'conflict', msg);
      return {
        isError: true,
        content: [{ type: 'text', text: JSON.stringify({ error: { code: 'BRIDGE_ERROR', message: msg } }) }],
      };
    }
  }

  private queuedResponse(tool: string, requestId: string, reason: string): UpstreamResult {
    const payload = {
      data: {
        queued: true,
        synced: false,
        tool,
        request_id: requestId,
        pending_count: pendingOutbox(this.journal).length,
        reason,
      },
      meta: { source: 'switchboard-bridge', offline: true, repo: this.connection.repo },
    };
    return {
      content: [{ type: 'text', text: JSON.stringify(payload) }],
      structuredContent: payload,
    };
  }

  private async maintainOnline(): Promise<void> {
    await this.options.managed?.check();
    if (!this.upstream) {
      try { await this.connectUpstream(); } catch { return; }
    }
    const client = this.upstream;
    if (!client || !this.journal.session_id || !this.journal.runtime_id || !this.journal.runtime_epoch) return;
    const hb = await this.rawCall(client, 'switchboard_manage_session', {
      request_id: randomUUID(),
      operation: 'heartbeat',
      session_id: this.journal.session_id,
      runtime_id: this.journal.runtime_id,
      runtime_epoch: this.journal.runtime_epoch,
      state: this.lifecycle.modelState(),
    });
    if (hb.isError) {
      const code = this.parseErrorCode(hb);
      if (code === 'RUNTIME_EXPIRED' || code === 'RUNTIME_STALE') {
        await this.ensureRuntime(client);
      }
      return;
    }
    await this.recoverAnonymous();
    await this.replayPending(client);
    await this.pollUpdates(client);

    if (process.env.SWITCHBOARD_ADMIN_CONTROLS === '1' && this.isLocalOrchestrationEnabled()) {
      try { await receiveAdminControl(this.options.cwd, this.options.token, this.connection, process.env.SWITCHBOARD_ORCH_NO_SPAWN !== '1'); }
      catch { this.log('暂时无法同步后台控制，请检查连接与运行日志'); }
    }

    // Renew active leases ONLY while model is actively working (not idle!)
    if (!this.lifecycle.isIdle()) {
      const nowMs = Date.now();
      for (const lease of [...this.journal.leases]) {
        const remaining = Date.parse(lease.expires_at) - nowMs;
        if (remaining > this.leaseRenewThresholdMs) continue;
        const renewed = await this.rawCall(client, 'switchboard_manage_claim', {
          request_id: randomUUID(),
          operation: 'renew',
          change_id: lease.change_id,
          session_id: this.journal.session_id,
          lease_id: lease.lease_id,
          lease_epoch: lease.lease_epoch,
          runtime_id: this.journal.runtime_id,
          runtime_epoch: this.journal.runtime_epoch,
        });
        if (!renewed.isError) {
          this.trackLeaseFromResult('switchboard_manage_claim', { operation: 'renew', change_id: lease.change_id }, renewed);
        } else {
          const code = this.parseErrorCode(renewed);
          if (code === 'LEASE_REQUIRED' || code === 'CLAIM_NOT_ALLOWED') {
            removeLease(this.options.cwd, this.journal, lease.change_id);
          }
        }
      }
    }
  }

  public async releaseAllLeases(reason: string): Promise<void> {
    if (!this.journal.leases.length || !this.upstream || !this.journal.session_id) return;
    for (const lease of [...this.journal.leases]) {
      try {
        const result = await this.rawCall(this.upstream, 'switchboard_manage_claim', {
          request_id: randomUUID(),
          operation: 'release',
          change_id: lease.change_id,
          session_id: this.journal.session_id,
          lease_id: lease.lease_id,
          lease_epoch: lease.lease_epoch,
          runtime_id: this.journal.runtime_id,
          runtime_epoch: this.journal.runtime_epoch,
        });
        const code = this.parseErrorCode(result);
        if (code && code !== 'LEASE_REQUIRED') {
          this.log(`lease release deferred (${code})`);
          continue;
        }
        removeLease(this.options.cwd, this.journal, lease.change_id);
        if (!code) this.log(`released lease for ${lease.change_id} (${reason})`);
      } catch { /* Retain the lease for the next idle release or expiry. */ }
    }
  }

  private async closeUpstreamRuntime(): Promise<void> {
    await this.releaseAllLeases('shutdown');
    if (this.upstream && this.journal.session_id && this.journal.runtime_id && this.journal.runtime_epoch) {
      try {
        await this.rawCall(this.upstream, 'switchboard_manage_session', {
          request_id: randomUUID(),
          operation: 'close',
          session_id: this.journal.session_id,
          runtime_id: this.journal.runtime_id,
          runtime_epoch: this.journal.runtime_epoch,
          state: 'stopped',
        });
      } catch { /* best effort */ }
    }
    this.resetUpstream();
  }

  public startLifecycle() { this.lifecycle.start(); }

  public async startStdio(): Promise<void> {
    const server = new Server(
      { name: 'switchboard-bridge', version: '0.1.0' },
      { capabilities: { tools: {} } },
    );
    server.setRequestHandler(ListToolsRequestSchema, async () => this.handleListTools());
    server.setRequestHandler(CallToolRequestSchema, async (req) => {
      const args = (req.params.arguments ?? {}) as Record<string, unknown>;
      return this.handleCallTool(req.params.name, args);
    });

    const transport = new StdioServerTransport();
    await server.connect(transport);
    this.lifecycle.start();

    const shutdown = async () => {
      await this.shutdown();
      await server.close().catch(() => {});
    };

    process.stdin.once('end', () => { void shutdown().finally(() => process.exit(0)); });
    process.once('SIGINT', () => { void shutdown().finally(() => process.exit(0)); });
    process.once('SIGTERM', () => { void shutdown().finally(() => process.exit(0)); });
  }

  public shutdown(): Promise<void> {
    this.closing ??= this.lifecycle.shutdown().finally(this.unlock);
    return this.closing;
  }
}
