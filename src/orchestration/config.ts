import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';
import { ACCESS_MODES, PROVIDER_KINDS, WORKFLOW_TEMPLATES, type WorkflowTemplateName } from './types.js';

const SHELL_METACHARS = /[;&|`$<>()\n\r]/;
const FORBIDDEN_EXECUTABLES = new Set(['sh', 'bash', 'zsh', 'dash', 'cmd', 'cmd.exe', 'powershell', 'pwsh', 'eval']);
const SENSITIVE_PATH_FRAGMENTS = ['.env', '.git', '.switchboard', '.pem', '.key', 'id_rsa', 'id_ed25519'];

const safeRelativeScopeSchema = z.string().min(1).max(300).refine(p => {
  const norm = p.replace(/\\/g, '/').trim();
  if (!norm || norm.startsWith('/') || norm.includes('..') || /^[a-zA-Z]:/.test(norm)) return false;
  const lower = norm.toLowerCase();
  return !SENSITIVE_PATH_FRAGMENTS.some(frag => lower === frag || lower.startsWith(`${frag}/`) || lower.endsWith(`/${frag}`) || lower.includes(`/${frag}/`));
}, 'Write scope must be a safe repository-relative path without "..", absolute prefixes, or sensitive files');

export const startWritePathsSchema = z.array(safeRelativeScopeSchema).min(1).max(100);

const baseProviderSchema = z.object({
  isolated_stdio_module: z.string().startsWith('/').endsWith('.mjs').max(400).optional(),
  kind: z.enum(PROVIDER_KINDS),
  enabled: z.boolean().default(true),
  binary: z.string().min(1).max(300).optional(),
  args: z.array(z.string().max(200)).max(20).default([]),
  billing_mode: z.enum(['subscription', 'api', 'unknown']).default('subscription'),
  // Optional fields strictly for company_gpt_api
  endpoint_url: z.url().optional(),
  api_key_env: z.string().regex(/^[A-Z][A-Z0-9_]{2,80}$/).optional(),
  read_only: z.boolean().optional(),
  allowed_project_ids: z.array(z.uuid()).default([]),
  allowed_models: z.array(z.string().min(1).max(120)).default([]),
  allowed_data_categories: z.array(z.enum(['diff_summary', 'test_summary', 'plan_summary', 'sanitized_code_excerpt'])).default([]),
  max_requests_per_run: z.number().int().min(1).max(20).optional(),
  max_tokens_per_request: z.number().int().min(256).max(128000).optional(),
}).strict();

const modelProfileSchema = z.object({
  provider: z.string().min(1).max(64),
  model_id: z.string().min(1).max(120),
  display_name: z.string().min(1).max(120),
  reasoning_effort: z.enum(['low', 'medium', 'high', 'xhigh']).optional(),
  supports_write: z.boolean().default(true),
  supports_read_only: z.boolean().default(true),
}).strict();

const roleConfigSchema = z.object({
  model_profile: z.string().min(1).max(64),
  access_mode: z.enum(ACCESS_MODES),
  description: z.string().max(300).default(''),
  allow_fallback: z.literal(false).default(false),
}).strict();

export const testCommandSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
  label: z.string().min(1).max(120),
  command: z.string().min(1).max(120).refine(cmd => {
    const base = cmd.split('/').pop()?.toLowerCase() ?? cmd.toLowerCase();
    return !FORBIDDEN_EXECUTABLES.has(base) && !SHELL_METACHARS.test(cmd) && !cmd.includes(' ');
  }, 'Test command must be a direct executable name (not a shell wrapper or shell expression)'),
  args: z.array(z.string().max(200).refine(a => !SHELL_METACHARS.test(a), 'Shell metacharacters are not allowed in test args')).max(30).default([]),
  timeout_seconds: z.number().int().min(5).max(900).default(180),
  env_allowlist: z.array(z.string().regex(/^[A-Z][A-Z0-9_]{0,64}$/)).max(20).default([]),
  covers_criteria: z.array(z.number().int().min(0)).max(30).optional(),
  covers_all_criteria: z.boolean().optional(),
}).strict();
export type TestCommandSpec = z.infer<typeof testCommandSchema>;

export const workflowBudgetSchema = z.object({
  max_minutes: z.number().int().min(1).max(240).default(30),
  max_model_tasks: z.number().int().min(1).max(30).default(8),
  max_plan_revisions: z.number().int().min(0).max(5).default(1),
  max_repairs: z.number().int().min(0).max(5).default(2),
  max_format_repairs_per_step: z.number().int().min(0).max(2).default(1),
  step_timeout_seconds: z.number().int().min(15).max(1200).default(300),
}).strict();
export type WorkflowBudget = z.infer<typeof workflowBudgetSchema>;

const templateDefinitionSchema = z.object({
  name: z.enum(WORKFLOW_TEMPLATES),
  description: z.string().min(1).max(300),
  steps: z.array(z.enum(['planning', 'plan_review', 'implementing', 'testing', 'code_review', 'parallel_implementing'])).min(1),
  default_implementer_role: z.string().min(1).max(64).default('implementer_backend'),
}).strict().refine(
  tpl => new Set(tpl.steps).size === tpl.steps.length,
  'Workflow template steps must not contain duplicate entries',
);

export const resilienceSchema = z.object({
  startup_ms: z.number().int().min(100).max(120000).default(10000),
  initialize_ms: z.number().int().min(100).max(300000).default(30000),
  session_ms: z.number().int().min(100).max(300000).default(60000),
  first_response_ms: z.number().int().min(100).max(1200000).default(120000),
  idle_ms: z.number().int().min(100).max(1200000).default(90000),
  max_retries: z.number().int().min(0).max(3).default(2),
  backoff_ms: z.number().int().min(50).max(30000).default(2000),
}).strict();
export type Resilience = z.infer<typeof resilienceSchema>;

export const restrictedTransportSchema = z.enum(['offline_module', 'online_proposal']);
export type RestrictedTransport = z.infer<typeof restrictedTransportSchema>;

export const orchestrationConfigSchema = z.object({
  restricted_transport: restrictedTransportSchema.optional(),
  evidence_limits: z.object({max_rounds:z.number().int().min(0).max(2),max_seconds:z.number().int().min(0).max(30)}).strict().optional(),
  version: z.literal(1),
  resilience: resilienceSchema.prefault({}),
  enabled: z.boolean().default(false),
  default_template: z.enum(WORKFLOW_TEMPLATES).default('standard'),
  providers: z.record(z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/), baseProviderSchema),
  models: z.record(z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/), modelProfileSchema),
  roles: z.record(z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/), roleConfigSchema),
  budgets: workflowBudgetSchema.default(() => ({
    max_minutes: 30,
    max_model_tasks: 8,
    max_plan_revisions: 1,
    max_repairs: 2,
    max_format_repairs_per_step: 1,
    step_timeout_seconds: 300,
  })),
  workspace: z.object({
    allowed_write_paths: z.array(safeRelativeScopeSchema).default(['src', 'public', 'tests', 'scripts', 'docs']),
    deny_write_paths: z.array(z.string().min(1).max(300)).default(['.env', '.switchboard', '.git']),
    allow_checkpoint_commits: z.boolean().default(true),
    branch_prefix: z.string().regex(/^[a-z0-9/_-]{2,40}$/).default('codex/run-'),
    worktrees_dir: z.string().min(1).max(200).default('.switchboard/worktrees'),
  }).strict().default(() => ({
    allowed_write_paths: ['src', 'public', 'tests', 'scripts', 'docs'],
    deny_write_paths: ['.env', '.switchboard', '.git'],
    allow_checkpoint_commits: true,
    branch_prefix: 'codex/run-',
    worktrees_dir: '.switchboard/worktrees',
  })),
  test_commands: z.array(testCommandSchema).default([]),
  default_test_command_ids: z.array(z.string().min(1).max(64)).default([]),
  templates: z.record(z.enum(WORKFLOW_TEMPLATES), templateDefinitionSchema).optional(),
}).strict().superRefine((cfg, ctx) => {
  // 1. Validate provider-specific policies (especially company_gpt_api)
  for (const [providerId, provider] of Object.entries(cfg.providers)) {
    if (provider.kind === 'company_gpt_api') {
      if (provider.read_only !== true) {
        ctx.addIssue({
          code: 'custom',
          path: ['providers', providerId, 'read_only'],
          message: 'Company GPT API provider must remain strictly read_only: true',
        });
      }
      if (provider.enabled) {
        if (!provider.endpoint_url || !provider.api_key_env) {
          ctx.addIssue({
            code: 'custom',
            path: ['providers', providerId],
            message: 'Enabled company_gpt_api requires explicit endpoint_url and api_key_env',
          });
        }
        if (provider.allowed_project_ids.length === 0) {
          ctx.addIssue({
            code: 'custom',
            path: ['providers', providerId, 'allowed_project_ids'],
            message: 'Enabled company_gpt_api requires an explicit non-empty allowed_project_ids allowlist',
          });
        }
        if (provider.allowed_models.length === 0) {
          ctx.addIssue({
            code: 'custom',
            path: ['providers', providerId, 'allowed_models'],
            message: 'Enabled company_gpt_api requires an explicit allowed_models allowlist',
          });
        }
      }
    }
  }

  // 2. Validate model profiles reference known providers and obey provider read-only constraints
  for (const [profileId, model] of Object.entries(cfg.models)) {
    const provider = cfg.providers[model.provider];
    if (!provider) {
      ctx.addIssue({
        code: 'custom',
        path: ['models', profileId, 'provider'],
        message: `Unknown provider "${model.provider}"`,
      });
      continue;
    }
    if (provider.kind === 'company_gpt_api') {
      if (model.supports_write) {
        ctx.addIssue({
          code: 'custom',
          path: ['models', profileId, 'supports_write'],
          message: 'Models backed by company_gpt_api cannot enable supports_write',
        });
      }
      if (provider.enabled && !provider.allowed_models.includes(model.model_id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['models', profileId, 'model_id'],
          message: `Model "${model.model_id}" is not listed in provider "${model.provider}" allowed_models`,
        });
      }
    }
  }

  // 3. Validate roles reference known model profiles and compatible access modes
  for (const [roleId, role] of Object.entries(cfg.roles)) {
    if (['planner', 'plan_reviewer', 'auditor'].includes(roleId) && role.access_mode !== 'read_only') {
      ctx.addIssue({ code: 'custom', path: ['roles', roleId, 'access_mode'], message: '规划、方案审查与审计必须只读' });
    }
    const model = cfg.models[role.model_profile];
    if (!model) {
      ctx.addIssue({
        code: 'custom',
        path: ['roles', roleId, 'model_profile'],
        message: `Unknown model_profile "${role.model_profile}"`,
      });
      continue;
    }
    if (role.access_mode === 'workspace_write' && !model.supports_write) {
      ctx.addIssue({
        code: 'custom',
        path: ['roles', roleId, 'access_mode'],
        message: `Role "${roleId}" requests workspace_write but model profile "${role.model_profile}" does not allow writes`,
      });
    }
    if (role.access_mode === 'read_only' && !model.supports_read_only) {
      ctx.addIssue({
        code: 'custom',
        path: ['roles', roleId, 'access_mode'],
        message: `Role "${roleId}" requests read_only but model profile "${role.model_profile}" does not support read_only`,
      });
    }
  }

  // 4. Validate unique test command IDs & valid default_test_command_ids
  const cmdIds = new Set<string>();
  for (let i = 0; i < cfg.test_commands.length; i++) {
    const c = cfg.test_commands[i]!;
    if (cmdIds.has(c.id)) {
      ctx.addIssue({
        code: 'custom',
        path: ['test_commands', i, 'id'],
        message: `Duplicate test command id "${c.id}"`,
      });
    }
    cmdIds.add(c.id);
  }
  for (const defId of cfg.default_test_command_ids) {
    if (!cmdIds.has(defId)) {
      ctx.addIssue({
        code: 'custom',
        path: ['default_test_command_ids'],
        message: `Default test command "${defId}" is not defined in test_commands`,
      });
    }
  }
});

export type OrchestrationConfig = z.infer<typeof orchestrationConfigSchema>;

export const DEFAULT_TEMPLATES: Record<WorkflowTemplateName, {
  name: WorkflowTemplateName;
  description: string;
  steps: ('planning' | 'plan_review' | 'implementing' | 'testing' | 'code_review' | 'parallel_implementing')[];
  default_implementer_role: string;
}> = {
  standard: {
    name: 'standard',
    description: '标准串行协同：规划 → 方案审查 → 实现 → 本地测试 → 独立只读审计 → 返修与交付',
    steps: ['planning', 'plan_review', 'implementing', 'testing', 'code_review'],
    default_implementer_role: 'implementer_backend',
  },
  quick_fix: {
    name: 'quick_fix',
    description: '快速修复：跳过方案审查，直接规划 → 实现 → 本地测试 → 只读审计',
    steps: ['planning', 'implementing', 'testing', 'code_review'],
    default_implementer_role: 'implementer_backend',
  },
  audit_only: {
    name: 'audit_only',
    description: '仅只读审计：对当前候选版本运行预设测试与独立只读代码审计，不修改代码',
    steps: ['testing', 'code_review'],
    default_implementer_role: 'implementer_backend',
  },
  parallel_split: {
    name: 'parallel_split',
    description: '多模型并行协同：整体规划拆分 → 多工作树并行实现 → 集成测试 → 统一只读审计',
    steps: ['planning', 'plan_review', 'parallel_implementing', 'testing', 'code_review'],
    default_implementer_role: 'implementer_backend',
  },
};

export function createDefaultOrchestrationConfig(): OrchestrationConfig {
  return orchestrationConfigSchema.parse({
    version: 1,
    enabled: false,
    default_template: 'standard',
    providers: {
      antigravity: {
        kind: 'antigravity_acp',
        enabled: true,
        binary: 'agy',
        args: ['acp'],
        billing_mode: 'subscription',
      },
      codex: {
        kind: 'codex_app_server',
        enabled: true,
        binary: 'codex',
        args: ['app-server', '--listen', 'stdio://'],
        billing_mode: 'subscription',
      },
      company_gpt: {
        kind: 'company_gpt_api',
        enabled: false,
        billing_mode: 'api',
        read_only: true,
        allowed_project_ids: [],
        allowed_models: [],
        allowed_data_categories: ['diff_summary', 'test_summary', 'plan_summary'],
        max_requests_per_run: 4,
        max_tokens_per_request: 16384,
      },
    },
    models: {
      neon: {
        provider: 'antigravity',
        model_id: 'Gemini Neon',
        display_name: 'Gemini Neon',
        reasoning_effort: 'high',
        supports_write: false,
        supports_read_only: true,
      },
      hydrogen: {
        provider: 'antigravity',
        model_id: 'Gemini Hydrogen',
        display_name: 'Gemini Hydrogen',
        reasoning_effort: 'high',
        supports_write: true,
        supports_read_only: true,
      },
      helium: {
        provider: 'antigravity',
        model_id: 'Gemini Helium',
        display_name: 'Gemini Helium',
        reasoning_effort: 'medium',
        supports_write: true,
        supports_read_only: true,
      },
      gpt: {
        provider: 'codex',
        model_id: 'gpt-5',
        display_name: 'GPT (Codex)',
        reasoning_effort: 'high',
        supports_write: false,
        supports_read_only: true,
      },
      company_gpt_reviewer: {
        provider: 'company_gpt',
        model_id: 'gpt-5-company-review',
        display_name: 'Company GPT (Disabled by default)',
        supports_write: false,
        supports_read_only: true,
      },
    },
    roles: {
      planner: {
        model_profile: 'neon',
        access_mode: 'read_only',
        description: '需求分析、架构设计与任务规划',
        allow_fallback: false,
      },
      plan_reviewer: {
        model_profile: 'gpt',
        access_mode: 'read_only',
        description: '实施方案审查与边界核查',
        allow_fallback: false,
      },
      implementer_backend: {
        model_profile: 'hydrogen',
        access_mode: 'workspace_write',
        description: '后端实现与问题修复',
        allow_fallback: false,
      },
      implementer_frontend: {
        model_profile: 'helium',
        access_mode: 'workspace_write',
        description: '前端实现与常规任务',
        allow_fallback: false,
      },
      auditor: {
        model_profile: 'gpt',
        access_mode: 'read_only',
        description: '独立只读代码审计与交叉验证',
        allow_fallback: false,
      },
    },
    budgets: {
      max_minutes: 30,
      max_model_tasks: 8,
      max_plan_revisions: 1,
      max_repairs: 2,
      max_format_repairs_per_step: 1,
      step_timeout_seconds: 300,
    },
    workspace: {
      allowed_write_paths: ['src', 'public', 'tests', 'scripts', 'docs'],
      deny_write_paths: ['.env', '.switchboard', '.git'],
      allow_checkpoint_commits: true,
      branch_prefix: 'codex/run-',
      worktrees_dir: '.switchboard/worktrees',
    },
    test_commands: [
      { id: 'typecheck', label: 'TypeScript Typecheck', command: 'npm', args: ['run', 'typecheck'], timeout_seconds: 120, env_allowlist: [] },
      { id: 'unit', label: 'Unit Tests', command: 'npm', args: ['test'], timeout_seconds: 180, env_allowlist: [] },
    ],
    default_test_command_ids: ['typecheck', 'unit'],
  });
}

export const ORCHESTRATION_CONFIG_RELATIVE_PATH = '.switchboard/orchestration.json';

export function resolveOrchestrationConfigPath(cwd: string, explicitPath?: string): string {
  return explicitPath ? resolve(cwd, explicitPath) : resolve(cwd, ORCHESTRATION_CONFIG_RELATIVE_PATH);
}

export function loadOrchestrationConfig(cwd: string, explicitPath?: string): OrchestrationConfig {
  const path = resolveOrchestrationConfigPath(cwd, explicitPath);
  if (!existsSync(path)) {
    return createDefaultOrchestrationConfig();
  }
  const raw = JSON.parse(readFileSync(path, 'utf8')) as unknown;
  const config = orchestrationConfigSchema.parse(raw);
  // Only the operator can select a transport outside the repository. Never silently
  // downgrade a repository asking for a stronger boundary to the legacy path.
  const local = restrictedTransportSchema.optional().parse(process.env.SWITCHBOARD_RESTRICTED_TRANSPORT);
  if (local && config.restricted_transport && local !== config.restricted_transport) {
    throw new Error('restricted_transport conflicts with local policy');
  }
  if (local) config.restricted_transport = local;
  return config;
}

export type WorkspaceWriteScopePolicy = {
  allowed_write_paths: string[];
  deny_write_paths: string[];
};

/**
 * Dynamically reloads ONLY workspace write allowlist/denylist from the orchestration config file (R21).
 * NEVER silently swaps providers, models, test commands, or budgets mid-run.
 * Fails closed whenever the config file is missing, unreadable, or has syntax/schema errors.
 */
export function loadLatestWorkspaceScopePolicy(
  cwd: string,
  explicitPath?: string,
  expectedTransport?: RestrictedTransport,
): { ok: true; policy: WorkspaceWriteScopePolicy; path: string } | { ok: false; reason: string; path: string } {
  const path = resolveOrchestrationConfigPath(cwd, explicitPath);
  if (!existsSync(path)) {
    return { ok: false, path, reason: `Workspace orchestration config file is missing (${explicitPath ?? ORCHESTRATION_CONFIG_RELATIVE_PATH}); refusing to reuse cached write permissions.` };
  }
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    const parsed = orchestrationConfigSchema.parse(raw);
    if (expectedTransport && (parsed.restricted_transport ?? 'offline_module') !== expectedTransport) {
      return {ok:false,path,reason:'restricted_transport changed; revalidate the original boundary before continuing'};
    }
    return {
      ok: true,
      path,
      policy: {
        allowed_write_paths: [...parsed.workspace.allowed_write_paths],
        deny_write_paths: [...parsed.workspace.deny_write_paths],
      },
    };
  } catch (err) {
    return {
      ok: false,
      path,
      reason: `Workspace orchestration config could not be read or parsed (${err instanceof Error ? err.message : String(err)}); refusing to reuse cached write permissions.`,
    };
  }
}

/**
 * Produces a strictly sanitized view safe to display in the web UI or report to server.
 * Strips local binary paths, env var names, and local directory paths.
 */
export function sanitizeConfigForWeb(config: OrchestrationConfig) {
  return {
    enabled: config.enabled,
    default_template: config.default_template,
    providers: Object.entries(config.providers).map(([id, p]) => ({
      id,
      kind: p.kind,
      enabled: p.enabled,
      billing_mode: p.billing_mode,
      read_only: p.kind === 'company_gpt_api' ? true : undefined,
      allowed_project_count: p.kind === 'company_gpt_api' ? p.allowed_project_ids.length : undefined,
    })),
    models: Object.entries(config.models).map(([id, m]) => ({
      id,
      provider: m.provider,
      model_id: m.model_id,
      display_name: m.display_name,
      reasoning_effort: m.reasoning_effort ?? null,
      supports_write: m.supports_write,
      supports_read_only: m.supports_read_only,
    })),
    roles: Object.entries(config.roles).map(([id, r]) => ({
      id,
      model_profile: r.model_profile,
      access_mode: r.access_mode,
      description: r.description,
    })),
    budgets: config.budgets,
    resilience: config.resilience,
    test_command_ids: config.test_commands.map(c => ({ id: c.id, label: c.label })),
    templates: Object.values(config.templates ?? DEFAULT_TEMPLATES).map(t => ({
      name: t.name,
      description: t.description,
      steps: t.steps,
    })),
  };
}

/**
 * Verifies whether a provider is permitted for a given project and access mode.
 */
export function assertProviderAllowedForProject(
  config: OrchestrationConfig,
  providerId: string,
  projectId: string,
  accessMode: 'read_only' | 'workspace_write',
  modelId: string,
): void {
  const provider = config.providers[providerId];
  if (!provider) throw new Error(`Unknown provider "${providerId}"`);
  if (!provider.enabled) {
    throw new Error(`Provider "${providerId}" is disabled in orchestration configuration`);
  }
  if (provider.kind === 'company_gpt_api') {
    if (accessMode !== 'read_only') {
      throw new Error(`Company GPT API provider "${providerId}" is restricted to read_only roles`);
    }
    if (!provider.allowed_project_ids.includes(projectId)) {
      throw new Error(`Project ${projectId} is not authorized in company_gpt_api allowed_project_ids`);
    }
    if (!provider.allowed_models.includes(modelId)) {
      throw new Error(`Model "${modelId}" is not authorized in company_gpt_api allowed_models`);
    }
  }
}

function normalizeScopePrefix(p: string): string | null {
  const norm = p.replace(/\\/g, '/').trim().replace(/^\.\//, '').replace(/\/+$/, '');
  if (!norm || norm.startsWith('/') || norm.includes('..') || /^[a-zA-Z]:/.test(norm)) return null;
  const lower = norm.toLowerCase();
  if (SENSITIVE_PATH_FRAGMENTS.some(f => lower === f || lower.startsWith(`${f}/`) || lower.endsWith(`/${f}`) || lower.includes(`/${f}/`))) {
    return null;
  }
  return norm;
}

/**
 * Computes the strict intersection of requested user/subtask scopes against locally authorized
 * workspace write scopes (excluding denied paths). Never allows widening local permissions.
 *
 * IMPORTANT (R20):
 * - `requestedScopes === undefined | null`: caller did NOT specify extra scope restrictions -> returns local allowed minus denied.
 * - `requestedScopes` is an array (INCLUDING `[]`): explicit authorization set -> empty array ALWAYS returns `[]` (no write access!).
 */
export function intersectWriteScopes(
  requestedScopes: string[] | null | undefined,
  localAllowedScopes: string[],
  denyScopes: string[] = [],
): string[] {
  const allowed = localAllowedScopes.map(normalizeScopePrefix).filter((s): s is string => Boolean(s));
  const denied = denyScopes.map(s => s.replace(/\\/g, '/').trim().replace(/^\.\//, '').replace(/\/+$/, '')).filter(Boolean);
  const isDenied = (p: string) => denied.some(d => p === d || p.startsWith(`${d}/`));

  if (requestedScopes === undefined || requestedScopes === null) {
    return allowed.filter(a => !isDenied(a));
  }
  if (requestedScopes.length === 0) {
    return [];
  }

  const out = new Set<string>();
  for (const rawReq of requestedScopes) {
    const req = normalizeScopePrefix(rawReq);
    if (!req || isDenied(req)) continue;
    for (const loc of allowed) {
      if (isDenied(loc)) continue;
      if (loc === '.' || loc === '*') {
        out.add(req);
      } else if (req === '.' || req === '*') {
        out.add(loc);
      } else if (req === loc || req.startsWith(`${loc}/`)) {
        out.add(req);
      } else if (loc.startsWith(`${req}/`)) {
        out.add(loc);
      }
    }
  }
  return [...out];
}

export type ScopePolicyState = {
  mode: 'unrestricted' | 'restricted';
  original_paths: string[];
  authorized_paths: string[];
  source: 'workspace_default' | 'run_initial' | 'user_correction' | 'legacy_unknown';
  effective_paths: string[];
  effective_empty: boolean;
  policy_version: number;
};

/**
 * Initializes the durable run-level write scope policy (R20).
 * Captures the run's initial authorization ceiling (`original_paths` / `authorized_paths`)
 * so subsequent narrows or workspace changes NEVER lose the ceiling or expand permissions.
 */
export function buildInitialScopePolicy(
  requestedScopes: string[] | undefined,
  localAllowedScopes: string[],
  localDenyScopes: string[],
): ScopePolicyState {
  const hasExplicitRequest = requestedScopes !== undefined && requestedScopes.length > 0;
  const effective = intersectWriteScopes(
    hasExplicitRequest ? requestedScopes : undefined,
    localAllowedScopes,
    localDenyScopes,
  );
  return {
    mode: 'restricted',
    original_paths: [...effective],
    authorized_paths: [...effective],
    source: hasExplicitRequest ? 'run_initial' : 'workspace_default',
    effective_paths: [...effective],
    effective_empty: effective.length === 0,
    policy_version: 1,
  };
}

/**
 * Safely upgrades a legacy journal lacking `scope_policy` (R20 #9-#10).
 * If a legacy journal has empty `allowed_write_paths`, original authorization cannot be verified
 * so it fails closed (`legacyAmbiguous: true`, `effective_empty: true`).
 */
export function resolvePersistedScopePolicy(
  persistedPolicy: ScopePolicyState | undefined,
  legacyAllowedWritePaths: string[],
): { policy: ScopePolicyState; legacyAmbiguous: boolean } {
  if (persistedPolicy) {
    return { policy: persistedPolicy, legacyAmbiguous: persistedPolicy.source === 'legacy_unknown' };
  }
  if (legacyAllowedWritePaths.length > 0) {
    return {
      policy: {
        mode: 'restricted',
        original_paths: [...legacyAllowedWritePaths],
        authorized_paths: [...legacyAllowedWritePaths],
        source: 'run_initial',
        effective_paths: [...legacyAllowedWritePaths],
        effective_empty: false,
        policy_version: 1,
      },
      legacyAmbiguous: false,
    };
  }
  return {
    policy: {
      mode: 'restricted',
      original_paths: [],
      authorized_paths: [],
      source: 'legacy_unknown',
      effective_paths: [],
      effective_empty: true,
      policy_version: 1,
    },
    legacyAmbiguous: true,
  };
}

/**
 * Computes the current effective write scope by intersecting the persisted authorized ceiling
 * with the latest local workspace allowlist & denylist. Never mutates `original_paths` or widens `authorized_paths`.
 */
export function computeEffectiveScopePolicy(
  policy: ScopePolicyState,
  localAllowedScopes: string[],
  localDenyScopes: string[],
): ScopePolicyState {
  const effective = intersectWriteScopes(
    policy.mode === 'unrestricted' ? undefined : policy.authorized_paths,
    localAllowedScopes,
    localDenyScopes,
  );
  return {
    ...policy,
    effective_paths: effective,
    effective_empty: effective.length === 0,
  };
}
