import { and, eq, inArray, isNull } from 'drizzle-orm';
import type { QueryDatabase } from '../db/client.js';
import * as t from '../db/schema.js';
import { DomainError, type Actor, type Verification } from './contracts.js';
import type { Management } from './management.js';
import { publish } from './reliability.js';

const openDecisionStatuses = ['negotiating', 'deferred', 'needs_input'];

export type CompletionCheckInput = {
  db: QueryDatabase;
  actor: Actor;
  management: Management;
  clock: () => Date;
  change: t.Change;
  goal: typeof t.goals.$inferSelect;
  sessionId: string;
  expectedVersion: number;
  leaseId?: string;
  leaseEpoch?: number;
  verification?: Omit<Verification, 'source'>;
  allowFromStatus?: string[];
  /**
   * ONLY true when atomically completing an integrated child subtask inside the same
   * transaction where the parent change's active primary lease was already verified.
   */
  skipLeaseCheck?: boolean;
  validatedWorkflowEvidence?: boolean;
};

export async function loadBlockingDecisions(db: QueryDatabase, actor: Actor, change: t.Change) {
  return db.select({ decision: t.decisions })
    .from(t.decisionImpacts)
    .innerJoin(t.decisions, eq(t.decisions.id, t.decisionImpacts.decision_id))
    .where(and(
      actor.account ? eq(t.decisions.project_id, change.project_id) : eq(t.decisions.repo, actor.repo),
      eq(t.decisionImpacts.change_id, change.id),
      eq(t.decisions.urgency, 'blocking'),
      inArray(t.decisions.status, openDecisionStatuses),
    ));
}

/**
 * Unified domain completion validator shared by both ordinary `switchboard_report_progress`
 * and atomic orchestrated `switchboard_report_run(operation='complete')`.
 */
export async function validateChangeCompletion(input: CompletionCheckInput): Promise<{
  verified: Verification;
  isolation: NonNullable<Omit<Verification, 'source'>['isolated_decisions']>;
}> {
  const { db, actor, management, change, goal, sessionId, expectedVersion, leaseId, leaseEpoch, verification } = input;

  await management.ready(goal);
  if ((change.acceptance_contract || goal.acceptance_contract) && !input.validatedWorkflowEvidence) {
    throw new DomainError('VERIFICATION_REQUIRED','受限工作必须通过编排事务验证规则和执行历史',409);
  }

  if (change.lifecycle === 'managed') {
    if (!input.skipLeaseCheck) {
      await management.requireLease(change, sessionId, leaseId, leaseEpoch);
    }
    if (change.goal_definition_version !== goal.definition_version) {
      throw new DomainError('REPLAN_REQUIRED', 'Task must be updated against the current goal definition before completion', 409);
    }
    const [view] = await management.workViews([change]);
    if (view?.blocked_reasons.length) {
      throw new DomainError('WORK_BLOCKED', view.blocked_reasons.join(', '), 409);
    }
  }

  if (expectedVersion !== change.version) {
    throw new DomainError('STALE_VERSION', `Refresh context; current version is ${change.version}`, 409);
  }

  const allowedSource = input.allowFromStatus ?? ['verifying'];
  if (!allowedSource.includes(change.status)) {
    throw new DomainError('INVALID_TRANSITION', `Cannot change ${change.status} to completed`, 409);
  }

  const blockers = (await loadBlockingDecisions(db, actor, change)).map(row => row.decision);
  if (blockers.some(d => d.status === 'needs_input')) {
    throw new DomainError('GOAL_INPUT_REQUIRED', 'Goal boundary or missing information needs input', 409);
  }
  if (blockers.some(d => d.status === 'negotiating')) {
    throw new DomainError('COORDINATION_PENDING', 'Affected changes must review the blocking decision', 409);
  }

  const deferredIds = blockers.filter(d => d.status === 'deferred').map(d => d.id);
  const isolation = verification?.isolated_decisions ?? [];
  if (
    isolation.some(i => !deferredIds.includes(i.decision_id)) ||
    new Set(isolation.map(i => i.decision_id)).size !== isolation.length
  ) {
    throw new DomainError('INVALID_ISOLATION', 'Isolation evidence must uniquely reference corresponding deferred blockers');
  }
  if (deferredIds.some(id => !isolation.some(i => i.decision_id === id))) {
    throw new DomainError('ISOLATION_REQUIRED', 'Provide isolation or degradation evidence for every deferred blocker', 409);
  }

  const acceptance = change.lifecycle === 'managed' ? change.task_acceptance : goal.acceptance;
  if (
    change.lifecycle === 'managed' &&
    (verification?.definition_version !== change.definition_version ||
      verification?.goal_definition_version !== goal.definition_version)
  ) {
    throw new DomainError('VERIFICATION_REQUIRED', 'Verification must match current task and goal definitions');
  }
  if (
    !verification ||
    verification.result !== 'passed' ||
    verification.criteria.length !== acceptance.length ||
    new Set(verification.criteria.map(c => c.index)).size !== acceptance.length ||
    verification.criteria.some(c => !c.passed || c.index < 0 || c.index >= acceptance.length || !c.evidence.trim())
  ) {
    throw new DomainError('VERIFICATION_REQUIRED', 'Completion requires a passing SHA-specific verification for every acceptance criterion');
  }

  return {
    verified: { ...verification, source: 'agent_report' },
    isolation,
  };
}

export async function recordCompletionIsolationAndReleaseLease(params: {
  db: QueryDatabase;
  actor: Actor;
  clock: () => Date;
  change: t.Change;
  sessionId: string;
  verified: Verification;
  isolation: NonNullable<Omit<Verification, 'source'>['isolated_decisions']>;
  releaseReason: string;
}) {
  const { db, actor, clock, change, sessionId, verified, isolation, releaseReason } = params;
  for (const isolated of isolation) {
    await publish(db, actor, 'decision.scope_isolated', isolated.decision_id, {
      change_id: change.id,
      session_id: sessionId,
      ...isolated,
      source: 'agent_report',
      head_sha: verified.head_sha,
    }, clock);
  }
  if (change.lifecycle === 'managed') {
    await db.update(t.claims)
      .set({ released_at: clock().toISOString(), release_reason: releaseReason })
      .where(and(
        eq(t.claims.project_id, change.project_id),
        eq(t.claims.change_id, change.id),
        eq(t.claims.session_id, sessionId),
        isNull(t.claims.released_at),
      ));
  }
}
