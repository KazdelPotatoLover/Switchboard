import type { OrchestrationRunJournal } from './journal.js';
import {
  auditArtifactSchema,
  implementationArtifactSchema,
  planArtifactSchema,
  planReviewArtifactSchema,
  type AuditArtifact,
  type ImplementationArtifact,
  type PlanArtifact,
  type RequirementSnapshot,
  type TestReportArtifact,
} from './types.js';

export type ReconstructedRunState = {
  plan: PlanArtifact | null;
  planReviewApproved: boolean;
  hasImplementedCurrentVersion: boolean;
  pendingRepairMode: boolean;
  lastTestReport: TestReportArtifact | null;
  lastAudit: AuditArtifact | null;
  implArtifacts: ImplementationArtifact[];
  ambiguousRunningSteps: {
    step_id: string;
    run_epoch: number;
    phase: string;
    attempt: number;
    subtask_id: string;
  }[];
  planAttempt: number;
  implAttempt: number;
  testAttempt: number;
  auditAttempt: number;
};

/**
 * Reconstructs safe resumable state from the run journal while strictly enforcing:
 * - Both goal `requirement_version` AND `task_definition_version` must match.
 * - A newer failed/interrupted step ALWAYS invalidates earlier passing steps of the same phase.
 * - `plan_review` requires `verdict === 'approve'` on the latest attempt.
 * - `parallel_split` NEVER marks implementation done until ALL planned subtasks are integrated.
 * - `pendingRepairMode` is derived strictly from failing test/audit outcomes or interrupted `repairing` steps (R11),
 *   NEVER from `implAttempt > 1`!
 * - Detects ambiguous crashed `running` steps so resume can reconcile before re-dispatching (Spec #1).
 */
