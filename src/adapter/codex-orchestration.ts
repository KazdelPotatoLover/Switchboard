import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { promisify } from 'node:util';
import {
  AdapterError,
  type AdapterAvailability,
  type AdapterCapabilities,
  type AdapterInstallStatus,
  type AdapterSessionHandle,
  type AdapterUsage,
  type AgentAdapter,
  type CreateSessionOptions,
  type DiscoveredModel,
  type RunTaskHandlers,
  type RunTaskInput,
  type RunTaskResult,
} from '../orchestration/types.js';
import { CodexClient, isCheckpointOnlyTurn, type Turn } from './codex.js';
import { buildSanitizedChildEnv, classifyAdapterError } from './env.js';

const execFileAsync = promisify(execFile);

export type CodexOrchestrationAdapterConfig = {
  providerId?: string;
  binary?: string;
  args?: string[];
  env?: Record<string, string>;
};

type SessionRuntimeState = {
  handle: AdapterSessionHandle;
  options: CreateSessionOptions;
  activeTurnId?: string;
  lastUsage: AdapterUsage | null;
  eventsCount: number;
};

function extractFinalAgentText(turn: Turn): string {
  const messages = (turn.items ?? []).filter(item => item.type === 'agentMessage' && typeof item.text === 'string');
  if (messages.length === 0) return '';
  return (messages.filter(m => m.phase === 'final_answer').at(-1) ?? messages.filter(m => m.phase !== 'commentary').at(-1))?.text?.trim() ?? '';
}

// Deliberately does not call workspacePermissions or accept a thread to resume.
export function codexProposalRequests(model:string) {
  return {
    open:{method:'thread/start',params:{model,cwd:'/tmp',ephemeral:true,sandbox:'read-only',approvalPolicy:'never'}},
    prompt:(threadId:string,text:string) => ({method:'turn/start',params:{threadId,model,approvalPolicy:'never',
      sandboxPolicy:{type:'readOnly',networkAccess:false},input:[{type:'text',text}]} }),
  };
}

export class CodexAppServerAdapter implements AgentAdapter {
  public readonly providerId: string;
  public readonly kind = 'codex_app_server' as const;
  private readonly binary: string;
  private readonly args: string[];
  private readonly extraEnv: Record<string, string>;

  private client: CodexClient | null = null;
  private initialized = false;
  private sessions = new Map<string, SessionRuntimeState>();
  private activeHandlers: RunTaskHandlers | undefined;
  private latestUsage: AdapterUsage | null = null;
  private threadTotal: AdapterUsage | null = null;

  constructor(config: CodexOrchestrationAdapterConfig = {}) {
    this.providerId = config.providerId ?? 'codex';
    this.binary = config.binary ?? 'codex';
    this.args = config.args ?? ['app-server', '--listen', 'stdio://'];
    this.extraEnv = config.env ?? {};
  }

  async detectInstalled(): Promise<AdapterInstallStatus> {
    let binPath: string | null = null;
    if (this.binary.includes('/')) {
      binPath = existsSync(this.binary) ? this.binary : null;
    } else {
      try {
        const { stdout } = await execFileAsync('which', [this.binary], { timeout: 3000 });
        binPath = stdout.trim().split('\n')[0]?.trim() || null;
      } catch {
        binPath = null;
      }
    }
    if (!binPath) {
      return { installed: false, reason: `Binary "${this.binary}" not found in PATH` };
    }
    try {
      const { stdout, stderr } = await execFileAsync(binPath, ['--version'], { timeout: 5000 });
      return { installed: true, binary_path: binPath, version: (stdout.trim() || stderr.trim()).split('\n')[0]?.trim() };
    } catch {
      return { installed: true, binary_path: binPath };
    }
  }

  getCapabilities(): AdapterCapabilities {
    return {
      provider_id: this.providerId,
      kind: this.kind,
      protocol: 'Codex App Server (JSON-RPC over stdio via official codex app-server)',
      supports_model_discovery: true,
      supports_model_selection: true,
      supports_reasoning_effort: true,
      supports_read_only_enforcement: true,
      supports_permission_callbacks: false,
      supports_interrupt: true,
      supports_session_resume: true,
      supports_usage_reporting: true,
      supports_workspace_write: true,
      limitations: [
        'Requires official codex CLI installed and authenticated via ChatGPT/Codex login.',
        'Read-only threads pass sandbox: "read-only" with zero writable_roots; resume passes read-only again and creates fresh thread if policy cannot be guaranteed.',
        'Subscription dollar cost is unavailable and always reported as null (token totals recorded when emitted by thread/tokenUsage/updated).',
      ],
    };
  }

