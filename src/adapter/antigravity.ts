import { execFile, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { promisify } from 'node:util';
import { spawnInProcessGroup, terminateProcessTree } from '../orchestration/process-tree.js';
import {
  AdapterError,
  type AdapterAvailability,
  type AdapterCapabilities,
  type AdapterEvent,
  type AdapterInstallStatus,
  type AdapterSessionHandle,
  type AdapterUsage,
  type AgentAdapter,
  type CreateSessionOptions,
  type DiscoveredModel,
  type PermissionActionKind,
  type PermissionRequest,
  type RunTaskHandlers,
  type RunTaskInput,
  type RunTaskResult,
} from '../orchestration/types.js';
import { buildSanitizedChildEnv, classifyAdapterError, evaluatePermissionPolicy } from './env.js';

const execFileAsync = promisify(execFile);

type JsonRpcMessage = {
  jsonrpc?: '2.0';
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string; data?: unknown };
};

type AcpConfigOption = {
  id: string;
  name?: string;
  category?: string;
  currentValue?: string;
  options?: { value: string; name?: string; description?: string }[];
};

type AcpSessionState = {
  handle: AdapterSessionHandle;
  options: CreateSessionOptions;
  configOptions: AcpConfigOption[];
  activeHandlers?: RunTaskHandlers;
  messageBuffer: string[];
  eventsCount: number;
};

export type AntigravityAdapterConfig = {
  providerId?: string;
  binary?: string;
  args?: string[];
  env?: Record<string, string>;
};

function mapAcpToolKind(kind: unknown): PermissionActionKind {
  const s = String(kind ?? '').toLowerCase();
  if (s === 'read' || s === 'search' || s === 'fetch_local') return 'read';
  if (s === 'edit' || s === 'write') return 'write';
  if (s === 'delete' || s === 'remove') return 'delete';
  if (s === 'execute' || s === 'shell' || s === 'terminal') return 'shell';
  if (s === 'fetch' || s === 'network' || s === 'web') return 'network';
  if (s === 'mcp' || s === 'mcp_tool') return 'mcp_tool';
  return 'other';
}

// Offline protocol rehearsal only. No session/load or host cwd in the proposal protocol.
export function acpProposalRequests(model: string) {
  return {
    open: {method:'session/new', params:{cwd:'/tmp',mcpServers:[]}},
    select: (sessionId:string) => ({method:'session/set_config_option',params:{sessionId,configId:'model',value:model}}),
    prompt: (sessionId:string,text:string) => ({method:'session/prompt',params:{sessionId,prompt:[{type:'text',text}]}}),
  };
}

export class AntigravityACPAdapter implements AgentAdapter {
  public readonly providerId: string;
  public readonly kind = 'antigravity_acp' as const;
  private readonly binary: string;
  private readonly args: string[];
  private readonly extraEnv: Record<string, string>;

  private proc: ChildProcessWithoutNullStreams | null = null;
  private initialized = false;
  private supportsLoadSession = false;
  private failure: Error | null = null;
  private serial = 0;
  private pending = new Map<number, { resolve: (r: Record<string, unknown>) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private sessions = new Map<string, AcpSessionState>();
  private discoveredModels: DiscoveredModel[] = [];

  constructor(config: AntigravityAdapterConfig = {}) {
    this.providerId = config.providerId ?? 'antigravity';
    this.binary = config.binary ?? 'agy';
    this.args = config.args ?? ['acp'];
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
      const ver = (stdout.trim() || stderr.trim()).split('\n')[0]?.trim();
      return { installed: true, binary_path: binPath, version: ver };
    } catch {
      return { installed: true, binary_path: binPath };
    }
  }

  getCapabilities(): AdapterCapabilities {
    return {
      provider_id: this.providerId,
      kind: this.kind,
      protocol: 'ACP (JSON-RPC 2.0 over stdio via official agy acp)',
      supports_model_discovery: true,
      supports_model_selection: true,
      supports_reasoning_effort: true,
      supports_read_only_enforcement: true,
      supports_permission_callbacks: true,
      supports_interrupt: true,
      supports_session_resume: this.supportsLoadSession,
      supports_usage_reporting: true,
      supports_workspace_write: true,
      limitations: [
        'Requires official agy CLI installed and signed in within the same OS environment.',
        'Read-only enforcement relies on ACP permission callbacks plus workspace diff verification; pre-allowed internal agent tools must still be verified via Git diff.',
        'Subscription quota/cost details depend on what agy acp returns in prompt results; unavailable fields remain null.',
      ],
    };
  }

  isolated() {
    return new AntigravityACPAdapter({ providerId: this.providerId, binary: this.binary, args: this.args, env: this.extraEnv });
  }

