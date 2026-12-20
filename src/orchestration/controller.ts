import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, openSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readConnection } from '../client/connection.js';
import { loadOrchestrationConfig, sanitizeConfigForWeb, type OrchestrationConfig } from './config.js';
import {
  enqueueRunControlCommand,
  findActiveLocalRunForChange,
  listLocalRunJournals,
  loadRunJournal,
  saveRunJournal,
  type OrchestrationRunJournal,
} from './journal.js';
import { WORKFLOW_TEMPLATES, type WorkflowTemplateName } from './types.js';

export type LocalRunStartInput = {
  cwd: string;
  change_id: string;
  template?: WorkflowTemplateName;
  expected_requirement_version?: number;
  implementer_role?: string;
  role_overrides?: Record<string, string>;
  request_id: string;
  allow_dirty_base?: boolean;
  config_path?: string;
};

export type LocalRunControlInput = {
  cwd: string;
  run_id: string;
  action: 'pause' | 'resume' | 'cancel' | 'correct' | 'switch_role_model';
  expected_control_version: number;
  request_id: string;
  reason?: string;
  correction?: {
    objective?: string;
    acceptance?: string[];
    allowed_write_paths?: string[];
    prohibited_changes?: string[];
    replan?: boolean;
  };
  role_override?: {
    role: string;
    model_profile: string;
  };
};

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_PATH = resolve(__dirname, '../cli/orchestrate.ts');

export function isOrchestrationSubagentProcess(): boolean {
  return process.env.PREFLIGHT_ORCHESTRATION_SUBAGENT === '1';
}

/**
 * Starts a local multi-model orchestration run in a detached background local executor process,
 * returning run_id immediately so the conversation bridge never blocks or stops background work on exit.
 */
export function launchLocalOrchestrationRun(
  input: LocalRunStartInput,
  opts: { spawnWorker?: boolean; token?: string; configOverride?: OrchestrationConfig } = {},
): { run_id: string; status: string; template: WorkflowTemplateName; already_active?: boolean } {
  if (isOrchestrationSubagentProcess()) {
    throw new Error('POLICY_BLOCKED: Subagents are forbidden from starting recursive orchestration runs');
  }
  const config = opts.configOverride ?? loadOrchestrationConfig(input.cwd, input.config_path);
  if (!config.enabled) {
    throw new Error('ORCHESTRATION_DISABLED: Local orchestration is disabled. Enable it in .preflight/orchestration.json first.');
  }

  const template = input.template ?? config.default_template;
  if (!WORKFLOW_TEMPLATES.includes(template)) {
    throw new Error(`VALIDATION_ERROR: Unknown template "${template}"`);
  }

  // Idempotent duplicate-start guard: if this change already has an active run, return it without spawning a second writer
  const active = findActiveLocalRunForChange(input.cwd, input.change_id);
  if (active) {
    return {
      run_id: active.run_id,
      status: active.state,
      template: active.template,
      already_active: true,
    };
  }

  const conn = existsSync(resolve(input.cwd, '.preflight/connection.json')) ? readConnection(input.cwd) : null;
  const runId = randomUUID();
  const nowIso = new Date().toISOString();

  // Pre-seed queued journal atomically so double-click starts immediately see an active run
  const journal: OrchestrationRunJournal = {
    version: 1,
    run_id: runId,
    server_url: conn?.server_url,
    instance_id: conn?.instance_id,
    user_id: conn?.user_id,
    membership_id: conn?.membership_id,
    credential_id: conn?.credential_id,
    repo_binding_version: conn?.repo_binding_version,
    project_id: conn?.project_id ?? '00000000-0000-4000-8000-000000000000',
    goal_id: '00000000-0000-4000-8000-000000000000',
    change_id: input.change_id,
    repo: conn?.repo ?? 'local/repo',
    member: conn?.member ?? 'local',
    template,
    state: 'queued',
    run_epoch: 1,
    control_version: 1,
    requirement_version: input.expected_requirement_version ?? 1,
    base_sha: '0000000',
    candidate_branch: null,
    candidate_sha: null,
    worktree_path: null,
    executor_session_id: null,
    lease_id: null,
    lease_epoch: null,
    owner_pid: 0,
    waiting_reason: null,
    failure_reason: null,
    budget: { ...config.budgets },
    budget_usage: { model_tasks: 0, plan_revisions: 0, repairs: 0, elapsed_ms: 0 },
    role_overrides: { ...(input.role_overrides ?? {}) },
    allowed_write_paths: config.workspace.allowed_write_paths,
    prohibited_changes: [],
    provider_sessions: {},
    last_event_seq: 1,
    steps: [],
    events: [{
      run_epoch: 1,
      seq: 1,
      event_type: 'run.queued',
      source: 'local_bridge',
      payload: { request_id: input.request_id, template },
      created_at: nowIso,
      synced: false,
    }],
    pending_controls: [],
    delivery_report: null,
    started_at: nowIso,
    updated_at: nowIso,
    completed_at: null,
  };
  saveRunJournal(input.cwd, journal);

  if (opts.spawnWorker !== false) {
    const logDir = resolve(input.cwd, '.preflight', 'orchestration-logs');
    mkdirSync(logDir, { recursive: true, mode: 0o700 });
    const logFd = openSync(resolve(logDir, `${runId}.log`), 'a', 0o600);
    const args = [
      '--import', 'tsx', CLI_PATH,
      'exec',
      '--cwd', resolve(input.cwd),
      '--run-id', runId,
      '--change-id', input.change_id,
      '--template', template,
    ];
    if (input.implementer_role) args.push('--implementer', input.implementer_role);
    if (input.allow_dirty_base) args.push('--allow-dirty');
    if (input.config_path) args.push('--config', input.config_path);

    const child = spawn(process.execPath, args, {
      cwd: resolve(__dirname, '../..'),
      detached: true,
      stdio: ['ignore', logFd, logFd],
      env: {
        ...process.env,
        ...(opts.token ? { PREFLIGHT_AGENT_TOKEN: opts.token } : {}),
      },
    });
    child.unref();
  }

  return {
    run_id: runId,
    status: 'queued',
    template,
    already_active: false,
  };
}

