import { spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import { contractSchema } from '../domain/acceptance.js';
import { restrictedTransportSchema } from './config.js';
import { boundEvidenceSchema, collectionResultSchema } from './types.js';
import { atomicWritePrivateFile, readConnection, type ConnectionConfig } from '../client/connection.js';
import { redact } from '../domain/contracts.js';
import { WORKFLOW_RUN_STATES, WORKFLOW_TEMPLATES, type WorkflowRunState } from './types.js';

export const ORCHESTRATION_RUNS_RELATIVE_DIR = '.switchboard/orchestration-runs';

export const runStepRecordSchema = z.object({
  id: z.uuid(),
  run_epoch: z.number().int().positive().default(1),
  phase: z.enum(['intake', 'planning', 'plan_review', 'implementing', 'integrating', 'testing', 'code_review', 'repairing', 'finalizing']),
  attempt: z.number().int().positive(),
  subtask_id: z.string().default(''),
  role: z.string().min(1),
  provider_id: z.string().min(1),
  runtime_kind: z.string().min(1),
  requested_model: z.string().min(1),
  actual_model: z.string().nullable(),
  model_verified: z.boolean(),
  input_version: z.number().int().positive(),
  task_definition_version: z.number().int().positive().default(1),
  status: z.enum(['running', 'completed', 'failed', 'interrupted', 'waiting_input', 'skipped']),
  artifact_summary: z.record(z.string(), z.unknown()).default({}),
  audit_binding:z.object({fingerprint:z.string().length(32),evidence_ids:z.array(z.uuid()).max(256)}).strict().optional(),
  candidate_sha: z.string().nullable().default(null),
  duration_ms: z.number().int().min(0).nullable().default(null),
  usage: z.record(z.string(), z.unknown()).nullable().default(null),
  failure_code: z.string().nullable().default(null),
  failure_message: z.string().nullable().default(null),
  started_at: z.string(),
  completed_at: z.string().nullable().default(null),
}).strict();
export type RunStepRecord = z.infer<typeof runStepRecordSchema>;

export const runPendingEventSchema = z.object({
  run_epoch: z.number().int().positive(),
  seq: z.number().int().positive(),
  event_type: z.string().min(1),
  source: z.string().min(1),
  payload: z.record(z.string(), z.unknown()).default({}),
  created_at: z.string(),
  synced: z.boolean().default(false),
}).strict();
export type RunPendingEvent = z.infer<typeof runPendingEventSchema>;

export const runControlCommandSchema = z.object({
  id: z.uuid(),
  action: z.enum(['pause', 'resume', 'cancel', 'correct', 'switch_role_model']),
  expected_control_version: z.number().int().positive(),
  admin_reply: z.string().trim().min(1).max(1600).optional(),
  admin_snapshot: z.object({ epoch:z.number().int(), goal:z.number().int(), task:z.number().int(),
    state:z.string(), candidate:z.string().nullable() }).optional(),
  reason: z.string().max(1000).optional(),
  correction: z.object({
    confirm_upgrade:z.literal(true).optional(),
    conversation_key: z.uuid().optional(),
    acceptance_contract: contractSchema.optional(),
    objective: z.string().max(4000).optional(),
    acceptance: z.array(z.string().max(500)).optional(),
    allowed_write_paths: z.array(z.string().max(300)).optional(),
    prohibited_changes: z.array(z.string().max(500)).optional(),
    replan: z.boolean().default(true),
  }).optional(),
  role_override: z.object({
    role: z.string().min(1).max(64),
    model_profile: z.string().min(1).max(64),
  }).optional(),
  created_at: z.string(),
  status: z.enum(['accepted', 'applied', 'rejected']).default('accepted'),
  status_reason: z.string().max(500).optional(),
  applied: z.boolean().default(false),
  applied_at: z.string().optional(),
}).strict();
export type RunControlCommand = z.infer<typeof runControlCommandSchema>;

export const runControlQueueSchema = z.object({
  version: z.literal(1),
  run_id: z.uuid(),
  commands: z.array(runControlCommandSchema).default([]),
}).strict();

export const pendingMemoryWriteSchema = z.object({
  id: z.uuid(),
  kind: z.enum(['feedback_use', 'finding']),
  payload: z.record(z.string(), z.unknown()),
  synced: z.boolean().default(false),
  last_error: z.string().optional(),
}).strict();
export type PendingMemoryWrite = z.infer<typeof pendingMemoryWriteSchema>;

export const parallelSubtaskStateSchema = z.object({
  subtask_id: z.string().min(1),
  title: z.string().min(1),
  objective: z.string().min(1),
  role: z.string().min(1),
  /** Original authorized write scope ceiling for this subtask (preserved across narrows/resumes per R20). */
  authorized_write_paths: z.array(z.string()).optional(),
  /** Current computed effective write scope after intersecting with parent run & latest local policy. */
  allowed_write_paths: z.array(z.string()).default([]),
  criteria_indices: z.array(z.number().int().min(0)).default([]),
  depends_on: z.array(z.string()).default([]),
  change_id: z.uuid().nullable().default(null),
  change_version: z.number().int().positive().nullable().default(null),
  definition_version: z.number().int().positive().nullable().default(null),
  goal_definition_version: z.number().int().positive().nullable().default(null),
  branch_name: z.string().nullable().default(null),
  subtask_sha: z.string().nullable().default(null),
  integrated_sha: z.string().nullable().default(null),
  summary: z.string().nullable().default(null),
  status: z.enum(['pending', 'running', 'verifying', 'integrated', 'completed', 'failed', 'abandoned']).default('pending'),
}).strict();
export type ParallelSubtaskState = z.infer<typeof parallelSubtaskStateSchema>;

export const writeScopePolicySchema = z.object({
  /** 'unrestricted' = no explicit restriction beyond current workspace default; 'restricted' = explicit allowlist ceiling (empty = zero write permission!). */
  mode: z.enum(['unrestricted', 'restricted']),
  /** Original run-start authorization ceiling (for auditability & traceability). */
  original_paths: z.array(z.string()).default([]),
  /** Current authorized paths ceiling (changed ONLY by explicit user `correct` command!). */
  authorized_paths: z.array(z.string()).default([]),
  source: z.enum(['workspace_default', 'run_initial', 'user_correction', 'legacy_unknown']).default('workspace_default'),
  /** Last computed effective intersection with workspace allowlist/denylist. */
  effective_paths: z.array(z.string()).default([]),
  effective_empty: z.boolean().default(false),
  policy_version: z.number().int().positive().default(1),
}).strict();
export type WriteScopePolicy = z.infer<typeof writeScopePolicySchema>;

export const activeRepairRoundSchema = z.object({
  round: z.number().int().positive(),
  trigger: z.enum(['test_failure', 'audit_changes_requested']),
  trigger_step_id: z.uuid(),
  approved_at: z.string(),
}).strict();
export type ActiveRepairRound = z.infer<typeof activeRepairRoundSchema>;

export const pendingServerCancelSchema = z.object({
  request_id: z.uuid(),
  reason: z.string().max(1000),
  target_run_epoch: z.number().int().positive().optional(),
  target_control_version: z.number().int().positive().optional(),
  /** True once active writer process stop was confirmed (undefined for offline cancels with no live executor). */
  writer_stop_confirmed: z.boolean().optional(),
  created_at: z.string(),
  last_error: z.string().optional(),
}).strict();
export type PendingServerCancel = z.infer<typeof pendingServerCancelSchema>;

export const pendingResumeRequestSchema = z.object({
  request_id: z.uuid(),
  expected_server_epoch: z.number().int().positive(),
  target_epoch: z.number().int().positive(),
  session_id: z.uuid().nullable().default(null),
  runtime_id: z.uuid().nullable().optional(),
  runtime_epoch: z.number().int().positive().nullable().optional(),
  runtime_version: z.number().int().positive().nullable().optional(),
  runtime_expires_at: z.string().nullable().optional(),
  control_version: z.number().int().positive().optional(),
  requirement_version: z.number().int().positive().optional(),
  task_definition_version: z.number().int().positive().optional(),
  state: z.enum(WORKFLOW_RUN_STATES).optional(),
  waiting_reason: z.string().nullable().optional(),
  prior_events: z.array(z.object({
    run_epoch: z.number().int().positive(),
    seq: z.number().int().positive(),
    event_type: z.string().min(1),
    source: z.string().min(1),
    payload: z.record(z.string(), z.unknown()).default({}),
  }).strict()).optional(),
  new_epoch_events: z.array(z.object({
    seq: z.number().int().positive(),
    event_type: z.string().min(1),
    source: z.string().min(1),
    payload: z.record(z.string(), z.unknown()).default({}),
  }).strict()).optional(),
  supersedes_request_id: z.uuid().optional(),
  created_at: z.string(),
  last_error: z.string().optional(),
}).strict();
export type PendingResumeRequest = z.infer<typeof pendingResumeRequestSchema>;

export const pendingCompletionPayloadSchema = z.object({
  request_id: z.uuid(),
  candidate_sha: z.string().min(7),
  candidate_branch: z.string().nullable().default(null),
  summary: z.string().min(1),
  expected_change_version: z.number().int().positive().optional(),
  requirement_version: z.number().int().positive().optional(),
  task_definition_version: z.number().int().positive().optional(),
  test_report: z.record(z.string(), z.unknown()).optional(),
  delivery: z.record(z.string(), z.unknown()).optional(),
  completed_subtasks: z.array(z.object({
    change_id: z.uuid(),
    expected_version: z.number().int().positive(),
    subtask_sha: z.string().min(7),
    summary: z.string().min(1),
    verification: z.record(z.string(), z.unknown()),
  }).strict()).default([]),
  created_at: z.string().optional(),
}).strict();
export type PendingCompletionPayload = z.infer<typeof pendingCompletionPayloadSchema>;

// Private, body-free checkpoint. Never a workflowEvidence row.
export const replayCheckpointSchema = z.object({
  key:z.string().regex(/^[a-f0-9]{64}$/),
  phase:z.enum(['dispatched','validated','import_pending','candidate_created','tests_confirmed']),
  sha:z.string().regex(/^[a-f0-9]{40}$/).optional(),
  fingerprint:z.string().regex(/^[a-f0-9]{32}$/).optional(),
}).strict();
export type ReplayCheckpoint = z.infer<typeof replayCheckpointSchema>;

export const orchestrationRunJournalSchema = z.object({
  version: z.literal(1),
  run_id: z.uuid(),
  start_request_id: z.uuid().optional(),
  start_params_hash: z.string().optional(),
  server_url: z.string().optional(),
  server_registered: z.boolean().default(false),
  confirmed_server_epoch: z.number().int().positive().optional(),
  instance_id: z.uuid().optional(),
  user_id: z.uuid().optional(),
  membership_id: z.uuid().optional(),
  credential_id: z.uuid().optional(),
  repo_binding_version: z.number().int().positive().optional(),
  project_id: z.uuid(),
  goal_id: z.uuid(),
  change_id: z.uuid(),
  repo: z.string().min(1),
  member: z.string().min(1),
  template: z.enum(WORKFLOW_TEMPLATES),
  state: z.enum(WORKFLOW_RUN_STATES),
  run_epoch: z.number().int().positive(),
  control_version: z.number().int().positive(),
  requirement_version: z.number().int().positive(),
  task_definition_version: z.number().int().positive().default(1),
  expected_requirement_version: z.number().int().positive().optional(),
  redo_guard:z.object({task:z.number().int().positive(),base:z.string().min(7)}).optional(),
  base_sha: z.string().min(7),
  candidate_branch: z.string().nullable().default(null),
  candidate_sha: z.string().nullable().default(null),
  worktree_path: z.string().nullable().default(null),
  worktree_fingerprint: z.string().nullable().default(null),
  executor_session_id: z.uuid().nullable().default(null),
  lease_id: z.uuid().nullable().default(null),
  lease_epoch: z.number().int().positive().nullable().default(null),
  owner_pid: z.number().int().min(0).default(0),
  waiting_reason: z.string().nullable().default(null),
  failure_reason: z.string().nullable().default(null),
  budget: z.record(z.string(), z.unknown()).default({}),
  budget_usage: z.object({
    model_tasks: z.number().int().min(0).default(0),
    plan_revisions: z.number().int().min(0).default(0),
    repairs: z.number().int().min(0).default(0),
    elapsed_ms: z.number().int().min(0).default(0),
  }).default({ model_tasks: 0, plan_revisions: 0, repairs: 0, elapsed_ms: 0 }),
  role_overrides: z.record(z.string(), z.string()).default({}),
  config_path: z.string().optional(),
  restricted_transport: restrictedTransportSchema.optional(),
  scope_policy: writeScopePolicySchema.optional(),
  acceptance_contract: contractSchema.optional(),
  evidence: z.array(boundEvidenceSchema).optional(),
  collections: z.array(collectionResultSchema).max(2).optional(),
  allowed_write_paths: z.array(z.string()).default([]),
  prohibited_changes: z.array(z.string()).default([]),
  active_repair_round: activeRepairRoundSchema.nullable().default(null),
  server_cancel_confirmed: z.boolean().default(false),
  provider_sessions: z.record(z.string(), z.string()).default({}),
  last_event_seq: z.number().int().min(0).default(0),
  steps: z.array(runStepRecordSchema).default([]),
  events: z.array(runPendingEventSchema).default([]),
  pending_controls: z.array(runControlCommandSchema).default([]),
  admin_reply: z.object({ epoch:z.number().int().positive(), answer:z.string().min(1).max(1600),
    goal:z.number().int(), task:z.number().int(), step:z.uuid().optional() }).optional(),
  pending_memory_writes: z.array(pendingMemoryWriteSchema).default([]),
  parallel_subtasks: z.array(parallelSubtaskStateSchema).default([]),
  pending_resume: pendingResumeRequestSchema.nullable().default(null),
  pending_server_cancel: pendingServerCancelSchema.nullable().default(null),
  stop_unconfirmed: z.boolean().optional(),
  read_only_fingerprint: z.string().min(1).optional(),
  pending_completion: pendingCompletionPayloadSchema.nullable().default(null),
  delivery_report: z.record(z.string(), z.unknown()).nullable().default(null),
  finalize_request_id: z.uuid().optional(),
  started_at: z.string(),
  updated_at: z.string(),
  completed_at: z.string().nullable().default(null),
}).strict();

export type OrchestrationRunJournal = z.infer<typeof orchestrationRunJournalSchema>;

export function runJournalPath(repoRoot: string, runId: string): string {
  z.uuid().parse(runId);
  return resolve(repoRoot, ORCHESTRATION_RUNS_RELATIVE_DIR, `${runId}.json`);
}

/**
 * Separate control command queue path (F4) so executor snapshots NEVER overwrite
 * concurrently submitted cancel/pause/correct/resume control commands.
 */
export function runControlQueuePath(repoRoot: string, runId: string): string {
  z.uuid().parse(runId);
  return resolve(repoRoot, ORCHESTRATION_RUNS_RELATIVE_DIR, `${runId}.controls.json`);
}

export function lockRunJournal(repoRoot: string, lockName: string): () => void {
  const safeName = lockName.replace(/[^a-zA-Z0-9_.-]/g, '_');
  const lockPath = resolve(repoRoot, ORCHESTRATION_RUNS_RELATIVE_DIR, `${safeName}.lock`);
  mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
  const fd = openSync(lockPath, 'a', 0o600);
  const res = spawnSync('flock', ['-n', '3'], { stdio: ['ignore', 'ignore', 'pipe', fd] });
  if (res.status !== 0) {
    closeSync(fd);
    throw res.error ?? new Error(`Orchestration lock "${safeName}" is already held by another process`);
  }
  return () => closeSync(fd);
}

/**
 * Blocking short-lived lock for control queue reads/writes (waits up to 3s instead of failing on transient contention).
 */
export function lockControlQueue(repoRoot: string, runId: string): () => void {
  z.uuid().parse(runId);
  const lockPath = resolve(repoRoot, ORCHESTRATION_RUNS_RELATIVE_DIR, `ctrl-${runId}.lock`);
  mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
  const fd = openSync(lockPath, 'a', 0o600);
  const res = spawnSync('flock', ['-w', '3', '3'], { stdio: ['ignore', 'ignore', 'pipe', fd] });
  if (res.status !== 0) {
    closeSync(fd);
    throw res.error ?? new Error(`Control queue lock for run ${runId} timed out`);
  }
  return () => closeSync(fd);
}

export function saveRunJournal(repoRoot: string, journal: OrchestrationRunJournal): string {
  const redacted = orchestrationRunJournalSchema.parse({
    ...journal,
    waiting_reason: journal.waiting_reason ? redact(journal.waiting_reason) : null,
    failure_reason: journal.failure_reason ? redact(journal.failure_reason) : null,
    updated_at: new Date().toISOString(),
  });
  const path = runJournalPath(repoRoot, redacted.run_id);
  atomicWritePrivateFile(path, `${JSON.stringify(redacted, null, 2)}\n`);
  return path;
}

export function loadRunJournal(repoRoot: string, runId: string): OrchestrationRunJournal | null {
  const path = runJournalPath(repoRoot, runId);
  if (!existsSync(path)) return null;
  return orchestrationRunJournalSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
}

export function loadControlQueue(repoRoot: string, runId: string): RunControlCommand[] {
  const path = runControlQueuePath(repoRoot, runId);
  if (!existsSync(path)) return [];
  return runControlQueueSchema.parse(JSON.parse(readFileSync(path, 'utf8'))).commands;
}

function saveControlQueue(repoRoot: string, runId: string, commands: RunControlCommand[]): void {
  const payload = runControlQueueSchema.parse({ version: 1, run_id: runId, commands });
  atomicWritePrivateFile(runControlQueuePath(repoRoot, runId), `${JSON.stringify(payload, null, 2)}\n`);
}

export function listLocalRunJournals(repoRoot: string): OrchestrationRunJournal[] {
  const dir = resolve(repoRoot, ORCHESTRATION_RUNS_RELATIVE_DIR);
  if (!existsSync(dir)) return [];
  const results: OrchestrationRunJournal[] = [];
  for (const file of readdirSync(dir)) {
    if (!file.endsWith('.json') || file.endsWith('.controls.json')) continue;
    try {
      results.push(orchestrationRunJournalSchema.parse(JSON.parse(readFileSync(join(dir, file), 'utf8'))));
    } catch {
      // Ignore corrupt or unrelated json
    }
  }
  return results.sort((a, b) => b.started_at.localeCompare(a.started_at));
}

export function matchesRunConnection(journal: OrchestrationRunJournal, connection: ConnectionConfig): boolean {
  // An accounts endpoint can move between proxies. Both the stable instance and the account
  // binding must match; local mode has no stable instance and requires the exact URL.
  if (journal.server_url !== connection.server_url && !(journal.instance_id && journal.user_id && journal.credential_id)) return false;
  const keys = ['project_id', 'repo', 'member', 'instance_id', 'user_id', 'membership_id',
    'credential_id', 'repo_binding_version'] as const;
  return keys.every(key => journal[key] === connection[key]);
}

export function hasUnconfirmedStop(j: OrchestrationRunJournal): boolean {
  if (j.pending_server_cancel?.writer_stop_confirmed === false) return true;
  // Older journals only recorded the reason for an interrupted pause/correction.
  return j.stop_unconfirmed ?? (j.state === 'recovery_required' &&
    /无法确认进程树已停止|process stop could not be confirmed|STOP_UNCONFIRMED/i.test(j.waiting_reason ?? ''));
}

export function assertRunIdentity(cwd: string, j: OrchestrationRunJournal, allowOfflineCancel = false) {
  if (!j.server_url && !existsSync(resolve(cwd, '.switchboard/connection.json'))) return;
  let conn: ConnectionConfig;
  try { conn = readConnection(cwd); } catch {
    // A broken connection must not prevent persisting a local stop intent (R18).
    if (allowOfflineCancel) return;
    throw new Error('IDENTITY_MISMATCH: 无法核对运行身份');
  }
  if (!matchesRunConnection(j, conn)) throw new Error('IDENTITY_MISMATCH');
}

export function findActiveLocalRunForChange(repoRoot: string, changeId: string): OrchestrationRunJournal | null {
  const terminal = new Set<WorkflowRunState>(['completed', 'cancelled', 'failed']);
  return listLocalRunJournals(repoRoot).find(j => j.change_id === changeId && !terminal.has(j.state)) ?? null;
}

/**
 * Enqueues a control command into the dedicated `<runId>.controls.json` file (F4).
 * Deduplicates by command `id` (request_id) and NEVER touches the executor's main journal file,
 * eliminating lost updates during active model execution.
 */
export function enqueueRunControlCommand(
  repoRoot: string,
  runId: string,
  cmd: Omit<RunControlCommand, 'status'> & { status?: RunControlCommand['status'] },
): {
  journal: OrchestrationRunJournal;
  command: RunControlCommand;
  duplicate: boolean;
} {
  const unlock = lockControlQueue(repoRoot, runId);
  try {
    const journal = loadRunJournal(repoRoot, runId);
    if (!journal) throw new Error(`RUN_NOT_FOUND: Run ${runId} not found in local journals`);
    assertRunIdentity(repoRoot, journal, cmd.action === 'cancel');
    if (cmd.action !== 'cancel' && hasUnconfirmedStop(journal)) throw new Error('STOP_UNCONFIRMED: 请先核实原执行进程已停止');
    const commands = loadControlQueue(repoRoot, runId);
    const existing = commands.find(c => c.id === cmd.id);
    if (existing) {
      return { journal, command: existing, duplicate: true };
    }
    const expected = cmd.admin_snapshot;
    if (expected && (journal.run_epoch !== expected.epoch || journal.state !== expected.state ||
        journal.requirement_version !== expected.goal || journal.task_definition_version !== expected.task ||
        journal.candidate_sha !== expected.candidate || commands.some(c => c.status === 'accepted' && !c.applied))) {
      throw new Error('后台指令已过期或已有本地指令');
    }
    if (cmd.expected_control_version !== journal.control_version) {
      throw new Error(`STALE_CONTROL_VERSION: expected ${cmd.expected_control_version}, current is ${journal.control_version}`);
    }
    if (['completed', 'cancelled', 'failed'].includes(journal.state)) {
      const rejected: RunControlCommand = runControlCommandSchema.parse({
        ...cmd,
        status: 'rejected',
        status_reason: `Run is already in terminal state "${journal.state}"`,
        applied: true,
        applied_at: new Date().toISOString(),
      });
      commands.push(rejected);
      saveControlQueue(repoRoot, runId, commands);
      throw new Error(`RUN_TERMINAL: Run ${runId} is already in terminal state "${journal.state}"`);
    }
    const accepted = runControlCommandSchema.parse({
      ...cmd,
      status: 'accepted',
      applied: false,
    });
    commands.push(accepted);
    saveControlQueue(repoRoot, runId, commands);
    return { journal, command: accepted, duplicate: false };
  } finally {
    unlock();
  }
}

export function readPendingControlCommands(repoRoot: string, runId: string): RunControlCommand[] {
  const unlock = lockControlQueue(repoRoot, runId);
  try {
    return loadControlQueue(repoRoot, runId).filter(c => c.status === 'accepted' && !c.applied);
  } finally {
    unlock();
  }
}

export function markControlCommandOutcome(
  repoRoot: string,
  runId: string,
  commandId: string,
  status: 'applied' | 'rejected',
  reason?: string,
): void {
  const unlock = lockControlQueue(repoRoot, runId);
  try {
    const commands = loadControlQueue(repoRoot, runId);
    const target = commands.find(c => c.id === commandId);
    if (!target) return;
    target.status = status;
    target.applied = true;
    target.applied_at = new Date().toISOString();
    if (reason) target.status_reason = reason;
    saveControlQueue(repoRoot, runId, commands);
  } finally {
    unlock();
  }
}

export function appendRunEvent(
  journal: OrchestrationRunJournal,
  eventType: string,
  source: string,
  payload: Record<string, unknown> = {},
): RunPendingEvent {
  journal.last_event_seq += 1;
  const ev: RunPendingEvent = {
    run_epoch: journal.run_epoch,
    seq: journal.last_event_seq,
    event_type: eventType,
    source,
    payload: redact(payload),
    created_at: new Date().toISOString(),
    synced: false,
  };
  journal.events.push(ev);
  return ev;
}

export function appendRunCompletion(journal: OrchestrationRunJournal, candidateSha: string): RunPendingEvent {
  return appendRunEvent(journal, 'run.completed', 'local_executor', {
    candidate_sha: candidateSha,
    candidate_branch: journal.candidate_branch,
    repair_rounds: journal.budget_usage.repairs,
  });
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Returns true if this run was registered with (or bound to) a Switchboard server,
 * independent of whether `.switchboard/connection.json` is currently readable (R18).
 */
export function localPreflightOnly(j:OrchestrationRunJournal) {
  return j.restricted_transport==='online_proposal' && !j.server_registered && !j.executor_session_id &&
    !j.lease_id && !j.worktree_path && !j.candidate_sha && !j.steps.length && j.budget_usage.model_tasks===0 &&
    j.events.length===1 && j.events[0]?.event_type==='run.preflight_blocked';
}

export function isRunServerRegistered(journal: OrchestrationRunJournal): boolean {
  if (localPreflightOnly(journal)) return false;
  if (journal.server_registered) return true;
  if (journal.executor_session_id) return true;
  if (journal.server_url) {
    // Only consider a pre-seeded queued run unregistered if it has never started any session, step, or server event
    if (journal.state === 'queued' && journal.steps.length === 0 && journal.events.length === 0) {
      return false;
    }
    return true;
  }
  return false;
}

/**
 * Computes the next strictly positive (>= 1) monotonic attempt number for a given
 * (phase, subtaskId) across all historical steps in the run journal (R11).
 * Independent from repair budget counters so pause/resume retries NEVER produce attempt <= 0.
 */
export function nextStepAttempt(
  journal: OrchestrationRunJournal,
  phase: RunStepRecord['phase'],
  subtaskId = '',
): number {
  let maxAttempt = 0;
  for (const s of journal.steps) {
    if (s.phase === phase && s.subtask_id === subtaskId && s.attempt > maxAttempt) {
      maxAttempt = s.attempt;
    }
  }
  return maxAttempt + 1;
}
