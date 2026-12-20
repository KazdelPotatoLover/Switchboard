import { randomUUID } from 'node:crypto';
import { redact } from '../domain/contracts.js';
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

export type CompanyGPTAPIConfig = {
  providerId?: string;
  enabled: boolean;
  endpointUrl?: string;
  apiKeyEnv?: string;
  allowedProjectIds: string[];
  allowedModels: string[];
  allowedDataCategories: string[];
  maxRequestsPerRun?: number;
  maxTokensPerRequest?: number;
  fetchImpl?: typeof fetch;
};

/**
 * Optional, default-DISABLED adapter for company-authorized GPT API gateways.
 * Strictly read-only: zero filesystem, shell, git, or personal credential access.
 * Refuses personal/unlisted projects and never acts as an automatic fallback.
 */
export class CompanyGPTAPIAdapter implements AgentAdapter {
  public readonly providerId: string;
  public readonly kind = 'company_gpt_api' as const;
  private sessions = new Map<string, { handle: AdapterSessionHandle; options: CreateSessionOptions; requests: number; abort?: AbortController }>();

  constructor(private readonly config: CompanyGPTAPIConfig) {
    this.providerId = config.providerId ?? 'company_gpt';
  }

  async detectInstalled(): Promise<AdapterInstallStatus> {
    if (!this.config.enabled) {
      return { installed: false, reason: 'Company GPT API adapter is disabled by default' };
    }
    return {
      installed: Boolean(this.config.endpointUrl),
      reason: this.config.endpointUrl ? undefined : 'No company gateway endpoint_url configured',
    };
  }

  getCapabilities(): AdapterCapabilities {
    return {
      provider_id: this.providerId,
      kind: this.kind,
      protocol: 'OpenAI-compatible HTTPS Chat Completions (authorized company gateway, read-only)',
      supports_model_discovery: false,
      supports_model_selection: true,
      supports_reasoning_effort: false,
      supports_read_only_enforcement: true,
      supports_permission_callbacks: false,
      supports_interrupt: true,
      supports_session_resume: false,
      supports_usage_reporting: true,
      supports_workspace_write: false,
      limitations: [
        'Disabled by default; must be explicitly enabled with project and model allowlists.',
        'Strictly read-only review/audit only; has zero filesystem, terminal, or personal account access.',
        'Never used as an automatic fallback when personal subscription quota is exhausted.',
      ],
    };
  }

  async checkAvailability(): Promise<AdapterAvailability> {
    if (!this.config.enabled) {
      return { available: false, authenticated: false, reason: 'Company GPT API is disabled in configuration' };
    }
    const key = this.config.apiKeyEnv ? process.env[this.config.apiKeyEnv]?.trim() : '';
    if (!key) {
      return { available: false, authenticated: false, reason: `Missing API key in env ${this.config.apiKeyEnv ?? '(unset)'}` };
    }
    if (!this.config.endpointUrl) {
      return { available: false, authenticated: true, reason: 'Missing endpoint_url' };
    }
    return {
      available: true,
      authenticated: true,
      models: await this.listModels(),
    };
  }

  async listModels(): Promise<DiscoveredModel[]> {
    if (!this.config.enabled) return [];
    return this.config.allowedModels.map(id => ({ id, name: id, available: true }));
  }

  private assertAuthorized(options: { project_id?: string; access_mode: string; requested_model: string }): string {
    if (!this.config.enabled) {
      throw new AdapterError('policy_blocked', 'Company GPT API adapter is disabled; refusing outbound request', false);
    }
    if (options.access_mode !== 'read_only') {
      throw new AdapterError('policy_blocked', 'Company GPT API adapter is strictly read_only and cannot execute write roles', false);
    }
    if (!options.project_id || !this.config.allowedProjectIds.includes(options.project_id)) {
      throw new AdapterError('policy_blocked', `Project "${options.project_id ?? 'unknown'}" is not in company_gpt_api allowed_project_ids; personal project data will not be sent`, false);
    }
    if (!this.config.allowedModels.includes(options.requested_model)) {
      throw new AdapterError('model_unavailable', `Model "${options.requested_model}" is not in company_gpt_api allowed_models`, false);
    }
    if (!this.config.endpointUrl) {
      throw new AdapterError('policy_blocked', 'Company GPT API endpoint_url is not configured', false);
    }
    const apiKey = this.config.apiKeyEnv ? process.env[this.config.apiKeyEnv]?.trim() : '';
    if (!apiKey) {
      throw new AdapterError('not_authenticated', `Company GPT API key env "${this.config.apiKeyEnv ?? ''}" is empty`, false);
    }
    return apiKey;
  }

  async createSession(options: CreateSessionOptions): Promise<AdapterSessionHandle> {
    this.assertAuthorized(options);
    const id = `company-api-${randomUUID()}`;
    const handle: AdapterSessionHandle = {
      session_id: id,
      provider_id: this.providerId,
      kind: this.kind,
      role: options.role,
      access_mode: 'read_only',
      cwd: options.cwd,
      requested_model: options.requested_model,
      actual_model: options.requested_model,
      model_verified: true,
      resumable: false,
      created_at: new Date().toISOString(),
    };
    this.sessions.set(id, { handle, options, requests: 0 });
    return handle;
  }