export function reconstructResumeState(params: {
  journal: OrchestrationRunJournal;
  requirement: RequirementSnapshot;
  worktreeHead: string;
  worktreeFingerprint: string;
  serverSteps?: {
    id: string;
    run_epoch: number;
    phase: string;
    attempt: number;
    subtask_id: string;
    status: string;
    input_version: number;
    task_definition_version?: number;
    candidate_sha: string | null;
    artifact_summary: Record<string, unknown>;
  }[];
}): ReconstructedRunState {
  const { journal, requirement, worktreeHead, worktreeFingerprint, serverSteps } = params;
  const targetGoalVer = requirement.requirement_version;
  const targetTaskVer = requirement.task_definition_version ?? journal.task_definition_version ?? 1;

  // Hydrate any locally `running` step that actually finished on the server before local disk write (Spec #1)
  if (serverSteps?.length) {
    const serverById = new Map(serverSteps.map(s => [s.id, s]));
    for (const localStep of journal.steps) {
      if (localStep.status === 'running') {
        const remote = serverById.get(localStep.id);
        if (remote && remote.status !== 'running') {
          localStep.status = remote.status as typeof localStep.status;
          localStep.artifact_summary = remote.artifact_summary ?? localStep.artifact_summary;
          localStep.candidate_sha = remote.candidate_sha ?? localStep.candidate_sha;
        }
      }
    }
  }

  let plan: PlanArtifact | null = null;
  let planReviewApproved = false;
  let hasSerialImpl = false;
  let pendingRepairMode = false;
  let lastTestReport: TestReportArtifact | null = null;
  let lastAudit: AuditArtifact | null = null;
  const implArtifacts: ImplementationArtifact[] = [];
  const ambiguousRunningSteps: ReconstructedRunState['ambiguousRunningSteps'] = [];

  let planAttempt = 0;
  let implAttempt = 0;
  let testAttempt = 0;
  let auditAttempt = 0;

  // Sort chronologically across epochs and attempts so later failures always supersede earlier passes
  const ordered = [...journal.steps].sort((a, b) => {
    if (a.run_epoch !== b.run_epoch) return a.run_epoch - b.run_epoch;
    if (a.started_at !== b.started_at) return a.started_at.localeCompare(b.started_at);
    return a.attempt - b.attempt;
  });

  for (const s of ordered) {
    if (s.phase === 'planning') planAttempt = Math.max(planAttempt, s.attempt);
    if (s.phase === 'implementing' || s.phase === 'repairing') implAttempt = Math.max(implAttempt, s.attempt);
    if (s.phase === 'testing') testAttempt = Math.max(testAttempt, s.attempt);
    if (s.phase === 'code_review') auditAttempt = Math.max(auditAttempt, s.attempt);

    const stepTaskVer = s.task_definition_version ?? 1;
    const versionMatches = s.input_version === targetGoalVer && stepTaskVer === targetTaskVer;

    if (s.status === 'running' && versionMatches && s.phase !== 'testing') {
      ambiguousRunningSteps.push({
        step_id: s.id,
        run_epoch: s.run_epoch,
        phase: s.phase,
        attempt: s.attempt,
        subtask_id: s.subtask_id,
      });
    }

    if (s.phase === 'planning' && s.subtask_id === '') {
      if (s.status === 'completed' && versionMatches) {
        const parsed = planArtifactSchema.safeParse(s.artifact_summary);
        plan = parsed.success ? parsed.data : null;
      } else if (versionMatches) {
        plan = null;
      }
    } else if (s.phase === 'plan_review') {
      if (s.status === 'completed' && versionMatches) {
        const parsed = planReviewArtifactSchema.safeParse(s.artifact_summary);
        planReviewApproved = Boolean(parsed.success && parsed.data.verdict === 'approve');
      } else {
        planReviewApproved = false;
      }
    } else if (s.phase === 'implementing' || s.phase === 'repairing') {
      if (s.status === 'completed' && versionMatches) {
        const parsed = implementationArtifactSchema.safeParse(s.artifact_summary);
        if (parsed.success) {
          implArtifacts.push(parsed.data);
          if (journal.template !== 'parallel_split' && s.subtask_id === '') {
            hasSerialImpl = true;
            pendingRepairMode = false;
            lastTestReport = null;
            lastAudit = null;
          }
        }
      } else if (versionMatches && journal.template !== 'parallel_split' && s.subtask_id === '') {
        hasSerialImpl = false;
        if (s.phase === 'repairing') {
          pendingRepairMode = true;
        }
      }
    } else if (s.phase === 'testing') {
      if (s.status === 'completed' && versionMatches) {
        const tr = s.artifact_summary as TestReportArtifact;
        const missing = Array.isArray(tr.missing_criteria_indices) ? tr.missing_criteria_indices : [];
        if (
          tr.overall_passed &&
          missing.length === 0 &&
          tr.candidate_sha === worktreeHead &&
          (!tr.worktree_fingerprint || tr.worktree_fingerprint === worktreeFingerprint)
        ) {
          lastTestReport = tr;
          pendingRepairMode = false;
        } else {
          lastTestReport = null;
          if (!tr.overall_passed && missing.length === 0) {
            pendingRepairMode = true;
            hasSerialImpl = false;
          }
        }
      } else {
        // Newer failed or interrupted test step ALWAYS invalidates prior passing test!
        lastTestReport = null;
        if (s.status === 'failed' && versionMatches && s.failure_code !== 'missing_evidence') {
          const tr = s.artifact_summary as Partial<TestReportArtifact> | undefined;
          const missing = Array.isArray(tr?.missing_criteria_indices) ? tr.missing_criteria_indices : [];
          if (missing.length === 0) {
            pendingRepairMode = true;
            hasSerialImpl = false;
          }
        }
      }
    } else if (s.phase === 'code_review') {
      if (s.status === 'completed' && versionMatches) {
        const parsed = auditArtifactSchema.safeParse(s.artifact_summary);
        if (
          parsed.success &&
          parsed.data.verdict === 'pass' &&
          parsed.data.reviewed_sha === worktreeHead &&
          s.candidate_sha === worktreeHead
        ) {
          lastAudit = parsed.data;
          pendingRepairMode = false;
        } else {
          lastAudit = null;
          if (parsed.success && parsed.data.verdict === 'changes_requested') {
            pendingRepairMode = true;
            hasSerialImpl = false;
          }
        }
      } else {
        // Newer failed, interrupted, or changes_requested audit ALWAYS invalidates prior pass!
        lastAudit = null;
      }
    }
  }

  // For parallel_split, implementation is ONLY complete when ALL planned subtasks have been integrated!
  const hasParallelImpl =
    journal.template === 'parallel_split' &&
    journal.parallel_subtasks.length > 0 &&
    journal.parallel_subtasks.every(st => st.status === 'integrated' || st.status === 'completed');

  return {
    plan,
    planReviewApproved,
    hasImplementedCurrentVersion: journal.template === 'parallel_split' ? hasParallelImpl : hasSerialImpl,
    pendingRepairMode,
    lastTestReport,
    lastAudit,
    implArtifacts,
    ambiguousRunningSteps,
    planAttempt,
    implAttempt,
    testAttempt,
    auditAttempt,
  };
}
