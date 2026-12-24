import type { OrchestrationRunJournal, ReplayCheckpoint } from './journal.js';
import {
  auditArtifactSchema,
  implementationArtifactSchema,
  isTestEnvironmentFailure,
  planArtifactSchema,
  planReviewArtifactSchema,
  testReportArtifactSchema,
  type AuditArtifact,
  type ImplementationArtifact,
  type PlanArtifact,
  type RequirementSnapshot,
  type TestReportArtifact,
} from './types.js';

export function reconcileReplay(record:ReplayCheckpoint, key:string, actual:string|null) {
  if (record.key !== key || !record.sha || ['dispatched','validated'].includes(record.phase)) throw new Error('recovery_required');
  if (actual === record.sha) return 'already_applied';
  if (!actual && record.phase === 'import_pending') return 'publish_pending';
  throw new Error('candidate_conflict');
}

export function previousAudit(j:OrchestrationRunJournal, sha:string, fingerprint:string) {
  const step=j.steps.filter(s=>['testing','code_review','implementing','repairing'].includes(s.phase)).at(-1);
  if (!step || step.phase!=='code_review' || step.status!=='completed' || step.candidate_sha!==sha ||
      step.input_version!==j.requirement_version || step.task_definition_version!==j.task_definition_version ||
      (step.audit_binding && step.audit_binding.fingerprint!==fingerprint)) return;
  const parsed=auditArtifactSchema.safeParse(step.artifact_summary);
  if (parsed.success && sha.startsWith(parsed.data.reviewed_sha)) return {audit:parsed.data,seen:step.audit_binding?.evidence_ids ?? [],stepId:step.id};
}

export type UnapprovedFailureInfo = {
  trigger: 'test_failure' | 'audit_changes_requested';
  step_id: string;
  reason: string;
};