  async selectModel(session: AdapterSessionHandle, modelId: string): Promise<AdapterSessionHandle> {
    const state = this.sessions.get(session.session_id);
    if (!state) throw new AdapterError('protocol_error', `Session ${session.session_id} not found`);
    this.assertAuthorized({ ...state.options, requested_model: modelId });
    state.options = { ...state.options, requested_model: modelId };
    state.handle = { ...state.handle, requested_model: modelId, actual_model: modelId, model_verified: true };
    return state.handle;
  }

  async runTask(session: AdapterSessionHandle, input: RunTaskInput, handlers?: RunTaskHandlers): Promise<RunTaskResult> {
    const state = this.sessions.get(session.session_id);
    if (!state) throw new AdapterError('protocol_error', `Session ${session.session_id} not found`);
    const apiKey = this.assertAuthorized(state.options);
    const maxReqs = this.config.maxRequestsPerRun ?? 4;
    if (state.requests >= maxReqs) {
      throw new AdapterError('quota_exhausted', `Company GPT API per-run request limit (${maxReqs}) reached`, false);
    }
    state.requests++;

    const abort = new AbortController();
    state.abort = abort;
    const timer = setTimeout(() => abort.abort(new Error('timeout')), input.timeout_ms);
    const started = Date.now();
    const fetchFn = this.config.fetchImpl ?? fetch;

    try {
      // Redact prompt strictly before sending to external company gateway
      const sanitizedSystem = redact(state.options.instructions ?? 'You are a read-only code/plan reviewer. Return strictly valid JSON.');
      const sanitizedPrompt = redact(input.prompt);

      const response = await fetchFn(this.config.endpointUrl!, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model: state.handle.requested_model,
          messages: [
            { role: 'system', content: sanitizedSystem },
            { role: 'user', content: sanitizedPrompt },
          ],
          max_tokens: this.config.maxTokensPerRequest ?? 4096,
        }),
        signal: abort.signal,
      });

      if (response.status === 401 || response.status === 403) {
        throw new AdapterError('not_authenticated', `Company GPT API rejected authentication (HTTP ${response.status})`, false);
      }
      if (response.status === 429) {
        throw new AdapterError('rate_limited', 'Company GPT API rate limited (HTTP 429)', true);
      }
      if (!response.ok) {
        throw new AdapterError('protocol_error', `Company GPT API returned HTTP ${response.status}`, response.status >= 500);
      }

      const body = await response.json() as {
        model?: string;
        choices?: { message?: { content?: string }; finish_reason?: string }[];
        usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number; cost_usd?: number };
      };
      const reportedModel = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : null;
      const text = body.choices?.[0]?.message?.content?.trim() ?? '';
      if (!text) {
        throw new AdapterError('invalid_output', 'Company GPT API returned an empty message', false);
      }
      const usage: AdapterUsage | null = body.usage
        ? {
          input_tokens: body.usage.prompt_tokens,
          output_tokens: body.usage.completion_tokens,
          total_tokens: body.usage.total_tokens,
          cost_usd: typeof body.usage.cost_usd === 'number' ? body.usage.cost_usd : null,
          billing_mode: 'api',
        }
        : null;

      handlers?.onEvent?.({
        timestamp: new Date().toISOString(),
        type: 'completed',
        summary: `company-api completed (${usage?.total_tokens ?? 'unknown'} tokens)`,
      });

      return {
        status: 'completed',
        final_text: text,
        actual_model: reportedModel ?? state.handle.requested_model,
        model_verified: reportedModel !== null,
        usage,
        duration_ms: Date.now() - started,
        stop_reason: body.choices?.[0]?.finish_reason ?? 'stop',
        events_count: 1,
      };
    } catch (err) {
      if (err instanceof AdapterError) throw err;
      if (abort.signal.aborted) {
        const reason = String(abort.signal.reason ?? '');
        if (reason.includes('timeout')) throw new AdapterError('timeout', `Company GPT API timed out after ${input.timeout_ms}ms`, true);
        return {
          status: 'interrupted',
          final_text: '',
          actual_model: state.handle.actual_model,
          model_verified: false,
          usage: null,
          duration_ms: Date.now() - started,
          stop_reason: 'interrupted',
          events_count: 0,
        };
      }
      throw new AdapterError('network_error', err instanceof Error ? err.message : String(err), true);
    } finally {
      clearTimeout(timer);
      state.abort = undefined;
    }
  }

  async interrupt(session: AdapterSessionHandle): Promise<void> {
    this.sessions.get(session.session_id)?.abort?.abort(new Error('interrupted'));
  }

  async resumeSession(): Promise<AdapterSessionHandle> {
    throw new AdapterError('unsupported_operation', 'Company GPT API is stateless and does not support session resume', false);
  }

  async closeSession(session: AdapterSessionHandle): Promise<void> {
    this.sessions.delete(session.session_id);
  }

  async dispose(): Promise<void> {
    for (const s of this.sessions.values()) s.abort?.abort(new Error('disposed'));
    this.sessions.clear();
  }
}
