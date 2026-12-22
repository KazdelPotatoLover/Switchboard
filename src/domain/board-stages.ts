import type { WorkflowStepRow } from '../db/schema.js';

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
  attempts: number; failures: number; participants: Participant[];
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

function result(step: BoardStep, run: BoardRun, active: boolean) {
  if (step.status === 'running') {
    const current = active && step.run_epoch === run.epoch &&
      (run.state === step.phase || (run.state === 'implementing' && step.phase === 'repairing'));
    return !current ? 'inactive' : step.reconnecting ? 'reconnecting' : 'running';
  }
  if (step.status !== 'completed') return step.status;
  if (step.phase === 'testing') {
    if (step.runtime_kind !== 'deterministic_process' || !step.passed || !step.candidate_sha) return 'unconfirmed';
    return step.run_epoch === run.epoch && step.candidate_sha === run.candidate &&
      step.input_version === run.requirement && step.task_definition_version === run.taskVersion ? 'passed' : 'outdated';
  }
  if (step.phase === 'code_review' || step.phase === 'plan_review') {
    const allowed = step.phase === 'code_review'
      ? ['pass', 'changes_requested', 'missing_evidence', 'policy_violation', 'needs_input']
      : ['approve', 'revise', 'needs_input'];
    return step.verdict && allowed.includes(step.verdict) ? step.verdict : 'unconfirmed';
  }
  return 'completed';
}

// Steps are read in (epoch, started_at, id) order. The first occurrence orders
// the stages, while the last attempt determines the displayed result.
export function summarizeStages(steps: BoardStep[], run: BoardRun, active: boolean) {
  const models = new Map<string, Participant>();
  const groups = new Map<string, Stage>();
  for (const step of steps) {
    const key = JSON.stringify([step.subtask_id, step.phase]);
    const model = verifiedParticipant(step);
    const stage: Stage = groups.get(key) ?? {
      phase: step.phase, subtask_id: step.subtask_id, attempts: 0, failures: 0, participants: [],
      step_id: step.id, run_epoch: step.run_epoch, executor: 'model', last_verified_model: null, result: '',
    };
    stage.attempts++;
    if (['failed', 'interrupted'].includes(step.status)) stage.failures++;
    stage.step_id = step.id;
    stage.run_epoch = step.run_epoch;
    stage.executor = step.runtime_kind === 'deterministic_process' ? 'local' : 'model';
    stage.result = result(step, run, active);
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
