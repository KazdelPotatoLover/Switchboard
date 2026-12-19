import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema, type Tool } from '@modelcontextprotocol/sdk/types.js';
import { readConnection, sanitizeSecret, type ConnectionConfig } from './connection.js';
import {
  SAFE_OUTBOX_TOOLS,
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
  private connecting: Promise<void> | null = null;

  constructor(private options: BridgeOptions) {
    this.connection = readConnection(options.cwd);
    if (!options.token.trim()) {
      throw new Error(`Missing token in environment variable ${this.connection.token_env_var}`);
    }
    this.log = (msg) => (options.log ?? ((m) => process.stderr.write(`[preflight-bridge] ${m}\n`)))(sanitizeSecret(msg, options.token));
    this.journal = loadOrCreateJournal(options.cwd, {
      clientId: options.clientId,
      projectId: this.connection.project_id,
      repo: this.connection.repo,
      member: this.connection.member,
    });
    this.leaseRenewThresholdMs = options.leaseRenewThresholdMs ?? 180000;
    this.lifecycle = new BridgeLifecycle({
      heartbeatMs: options.heartbeatMs ?? 25000,
      inactivityTimeoutMs: options.inactivityTimeoutMs ?? 600000,
      onTick: () => this.maintainOnline(),
      onIdleRelease: () => this.releaseAllLeases('idle_timeout'),
      onClose: () => this.closeUpstreamRuntime(),
      onDiagnostic: (msg) => this.log(msg),
    });
  }

  private isTransportError(error: unknown): boolean {
    const msg = error instanceof Error ? error.message : String(error);
    return /ECONNREFUSED|ECONNRESET|ETIMEDOUT|EPIPE|fetch failed|network|socket|aborted|HTTP 5\d\d|upstream|not connected|connection closed|terminated|streamable http|other side closed/i.test(msg);
  }

  private async connectUpstream(): Promise<Client> {
    if (this.upstream) return this.upstream;
    if (this.connecting) {
      await this.connecting;
      if (this.upstream) return this.upstream;
    }
    this.connecting = (async () => {
      const client = new Client({ name: 'preflight-stdio-bridge', version: '0.1.0' });
      const transport = new StreamableHTTPClientTransport(new URL(this.connection.server_url), {
        requestInit: { headers: { Authorization: `Bearer ${this.options.token}` } },
      });
      await client.connect(transport);
      const listed = await client.listTools();
      this.cachedTools = listed.tools;
      this.upstream = client;
      await this.ensureRuntime(client);
      await this.flushOutbox();
    })();
    try {
      await this.connecting;
      return this.upstream!;
    } catch (error) {
      this.upstream = null;
      throw error;
    } finally {
      this.connecting = null;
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

    // Try heartbeat first with existing runtime identity; if expired/stale, inspect snapshot and recover.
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
      if (code !== 'RUNTIME_EXPIRED' && code !== 'RUNTIME_STALE') return;
    }

    const snap = await this.rawCall(client, 'preflight_get_project', { project_id: this.connection.project_id });
    if (snap.isError) return;
    const runtimes = (snap.structuredContent as { data?: { reliability?: { runtimes?: { session_id: string; version: number }[] } } })?.data?.reliability?.runtimes ?? [];
    const current = runtimes.find((r) => r.session_id === this.journal.session_id);
    if (!current) return;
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
      this.log(`runtime recovery deferred (${code ?? 'unknown'})`);
      return;
    }
    const data = (recovered.structuredContent as { data?: { runtime: { instance_id: string; epoch: number; version: number } } })?.data;
    if (data?.runtime) {
      this.journal.runtime_id = data.runtime.instance_id;
      this.journal.runtime_epoch = data.runtime.epoch;
      this.journal.runtime_version = data.runtime.version;
      saveJournal(this.options.cwd, this.journal);
    }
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
      if ((name === 'preflight_begin_work' || name === 'preflight_manage_claim' || name === 'preflight_get_updates' || name === 'preflight_ack_updates') && !args.session_id) {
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

  public async flushOutbox(): Promise<{ flushed: number; conflicts: number; remaining: number }> {
    const entries = pendingOutbox(this.journal);
    if (!entries.length) return { flushed: 0, conflicts: 0, remaining: 0 };
    let flushed = 0;
    let conflicts = 0;
    let client: Client;
    try {
      client = this.upstream ?? (await this.connectUpstream());
    } catch {
      return { flushed: 0, conflicts: 0, remaining: entries.length };
    }
    for (const entry of entries) {
      const replayArgs = this.enrichArgs(entry.tool, { ...entry.args, request_id: entry.request_id });
      try {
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
          break;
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
    if (name === 'preflight_manage_claim') {
      const op = args.operation;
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

  public async handleListTools(): Promise<{ tools: Tool[] }> {
    try {
      const client = await this.connectUpstream();
      const listed = await client.listTools();
      this.cachedTools = listed.tools;
      return { tools: listed.tools };
    } catch {
      return { tools: this.cachedTools };
    }
  }

  public async handleCallTool(name: string, rawArgs: Record<string, unknown>): Promise<UpstreamResult> {
    this.lifecycle.touch();
    const requestId = typeof rawArgs.request_id === 'string' ? rawArgs.request_id : randomUUID();
    const isSafe = SAFE_OUTBOX_TOOLS.has(name);
    let outboxEntry = isSafe
      ? enqueueOutbox(this.options.cwd, this.journal, name, requestId, { ...rawArgs, request_id: requestId }, 'in_flight')
      : null;

    try {
      const client = await this.connectUpstream();
      await this.flushOutbox();
      const enriched = this.enrichArgs(name, { ...rawArgs, request_id: requestId });
      const res = await this.rawCall(client, name, enriched);

      if (outboxEntry) {
        if (!res.isError) {
          markOutbox(this.options.cwd, this.journal, outboxEntry.id, 'acked');
        } else {
          const code = this.parseErrorCode(res) ?? 'UPSTREAM_ERROR';
          if (code === 'UPSTREAM_UNAVAILABLE') {
            markOutbox(this.options.cwd, this.journal, outboxEntry.id, 'queued', code);
            return this.queuedResponse(name, requestId, 'Upstream temporarily unavailable; queued for durable replay');
          }
          markOutbox(this.options.cwd, this.journal, outboxEntry.id, 'conflict', code);
        }
      }
      this.trackLeaseFromResult(name, enriched, res);
      return res;
    } catch (error) {
      const msg = sanitizeSecret(error instanceof Error ? error.message : String(error), this.options.token);
      if (this.isTransportError(error)) {
        this.resetUpstream();
        if (isSafe) {
          outboxEntry = enqueueOutbox(this.options.cwd, this.journal, name, requestId, { ...rawArgs, request_id: requestId }, 'queued');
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
    await this.flushOutbox();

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
        await this.rawCall(this.upstream, 'preflight_manage_claim', {
          request_id: randomUUID(),
          operation: 'release',
          change_id: lease.change_id,
          session_id: this.journal.session_id,
          lease_id: lease.lease_id,
          lease_epoch: lease.lease_epoch,
          runtime_id: this.journal.runtime_id,
          runtime_epoch: this.journal.runtime_epoch,
        });
        this.log(`released lease for ${lease.change_id} (${reason})`);
      } catch { /* best-effort; expiry handles crash */ }
      removeLease(this.options.cwd, this.journal, lease.change_id);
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
      await this.lifecycle.shutdown();
      await server.close().catch(() => {});
    };

    process.stdin.once('end', () => { void shutdown().finally(() => process.exit(0)); });
    process.once('SIGINT', () => { void shutdown().finally(() => process.exit(0)); });
    process.once('SIGTERM', () => { void shutdown().finally(() => process.exit(0)); });
  }

  public async shutdown(): Promise<void> {
    await this.lifecycle.shutdown();
  }
}