  private activeThread?: string;
  private activeTurn?: string;
  private finalMessage = '';

  isolated() {
    return new CodexAppServerAdapter({ providerId: this.providerId, binary: this.binary, args: this.args, env: this.extraEnv });
  }

  private async ensureClient(envStripKeys: string[] = [], options?: Partial<CreateSessionOptions>): Promise<CodexClient> {
    if (this.client && this.initialized) return this.client;
    await this.dispose();
    options?.onPhase?.('startup');
    const client = new CodexClient(this.binary, {
      args: this.args,
      env: this.binary==='/usr/bin/bwrap' ? {} : buildSanitizedChildEnv(envStripKeys, this.extraEnv),
    });
    this.client = client;
    client.onNotification = (method, params) => {
      if (this.client !== client || !this.activeThread || (params.threadId && params.threadId !== this.activeThread)
        || (this.activeTurn && params.turnId && params.turnId !== this.activeTurn)) return;
      if (method === 'item/started' || method === 'item/completed') {
        const item = params.item as Record<string, unknown> | undefined;
        if (item?.type === 'agentMessage' && method === 'item/completed' && typeof item.text === 'string' && item.phase !== 'commentary') {
          this.finalMessage = item.text;
        }
        if (!item || !['commandExecution', 'mcpToolCall', 'fileChange', 'fileRead', 'dynamicToolCall'].includes(String(item.type))) return;
        this.activeHandlers?.onEvent?.({ type: 'tool_call', timestamp: new Date().toISOString(), summary: 'Codex 工具事件',
          data: { id: item.id, kind: item.type === 'fileRead' ? 'read' : 'other',
            status: method === 'item/started' ? 'in_progress' : item.status === 'failed' ? 'failed' : 'completed' } });
      }
      if (method === 'thread/tokenUsage/updated') {
        const total = (params.tokenUsage as { total?: Record<string, unknown> } | undefined)?.total;
        if (total) {
          const previous = this.sessions.get(this.activeThread)?.lastUsage;
          const delta = (value: unknown, base?: number) => typeof value === 'number' && value >= (base ?? 0)
            ? value - (base ?? 0) : undefined;
          // Multiple notifications within one turn all use the preceding turn as baseline.
          this.threadTotal = {
            billing_mode: 'subscription', input_tokens: typeof total.inputTokens === 'number' ? total.inputTokens : undefined,
            output_tokens: typeof total.outputTokens === 'number' ? total.outputTokens : undefined,
            total_tokens: typeof total.totalTokens === 'number' ? total.totalTokens : undefined,
          };
          this.latestUsage = {
            input_tokens: delta(total.inputTokens, previous?.input_tokens),
            output_tokens: delta(total.outputTokens, previous?.output_tokens),
            total_tokens: delta(total.totalTokens, previous?.total_tokens),
            cost_usd: null,
            billing_mode: 'subscription',
          };
          this.activeHandlers?.onEvent?.({
            timestamp: new Date().toISOString(),
            type: 'usage',
            usage: this.latestUsage,
            summary: `tokens=${this.latestUsage.total_tokens ?? 'unknown'}`,
          });
        }
      } else if (method === 'item/agentMessage/delta' && typeof params.delta === 'string' && params.delta.trim()) {
        this.activeHandlers?.onEvent?.({
          timestamp: new Date().toISOString(),
          type: 'message_delta',
          summary: 'codex delta',
        });
      }
    };
    try {
      await client.spawned;
      if (this.client !== client) throw new AdapterError('interrupted', '启动已取消');
      options?.onPhase?.('initialize');
      await client.initialize(options?.timing?.initialize_ms);
    } catch (err) {
      if (this.client === client) await this.dispose();
      if (err instanceof Error && /timed out/.test(err.message)) throw new AdapterError('initialize_timeout', 'Codex 初始化超时', true);
      throw classifyAdapterError(err, 'protocol_error');
    }
    if (this.client !== client) throw new AdapterError('interrupted', '启动已取消');
    this.initialized = true;
    return client;
  }

  async checkAvailability(): Promise<AdapterAvailability> {
    const installed = await this.detectInstalled();
    if (!installed.installed) {
      return { available: false, authenticated: false, reason: installed.reason };
    }
    try {
      const models = await this.listModels();
      return { available: true, authenticated: true, models };
    } catch (err) {
      const classified = classifyAdapterError(err);
      return {
        available: false,
        authenticated: classified.code !== 'not_authenticated',
        reason: classified.message,
      };
    }
  }

