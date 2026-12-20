import { describe, expect, it } from 'vitest';
import {
  assertProviderAllowedForProject,
  createDefaultOrchestrationConfig,
  orchestrationConfigSchema,
  sanitizeConfigForWeb,
} from '../src/orchestration/config.js';
import {
  auditArtifactSchema,
  extractAndParseStructuredJson,
  planArtifactSchema,
} from '../src/orchestration/types.js';
import { runOfflineDiagnostics } from '../src/orchestration/diagnostics.js';
import { resolve } from 'node:path';

describe('orchestration config & structured contracts (A3)', () => {
  it('creates a valid decoupled default config with company API strictly disabled', () => {
    const cfg = createDefaultOrchestrationConfig();
    expect(cfg.enabled).toBe(false);
    expect(cfg.providers.company_gpt?.enabled).toBe(false);
    expect(cfg.providers.company_gpt?.read_only).toBe(true);
    expect(cfg.roles.planner?.model_profile).toBe('neon');
    expect(cfg.roles.auditor?.access_mode).toBe('read_only');
    expect(cfg.budgets.max_minutes).toBe(30);
    expect(cfg.budgets.max_model_tasks).toBe(8);
    expect(cfg.budgets.max_plan_revisions).toBe(1);
    expect(cfg.budgets.max_repairs).toBe(2);
  });

  it('rejects unknown model mappings, duplicate template steps, shell commands, and unapproved company API routing', () => {
    const base = createDefaultOrchestrationConfig();

    // Unknown model profile in role
    expect(() => orchestrationConfigSchema.parse({
      ...base,
      roles: { ...base.roles, planner: { ...base.roles.planner!, model_profile: 'nonexistent' } },
    })).toThrow(/Unknown model_profile/);

    // Duplicate steps in template
    expect(() => orchestrationConfigSchema.parse({
      ...base,
      templates: {
        standard: { name: 'standard', description: 'dup', steps: ['planning', 'planning'], default_implementer_role: 'implementer_backend' },
        quick_fix: { name: 'quick_fix', description: 'qf', steps: ['planning', 'implementing'], default_implementer_role: 'implementer_backend' },
        audit_only: { name: 'audit_only', description: 'ao', steps: ['testing', 'code_review'], default_implementer_role: 'implementer_backend' },
        parallel_split: { name: 'parallel_split', description: 'ps', steps: ['planning', 'parallel_implementing'], default_implementer_role: 'implementer_backend' },
      },
    })).toThrow(/duplicate/i);

    // Arbitrary shell wrapper in test command
    expect(() => orchestrationConfigSchema.parse({
      ...base,
      test_commands: [{ id: 'bad', label: 'Bad', command: 'bash', args: ['-c', 'echo hi'], timeout_seconds: 30, env_allowlist: [] }],
      default_test_command_ids: ['bad'],
    })).toThrow(/direct executable/i);

    // Shell metacharacters in args
    expect(() => orchestrationConfigSchema.parse({
      ...base,
      test_commands: [{ id: 'bad2', label: 'Bad2', command: 'npm', args: ['test; rm -rf /'], timeout_seconds: 30, env_allowlist: [] }],
      default_test_command_ids: ['bad2'],
    })).toThrow(/Shell metacharacters/i);

    // Path traversal or sensitive path in allowed_write_paths
    expect(() => orchestrationConfigSchema.parse({
      ...base,
      workspace: { ...base.workspace, allowed_write_paths: ['../outside'] },
    })).toThrow(/safe repository-relative/i);
    expect(() => orchestrationConfigSchema.parse({
      ...base,
      workspace: { ...base.workspace, allowed_write_paths: ['.env'] },
    })).toThrow(/safe repository-relative/i);

    // Company API enabled without allowlist
    expect(() => orchestrationConfigSchema.parse({
      ...base,
      providers: {
        ...base.providers,
        company_gpt: {
          ...base.providers.company_gpt!,
          enabled: true,
          endpoint_url: 'https://api.company.example/v1/chat/completions',
          api_key_env: 'COMPANY_GPT_API_KEY',
          allowed_project_ids: [],
          allowed_models: ['gpt-5-company'],
        },
      },
    })).toThrow(/allowed_project_ids/i);
  });

  it('enforces project allowlist and read-only boundary for company API', () => {
    const base = createDefaultOrchestrationConfig();
    const projectA = '11111111-1111-4111-8111-111111111111';
    const projectB = '22222222-2222-4222-8222-222222222222';
    // Disabled by default -> refused
    expect(() => assertProviderAllowedForProject(base, 'company_gpt', projectA, 'read_only', 'gpt-5-company-review'))
      .toThrow(/disabled/i);

    const enabledCfg = orchestrationConfigSchema.parse({
      ...base,
      providers: {
        ...base.providers,
        company_gpt: {
          ...base.providers.company_gpt!,
          enabled: true,
          endpoint_url: 'https://api.company.example/v1/chat/completions',
          api_key_env: 'COMPANY_GPT_API_KEY',
          read_only: true,
          allowed_project_ids: [projectA],
          allowed_models: ['gpt-5-company-review'],
        },
      },
    });
    expect(() => assertProviderAllowedForProject(enabledCfg, 'company_gpt', projectA, 'read_only', 'gpt-5-company-review')).not.toThrow();
    expect(() => assertProviderAllowedForProject(enabledCfg, 'company_gpt', projectB, 'read_only', 'gpt-5-company-review')).toThrow(/not authorized/i);
    expect(() => assertProviderAllowedForProject(enabledCfg, 'company_gpt', projectA, 'workspace_write', 'gpt-5-company-review')).toThrow(/read_only/i);
  });

  it('sanitizes config for web display without leaking local paths or env vars', () => {
    const cfg = createDefaultOrchestrationConfig();
    const web = sanitizeConfigForWeb(cfg);
    const json = JSON.stringify(web);
    expect(json).not.toContain('binary');
    expect(json).not.toContain('worktrees_dir');
    expect(json).not.toContain('api_key_env');
    expect(web.roles.length).toBe(5);
  });

  it('extracts structured JSON from fenced blocks and rejects malformed payloads', () => {
    const fenced = 'Here is the plan:\n```json\n{"summary":"Fix bug","steps":[{"id":"s1","title":"Step","description":"Do it","expected_files":["src/a.ts"],"depends_on":[]}],"expected_files":["src/a.ts"],"risks":[],"verification_plan":[{"criterion_index":0,"method":"npm test"}],"referenced_feedback_ids":[],"open_questions":[]}\n```';
    const ok = extractAndParseStructuredJson(fenced, planArtifactSchema);
    expect(ok.ok).toBe(true);

    const bad = extractAndParseStructuredJson('not json at all', auditArtifactSchema);
    expect(bad.ok).toBe(false);
  });

  it('runs offline diagnostics safely without making network or model calls', async () => {
    const report = await runOfflineDiagnostics({ cwd: resolve('.') });
    expect(report.mode).toBe('offline');
    expect(report.providers.every(p => p.online_probed === false)).toBe(true);
    expect(report.checks.some(c => c.id === 'git')).toBe(true);
  });
});
