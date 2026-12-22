import { describe, expect, it } from 'vitest';
import {
  assertProviderAllowedForProject,
  buildInitialScopePolicy,
  computeEffectiveScopePolicy,
  createDefaultOrchestrationConfig,
  intersectWriteScopes,
  loadLatestWorkspaceScopePolicy,
  orchestrationConfigSchema,
  resolvePersistedScopePolicy,
  sanitizeConfigForWeb,
} from '../src/orchestration/config.js';
import { reconstructResumeState } from '../src/orchestration/state-reconstruct.js';
import type { OrchestrationRunJournal } from '../src/orchestration/journal.js';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  auditArtifactSchema,
  extractAndParseStructuredJson,
  planArtifactSchema,
} from '../src/orchestration/types.js';
import { runOfflineDiagnostics } from '../src/orchestration/diagnostics.js';
import { resolve } from 'node:path';

describe('orchestration config & structured contracts (A3)', () => {
  it('B02: transport drift invalidates cached write permission',()=>{
    const dir=mkdtempSync(join(tmpdir(),'transport-drift-'));
    try {
      const file=join(dir,'local.json');
      writeFileSync(file,JSON.stringify({...createDefaultOrchestrationConfig(),restricted_transport:'online_proposal'}));
      expect(loadLatestWorkspaceScopePolicy(dir,file,'offline_module').ok).toBe(false);
    } finally { rmSync(dir,{recursive:true,force:true}); }
  });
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

  it('distinguishes explicit empty write scope from unspecified scope and never widens permissions on repeated resumes (R20)', () => {
    // undefined/null means unspecified -> workspace allowed minus denied
    expect(intersectWriteScopes(undefined, ['src', 'docs'], ['.env'])).toEqual(['src', 'docs']);
    expect(intersectWriteScopes(null, ['src', 'docs'], ['docs'])).toEqual(['src']);
    // Explicit empty array MUST remain empty (never expand!)
    expect(intersectWriteScopes([], ['docs'], [])).toEqual([]);
    expect(intersectWriteScopes(['src'], ['docs'], [])).toEqual([]);

    // Original ceiling ['src'] -> narrowed to ['docs'] -> empty -> re-expanded to ['src', 'docs'] restores ONLY ['src']!
    const initial = buildInitialScopePolicy(undefined, ['src'], ['.env']);
    expect(initial.original_paths).toEqual(['src']);
    expect(initial.authorized_paths).toEqual(['src']);
    expect(initial.effective_empty).toBe(false);

    const afterNarrow = computeEffectiveScopePolicy(initial, ['docs'], ['.env']);
    expect(afterNarrow.effective_paths).toEqual([]);
    expect(afterNarrow.effective_empty).toBe(true);
    expect(afterNarrow.authorized_paths).toEqual(['src']);

    // Second & third consecutive evaluations with ['docs'] MUST stay empty!
    const afterSecondResume = computeEffectiveScopePolicy(afterNarrow, ['docs'], ['.env']);
    expect(afterSecondResume.effective_paths).toEqual([]);
    expect(afterSecondResume.effective_empty).toBe(true);

    // Expanding local config to ['src', 'docs'] restores ['src'] ONLY, NEVER grants 'docs'!
    const afterReexpand = computeEffectiveScopePolicy(afterSecondResume, ['src', 'docs'], ['.env']);
    expect(afterReexpand.effective_paths).toEqual(['src']);
    expect(afterReexpand.effective_empty).toBe(false);

    // Legacy journal without scope_policy and empty allowed_write_paths MUST fail closed!
    const legacyAmbiguous = resolvePersistedScopePolicy(undefined, []);
    expect(legacyAmbiguous.legacyAmbiguous).toBe(true);
    expect(legacyAmbiguous.policy.effective_empty).toBe(true);

    const legacyKnown = resolvePersistedScopePolicy(undefined, ['src']);
    expect(legacyKnown.legacyAmbiguous).toBe(false);
    expect(legacyKnown.policy.authorized_paths).toEqual(['src']);
  });

  it('fails closed when dynamically reloading missing or corrupt workspace config (R21)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sb-policy-'));
    try {
      const missing = loadLatestWorkspaceScopePolicy(dir);
      expect(missing.ok).toBe(false);

      const customPath = join(dir, 'custom-orch.json');
      writeFileSync(customPath, '{ invalid json', 'utf8');
      const corrupt = loadLatestWorkspaceScopePolicy(dir, customPath);
      expect(corrupt.ok).toBe(false);

      const cfg = createDefaultOrchestrationConfig();
      cfg.workspace.allowed_write_paths = ['docs'];
      cfg.workspace.deny_write_paths = ['.env', 'docs/secret'];
      writeFileSync(customPath, JSON.stringify(cfg), 'utf8');
      const valid = loadLatestWorkspaceScopePolicy(dir, customPath);
      expect(valid.ok).toBe(true);
      if (valid.ok) {
        expect(valid.policy.allowed_write_paths).toEqual(['docs']);
        expect(valid.policy.deny_write_paths).toEqual(['.env', 'docs/secret']);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('separates unapproved test failures from approved interrupted repairs and preserves failure context (R23)', () => {
    const sha = 'a'.repeat(40);
    const baseJournal: OrchestrationRunJournal = {
      version: 1,
      run_id: '11111111-1111-4111-8111-111111111111',
      server_registered: true,
      project_id: '22222222-2222-4222-8222-222222222222',
      goal_id: '33333333-3333-4333-8333-333333333333',
      change_id: '44444444-4444-4444-8444-444444444444',
      repo: 'org/repo',
      member: 'alice',
      template: 'standard',
      state: 'waiting_input',
      run_epoch: 1,
      control_version: 1,
      requirement_version: 1,
      task_definition_version: 1,
      base_sha: sha,
      candidate_branch: 'codex/run-test',
      candidate_sha: sha,
      worktree_path: null,
      worktree_fingerprint: 'fp-1',
      executor_session_id: null,
      lease_id: null,
      lease_epoch: null,
      owner_pid: 0,
      waiting_reason: 'Repair budget (0) exhausted',
      failure_reason: null,
      budget: { max_repairs: 0 },
      budget_usage: { model_tasks: 2, plan_revisions: 0, repairs: 0, elapsed_ms: 100 },
      role_overrides: {},
      allowed_write_paths: ['src'],
      prohibited_changes: [],
      active_repair_round: null,
      server_cancel_confirmed: false,
      provider_sessions: {},
      last_event_seq: 0,
      steps: [
        {
          id: '55555555-5555-4555-8555-555555555555',
          run_epoch: 1,
          phase: 'implementing',
          attempt: 1,
          subtask_id: '',
          role: 'implementer_backend',
          provider_id: 'antigravity',
          runtime_kind: 'antigravity_acp',
          requested_model: 'Hydrogen',
          actual_model: 'Hydrogen',
          model_verified: true,
          input_version: 1,
          task_definition_version: 1,
          status: 'completed',
          artifact_summary: { summary: 'impl', changed_files_claimed: ['src/app.ts'], unresolved_items: [], used_feedback: [], recommended_test_ids: [], addressed_issue_ids: [] },
          candidate_sha: sha,
          duration_ms: 10,
          usage: null,
          failure_code: null,
          failure_message: null,
          started_at: '2026-01-01T00:00:01.000Z',
          completed_at: '2026-01-01T00:00:02.000Z',
        },
        {
          id: '66666666-6666-4666-8666-666666666666',
          run_epoch: 1,
          phase: 'testing',
          attempt: 1,
          subtask_id: '',
          role: 'local_test_runner',
          provider_id: 'local',
          runtime_kind: 'deterministic_process',
          requested_model: 'local-test-runner',
          actual_model: 'local-test-runner',
          model_verified: true,
          input_version: 1,
          task_definition_version: 1,
          status: 'failed',
          artifact_summary: {
            candidate_sha: sha,
            worktree_dirty: false,
            worktree_fingerprint: 'fp-1111111',
            overall_passed: false,
            commands: [{ command_id: 'unit', command_display: 'node check', exit_code: 1, timed_out: false, passed: false, duration_ms: 5, output_excerpt: 'FAIL', truncated: false, failure_category: 'nonzero_exit' }],
            criteria_evidence: [{ criterion_index: 0, passed: false, command_id: 'unit', evidence: 'exit=1' }],
            missing_criteria_indices: [],
            executed_at: '2026-01-01T00:00:04.000Z',
          },
          candidate_sha: sha,
          duration_ms: 10,
          usage: null,
          failure_code: 'nonzero_exit',
          failure_message: 'unit failed',
          started_at: '2026-01-01T00:00:03.000Z',
          completed_at: '2026-01-01T00:00:04.000Z',
        },
      ],
      events: [],
      pending_controls: [],
      pending_memory_writes: [],
      parallel_subtasks: [],
      pending_resume: null,
      pending_server_cancel: null,
      pending_completion: null,
      delivery_report: null,
      started_at: '2026-01-01T00:00:00.000Z',
      updated_at: '2026-01-01T00:00:04.000Z',
      completed_at: null,
    };
    const req = {
      project_id: baseJournal.project_id,
      goal_id: baseJournal.goal_id,
      change_id: baseJournal.change_id,
      title: 't',
      objective: 'o',
      acceptance: [{ index: 0, text: 'a' }],
      prohibited_changes: [],
      allowed_write_paths: ['src'],
      requirement_version: 1,
      task_definition_version: 1,
      related_work_ids: [],
      relevant_feedback: [],
    };

    // Unapproved test failure on unchanged worktree -> approvedInterruptedRepair=false, unapprovedFailure present, failure context preserved!
    const recSame = reconstructResumeState({ journal: baseJournal, requirement: req, worktreeHead: sha, worktreeFingerprint: 'fp-1111111' });
    expect(recSame.approvedInterruptedRepair).toBe(false);
    expect(recSame.unapprovedFailure?.trigger).toBe('test_failure');
    expect(recSame.lastFailedTestReport?.overall_passed).toBe(false);

    // Manual user fix changes worktree fingerprint -> unapprovedFailure cleared & implementation considered present -> ready to re-test!
    const recManualFix = reconstructResumeState({ journal: baseJournal, requirement: req, worktreeHead: sha, worktreeFingerprint: 'fp-2-manual-fix' });
    expect(recManualFix.approvedInterruptedRepair).toBe(false);
    expect(recManualFix.unapprovedFailure).toBeNull();
    expect(recManualFix.hasImplementedCurrentVersion).toBe(true);

    // Approved interrupted repair round -> approvedInterruptedRepair=true, unapprovedFailure=null, failure context still preserved!
    const approvedJournal: OrchestrationRunJournal = {
      ...baseJournal,
      budget_usage: { ...baseJournal.budget_usage, repairs: 1 },
      active_repair_round: {
        round: 1,
        trigger: 'test_failure',
        trigger_step_id: '66666666-6666-4666-8666-666666666666',
        approved_at: '2026-01-01T00:00:05.000Z',
      },
    };
    const recApproved = reconstructResumeState({ journal: approvedJournal, requirement: req, worktreeHead: sha, worktreeFingerprint: 'fp-1111111' });
    expect(recApproved.approvedInterruptedRepair).toBe(true);
    expect(recApproved.hasImplementedCurrentVersion).toBe(false);
    expect(recApproved.unapprovedFailure).toBeNull();
    expect(recApproved.lastFailedTestReport?.overall_passed).toBe(false);

    // R29: parallel_split with all subtasks integrated + approved interrupted post-integration repair
    // MUST still set hasImplementedCurrentVersion=false so Stage 2 dispatches the approved repair!
    const parallelApprovedJournal: OrchestrationRunJournal = {
      ...approvedJournal,
      template: 'parallel_split',
      parallel_subtasks: [
        {
          subtask_id: 'server',
          title: 'server',
          objective: 's',
          role: 'implementer_backend',
          allowed_write_paths: ['src/server.ts'],
          criteria_indices: [0],
          depends_on: [],
          change_id: null,
          change_version: null,
          definition_version: 1,
          goal_definition_version: 1,
          branch_name: 'codex/run-server',
          subtask_sha: sha,
          integrated_sha: sha,
          summary: 'done',
          status: 'integrated',
        },
      ],
    };
    const recParallelApproved = reconstructResumeState({ journal: parallelApprovedJournal, requirement: req, worktreeHead: sha, worktreeFingerprint: 'fp-1111111' });
    expect(recParallelApproved.approvedInterruptedRepair).toBe(true);
    expect(recParallelApproved.hasImplementedCurrentVersion).toBe(false);
    expect(recParallelApproved.lastFailedTestReport?.overall_passed).toBe(false);
  });
});