  private async ensureProcess(envStripKeys: string[] = [], options?: Partial<CreateSessionOptions>): Promise<void> {
    if (this.proc && this.initialized && !this.failure) return;
    await this.dispose();
    options?.onPhase?.('startup');
    this.failure = null;

    const child = spawnInProcessGroup(this.binary, this.args, {
      stdio: 'pipe',
      env: this.binary==='/usr/bin/bwrap' ? {} : buildSanitizedChildEnv(envStripKeys, this.extraEnv),
    }) as ChildProcessWithoutNullStreams;
    this.proc = child;
    child.stderr.on('data', () => {
      // Never persist raw stderr or potential token/inference output.
    });
    child.stdin.on('error', err => { if (this.proc === child) this.failAll(classifyAdapterError(err, 'process_crashed')); });
    child.on('error', err => { if (this.proc === child) this.failAll(classifyAdapterError(err, 'cli_not_installed')); });
    child.on('exit', code => {
      if (this.proc !== child) return;
      this.failAll(new AdapterError('process_crashed', `Antigravity ACP process exited with code ${code ?? 'signal'}`, true));
    });

    createInterface({ input: child.stdout }).on('line', line => {
      if (this.proc !== child || !line.trim()) return;
      try {
        const msg = JSON.parse(line) as JsonRpcMessage;
        void this.handleMessage(msg).catch(err => this.failAll(classifyAdapterError(err, 'protocol_error')));
      } catch {
        // Ignore non-JSON banner lines if any, fail only on protocol errors
      }
    });

    await once(child, 'spawn');
    if (this.proc !== child) throw new AdapterError('interrupted', '启动已取消');
    options?.onPhase?.('initialize');
    const initRes = await this.rpc('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'switchboard', version: '0.1.0' },
    }, options?.timing?.initialize_ms ?? 30000);
    const caps = (initRes.agentCapabilities ?? {}) as { loadSession?: boolean };
    this.supportsLoadSession = Boolean(caps.loadSession);
    this.initialized = true;
  }

  private failAll(error: Error): void {
    this.failure = error;
    this.initialized = false;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(error);
    }
    this.pending.clear();
  }

  private sendRaw(msg: JsonRpcMessage): void {
    if (!this.proc || this.proc.killed || !this.proc.stdin.writable) {
      throw new AdapterError('process_crashed', 'Antigravity ACP stdin is not writable', true);
    }
    this.proc.stdin.write(JSON.stringify(msg) + '\n');
  }

  private rpc(method: string, params: Record<string, unknown>, timeoutMs = 30000): Promise<Record<string, unknown>> {
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolveReq, rejectReq) => {
      const id = ++this.serial;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        const code = method === 'initialize' ? 'initialize_timeout' : method === 'session/prompt' ? 'timeout' : 'session_timeout';
        rejectReq(new AdapterError(code, 'ACP ' + method + ' 超时', true));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolveReq, reject: rejectReq, timer });
      try {
        this.sendRaw({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        rejectReq(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private async handleMessage(msg: JsonRpcMessage): Promise<void> {
    // 1. Agent-initiated request (e.g. session/request_permission)
    if (msg.method && msg.id !== undefined) {
      if (msg.method === 'session/request_permission') {
        await this.handlePermissionRequest(msg.id, msg.params ?? {});
        return;
      }
      this.sendRaw({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32601, message: `Client does not support method ${msg.method}` },
      });
      return;
    }

    // 2. Response to our RPC request
    if (msg.id !== undefined) {
      const key = Number(msg.id);
      const waiter = this.pending.get(key);
      if (!waiter) return;
      clearTimeout(waiter.timer);
      this.pending.delete(key);
      if (msg.error) {
        waiter.reject(classifyAdapterError(new Error(msg.error.message ?? `ACP RPC error ${msg.error.code ?? ''}`), 'protocol_error'));
      } else {
        waiter.resolve(msg.result ?? {});
      }
      return;
    }

    // 3. Notification (e.g. session/update)
    if (msg.method === 'session/update') {
      const params = msg.params ?? {};
      const sid = String(params.sessionId ?? '');
      const state = this.sessions.get(sid);
      if (!state) return;
      const update = (params.update ?? {}) as Record<string, unknown>;
      const updateType = String(update.sessionUpdate ?? '');
      state.eventsCount++;

      if (updateType === 'agent_message_chunk') {
        const content = (update.content ?? {}) as { type?: string; text?: string };
        if (content.type === 'text' && typeof content.text === 'string') {
          state.messageBuffer.push(content.text);
          if (!content.text.trim()) return;
          this.emit(state, {
            timestamp: new Date().toISOString(),
            type: 'message_delta',
            summary: `chunk (${content.text.length} chars)`,
          });
        }
      } else if (updateType === 'tool_call' || updateType === 'tool_call_update') {
        this.emit(state, {
          timestamp: new Date().toISOString(),
          type: 'tool_call',
          summary: 'ACP 工具事件',
          data: { id: update.toolCallId, status: update.status, kind: mapAcpToolKind(update.kind) },
        });
      } else if (updateType === 'config_option_update' && Array.isArray(update.configOptions)) {
        state.configOptions = update.configOptions as AcpConfigOption[];
        this.syncModelsFromConfigOptions(state.configOptions);
      }
    }
  }

  private async handlePermissionRequest(rpcId: number | string, params: Record<string, unknown>): Promise<void> {
    const sid = String(params.sessionId ?? '');
    const state = this.sessions.get(sid);
    const toolCall = (params.toolCall ?? {}) as Record<string, unknown>;
    const rawOptions = Array.isArray(params.options)
      ? (params.options as { optionId?: string; name?: string; kind?: string }[]).map(o => ({
        option_id: String(o.optionId ?? ''),
        label: String(o.name ?? o.optionId ?? ''),
        kind: o.kind,
      }))
      : [];
    const locations = Array.isArray(toolCall.locations)
      ? (toolCall.locations as { path?: string }[]).map(l => String(l.path ?? '')).filter(Boolean)
      : [];

    const req: PermissionRequest = {
      request_id: String(toolCall.toolCallId ?? rpcId),
      action: mapAcpToolKind(toolCall.kind),
      tool_name: typeof toolCall.toolName === 'string' ? toolCall.toolName : undefined,
      target_paths: locations,
      summary: String(toolCall.title ?? 'Agent permission request'),
      raw_options: rawOptions,
    };

    if (state) {
      this.emit(state, {
        timestamp: new Date().toISOString(),
        type: 'permission_request',
        summary: '权限请求',
        data: { action: req.action, id: req.request_id },
      });
    }

    const decision = state?.activeHandlers?.onPermissionRequest
      ? await state.activeHandlers.onPermissionRequest(req)
      : state
        ? evaluatePermissionPolicy(req, {
          cwd: state.options.cwd,
          accessMode: state.options.access_mode,
          allowedWritePaths: state.options.allowed_write_paths ?? [],
          denyWritePaths: state.options.deny_write_paths ?? ['.env', '.switchboard', '.git'],
        })
        : { decision: 'deny' as const, reason: 'Unknown session' };

    if (state) {
      this.emit(state, {
        timestamp: new Date().toISOString(),
        type: 'permission_decision',
        summary: decision.decision + ': ' + req.action,
        data: { action: req.action, decision: decision.decision },
      });
    }

    if (decision.decision === 'allow_once' && decision.option_id) {
      this.sendRaw({
        jsonrpc: '2.0',
        id: rpcId,
        result: { outcome: { outcome: 'selected', optionId: decision.option_id } },
      });
      return;
    }

    const rejectOption = decision.decision === 'deny' && decision.option_id
      ? decision.option_id
      : rawOptions.find(o => /reject|deny/i.test(o.kind ?? o.option_id))?.option_id;
    if (rejectOption) {
      this.sendRaw({
        jsonrpc: '2.0',
        id: rpcId,
        result: { outcome: { outcome: 'selected', optionId: rejectOption } },
      });
    } else {
      this.sendRaw({
        jsonrpc: '2.0',
        id: rpcId,
        result: { outcome: { outcome: 'cancelled' } },
      });
    }
  }

  private emit(state: AcpSessionState, event: AdapterEvent): void {
    state.activeHandlers?.onEvent?.(event);
  }

  private syncModelsFromConfigOptions(configOptions: AcpConfigOption[]): void {
    const modelOpt = configOptions.find(o => o.category === 'model' || o.id === 'model');
    if (!modelOpt?.options) return;
    const thoughtOpt = configOptions.find(o => o.category === 'thought_level' || o.id === 'thought_level');
    const efforts = thoughtOpt?.options?.map(o => o.value);
    this.discoveredModels = modelOpt.options.map(o => ({
      id: o.value,
      name: o.name ?? o.value,
      description: o.description,
      reasoning_efforts: efforts,
      available: true,
    }));
  }

  private readCurrentModel(configOptions: AcpConfigOption[]): string | null {
    const modelOpt = configOptions.find(o => o.category === 'model' || o.id === 'model');
    return typeof modelOpt?.currentValue === 'string' && modelOpt.currentValue.trim()
      ? modelOpt.currentValue.trim()
      : null;
  }

  async checkAvailability(): Promise<AdapterAvailability> {
    const installed = await this.detectInstalled();
    if (!installed.installed) {
      return { available: false, authenticated: false, reason: installed.reason };
    }
    try {
      await this.ensureProcess();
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
    await this.ensureProcess();
    if (this.discoveredModels.length > 0) return this.discoveredModels;
    // Open a lightweight probe session to read advertised ACP configOptions
    const res = await this.rpc('session/new', { cwd: process.cwd(), mcpServers: [] }, 15000);
    const configOptions = (Array.isArray(res.configOptions) ? res.configOptions : []) as AcpConfigOption[];
    this.syncModelsFromConfigOptions(configOptions);
    return this.discoveredModels;
  }

  async createSession(options: CreateSessionOptions): Promise<AdapterSessionHandle> {
    await this.ensureProcess(options.env_strip_keys, options);
    options.onPhase?.('session');
    const res = await this.rpc('session/new', {
      cwd: options.cwd,
      mcpServers: [], // Subagents never inherit Switchboard orchestration MCP servers
    }, options.timing?.session_ms ?? 60000);
    const sessionId = String(res.sessionId ?? '');
    if (!sessionId) throw new AdapterError('protocol_error', 'ACP session/new did not return a sessionId');
    const configOptions = (Array.isArray(res.configOptions) ? res.configOptions : []) as AcpConfigOption[];
    this.syncModelsFromConfigOptions(configOptions);
    const currentModel = this.readCurrentModel(configOptions);

    const handle: AdapterSessionHandle = {
      session_id: sessionId,
      provider_id: this.providerId,
      kind: this.kind,
      role: options.role,
      access_mode: options.access_mode,
      cwd: options.cwd,
      requested_model: options.requested_model,
      actual_model: currentModel,
      model_verified: currentModel === options.requested_model,
      resumable: this.supportsLoadSession,
      created_at: new Date().toISOString(),
    };
    this.sessions.set(sessionId, {
      handle,
      options,
      configOptions,
      messageBuffer: [],
      eventsCount: 0,
    });

    return this.selectModel(handle, options.requested_model, options.reasoning_effort);
  }

  async selectModel(session: AdapterSessionHandle, modelId: string, reasoningEffort?: string): Promise<AdapterSessionHandle> {
    const state = this.sessions.get(session.session_id);
    if (!state) throw new AdapterError('protocol_error', `ACP session ${session.session_id} not found`);

    const modelConfigId = state.configOptions.find(o => o.category === 'model' || o.id === 'model')?.id ?? 'model';
    const res = await this.rpc('session/set_config_option', {
      sessionId: session.session_id,
      configId: modelConfigId,
      value: modelId,
    }, state.options.timing?.session_ms ?? 60000);

    const updatedOptions = (Array.isArray(res.configOptions) ? res.configOptions : state.configOptions) as AcpConfigOption[];
    state.configOptions = updatedOptions;
    this.syncModelsFromConfigOptions(updatedOptions);

    const actualModel = this.readCurrentModel(updatedOptions);
    if (!actualModel || actualModel !== modelId) {
      throw new AdapterError(
        'model_mismatch',
        `Requested Antigravity model "${modelId}" but ACP session reported "${actualModel ?? 'unknown'}"`,
        false,
        { requested_model: modelId, actual_model: actualModel },
      );
    }

    if (reasoningEffort) {
      const thoughtOpt = state.configOptions.find(o => o.category === 'thought_level' || o.id === 'thought_level');
      if (thoughtOpt) {
        await this.rpc('session/set_config_option', {
          sessionId: session.session_id,
          configId: thoughtOpt.id,
          value: reasoningEffort,
        }, state.options.timing?.session_ms ?? 60000).catch(err => {
          if (!(err instanceof AdapterError) || err.code !== 'protocol_error') throw err;
        });
      }
    }

    state.handle = {
      ...state.handle,
      requested_model: modelId,
      actual_model: actualModel,
      model_verified: true,
    };
    return state.handle;
  }

  async runTask(session: AdapterSessionHandle, input: RunTaskInput, handlers?: RunTaskHandlers): Promise<RunTaskResult> {
    const state = this.sessions.get(session.session_id);
    if (!state) throw new AdapterError('protocol_error', `ACP session ${session.session_id} not found`);

    state.activeHandlers = handlers;
    state.messageBuffer = [];
    state.eventsCount = 0;
    const started = Date.now();

    const fullPrompt = state.options.instructions
      ? `${state.options.instructions}\n\n${input.prompt}`
      : input.prompt;

    try {
      const res = await this.rpc('session/prompt', {
        sessionId: session.session_id,
        prompt: [{ type: 'text', text: fullPrompt }],
      }, input.timeout_ms);

      const stopReason = typeof res.stopReason === 'string' ? res.stopReason : 'end_turn';
      const usageRaw = res.usage as { inputTokens?: number; outputTokens?: number; totalTokens?: number } | undefined;
      const usage: AdapterUsage | null = usageRaw
        ? {
          input_tokens: typeof usageRaw.inputTokens === 'number' ? usageRaw.inputTokens : undefined,
          output_tokens: typeof usageRaw.outputTokens === 'number' ? usageRaw.outputTokens : undefined,
          total_tokens: typeof usageRaw.totalTokens === 'number' ? usageRaw.totalTokens : undefined,
          cost_usd: null, // Subscription usage does not fabricate dollar cost
          billing_mode: 'subscription',
        }
        : null;

      return {
        status: stopReason === 'cancelled' ? 'interrupted' : 'completed',
        final_text: state.messageBuffer.join(''),
        actual_model: state.handle.actual_model,
        model_verified: state.handle.model_verified,
        usage,
        duration_ms: Date.now() - started,
        stop_reason: stopReason,
        events_count: state.eventsCount,
      };
    } catch (err) {
      throw classifyAdapterError(err);
    } finally {
      state.activeHandlers = undefined;
    }
  }

  async interrupt(session: AdapterSessionHandle): Promise<void> {
    if (!this.proc || !this.initialized) return;
    const state = this.sessions.get(session.session_id);
    try {
      this.sendRaw({
        jsonrpc: '2.0',
        method: 'session/cancel',
        params: { sessionId: session.session_id },
      });
    } catch {
      // Fall through to process-tree verification
    }
    // Wait up to 1.5s for graceful ACP cancel; if the turn/tool is still stuck, terminate the entire process group
    const deadline = Date.now() + 1500;
    while (state?.activeHandlers && this.proc && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 25));
    }
    if (state?.activeHandlers && this.proc) {
      await this.dispose();
    }
  }

  async resumeSession(session: AdapterSessionHandle, options: Partial<CreateSessionOptions>): Promise<AdapterSessionHandle> {
    await this.ensureProcess(options.env_strip_keys, options);
    options.onPhase?.('session');
    if (!this.supportsLoadSession) {
      throw new AdapterError('unsupported_operation', 'Antigravity ACP server does not advertise loadSession capability', false);
    }
    const res = await this.rpc('session/load', {
      sessionId: session.session_id,
      cwd: options.cwd ?? session.cwd,
      mcpServers: [],
    }, options.timing?.session_ms ?? 60000);
    const configOptions = (Array.isArray(res.configOptions) ? res.configOptions : []) as AcpConfigOption[];
    const actualModel = this.readCurrentModel(configOptions);
    const mergedOptions: CreateSessionOptions = {
      role: options.role ?? session.role,
      cwd: options.cwd ?? session.cwd,
      access_mode: options.access_mode ?? session.access_mode,
      requested_model: options.requested_model ?? session.requested_model,
      reasoning_effort: options.reasoning_effort,
      instructions: options.instructions,
      allowed_write_paths: options.allowed_write_paths,
      deny_write_paths: options.deny_write_paths,
    };
    const handle: AdapterSessionHandle = {
      ...session,
      cwd: mergedOptions.cwd,
      access_mode: mergedOptions.access_mode,
      actual_model: actualModel,
      model_verified: actualModel === mergedOptions.requested_model,
    };
    this.sessions.set(session.session_id, {
      handle,
      options: mergedOptions,
      configOptions,
      messageBuffer: [],
      eventsCount: 0,
    });
    if (!handle.model_verified) {
      return this.selectModel(handle, mergedOptions.requested_model, mergedOptions.reasoning_effort);
    }
    return handle;
  }

  async closeSession(session: AdapterSessionHandle): Promise<void> {
    this.sessions.delete(session.session_id);
  }

  async dispose(): Promise<void> {
    const child = this.proc;
    this.proc = null;
    this.initialized = false;
    this.sessions.clear();
    if (!child) return;
    this.failAll(new AdapterError('interrupted', 'ACP 进程关闭'));
    try { child.stdin.end(); } catch { /* ignore */ }
    const { confirmedStopped } = await terminateProcessTree(child, { graceMs: 600, hardKillMs: 1500 });
    if (!confirmedStopped) {
      throw new AdapterError('unknown', 'STOP_UNCONFIRMED: Antigravity ACP process tree could not be confirmed stopped', false);
    }
  }
}