export type ReconstructedRunState = {
  plan: PlanArtifact | null;
  planReviewApproved: boolean;
  hasImplementedCurrentVersion: boolean;
  /** True ONLY when an already-budgeted & approved repair round was interrupted and may safely continue without double-charging budget (R23). */
  approvedInterruptedRepair: boolean;
  /** Present when the latest test or audit failed on the current worktree state and NO repair round has been budgeted/approved yet (R23). */
  unapprovedFailure: UnapprovedFailureInfo | null;
  lastTestReport: TestReportArtifact | null;
  /** Latest failing test report on current definitions so approved repairs always receive full failure context (R23). */
  lastFailedTestReport: TestReportArtifact | null;
  lastAudit: AuditArtifact | null;
  /** Latest changes_requested audit on current definitions so approved repairs always receive full audit issues (R23). */
  lastChangesRequestedAudit: AuditArtifact | null;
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
 * - Strictly separates an ALREADY-APPROVED interrupted repair round (`approvedInterruptedRepair`)
 *   from an UNAPPROVED test/audit failure (`unapprovedFailure`) so exhausted budgets NEVER dispatch repair models (R23).
 * - Preserves `lastFailedTestReport` and `lastChangesRequestedAudit` across resume so repairs receive failure context (R23).
 * - Detects manual worktree edits after a failed test/audit (HEAD/fingerprint changed) so user-fixed code re-tests directly with 0 repair calls.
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
  let legacyInterruptedRepair = false;
  let unapprovedFailure: UnapprovedFailureInfo | null = null;
  let lastTestReport: TestReportArtifact | null = null;
  let lastFailedTestReport: TestReportArtifact | null = null;
  let lastAudit: AuditArtifact | null = null;
  let lastChangesRequestedAudit: AuditArtifact | null = null;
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

  const activeRepairTriggerStep = journal.active_repair_round
    ? ordered.find(s => s.id === journal.active_repair_round!.trigger_step_id)
    : undefined;
  let hasDurableApprovedRepair = Boolean(
    journal.active_repair_round &&
    (!activeRepairTriggerStep ||
      (activeRepairTriggerStep.input_version === targetGoalVer &&
        (activeRepairTriggerStep.task_definition_version ?? 1) === targetTaskVer)),
  );
  let sawActiveRepairTrigger = !activeRepairTriggerStep;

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

    if (activeRepairTriggerStep && s.id === activeRepairTriggerStep.id) {
      sawActiveRepairTrigger = true;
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
      const isMainWorktreeStep = s.subtask_id === '' && (journal.template !== 'parallel_split' || s.phase === 'repairing');
      if (s.status === 'completed' && versionMatches) {
        const parsed = implementationArtifactSchema.safeParse(s.artifact_summary);
        if (parsed.success) {
          implArtifacts.push(parsed.data);
          if (isMainWorktreeStep) {
            if (journal.template !== 'parallel_split') hasSerialImpl = true;
            legacyInterruptedRepair = false;
            if (s.phase === 'repairing' && sawActiveRepairTrigger) {
              hasDurableApprovedRepair = false;
            }
            unapprovedFailure = null;
            lastTestReport = null;
            lastFailedTestReport = null;
            lastAudit = null;
            lastChangesRequestedAudit = null;
          }
        }
      } else if (versionMatches && isMainWorktreeStep) {
        if (journal.template !== 'parallel_split') hasSerialImpl = false;
        if (s.phase === 'repairing' && s.status === 'interrupted' && journal.budget_usage.repairs >= 1) {
          legacyInterruptedRepair = true;
          unapprovedFailure = null;
        }
      }
    } else if (s.phase === 'testing') {
      if (s.status === 'completed' && versionMatches) {
        const parsedTest = testReportArtifactSchema.safeParse(s.artifact_summary);
        const tr = parsedTest.success ? parsedTest.data : (s.artifact_summary as TestReportArtifact);
        const missing = Array.isArray(tr.missing_criteria_indices) ? tr.missing_criteria_indices : [];
        const matchesWorktree =
          tr.candidate_sha === worktreeHead &&
          (!tr.worktree_fingerprint || tr.worktree_fingerprint === worktreeFingerprint);
        if (tr.overall_passed && missing.length === 0 && matchesWorktree) {
          lastTestReport = tr;
          lastFailedTestReport = null;
          unapprovedFailure = null;
          legacyInterruptedRepair = false;
        } else {
          lastTestReport = null;
          if (!tr.overall_passed && missing.length === 0) {
            if (parsedTest.success) lastFailedTestReport = parsedTest.data;
            if (matchesWorktree) {
              unapprovedFailure = {
                trigger: 'test_failure',
                step_id: s.id,
                reason: s.failure_message ?? 'Local tests failed',
              };
            } else {
              // User manually modified code in the worktree since the failed test -> re-test directly with 0 repair calls!
              unapprovedFailure = null;
            }
          }
        }
      } else {
        // Newer failed or interrupted test step ALWAYS invalidates prior passing test!
        lastTestReport = null;
        // A setup failure invalidates the test result but is not a request to edit the candidate.
        if (s.status === 'failed' && versionMatches && s.failure_code !== 'missing_evidence' && !isTestEnvironmentFailure(s.failure_code)) {
          const parsedTest = testReportArtifactSchema.safeParse(s.artifact_summary);
          const tr = parsedTest.success ? parsedTest.data : (s.artifact_summary as Partial<TestReportArtifact> | undefined);
          const missing = Array.isArray(tr?.missing_criteria_indices) ? tr.missing_criteria_indices : [];
          if (missing.length === 0) {
            if (parsedTest.success) lastFailedTestReport = parsedTest.data;
            const stepSha = tr?.candidate_sha ?? s.candidate_sha;
            const stepFp = tr?.worktree_fingerprint;
            const matchesWorktree =
              (!stepSha || stepSha === worktreeHead) &&
              (!stepFp || stepFp === worktreeFingerprint);
            if (matchesWorktree) {
              unapprovedFailure = {
                trigger: 'test_failure',
                step_id: s.id,
                reason: s.failure_message ?? 'Local tests failed',
              };
            } else {
              unapprovedFailure = null;
            }
          }
        }
      }
    } else if (s.phase === 'code_review') {
      if (s.status === 'completed' && versionMatches) {
        const parsed = auditArtifactSchema.safeParse(s.artifact_summary);
        if (
          parsed.success &&
          parsed.data.verdict === 'pass' &&
          (!journal.acceptance_contract || s.audit_binding?.fingerprint===worktreeFingerprint) &&
          parsed.data.reviewed_sha === worktreeHead &&
          s.candidate_sha === worktreeHead
        ) {
          lastAudit = parsed.data;
          lastChangesRequestedAudit = null;
          unapprovedFailure = null;
          legacyInterruptedRepair = false;
        } else {
          lastAudit = null;
          if (parsed.success && parsed.data.verdict === 'changes_requested') {
            lastChangesRequestedAudit = parsed.data;
            const matchesWorktree = parsed.data.reviewed_sha === worktreeHead && (!s.candidate_sha || s.candidate_sha === worktreeHead);
            if (matchesWorktree) {
              unapprovedFailure = {
                trigger: 'audit_changes_requested',
                step_id: s.id,
                reason: parsed.data.summary,
              };
            } else {
              unapprovedFailure = null;
            }
          }
        }
      } else {
        // Newer failed, interrupted, or changes_requested audit ALWAYS invalidates prior pass!
        lastAudit = null;
      }
    }
  }

  const approvedInterruptedRepair = hasDurableApprovedRepair || legacyInterruptedRepair;
  if (approvedInterruptedRepair) {
    unapprovedFailure = null;
  }

  // For parallel_split, implementation is ONLY complete when ALL planned subtasks have been integrated!
  const hasParallelImpl =
    journal.template === 'parallel_split' &&
    journal.parallel_subtasks.length > 0 &&
    journal.parallel_subtasks.every(st => st.status === 'integrated' || st.status === 'completed');

  return {
    plan,
    planReviewApproved,
    hasImplementedCurrentVersion: (journal.template === 'parallel_split' ? hasParallelImpl : hasSerialImpl) && !approvedInterruptedRepair,
    approvedInterruptedRepair,
    unapprovedFailure,
    lastTestReport,
    lastFailedTestReport,
    lastAudit,
    lastChangesRequestedAudit,
    implArtifacts,
    ambiguousRunningSteps,
    planAttempt,
    implAttempt,
    testAttempt,
    auditAttempt,
  };
}
