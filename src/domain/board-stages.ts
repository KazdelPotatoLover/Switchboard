import { sql } from 'drizzle-orm';
import { workflowSteps as s, type WorkflowStepRow } from '../db/schema.js';

// Both the atlas and detail query use the same evidence test. Only return the
// boolean, never command excerpts. A list of commands is not a count of cases.
export const passedTestEvidence = sql<boolean>`case when ${s.phase} = 'testing' and
    jsonb_typeof(${s.artifact_summary}->'commands') = 'array' then coalesce(
    ${s.artifact_summary}->'overall_passed' = 'true'::jsonb and
    ${s.artifact_summary}->>'candidate_sha' = ${s.candidate_sha} and
    ${s.artifact_summary}->'missing_criteria_indices' = '[]'::jsonb and
    jsonb_array_length(${s.artifact_summary}->'commands') > 0 and not exists (
      select 1 from jsonb_array_elements(${s.artifact_summary}->'commands') cmd
      where not (cmd @> '{"passed":true,"exit_code":0,"timed_out":false}'::jsonb)
    ), false) else false end`;

// Deliberately narrower than the private run report. Never serialize an artifact,
// requested model, failure message or provider configuration into the atlas.
export type BoardStep = Pick<WorkflowStepRow, 'id' | 'project_id' | 'run_id' | 'run_epoch' | 'phase' |
  'subtask_id' | 'status' | 'runtime_kind' | 'provider_id' | 'actual_model' | 'model_verified' |
  'candidate_sha' | 'input_version' | 'task_definition_version'> & {
    verdict: string | null; passed: boolean; reconnecting: boolean;
  };

type Participant = { provider_id: string; model: string };
type Stage = {
  phase: string; subtask_id: string; step_id: string; run_epoch: number;
  attempts: number; failures: number; retries: number; participants: Participant[];
  executor: 'local' | 'model'; last_verified_model: string | null; result: string;
};

export function verifiedParticipant(step: BoardStep): Participant | null {
  if (step.phase === 'testing' || step.runtime_kind === 'deterministic_process' ||
      !step.model_verified || !step.actual_model?.trim()) return null;
  return { provider_id: step.provider_id, model: step.actual_model.trim() };
}

type BoardRun = {
  epoch: number; state: string; candidate: string | null; requirement: number; taskVersion: number;
};

export function testResult(step: Pick<BoardStep, 'runtime_kind' | 'passed' | 'candidate_sha' | 'run_epoch' |
  'input_version' | 'task_definition_version' | 'status'>, run: BoardRun) {
  if (step.status !== 'completed' || step.runtime_kind !== 'deterministic_process' ||
      !step.passed || !step.candidate_sha) return 'unconfirmed';
  return step.run_epoch === run.epoch && step.candidate_sha === run.candidate &&
    step.input_version === run.requirement && step.task_definition_version === run.taskVersion ? 'passed' : 'outdated';
}

function result(step: BoardStep, run: BoardRun, active: boolean) {
  if (step.status === 'running') {
    const current = active && step.run_epoch === run.epoch &&
      (run.state === step.phase || (run.state === 'implementing' && step.phase === 'repairing'));
    return !current ? 'inactive' : step.reconnecting ? 'reconnecting' : 'running';
  }
  if (step.status !== 'completed') return step.status;
  if (step.phase === 'testing') return testResult(step, run);
  if (step.phase === 'code_review' || step.phase === 'plan_review') {
    if (step.phase === 'code_review' && step.verdict === 'pass' &&
        (!step.candidate_sha || step.candidate_sha !== run.candidate || step.run_epoch !== run.epoch ||
         step.input_version !== run.requirement || step.task_definition_version !== run.taskVersion)) return 'outdated';
    const allowed = step.phase === 'code_review'
      ? ['pass', 'changes_requested', 'missing_evidence', 'policy_violation', 'needs_input']
      : ['approve', 'revise', 'needs_input'];
    return step.verdict && allowed.includes(step.verdict) ? step.verdict : 'unconfirmed';
  }
  return 'completed';
}

// Steps are read in (epoch, started_at, id) order. The first occurrence orders
// the stages, while the last attempt determines the displayed result.
export function summarizeStages(steps: BoardStep[], run: BoardRun, active: boolean, retries?: Map<string, number>) {
  const models = new Map<string, Participant>();
  const groups = new Map<string, Stage>();
  const revisions = new Set<string>();
  for (const step of steps) {
    const key = JSON.stringify([step.subtask_id, step.phase]);
    const model = verifiedParticipant(step);
    const stage: Stage = groups.get(key) ?? {
      phase: step.phase, subtask_id: step.subtask_id, attempts: 0, failures: 0, retries: 0, participants: [],
      step_id: step.id, run_epoch: step.run_epoch, executor: 'model', last_verified_model: null, result: '',
    };
    stage.attempts++;
    stage.retries += retries?.get(step.run_id + ':' + step.run_epoch + ':' + step.id) ?? 0;
    if (['failed', 'interrupted'].includes(step.status)) stage.failures++;
    stage.step_id = step.id;
    stage.run_epoch = step.run_epoch;
    stage.executor = step.runtime_kind === 'deterministic_process' ? 'local' : 'model';
    stage.result = result(step, run, active && step === steps.at(-1));
    if (step.phase === 'plan_review' && stage.result === 'revise') revisions.add(step.subtask_id);
    if (step.phase === 'planning' && stage.result === 'completed' && revisions.delete(step.subtask_id)) stage.result = 'revised';
    stage.last_verified_model = model?.model ?? null;
    if (model) {
      const id = JSON.stringify([model.provider_id, model.model]);
      if (!models.has(id)) models.set(id, model);
      const participant = models.get(id)!;
      if (!stage.participants.includes(participant)) stage.participants.push(participant);
    }
    groups.set(key, stage);
  }
  return { participants: [...models.values()], verified_model_count: models.size, stages: [...groups.values()] };
}
