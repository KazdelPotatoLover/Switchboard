import { spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import { atomicWritePrivateFile } from '../client/connection.js';
import { redact } from '../domain/contracts.js';
import { WORKFLOW_RUN_STATES, WORKFLOW_TEMPLATES, type WorkflowRunState } from './types.js';

export const ORCHESTRATION_RUNS_RELATIVE_DIR = join('.preflight', 'orchestration-runs');

export const runStepRecordSchema = z.object({
  id: z.uuid(),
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
  status: z.enum(['running', 'completed', 'failed', 'interrupted', 'waiting_input', 'skipped']),
  artifact_summary: z.record(z.string(), z.unknown()).default({}),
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
  reason: z.string().max(1000).optional(),
  correction: z.object({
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
  applied: z.boolean().default(false),
}).strict();
export type RunControlCommand = z.infer<typeof runControlCommandSchema>;

export const orchestrationRunJournalSchema = z.object({
  version: z.literal(1),
  run_id: z.uuid(),
  server_url: z.string().optional(),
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
  base_sha: z.string().min(7),
  candidate_branch: z.string().nullable().default(null),
  candidate_sha: z.string().nullable().default(null),
  worktree_path: z.string().nullable().default(null),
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
  allowed_write_paths: z.array(z.string()).default([]),
  prohibited_changes: z.array(z.string()).default([]),
  provider_sessions: z.record(z.string(), z.string()).default({}),
  last_event_seq: z.number().int().min(0).default(0),
  steps: z.array(runStepRecordSchema).default([]),
  events: z.array(runPendingEventSchema).default([]),
  pending_controls: z.array(runControlCommandSchema).default([]),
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

export function listLocalRunJournals(repoRoot: string): OrchestrationRunJournal[] {
  const dir = resolve(repoRoot, ORCHESTRATION_RUNS_RELATIVE_DIR);
  if (!existsSync(dir)) return [];
  const results: OrchestrationRunJournal[] = [];
  for (const file of readdirSync(dir)) {
    if (!file.endsWith('.json')) continue;
    try {
      results.push(orchestrationRunJournalSchema.parse(JSON.parse(readFileSync(join(dir, file), 'utf8'))));
    } catch {
      // Ignore corrupt or foreign non-journal json
    }
  }
  return results.sort((a, b) => b.started_at.localeCompare(a.started_at));
}

export function findActiveLocalRunForChange(repoRoot: string, changeId: string): OrchestrationRunJournal | null {
  const terminal = new Set<WorkflowRunState>(['completed', 'cancelled', 'failed']);
  return listLocalRunJournals(repoRoot).find(j => j.change_id === changeId && !terminal.has(j.state)) ?? null;
}

export function enqueueRunControlCommand(repoRoot: string, runId: string, cmd: RunControlCommand): OrchestrationRunJournal {
  const unlock = lockRunJournal(repoRoot, `ctrl-${runId}`);
  try {
    const journal = loadRunJournal(repoRoot, runId);
    if (!journal) throw new Error(`Run ${runId} not found in local journals`);
    if (cmd.expected_control_version !== journal.control_version) {
      throw new Error(`STALE_CONTROL_VERSION: expected ${cmd.expected_control_version}, current is ${journal.control_version}`);
    }
    const existing = journal.pending_controls.find(c => c.id === cmd.id);
    if (existing) return journal;
    journal.pending_controls.push(runControlCommandSchema.parse(cmd));
    saveRunJournal(repoRoot, journal);
    return journal;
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