  async listModels(): Promise<DiscoveredModel[]> {
    const client = await this.ensureClient();
    try {
      const res = await client.request('model/list', {}, 15000);
      const raw = Array.isArray(res.models) ? res.models : Array.isArray(res.data) ? res.data : [];
      return (raw as Record<string, unknown>[]).map(m => ({
        id: String(m.id ?? m.model ?? ''),
        name: String(m.name ?? m.id ?? m.model ?? ''),
        description: typeof m.description === 'string' ? m.description : undefined,
        reasoning_efforts: Array.isArray(m.reasoningEfforts) ? m.reasoningEfforts.map(String) : undefined,
        available: true,
      })).filter(m => m.id.length > 0);
    } catch {
      // Some app-server builds omit model/list; do not fail availability check on optional listing
      return [];
    }
  }

  async createSession(options: CreateSessionOptions): Promise<AdapterSessionHandle> {
    const client = await this.ensureClient(options.env_strip_keys, options);
    options.onPhase?.('session');
    const sandboxMode = options.access_mode === 'read_only' ? 'read-only' : 'workspace-write';
    const baseInstructions = options.access_mode === 'read_only'
      ? [
        'You are running in strict READ-ONLY review/audit mode.',
        'Do NOT attempt to modify files, create commits, run mutating commands, or invoke orchestration control tools.',
        'Return only the requested structured JSON artifact based on verified code diffs, requirements, and test outputs.',
        options.instructions ?? '',
      ].filter(Boolean).join('\n')
      : (options.instructions ?? '');

    let threadId: string;
    try {
      threadId = await client.start(options.cwd, [], baseInstructions, {
        sandboxMode,
        model: options.requested_model,
        reasoningEffort: options.reasoning_effort,
        timeoutMs: options.timing?.session_ms ?? 60000,
      });
    } catch (err) {
      if (err instanceof Error && /timed out/.test(err.message)) throw new AdapterError('session_timeout', 'Codex 创建线程超时', true);
      throw classifyAdapterError(err, 'protocol_error');
    }

    const actualModel = client.modelName ?? null;
    if (actualModel && options.requested_model && actualModel !== options.requested_model) {
      throw new AdapterError(
        'model_mismatch',
        `Requested Codex model "${options.requested_model}" but app-server started thread with "${actualModel}"`,
        false,
        { requested_model: options.requested_model, actual_model: actualModel },
      );
    }

    const handle: AdapterSessionHandle = {
      session_id: threadId,
      provider_id: this.providerId,
      kind: this.kind,
      role: options.role,
      access_mode: options.access_mode,
      cwd: options.cwd,
      requested_model: options.requested_model,
      actual_model: actualModel,
      model_verified: actualModel === options.requested_model,
      resumable: true,
      created_at: new Date().toISOString(),
    };
    this.sessions.set(threadId, {
      handle,
      options,
      lastUsage: null,
      eventsCount: 0,
    });
    return handle;
  }

  async selectModel(session: AdapterSessionHandle, modelId: string, reasoningEffort?: string): Promise<AdapterSessionHandle> {
    // Codex pins model per thread; start a fresh thread when changing model to guarantee isolation and exact enforcement.
    const existing = this.sessions.get(session.session_id);
    if (!existing) throw new AdapterError('protocol_error', `Codex session ${session.session_id} not found`);
    if (existing.handle.actual_model === modelId && !reasoningEffort) return existing.handle;
    return this.createSession({
      ...existing.options,
      requested_model: modelId,
      reasoning_effort: reasoningEffort ?? existing.options.reasoning_effort,
    });
  }