export function getLocalRunStatus(cwd: string, runId?: string, sinceSeq = 0) {
  if (!runId) {
    const runs = listLocalRunJournals(cwd);
    return {
      runs: runs.slice(0, 20).map(r => ({
        run_id: r.run_id,
        change_id: r.change_id,
        template: r.template,
        state: r.state,
        run_epoch: r.run_epoch,
        control_version: r.control_version,
        candidate_branch: r.candidate_branch,
        candidate_sha: r.candidate_sha,
        waiting_reason: r.waiting_reason,
        failure_reason: r.failure_reason,
        budget_usage: r.budget_usage,
        steps_count: r.steps.length,
        started_at: r.started_at,
        updated_at: r.updated_at,
      })),
    };
  }
  const journal = loadRunJournal(cwd, runId);
  if (!journal) throw new Error(`RUN_NOT_FOUND: Run ${runId} was not found in local journals`);
  const config = loadOrchestrationConfig(cwd);
  return {
    run_id: journal.run_id,
    project_id: journal.project_id,
    change_id: journal.change_id,
    template: journal.template,
    state: journal.state,
    run_epoch: journal.run_epoch,
    control_version: journal.control_version,
    requirement_version: journal.requirement_version,
    candidate_branch: journal.candidate_branch,
    candidate_sha: journal.candidate_sha,
    waiting_reason: journal.waiting_reason,
    failure_reason: journal.failure_reason,
    budget: journal.budget,
    budget_usage: journal.budget_usage,
    role_overrides: journal.role_overrides,
    steps: journal.steps.map(s => ({
      id: s.id,
      phase: s.phase,
      attempt: s.attempt,
      subtask_id: s.subtask_id,
      role: s.role,
      provider_id: s.provider_id,
      requested_model: s.requested_model,
      actual_model: s.actual_model,
      model_verified: s.model_verified,
      status: s.status,
      candidate_sha: s.candidate_sha,
      duration_ms: s.duration_ms,
      failure_code: s.failure_code,
      failure_message: s.failure_message,
    })),
    events: journal.events.filter(e => e.seq > sinceSeq),
    delivery_report: journal.delivery_report,
    config_summary: sanitizeConfigForWeb(config),
  };
}

export function applyLocalRunControl(input: LocalRunControlInput) {
  if (isOrchestrationSubagentProcess()) {
    throw new Error('POLICY_BLOCKED: Subagents are forbidden from invoking orchestration control actions');
  }
  const updated = enqueueRunControlCommand(input.cwd, input.run_id, {
    id: input.request_id,
    action: input.action,
    expected_control_version: input.expected_control_version,
    reason: input.reason,
    correction: input.correction
      ? {
        ...input.correction,
        replan: input.correction.replan ?? true,
      }
      : undefined,
    role_override: input.role_override,
    created_at: new Date().toISOString(),
    applied: false,
  });

  // If the run is already idle/paused/waiting_input/queued and user cancels or updates role, reflect immediately
  if (input.action === 'cancel' && ['queued', 'paused', 'waiting_input'].includes(updated.state)) {
    const cmd = updated.pending_controls.find(c => c.id === input.request_id);
    if (cmd) cmd.applied = true;
    updated.control_version += 1;
    updated.state = 'cancelled';
    updated.waiting_reason = input.reason ?? 'Cancelled by user';
    updated.completed_at = new Date().toISOString();
    saveRunJournal(input.cwd, updated);
  } else if (input.action === 'switch_role_model' && input.role_override && ['queued', 'paused', 'waiting_input'].includes(updated.state)) {
    const cmd = updated.pending_controls.find(c => c.id === input.request_id);
    if (cmd) cmd.applied = true;
    updated.control_version += 1;
    updated.role_overrides[input.role_override.role] = input.role_override.model_profile;
    saveRunJournal(input.cwd, updated);
  }

  return {
    run_id: updated.run_id,
    state: updated.state,
    control_version: updated.control_version,
    queued_control_id: input.request_id,
  };
}
