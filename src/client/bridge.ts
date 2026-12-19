import { randomUUID } from 'node:crypto';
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

const READ_TOOLS = new Set([
  'preflight_get_project',
  'preflight_get_context',
  'preflight_search_findings',
  'preflight_get_updates',
]);

export type BridgeOptions = {
  cwd: string;
  token: string;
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

export class PreflightStdioBridge {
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
    this.connection = readConnection(options.cwd);
    if (options.modelName !== undefined) options.modelName = modelNameSchema.parse(options.modelName);
    if (!options.token.trim()) {
      throw new Error(`Missing token in environment variable ${this.connection.token_env_var}`);
    }
    this.log = (msg) => (options.log ?? ((m) => process.stderr.write(`[preflight-bridge] ${m}\n`)))(sanitizeSecret(msg, options.token));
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
    const client = new Client({ name: 'preflight-stdio-bridge', version: '0.1.0' });
    try {
      const transport = new StreamableHTTPClientTransport(new URL(this.connection.server_url), {
        requestInit: { headers: { Authorization: `Bearer ${this.options.token}` } },
      });
      await client.connect(transport);
      const listed = await client.listTools();
      this.cachedTools = listed.tools.filter(t => t.name !== 'preflight_manage_session');
      if (this.connection.instance_id) {
        const probeRes = await this.rawCall(client, 'preflight_get_project', {});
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
      let previous: PreflightStdioBridge | undefined;
      try {
        previous = new PreflightStdioBridge({ ...this.options, clientId, modelName: undefined });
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
      const opened = await this.rawCall(client, 'preflight_manage_session', {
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
      const hb = await this.rawCall(client, 'preflight_manage_session', {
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

    const snap = await this.rawCall(client, 'preflight_get_project', { project_id: this.connection.project_id });
    if (snap.isError) throw new Error('Cannot read runtime snapshot');
    const runtimes = (snap.structuredContent as { data?: { reliability?: { runtimes?: { session_id: string; version: number }[] } } })?.data?.reliability?.runtimes ?? [];
    const current = runtimes.find((r) => r.session_id === this.journal.session_id);
    if (!current) throw new Error('Previous runtime not found');
    const recovered = await this.rawCall(client, 'preflight_manage_session', {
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
    saveJournal(this.options.cwd, this.journal);
  }

  private enrichArgs(name: string, rawArgs: Record<string, unknown>): Record<string, unknown> {
    const args: Record<string, unknown> = { ...rawArgs };
    if (name === 'preflight_get_project' && !args.project_id) {
      args.project_id = this.connection.project_id;
    }
    if (name === 'preflight_begin_work' && !args.project_id) {
      args.project_id = this.connection.project_id;
    }
    if (this.journal.session_id) {
      if (args.session_id && args.session_id !== this.journal.session_id) throw new Error('Session belongs to another bridge');
      if (['preflight_begin_work', 'preflight_start_work', 'preflight_manage_claim', 'preflight_get_updates', 'preflight_ack_updates'].includes(name)) {
        args.session_id = this.journal.session_id;
      }
      if (name === 'preflight_get_context' && args.change_id && !args.session_id) {
        args.session_id = this.journal.session_id;
      }
    }
    if (this.journal.runtime_id && this.journal.runtime_epoch) {
      if (!READ_TOOLS.has(name) || name === 'preflight_get_updates') {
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
    if (name === 'preflight_manage_claim' || name === 'preflight_start_work') {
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
    if (name === 'preflight_report_progress' && (args.status === 'completed' || args.status === 'abandoned') && typeof args.change_id === 'string') {
      removeLease(this.options.cwd, this.journal, args.change_id);
    }
  }

  public handleListTools(): Promise<{ tools: Tool[] }> {
    return this.serial(async () => {
      try {
        const client = await this.connectUpstream();
        await this.recoverAnonymous();
        await this.replayPending(client);
      } catch (error) {
        this.log(String(error));
      }
      return { tools: this.cachedTools };
    });
  }

  private async pollUpdates(client: Client) {
    const result = await this.rawCall(client, 'preflight_get_updates', this.enrichArgs('preflight_get_updates', { limit: 10 }));
    if (result.isError) return;
    this.updates = result.structuredContent?.data as typeof this.updates;
  }

  public handleCallTool(name: string, rawArgs: Record<string, unknown>): Promise<UpstreamResult> {
    return this.serial(() => this.forward(name, rawArgs));
  }

  private async forward(name: string, rawArgs: Record<string, unknown>): Promise<UpstreamResult> {
    this.lifecycle.touch();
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
      if (name === 'preflight_manage_session') throw new Error('The bridge manages its own session');
      const client = await this.connectUpstream();
      await this.recoverAnonymous();
      await this.replayPending(client);
      const enriched = this.enrichArgs(name, outboxEntry?.args ?? business);
      const res = await this.rawCall(client, name, enriched);

      if (outboxEntry) {
        if (!res.isError) {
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
      if (name === 'preflight_ack_updates') this.updates = undefined;
      if (!res.isError && name !== 'preflight_get_updates' && name !== 'preflight_ack_updates') {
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
                message: `Preflight server is unreachable. Cannot verify lease/version for ${name}; continue local coding safely and refresh context before retrying.`,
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
      meta: { source: 'preflight-bridge', offline: true, repo: this.connection.repo },
    };
    return {
      content: [{ type: 'text', text: JSON.stringify(payload) }],
      structuredContent: payload,
    };
  }

  private async maintainOnline(): Promise<void> {
    if (!this.upstream) {
      try { await this.connectUpstream(); } catch { return; }
    }
    const client = this.upstream;
    if (!client || !this.journal.session_id || !this.journal.runtime_id || !this.journal.runtime_epoch) return;
    const hb = await this.rawCall(client, 'preflight_manage_session', {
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

    // Renew active leases ONLY while model is actively working (not idle!)
    if (!this.lifecycle.isIdle()) {
      const nowMs = Date.now();
      for (const lease of [...this.journal.leases]) {
        const remaining = Date.parse(lease.expires_at) - nowMs;
        if (remaining > this.leaseRenewThresholdMs) continue;
        const renewed = await this.rawCall(client, 'preflight_manage_claim', {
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
          this.trackLeaseFromResult('preflight_manage_claim', { operation: 'renew', change_id: lease.change_id }, renewed);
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
        const result = await this.rawCall(this.upstream, 'preflight_manage_claim', {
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
        await this.rawCall(this.upstream, 'preflight_manage_session', {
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

  public async startStdio(): Promise<void> {
    const server = new Server(
      { name: 'preflight-bridge', version: '0.1.0' },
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