  async runTask(session: AdapterSessionHandle, input: RunTaskInput, handlers?: RunTaskHandlers): Promise<RunTaskResult> {
    const client = await this.ensureClient();
    const state = this.sessions.get(session.session_id);
    if (!state) throw new AdapterError('protocol_error', `Codex session ${session.session_id} not found`);

    this.activeHandlers = handlers;
    this.activeThread = session.session_id;
    this.finalMessage = '';
    this.latestUsage = null;
    this.threadTotal = null;
    state.eventsCount = 0;
    const started = Date.now();

    try {
      const turnId = await client.begin(session.session_id, input.prompt, input.timeout_ms);
      this.activeTurn = turnId;
      state.activeTurnId = turnId;
      const turn = await client.completed(turnId, Math.max(1, input.timeout_ms - (Date.now() - started)));
      state.activeTurnId = undefined;

      if (turn.status === 'interrupted') {
        return {
          status: 'interrupted',
          final_text: '',
          actual_model: state.handle.actual_model,
          model_verified: state.handle.model_verified,
          usage: this.latestUsage,
          duration_ms: Date.now() - started,
          stop_reason: 'interrupted',
          events_count: state.eventsCount,
        };
      }
      if (turn.status !== 'completed') {
        const errMsg = typeof turn.error === 'object' && turn.error && 'message' in turn.error
          ? String((turn.error as { message?: unknown }).message)
          : `Codex turn ended with status "${turn.status}"`;
        throw classifyAdapterError(new Error(errMsg), 'protocol_error');
      }
      if (isCheckpointOnlyTurn(turn)) {
        throw new AdapterError(
          'invalid_output',
          'Codex returned only an external compaction checkpoint message; refusing to parse as valid review/output',
          false,
        );
      }
      const text = extractFinalAgentText(turn) || this.finalMessage.trim();
      if (isCheckpointOnlyTurn({ ...turn, items: [{ type: 'agentMessage', text }] })) {
        throw new AdapterError('invalid_output', '仅收到压缩检查点');
      }
      if (!text) {
        throw new AdapterError('empty_response', 'Codex 未返回最终消息', true);
      }

      return {
        status: 'completed',
        final_text: text,
        actual_model: state.handle.actual_model,
        model_verified: state.handle.model_verified,
        usage: this.latestUsage,
        duration_ms: Date.now() - started,
        stop_reason: 'completed',
        events_count: state.eventsCount,
      };
    } catch (err) {
      throw classifyAdapterError(err);
    } finally {
      if (this.threadTotal) state.lastUsage = this.threadTotal;
      state.activeTurnId = undefined;
      this.activeHandlers = undefined;
      this.activeThread = this.activeTurn = undefined;
      this.finalMessage = '';
    }
  }

  async interrupt(session: AdapterSessionHandle): Promise<void> {
    const state = this.sessions.get(session.session_id);
    if (!this.client || !state?.activeTurnId) return;
    try {
      await Promise.race([
        this.client.interrupt(session.session_id, state.activeTurnId),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Codex interrupt timed out')), 2500)),
      ]);
    } catch {
      if (state.activeTurnId) {
        await this.dispose();
      }
    }
  }

  async resumeSession(session: AdapterSessionHandle, options: Partial<CreateSessionOptions>): Promise<AdapterSessionHandle> {
    const client = await this.ensureClient(options.env_strip_keys, options);
    options.onPhase?.('session');
    const accessMode = options.access_mode ?? session.access_mode;
    const sandboxMode = accessMode === 'read_only' ? 'read-only' : 'workspace-write';
    const cwd = options.cwd ?? session.cwd;
    const requestedModel = options.requested_model ?? session.requested_model;

    try {
      await client.resume(session.session_id, cwd, { sandboxMode, model: requestedModel, timeoutMs: options.timing?.session_ms ?? 60000 });
    } catch (err) {
      throw classifyAdapterError(err, 'protocol_error');
    }

    const actualModel = client.modelName ?? session.actual_model;
    if (actualModel && requestedModel && actualModel !== requestedModel) {
      throw new AdapterError('model_mismatch', `Resumed Codex thread reported "${actualModel}" instead of "${requestedModel}"`, false);
    }

    const handle: AdapterSessionHandle = {
      ...session,
      cwd,
      access_mode: accessMode,
      requested_model: requestedModel,
      actual_model: actualModel,
      model_verified: actualModel === requestedModel,
    };
    this.sessions.set(session.session_id, {
      handle,
      options: {
        role: options.role ?? session.role,
        cwd,
        access_mode: accessMode,
        requested_model: requestedModel,
        reasoning_effort: options.reasoning_effort,
        instructions: options.instructions,
      },
      lastUsage: this.sessions.get(session.session_id)?.lastUsage ?? null,
      eventsCount: 0,
    });
    return handle;
  }

  async closeSession(session: AdapterSessionHandle): Promise<void> {
    this.sessions.delete(session.session_id);
  }

  async dispose(): Promise<void> {
    const old = this.client;
    this.client = null;
    this.initialized = false;
    this.sessions.clear();
    if (old) await old.close();
  }
}
