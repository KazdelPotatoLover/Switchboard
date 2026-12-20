import { createHash, randomUUID } from 'node:crypto';
import { and, asc, desc, eq, notInArray } from 'drizzle-orm';
import type { Database, QueryDatabase } from '../db/client.js';
import * as t from '../db/schema.js';
import { recordCompletionIsolationAndReleaseLease, validateChangeCompletion } from './completion.js';
import { DomainError, redact, schemas, type Actor } from './contracts.js';
import { Management } from './management.js';
import { publish } from './reliability.js';

const TERMINAL_STATES = ['completed', 'cancelled', 'failed'] as const;
const ACTIVE_EXECUTION_STATES = ['planning', 'plan_review', 'implementing', 'testing', 'code_review', 'finalizing'] as const;

const REQUIRED_TEMPLATE_PHASES: Record<string, string[]> = {
  standard: ['planning', 'plan_review', 'implementing', 'testing', 'code_review'],
  quick_fix: ['planning', 'implementing', 'testing', 'code_review'],
  parallel_split: ['planning', 'plan_review', 'implementing', 'testing', 'code_review'],
};

type ReportRunInput = ReturnType<typeof schemas.preflight_report_run.parse>;

function stripLocalSensitiveFields(value: unknown): unknown {
  if (typeof value === 'string') {
    return redact(value).replace(/(?:^|\s)(\/(?:home|Users|root|var|tmp|mnt)\/[^\s"']+)/g, ' [local-path]');
  }
  if (Array.isArray(value)) return value.map(stripLocalSensitiveFields);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (['worktree_path', 'binary', 'binary_path', 'api_key_env', 'journal_path', 'socket_path'].includes(k)) {
        continue;
      }
      out[k] = stripLocalSensitiveFields(v);
    }
    return out;
  }
  return value;
}

export class OrchestrationDomain {
  private management: Management;

  constructor(private db: QueryDatabase, private actor: Actor, private clock: () => Date) {
    this.management = new Management(db, actor, clock);
  }

  private async verifyChangeAccess(changeId: string) {
    const [change] = await this.db.select().from(t.changes).where(
      this.actor.account
        ? and(eq(t.changes.id, changeId), eq(t.changes.project_id, this.actor.account.project_id))
        : and(eq(t.changes.id, changeId), eq(t.changes.repo, this.actor.repo)),
    );
    if (!change) throw new DomainError('CHANGE_NOT_FOUND', 'Change was not found', 404);
    return change;
  }

  private async verifyOwnedSession(projectId: string, sessionId: string) {
    const [session] = await this.db.select().from(t.sessions).where(
      this.actor.account
        ? and(
          eq(t.sessions.id, sessionId),
          eq(t.sessions.project_id, projectId),
          eq(t.sessions.user_id, this.actor.account.user_id),
          eq(t.sessions.membership_id, this.actor.account.membership_id),
          this.actor.account.credential_id ? eq(t.sessions.credential_id, this.actor.account.credential_id) : undefined,
        )
        : and(eq(t.sessions.id, sessionId), eq(t.sessions.repo, this.actor.repo), eq(t.sessions.member, this.actor.member)),
    );
    if (!session) throw new DomainError('FORBIDDEN', 'Session does not belong to current actor', 403);
    return session;
  }

  private assertInitiator(run: t.WorkflowRunRow) {
    if (this.actor.account) {
      if (run.initiator_user_id && run.initiator_user_id !== this.actor.account.user_id) {
        throw new DomainError('FORBIDDEN', 'Only the run initiator may access or update this workflow run', 403);
      }
    } else if (run.initiator_member !== this.actor.member) {
      throw new DomainError('FORBIDDEN', 'Only the run initiator may access or update this workflow run', 403);
    }
  }

  private async appendFencedEvents(
    projectId: string,
    run: t.WorkflowRunRow,
    runEpoch: number,
    events: NonNullable<ReportRunInput['events']>,
    nowIso: string,
  ): Promise<number> {
    let lastEventSeq = runEpoch > run.run_epoch ? 0 : run.last_event_seq;
    const sorted = [...events].sort((a, b) => a.seq - b.seq);
    for (const ev of sorted) {
      if (ev.seq <= lastEventSeq) continue; // Idempotent dedup
      if (ev.seq > lastEventSeq + 1) {
        throw new DomainError('EVENT_SEQ_GAP', `Out-of-order event seq ${ev.seq}; expected ${lastEventSeq + 1}`, 409);
      }
      await this.db.insert(t.workflowEvents).values({
        id: randomUUID(),
        project_id: projectId,
        run_id: run.id,
        run_epoch: runEpoch,
        seq: ev.seq,
        event_type: ev.event_type,
        source: ev.source,
        payload: stripLocalSensitiveFields(ev.payload) as Record<string, unknown>,
        created_at: nowIso,
      }).onConflictDoNothing();
      lastEventSeq = ev.seq;
    }
    return lastEventSeq;
  }

  async reportRun(rawInput: ReportRunInput) {
    const nowIso = this.clock().toISOString();
    const change = await this.verifyChangeAccess(rawInput.change_id);
    const goal = await this.management.goal(change.goal_id);
    const projectId = change.project_id;

    if (rawInput.session_id) {
      await this.verifyOwnedSession(projectId, rawInput.session_id);
    }

    // ---- INSPECT: authoritative read of run + change + goal (never truncated!) ----
    if (rawInput.operation === 'inspect') {
      const [existing] = await this.db.select().from(t.workflowRuns).where(and(
        eq(t.workflowRuns.id, rawInput.run_id),
        eq(t.workflowRuns.project_id, projectId),
        eq(t.workflowRuns.change_id, change.id),
      ));
      if (existing) this.assertInitiator(existing);
      const steps = existing
        ? await this.db.select().from(t.workflowSteps)
          .where(and(eq(t.workflowSteps.project_id, projectId), eq(t.workflowSteps.run_id, existing.id)))
          .orderBy(asc(t.workflowSteps.started_at), asc(t.workflowSteps.id))
        : [];
      return { run: existing ?? null, change, goal, steps };
    }

    // ---- REGISTER: claim single active run slot & return authoritative change + goal ----
    if (rawInput.operation === 'register') {
      if (rawInput.state === 'completed') {
        throw new DomainError('VALIDATION_ERROR', 'register cannot mark a workflow run completed', 400);
      }
      if (!rawInput.template || !rawInput.base_sha) {
        throw new DomainError('VALIDATION_ERROR', 'register requires template and base_sha');
      }
      if (rawInput.expected_requirement_version !== undefined && rawInput.expected_requirement_version !== goal.definition_version) {
        throw new DomainError(
          'STALE_VERSION',
          `Requirement definition_version is ${goal.definition_version}, expected ${rawInput.expected_requirement_version}`,
          409,
        );
      }

      const [existingActive] = await this.db.select().from(t.workflowRuns).where(and(
        eq(t.workflowRuns.project_id, projectId),
        eq(t.workflowRuns.change_id, change.id),
        notInArray(t.workflowRuns.state, [...TERMINAL_STATES]),
      ));
      if (existingActive && existingActive.id !== rawInput.run_id) {
        throw new DomainError('RUN_ALREADY_ACTIVE', `Change ${change.id} already has active workflow run ${existingActive.id}`, 409);
      }

      const [existingById] = await this.db.select().from(t.workflowRuns).where(and(
        eq(t.workflowRuns.id, rawInput.run_id),
        eq(t.workflowRuns.project_id, projectId),
      ));
      if (existingById) {
        this.assertInitiator(existingById);
        return { run: existingById, change, goal };
      }

      const [run] = await this.db.insert(t.workflowRuns).values({
        id: rawInput.run_id,
        repo: this.actor.repo,
        project_id: projectId,
        change_id: change.id,
        goal_id: change.goal_id,
        initiator_member: this.actor.member,
        initiator_user_id: this.actor.account?.user_id ?? null,
        membership_id: this.actor.account?.membership_id ?? null,
        credential_id: this.actor.account?.credential_id ?? null,
        executor_session_id: rawInput.session_id ?? null,
        template: rawInput.template,
        template_version: rawInput.template_version ?? 1,
        base_sha: rawInput.base_sha,
        candidate_branch: rawInput.candidate_branch ?? null,
        candidate_sha: rawInput.candidate_sha ?? null,
        requirement_version: goal.definition_version,
        state: rawInput.state ?? 'queued',
        run_epoch: rawInput.run_epoch,
        control_version: rawInput.control_version ?? 1,
        last_event_seq: 0,
        waiting_reason: rawInput.waiting_reason ?? null,
        failure_reason: null,
        budget: stripLocalSensitiveFields(rawInput.budget ?? {}) as Record<string, unknown>,
        budget_usage: stripLocalSensitiveFields(rawInput.budget_usage ?? {}) as Record<string, unknown>,
        config_snapshot: stripLocalSensitiveFields(rawInput.config_snapshot ?? {}) as Record<string, unknown>,
        delivery_summary: null,
        started_at: nowIso,
        updated_at: nowIso,
        completed_at: null,
      }).returning();
      if (!run) throw new Error('Failed to insert workflow run');

      await publish(this.db, this.actor, 'workflow.run_registered', run.id, {
        change_id: change.id,
        template: run.template,
        state: run.state,
        session_id: rawInput.session_id,
      }, this.clock);
      return { run, change, goal };
    }

    // ---- LOAD & FENCE EXISTING RUN (update / complete) ----
    const [existing] = await this.db.select().from(t.workflowRuns).where(and(
      eq(t.workflowRuns.id, rawInput.run_id),
      eq(t.workflowRuns.project_id, projectId),
      eq(t.workflowRuns.change_id, change.id),
    ));
    if (!existing) throw new DomainError('RUN_NOT_FOUND', 'Workflow run was not found in this project', 404);
    this.assertInitiator(existing);

    if (rawInput.run_epoch < existing.run_epoch) {
      throw new DomainError('RUN_STALE_EPOCH', `Stale run epoch ${rawInput.run_epoch}; current epoch is ${existing.run_epoch}`, 409);
    }
    if (rawInput.control_version !== undefined && rawInput.control_version < existing.control_version) {
      throw new DomainError('STALE_CONTROL_VERSION', `Stale control_version ${rawInput.control_version}; current is ${existing.control_version}`, 409);
    }
    if (TERMINAL_STATES.includes(existing.state as (typeof TERMINAL_STATES)[number])) {
      throw new DomainError('RUN_TERMINAL', `Workflow run is already in terminal state "${existing.state}"`, 409);
    }

    if (rawInput.operation === 'update' && rawInput.state === 'completed') {
      throw new DomainError('VALIDATION_ERROR', 'Use operation="complete" to finalize a workflow run', 400);
    }

    const nextState = rawInput.operation === 'complete' ? 'completed' : (rawInput.state ?? existing.state);
    const isActiveExecution = ACTIVE_EXECUTION_STATES.includes(nextState as (typeof ACTIVE_EXECUTION_STATES)[number]);

    // Active execution states for managed changes MUST present an active lease (except audit_only or parallel coordinator when subtasks hold leases)
    if (
      rawInput.operation === 'update' &&
      isActiveExecution &&
      change.lifecycle === 'managed' &&
      existing.template !== 'audit_only' &&
      rawInput.lease_id &&
      rawInput.lease_epoch &&
      rawInput.session_id
    ) {
      await this.management.requireLease(change, rawInput.session_id, rawInput.lease_id, rawInput.lease_epoch);
    }

    const lastEventSeq = rawInput.events?.length
      ? await this.appendFencedEvents(projectId, existing, rawInput.run_epoch, rawInput.events, nowIso)
      : (rawInput.run_epoch > existing.run_epoch ? 0 : existing.last_event_seq);

    // Upsert step record if provided
    let savedStep: t.WorkflowStepRow | undefined;
    if (rawInput.step) {
      const s = rawInput.step;
      const [foundStep] = await this.db.select().from(t.workflowSteps).where(and(
        eq(t.workflowSteps.run_id, existing.id),
        eq(t.workflowSteps.phase, s.phase),
        eq(t.workflowSteps.attempt, s.attempt),
        eq(t.workflowSteps.subtask_id, s.subtask_id),
      ));
      const sanitizedArtifact = stripLocalSensitiveFields(s.artifact_summary) as Record<string, unknown>;
      const sanitizedUsage = s.usage ? stripLocalSensitiveFields(s.usage) as Record<string, unknown> : null;

      if (foundStep) {
        [savedStep] = await this.db.update(t.workflowSteps).set({
          run_epoch: rawInput.run_epoch,
          actual_model: s.actual_model ?? foundStep.actual_model,
          model_verified: s.model_verified,
          status: s.status,
          artifact_summary: sanitizedArtifact,
          candidate_sha: s.candidate_sha ?? foundStep.candidate_sha,
          duration_ms: s.duration_ms ?? foundStep.duration_ms,
          usage: sanitizedUsage ?? foundStep.usage,
          failure_code: s.failure_code ?? null,
          failure_message: s.failure_message ? redact(s.failure_message) : null,
          completed_at: s.completed_at ?? (['completed', 'failed', 'interrupted', 'skipped'].includes(s.status) ? nowIso : null),
        }).where(eq(t.workflowSteps.id, foundStep.id)).returning();
      } else {
        [savedStep] = await this.db.insert(t.workflowSteps).values({
          id: s.id ?? randomUUID(),
          project_id: projectId,
          run_id: existing.id,
          run_epoch: rawInput.run_epoch,
          phase: s.phase,
          attempt: s.attempt,
          subtask_id: s.subtask_id,
          role: s.role,
          provider_id: s.provider_id,
          runtime_kind: s.runtime_kind,
          requested_model: s.requested_model,
          actual_model: s.actual_model ?? null,
          model_verified: s.model_verified,
          input_version: s.input_version,
          status: s.status,
          artifact_summary: sanitizedArtifact,
          candidate_sha: s.candidate_sha ?? null,
          duration_ms: s.duration_ms ?? null,
          usage: sanitizedUsage,
          failure_code: s.failure_code ?? null,
          failure_message: s.failure_message ? redact(s.failure_message) : null,
          started_at: s.started_at ?? nowIso,
          completed_at: s.completed_at ?? (['completed', 'failed', 'interrupted', 'skipped'].includes(s.status) ? nowIso : null),
        }).returning();
      }
    }

    // ---- ATOMIC COMPLETION (F2): strict unified validation, never partial! ----
    let completedChange: t.Change | undefined;
    if (rawInput.operation === 'complete') {
      if (existing.template === 'audit_only') {
        throw new DomainError('AUDIT_ONLY_CANNOT_COMPLETE', 'audit_only template cannot mark an open work item completed', 409);
      }
      if (!rawInput.session_id || !rawInput.verification || rawInput.expected_change_version === undefined || !rawInput.candidate_sha) {
        throw new DomainError(
          'VERIFICATION_REQUIRED',
          'Orchestrated completion requires session_id, expected_change_version, candidate_sha, and complete verification evidence',
          400,
        );
      }
      if (change.lifecycle === 'managed' && (!rawInput.lease_id || !rawInput.lease_epoch)) {
        throw new DomainError('LEASE_REQUIRED', 'Orchestrated completion requires active lease_id and lease_epoch', 409);
      }
      if (rawInput.verification.head_sha !== rawInput.candidate_sha) {
        throw new DomainError('SHA_MISMATCH', 'verification.head_sha must match candidate_sha', 409);
      }
      if (rawInput.requirement_version !== undefined && rawInput.requirement_version !== goal.definition_version) {
        throw new DomainError('VERIFICATION_REQUIRED', 'Run requirement_version does not match current goal definition_version', 409);
      }

      // Verify all required template steps passed for the current requirement version and valid SHA
      const allSteps = await this.db.select().from(t.workflowSteps)
        .where(and(eq(t.workflowSteps.project_id, projectId), eq(t.workflowSteps.run_id, existing.id)))
        .orderBy(asc(t.workflowSteps.started_at), asc(t.workflowSteps.id));

      const currentVersionSteps = allSteps.filter(s => s.input_version === goal.definition_version && s.status === 'completed');
      const requiredPhases = REQUIRED_TEMPLATE_PHASES[existing.template] ?? REQUIRED_TEMPLATE_PHASES.standard!;
      for (const phase of requiredPhases) {
        const hasPassedPhase = currentVersionSteps.some(s => s.phase === phase);
        if (!hasPassedPhase) {
          throw new DomainError('INCOMPLETE_WORKFLOW', `Required workflow phase "${phase}" has not passed for requirement version ${goal.definition_version}`, 409);
        }
      }

      const passingTests = currentVersionSteps.filter(s => s.phase === 'testing');
      const latestTest = passingTests[passingTests.length - 1];
      const testArtifact = latestTest?.artifact_summary as { overall_passed?: boolean; candidate_sha?: string } | undefined;
      if (!latestTest || !testArtifact?.overall_passed || latestTest.candidate_sha !== rawInput.candidate_sha) {
        throw new DomainError('VERIFICATION_REQUIRED', 'Latest passing local test step must match candidate_sha', 409);
      }

      const passingAudits = currentVersionSteps.filter(s => s.phase === 'code_review');
      const latestAudit = passingAudits[passingAudits.length - 1];
      const auditArtifact = latestAudit?.artifact_summary as { verdict?: string; reviewed_sha?: string } | undefined;
      const auditShaMatches = Boolean(
        auditArtifact?.reviewed_sha &&
        (auditArtifact.reviewed_sha === rawInput.candidate_sha || rawInput.candidate_sha.startsWith(auditArtifact.reviewed_sha)),
      );
      if (!latestAudit || auditArtifact?.verdict !== 'pass' || !auditShaMatches) {
        throw new DomainError('AUDIT_REQUIRED', 'Latest passing code audit step must have verdict="pass" on candidate_sha', 409);
      }

      // Unified domain completion validation (shared with preflight_report_progress)
      const { verified, isolation } = await validateChangeCompletion({
        db: this.db,
        actor: this.actor,
        management: this.management,
        clock: this.clock,
        change,
        goal,
        sessionId: rawInput.session_id,
        expectedVersion: rawInput.expected_change_version,
        leaseId: rawInput.lease_id,
        leaseEpoch: rawInput.lease_epoch,
        verification: rawInput.verification,
      });

      const [updatedChange] = await this.db.update(t.changes).set({
        status: 'completed',
        version: change.version + 1,
        summary: redact(rawInput.completion_summary ?? change.summary),
        branch: rawInput.candidate_branch ?? change.branch,
        verification: verified,
        updated_at: nowIso,
      }).where(eq(t.changes.id, change.id)).returning();
      completedChange = updatedChange;

      await recordCompletionIsolationAndReleaseLease({
        db: this.db,
        actor: this.actor,
        clock: this.clock,
        change,
        sessionId: rawInput.session_id,
        verified,
        isolation,
        releaseReason: 'workflow_completed',
      });
      await this.db.update(t.sessions).set({ last_seen_at: nowIso }).where(eq(t.sessions.id, rawInput.session_id));
      await publish(this.db, this.actor, 'change.updated', change.id, {
        status: 'completed',
        version: change.version + 1,
        session_id: rawInput.session_id,
        workflow_run_id: existing.id,
      }, this.clock);
    }

    const isTerminal = TERMINAL_STATES.includes(nextState as (typeof TERMINAL_STATES)[number]);
    const [updatedRun] = await this.db.update(t.workflowRuns).set({
      executor_session_id: rawInput.session_id ?? existing.executor_session_id,
      state: nextState,
      run_epoch: rawInput.run_epoch,
      control_version: rawInput.control_version ?? existing.control_version,
      last_event_seq: lastEventSeq,
      requirement_version: rawInput.requirement_version ?? existing.requirement_version,
      candidate_branch: rawInput.candidate_branch !== undefined ? rawInput.candidate_branch : existing.candidate_branch,
      candidate_sha: rawInput.candidate_sha !== undefined ? rawInput.candidate_sha : existing.candidate_sha,
      waiting_reason: rawInput.waiting_reason !== undefined ? rawInput.waiting_reason : (isTerminal ? null : existing.waiting_reason),
      failure_reason: rawInput.failure_reason !== undefined ? (rawInput.failure_reason ? redact(rawInput.failure_reason) : null) : existing.failure_reason,
      budget_usage: rawInput.budget_usage ? (stripLocalSensitiveFields(rawInput.budget_usage) as Record<string, unknown>) : existing.budget_usage,
      config_snapshot: rawInput.config_snapshot ? (stripLocalSensitiveFields(rawInput.config_snapshot) as Record<string, unknown>) : existing.config_snapshot,
      delivery_summary: rawInput.delivery_summary !== undefined
        ? (rawInput.delivery_summary ? stripLocalSensitiveFields(rawInput.delivery_summary) as Record<string, unknown> : null)
        : existing.delivery_summary,
      updated_at: nowIso,
      completed_at: isTerminal ? (existing.completed_at ?? nowIso) : null,
    }).where(eq(t.workflowRuns.id, existing.id)).returning();

    await publish(this.db, this.actor, rawInput.operation === 'complete' ? 'workflow.run_completed' : 'workflow.run_updated', existing.id, {
      change_id: change.id,
      state: nextState,
      run_epoch: rawInput.run_epoch,
      step_phase: savedStep?.phase,
      session_id: rawInput.session_id,
    }, this.clock);

    return {
      run: updatedRun!,
      ...(savedStep ? { step: savedStep } : {}),
      ...(completedChange ? { change: completedChange } : {}),
    };
  }
}

async function assertProjectScopeForRead(db: Database, actor: Actor, projectId: string): Promise<void> {
  if (actor.account) {
    if (actor.account.project_id !== projectId) {
      throw new DomainError('PROJECT_NOT_FOUND', 'Project was not found', 404);
    }
    return;
  }
  const [proj] = await db.select({ id: t.projects.id })
    .from(t.projects)
    .where(and(eq(t.projects.id, projectId), eq(t.projects.repo, actor.repo)));
  if (!proj) throw new DomainError('PROJECT_NOT_FOUND', 'Project was not found', 404);
}

export async function listProjectRuns(db: Database, actor: Actor, projectId: string) {
  await assertProjectScopeForRead(db, actor, projectId);
  const runs = await db.select().from(t.workflowRuns)
    .where(eq(t.workflowRuns.project_id, projectId))
    .orderBy(desc(t.workflowRuns.started_at), desc(t.workflowRuns.id))
    .limit(50);

  const runIds = runs.map(r => r.id);
  const steps = runIds.length
    ? await db.select().from(t.workflowSteps)
      .where(eq(t.workflowSteps.project_id, projectId))
      .orderBy(asc(t.workflowSteps.started_at), asc(t.workflowSteps.id))
    : [];

  const stepsByRun = new Map<string, t.WorkflowStepRow[]>();
  for (const s of steps) {
    const arr = stepsByRun.get(s.run_id) ?? [];
    arr.push(s);
    stepsByRun.set(s.run_id, arr);
  }

  return runs.map(r => {
    const isInitiator = !actor.account || r.initiator_user_id === actor.account.user_id;
    const runSteps = stepsByRun.get(r.id) ?? [];
    const latestStep = runSteps[runSteps.length - 1] ?? null;
    const repairCount = runSteps.filter(s => s.phase === 'repairing').length;
    const auditSteps = runSteps.filter(s => s.phase === 'code_review');
    const latestAudit = auditSteps[auditSteps.length - 1] ?? null;
    return {
      id: r.id,
      project_id: r.project_id,
      change_id: r.change_id,
      goal_id: r.goal_id,
      initiator_member: r.initiator_member,
      template: r.template,
      state: r.state,
      run_epoch: r.run_epoch,
      control_version: r.control_version,
      requirement_version: r.requirement_version,
      base_sha: r.base_sha,
      candidate_branch: r.candidate_branch,
      candidate_sha: r.candidate_sha,
      waiting_reason: r.waiting_reason,
      failure_reason: isInitiator ? r.failure_reason : null,
      budget: r.budget,
      budget_usage: r.budget_usage,
      config_snapshot: isInitiator ? r.config_snapshot : {},
      delivery_summary: isInitiator ? r.delivery_summary : null,
      can_view_details: isInitiator,
      current_step: latestStep
        ? {
          phase: latestStep.phase,
          attempt: latestStep.attempt,
          role: latestStep.role,
          provider_id: latestStep.provider_id,
          requested_model: latestStep.requested_model,
          actual_model: latestStep.actual_model,
          model_verified: latestStep.model_verified,
          status: latestStep.status,
          duration_ms: latestStep.duration_ms,
        }
        : null,
      steps_count: runSteps.length,
      repair_count: repairCount,
      latest_audit_verdict: (latestAudit?.artifact_summary as { verdict?: string } | undefined)?.verdict ?? null,
      started_at: r.started_at,
      updated_at: r.updated_at,
      completed_at: r.completed_at,
    };
  });
}

export async function getProjectRunDetail(db: Database, actor: Actor, projectId: string, runId: string) {
  await assertProjectScopeForRead(db, actor, projectId);
  const [run] = await db.select().from(t.workflowRuns).where(and(
    eq(t.workflowRuns.id, runId),
    eq(t.workflowRuns.project_id, projectId),
  ));
  if (!run) throw new DomainError('RUN_NOT_FOUND', 'Workflow run was not found', 404);

  if (actor.account && run.initiator_user_id && run.initiator_user_id !== actor.account.user_id) {
    throw new DomainError('FORBIDDEN', 'Detailed workflow run reports are visible only to the initiating user', 403);
  }

  const [steps, events] = await Promise.all([
    db.select().from(t.workflowSteps)
      .where(and(eq(t.workflowSteps.project_id, projectId), eq(t.workflowSteps.run_id, runId)))
      .orderBy(asc(t.workflowSteps.started_at), asc(t.workflowSteps.id)),
    db.select().from(t.workflowEvents)
      .where(and(eq(t.workflowEvents.project_id, projectId), eq(t.workflowEvents.run_id, runId)))
      .orderBy(asc(t.workflowEvents.run_epoch), asc(t.workflowEvents.seq)),
  ]);

  const etag = `"run-${createHash('sha256').update(JSON.stringify({
    u: run.updated_at,
    s: run.state,
    e: run.run_epoch,
    seq: run.last_event_seq,
    sc: steps.length,
    su: steps[steps.length - 1]?.completed_at ?? null,
    uid: actor.account?.user_id ?? actor.member,
  })).digest('hex').slice(0, 24)}"`;

  return {
    etag,
    data: {
      run: {
        id: run.id,
        project_id: run.project_id,
        change_id: run.change_id,
        goal_id: run.goal_id,
        initiator_member: run.initiator_member,
        template: run.template,
        template_version: run.template_version,
        base_sha: run.base_sha,
        candidate_branch: run.candidate_branch,
        candidate_sha: run.candidate_sha,
        requirement_version: run.requirement_version,
        state: run.state,
        run_epoch: run.run_epoch,
        control_version: run.control_version,
        last_event_seq: run.last_event_seq,
        waiting_reason: run.waiting_reason,
        failure_reason: run.failure_reason,
        budget: run.budget,
        budget_usage: run.budget_usage,
        config_snapshot: run.config_snapshot,
        delivery_summary: run.delivery_summary,
        started_at: run.started_at,
        updated_at: run.updated_at,
        completed_at: run.completed_at,
      },
      steps,
      events,
    },
  };
}

export async function computeOrchestrationStats(db: Database, actor: Actor, projectId: string) {
  await assertProjectScopeForRead(db, actor, projectId);
  // Scope stats strictly to runs the actor is authorized to inspect in detail (privacy consistent with detail/list!)
  const runs = await db.select().from(t.workflowRuns).where(and(
    eq(t.workflowRuns.project_id, projectId),
    actor.account ? eq(t.workflowRuns.initiator_user_id, actor.account.user_id) : undefined,
  ));
  const steps = await db.select().from(t.workflowSteps).where(eq(t.workflowSteps.project_id, projectId));
  const allowedRunIds = new Set(runs.map(r => r.id));
  const visibleSteps = steps.filter(s => allowedRunIds.has(s.run_id));

  const byModel = new Map<string, {
    model_label: string;
    provider_id: string;
    invocations: number;
    completed: number;
    failed: number;
    total_duration_ms: number;
    duration_samples: number;
    total_tokens: number | null;
    api_cost_usd: number | null;
    audit_findings_reported: number;
    repair_steps: number;
  }>();

  for (const s of visibleSteps) {
    const label = s.actual_model ?? `模型未确认 (${s.requested_model})`;
    const key = `${s.provider_id}::${label}`;
    const entry = byModel.get(key) ?? {
      model_label: label,
      provider_id: s.provider_id,
      invocations: 0,
      completed: 0,
      failed: 0,
      total_duration_ms: 0,
      duration_samples: 0,
      total_tokens: null,
      api_cost_usd: null,
      audit_findings_reported: 0,
      repair_steps: 0,
    };
    entry.invocations++;
    if (s.status === 'completed') entry.completed++;
    if (s.status === 'failed') entry.failed++;
    if (typeof s.duration_ms === 'number') {
      entry.total_duration_ms += s.duration_ms;
      entry.duration_samples++;
    }
    const usage = s.usage as { total_tokens?: number; cost_usd?: number | null; billing_mode?: string } | null;
    if (usage && typeof usage.total_tokens === 'number') {
      entry.total_tokens = (entry.total_tokens ?? 0) + usage.total_tokens;
    }
    if (usage && typeof usage.cost_usd === 'number' && usage.billing_mode === 'api') {
      entry.api_cost_usd = (entry.api_cost_usd ?? 0) + usage.cost_usd;
    }
    if (s.phase === 'code_review') {
      const issues = (s.artifact_summary as { issues?: unknown[] } | undefined)?.issues;
      if (Array.isArray(issues)) entry.audit_findings_reported += issues.length;
    }
    if (s.phase === 'repairing') entry.repair_steps++;
    byModel.set(key, entry);
  }

  const completedRuns = runs.filter(r => r.state === 'completed');
  const repairRunIds = new Set(visibleSteps.filter(s => s.phase === 'repairing').map(s => s.run_id));
  const firstPassCompleted = completedRuns.filter(r => !repairRunIds.has(r.id)).length;

  const byTemplate = new Map<string, { template: string; total_runs: number; completed_runs: number; failed_runs: number }>();
  for (const r of runs) {
    const tEntry = byTemplate.get(r.template) ?? { template: r.template, total_runs: 0, completed_runs: 0, failed_runs: 0 };
    tEntry.total_runs++;
    if (r.state === 'completed') tEntry.completed_runs++;
    if (r.state === 'failed') tEntry.failed_runs++;
    byTemplate.set(r.template, tEntry);
  }

  return {
    total_runs: runs.length,
    active_runs: runs.filter(r => !TERMINAL_STATES.includes(r.state as (typeof TERMINAL_STATES)[number])).length,
    completed_runs: completedRuns.length,
    failed_runs: runs.filter(r => r.state === 'failed').length,
    first_pass_rate: completedRuns.length > 0 ? Number((firstPassCompleted / completedRuns.length).toFixed(3)) : null,
    total_repair_steps: visibleSteps.filter(s => s.phase === 'repairing').length,
    models: [...byModel.values()].map(m => ({
      model_label: m.model_label,
      provider_id: m.provider_id,
      invocations: m.invocations,
      completed: m.completed,
      failed: m.failed,
      avg_duration_ms: m.duration_samples > 0 ? Math.round(m.total_duration_ms / m.duration_samples) : null,
      total_tokens: m.total_tokens,
      api_cost_usd: m.api_cost_usd,
      audit_findings_reported: m.audit_findings_reported,
      repair_steps: m.repair_steps,
    })),
    templates: [...byTemplate.values()],
  };
}
