import { modelNameSchema } from '../domain/contracts.js';
import { execFile, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { promisify } from 'node:util';
import { realpath } from 'node:fs/promises';
import { spawnInProcessGroup, terminateProcessTree } from '../orchestration/process-tree.js';

type Rpc = { id?: number | string; method?: string; params?: Record<string, unknown>; result?: Record<string, unknown>; error?: { message: string } };
export type ToolSpec = { name: string; description?: string; inputSchema: Record<string, unknown> };
export type Turn = { id: string; status: string; items?: { type: string; text?: string; phase?: string }[]; error?: unknown };
export function isCheckpointOnlyTurn(turn: Turn) {
  const messages = turn.items?.filter(item => item.type === 'agentMessage' && item.text?.trim()) ?? [];
  return messages.length > 0 && messages.every(item => /^Conversation compacted\. Continue from the encrypted checkpoint\./.test(item.text!.trim()));
}
export type CodexClientOptions = {
  args?: string[];
  env?: NodeJS.ProcessEnv;
};
export type CodexThreadOptions = {
  timeoutMs?: number;
  sandboxMode?: 'workspace-write' | 'read-only';
  model?: string;
  reasoningEffort?: string;
};
export function readOnlyPermissions(): Record<string, unknown> {
  // Strictly read-only: NEVER grant sandbox_workspace_write.writable_roots or Git metadata write access.
  return { sandbox: 'read-only' };
}
export async function workspacePermissions(cwd: string): Promise<Record<string, unknown>> {
  const git = promisify(execFile);
  let root: string, metadata: string, worktreeMetadata: string;
  try {
    root = (await git('git', ['rev-parse', '--show-toplevel'], { cwd })).stdout.trim();
    if (await realpath(root) !== await realpath(cwd)) return { sandbox: 'workspace-write' };
    metadata = (await git('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd })).stdout.trim();
    metadata = await realpath(metadata);
    worktreeMetadata = await realpath((await git('git', ['rev-parse', '--path-format=absolute', '--git-dir'], { cwd })).stdout.trim());
  } catch { return { sandbox: 'workspace-write' }; }
  // Worktree commits write to shared Git metadata outside cwd. Explicitly allow
  // that directory, keeping workspace restrictions and existing network settings.
  return { sandbox: 'workspace-write', config: { 'sandbox_workspace_write.writable_roots': [...new Set([metadata, worktreeMetadata])] } };
}
export class CodexClient {
  private process: ChildProcessWithoutNullStreams;
  modelName?: string;
  private rememberModel(response: Record<string, unknown>) {
    this.modelName = modelNameSchema.safeParse(response.model).data;
  }
  get pid() { return this.process.pid; }
  private failure?: Error;
  readonly spawned: Promise<unknown>;
  private serial = 0;
  private pending = new Map<number, { resolve: (r: Record<string, unknown>) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private turns = new Map<string, Turn>();
  private waiters = new Map<string, { resolve: (t: Turn) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }[]>();
  onTool?: (name: string, args: Record<string, unknown>, callId: string, turnId: string) => Promise<unknown>;
  onNotification?: (method: string, params: Record<string, unknown>) => void;
  constructor(binary = 'codex', options: CodexClientOptions = {}) {
    this.process = spawnInProcessGroup(binary, options.args ?? ['app-server', '--listen', 'stdio://'], {
      stdio: 'pipe',
      ...(options.env ? { env: options.env } : {}),
    }) as ChildProcessWithoutNullStreams;
    this.spawned = once(this.process, 'spawn');
    void this.spawned.catch(() => {});
    this.process.stdin.on('error', e => this.fail(e));
    this.process.stderr.on('data', () => {}); // Never persist raw client stderr or inference payloads.
    createInterface({ input: this.process.stdout }).on('line', line => {
      try { void this.receive(JSON.parse(line) as Rpc).catch(() => this.fail(new Error('Codex protocol handler failed'))); } catch { this.fail(new Error('Invalid Codex protocol response')); }
    });
    this.process.on('error', e => this.fail(e));
    this.process.on('exit', () => this.fail(new Error('Codex process exited')));
  }
  private fail(error: Error) {
    this.failure = error;
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(error); } this.pending.clear();
    for (const list of this.waiters.values()) for (const w of list) { clearTimeout(w.timer); w.reject(error); } this.waiters.clear();
  }
  private send(message: Rpc) { this.process.stdin.write(JSON.stringify(message) + '\n'); }
  private async receive(message: Rpc) {
    if (message.method && message.id !== undefined) {
      let result: unknown;
      try {
        if (message.method !== 'item/tool/call' || !this.onTool) throw new Error('Unsupported client request');
        result = await this.onTool(String(message.params?.tool), message.params?.arguments as Record<string, unknown>, String(message.params?.callId), String(message.params?.turnId));
        this.send({ id: message.id, result: { contentItems: [{ type: 'inputText', text: JSON.stringify(result) }], success: true } });
      } catch (error) {
        this.send({ id: message.id, result: { contentItems: [{ type: 'inputText', text: error instanceof Error ? error.message : 'Tool failed' }], success: false } });
      }
    } else if (message.id !== undefined) {
      const p = this.pending.get(Number(message.id)); if (!p) return;
      clearTimeout(p.timer); this.pending.delete(Number(message.id));
      if (message.error) p.reject(new Error(message.error.message)); else p.resolve(message.result ?? {});
    } else if (message.method) {
      const params = message.params ?? {};
      if (message.method === 'turn/completed') {
        const turn = params.turn as Turn; this.turns.set(turn.id, turn);
        const list = this.waiters.get(turn.id); if (list) { this.waiters.delete(turn.id); for (const w of list) { clearTimeout(w.timer); w.resolve(turn); } }
        if (this.turns.size > 100) this.turns.delete(this.turns.keys().next().value!);
      }
      this.onNotification?.(message.method, params);
    }
  }
  request(method: string, params: Record<string, unknown> = {}, timeout = 30000) {
    if (this.failure) return Promise.reject(this.failure);
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const id = ++this.serial;
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`Codex ${method} timed out`)); }, timeout);
      this.pending.set(id, { resolve, reject, timer }); this.send({ id, method, params });
    });
  }
  async initialize(timeout = 30000) {
    await this.request('initialize', { clientInfo: { name: 'switchboard', version: '0.1.0' }, capabilities: { experimentalApi: true } }, timeout);
    this.send({ method: 'initialized', params: {} });
  }
  async start(cwd: string, tools: ToolSpec[] = [], instructions = '', options: CodexThreadOptions = {}) {
    const perms = options.sandboxMode === 'read-only' ? readOnlyPermissions() : await workspacePermissions(cwd);
    const r = await this.request('thread/start', {
      cwd,
      approvalPolicy: 'never',
      ...perms,
      ...(options.model ? { model: options.model } : {}),
      ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
      developerInstructions: instructions,
      ...(tools.length > 0 ? { dynamicTools: tools.map(t => ({ ...t, description: t.description ?? t.name, type: 'function' })) } : {}),
    }, options.timeoutMs);
    this.rememberModel(r);
    return (r.thread as { id: string }).id;
  }
  async resume(threadId: string, cwd: string, options: CodexThreadOptions = {}) {
    const perms = options.sandboxMode === 'read-only' ? readOnlyPermissions() : await workspacePermissions(cwd);
    this.rememberModel(await this.request('thread/resume', {
      threadId,
      cwd,
      approvalPolicy: 'never',
      ...perms,
      ...(options.model ? { model: options.model } : {}),
    }, options.timeoutMs));
  }
  async begin(threadId: string, text: string, timeout?: number) {
    const r = await this.request('turn/start', { threadId, input: [{ type: 'text', text }] }, timeout); return (r.turn as Turn).id;
  }
  async completed(turnId: string, timeout = 180000) {
    const existing = this.turns.get(turnId); if (existing) return existing;
    if (this.failure) throw this.failure;
    return new Promise<Turn>((resolve, reject) => {
      const timer = setTimeout(() => { this.waiters.set(turnId, (this.waiters.get(turnId) ?? []).filter(w => w.timer !== timer)); reject(new Error('Codex turn completion timed out')); }, timeout);
      this.waiters.set(turnId, [...(this.waiters.get(turnId) ?? []), { resolve, reject, timer }]);
    });
  }
  async interrupt(threadId: string, turnId: string) {
    const existing = this.turns.get(turnId); if (existing) return existing;
    try { await this.request('turn/interrupt', { threadId, turnId }); } catch (error) {
      const completed = this.turns.get(turnId); if (completed) return completed;
      throw error;
    }
    return this.completed(turnId, 30000);
  }
  async close() {
    if (!this.process.pid) return;
    try { this.process.stdin.end(); } catch { /* ignore */ }
    const { confirmedStopped } = await terminateProcessTree(this.process, { graceMs: 800, hardKillMs: 2000 });
    if (!confirmedStopped) {
      throw new Error('STOP_UNCONFIRMED: Codex process tree could not be confirmed stopped');
    }
  }
}
