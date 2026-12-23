import { createHash, randomUUID } from 'node:crypto';
import { and, asc, desc, eq, getTableColumns, gt, inArray, isNull, notInArray, sql } from 'drizzle-orm';
import { workflowBudgetSchema } from '../orchestration/config.js';
import type { Database, QueryDatabase } from '../db/client.js';
import * as t from '../db/schema.js';
import { recordCompletionIsolationAndReleaseLease, validateChangeCompletion } from './completion.js';
import { DomainError, redact, schemas, type Actor } from './contracts.js';
import { Management } from './management.js';
import { appendEvidence, checkEvidence, checkIntegratedProof, requireSupportedTransport } from './workflow-evidence.js';
import { summarizeAuditEffects } from './audit-effects.js';
import { passedTestEvidence, testResult } from './board-stages.js';
import { publish } from './reliability.js';

const TERMINAL_STATES = ['completed', 'cancelled', 'failed'] as const;
const ACTIVE_EXECUTION_STATES = ['planning', 'plan_review', 'implementing', 'testing', 'code_review', 'finalizing'] as const;

const REQUIRED_TEMPLATE_PHASES: Record<string, string[]> = {
  standard: ['planning', 'plan_review', 'implementing', 'testing', 'code_review'],
  quick_fix: ['planning', 'implementing', 'testing', 'code_review'],
  parallel_split: ['planning', 'plan_review', 'implementing', 'testing', 'code_review'],
};

type ReportRunInput = ReturnType<typeof schemas.switchboard_report_run.parse>;

function stripLocalSensitiveFields(value: unknown): unknown {
  if (typeof value === 'string') {
    return redact(value).replace(/(?:^|\s)(\/(?:home|Users|root|var|tmp|mnt)\/[^\s"']+)/g, ' [local-path]');
  }
  if (Array.isArray(value)) return value.map(stripLocalSensitiveFields);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (['worktree_path', 'binary', 'binary_path', 'api_key_env', 'journal_path', 'socket_path', 'config_path'].includes(k)) {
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

  private async appendPriorEpochEvents(
    projectId: string,
    run: t.WorkflowRunRow,
    currentEpoch: number,
    priorEvents: NonNullable<ReportRunInput['prior_events']>,
    nowIso: string,
  ): Promise<void> {
    const sorted = [...priorEvents].sort((a, b) => (a.run_epoch - b.run_epoch) || (a.seq - b.seq));
    for (const ev of sorted) {
      if (ev.run_epoch >= currentEpoch) {
        throw new DomainError('VALIDATION_ERROR', `prior_events run_epoch (${ev.run_epoch}) must be strictly less than current run_epoch (${currentEpoch})`, 400);
      }
      await this.db.insert(t.workflowEvents).values({
        id: randomUUID(),
        project_id: projectId,
        run_id: run.id,
        run_epoch: ev.run_epoch,
        seq: ev.seq,
        event_type: ev.event_type,
        source: ev.source,
        payload: stripLocalSensitiveFields(ev.payload) as Record<string, unknown>,
        created_at: nowIso,
      }).onConflictDoNothing();
    }
  }

  async reportRun(rawInput: ReportRunInput) {
    const nowIso = this.clock().toISOString();
    const change = await this.verifyChangeAccess(rawInput.change_id);
    const goal = await this.management.goal(change.goal_id);
    const projectId = change.project_id;

    if (rawInput.session_id) {
      await this.verifyOwnedSession(projectId, rawInput.session_id);
    }

    // ---- INSPECT: authoritative read of run + change + goal + live capacity (never truncated!) ----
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
          .orderBy(asc(t.workflowSteps.run_epoch), asc(t.workflowSteps.attempt), asc(t.workflowSteps.started_at), asc(t.workflowSteps.id))
        : [];
      const boundSubtasks = existing
        ? await this.db.select().from(t.workflowRunSubtasks)
          .where(and(eq(t.workflowRunSubtasks.project_id, projectId), eq(t.workflowRunSubtasks.run_id, existing.id)))
          .orderBy(asc(t.workflowRunSubtasks.created_at), asc(t.workflowRunSubtasks.subtask_id))
        : [];
      const activeClaims = await this.db.select({ id: t.claims.id })
        .from(t.claims)
        .where(and(
          eq(t.claims.project_id, projectId),
          isNull(t.claims.released_at),
          gt(t.claims.expires_at, nowIso),
        ));
      const maxPrimaryTasks = 2;
      return {
        run: existing ?? null,
        change,
        goal,
        steps,
        bound_subtasks: boundSubtasks,
        project_capacity: {
          max_primary_tasks: maxPrimaryTasks,
          active_claims: activeClaims.length,
          available_slots: Math.max(0, maxPrimaryTasks - activeClaims.length),
        },
      };
    }

    // ---- REGISTER: claim single active run slot & return authoritative change + goal ----
    requireSupportedTransport(rawInput.config_snapshot);
    const binding = change.acceptance_contract ? { restricted_transport:'offline_module', evidence_version:2 } : {};
    if ((change.acceptance_contract || goal.acceptance_contract) && ['register','resume'].includes(rawInput.operation)) {
      if (rawInput.acceptance_protocol!==2 || rawInput.template==='parallel_split') {
        throw new DomainError('VERIFICATION_REQUIRED','需要兼容 v2 的串行执行器；受限并行尚不支持',409);
      }
    }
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
        requireSupportedTransport(existingById.config_snapshot);
        return { run: existingById, change, goal };
      }

      const [run] = await this.db.insert(t.workflowRuns).values({
        policy_history: change.acceptance_contract ? [{ goal: goal.definition_version, task: change.definition_version, contract: change.acceptance_contract }] : null,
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
        task_definition_version: change.definition_version,
        state: rawInput.state ?? 'queued',
        run_epoch: rawInput.run_epoch,
        control_version: rawInput.control_version ?? 1,
        last_event_seq: 0,
        waiting_reason: rawInput.waiting_reason ?? null,
        failure_reason: null,
        budget: stripLocalSensitiveFields(rawInput.budget ?? {}) as Record<string, unknown>,
        budget_usage: stripLocalSensitiveFields(rawInput.budget_usage ?? {}) as Record<string, unknown>,
        config_snapshot: { ...stripLocalSensitiveFields(rawInput.config_snapshot ?? {}) as Record<string, unknown>, ...binding },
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

    // ---- LOAD & FENCE EXISTING RUN (attach_memory_session / resume / update / complete) ----
    const [existing] = await this.db.select().from(t.workflowRuns).where(and(
      eq(t.workflowRuns.id, rawInput.run_id),
      eq(t.workflowRuns.project_id, projectId),
      eq(t.workflowRuns.change_id, change.id),
    ));
    if (!existing) throw new DomainError('RUN_NOT_FOUND', 'Workflow run was not found in this project', 404);
    this.assertInitiator(existing);
    requireSupportedTransport(existing.config_snapshot);

    // Section 6.3: Allow the initiating actor of an already-completed workflow run to attach a verified
    // reconciliation session strictly to THIS run's change_id (and NO other change!) to flush unsynced findings/feedback.
    if (rawInput.operation === 'attach_memory_session') {
      if (!rawInput.session_id) {
        throw new DomainError('VALIDATION_ERROR', 'attach_memory_session requires an owned session_id', 400);
      }
      if (existing.state !== 'completed') {
        throw new DomainError('INVALID_TRANSITION', `attach_memory_session is only allowed for completed workflow runs (current state="${existing.state}")`, 409);
      }
      await this.db.insert(t.changeSessions).values({
        project_id: projectId,
        change_id: change.id,
        session_id: rawInput.session_id,
      }).onConflictDoNothing();
      await this.db.update(t.sessions).set({ last_seen_at: nowIso }).where(eq(t.sessions.id, rawInput.session_id));
      await publish(this.db, this.actor, 'workflow.memory_session_attached', existing.id, {
        change_id: change.id,
        session_id: rawInput.session_id,
      }, this.clock);
      return { run: existing, change_id: change.id, session_id: rawInput.session_id, attached: true };
    }

    if (rawInput.operation !== 'resume' && rawInput.run_epoch < existing.run_epoch) {
      throw new DomainError(
        'RUN_STALE_EPOCH',
        `Stale run epoch ${rawInput.run_epoch}; current epoch is ${existing.run_epoch}`,
        409,
      );
    }
    if (TERMINAL_STATES.includes(existing.state as (typeof TERMINAL_STATES)[number])) {
      throw new DomainError('RUN_TERMINAL', `Workflow run is already in terminal state "${existing.state}"`, 409);
    }

    // ---- RESUME: ONLY explicit resume operation may advance run_epoch by +1 ----
    if (rawInput.operation === 'resume') {
      if (change.acceptance_contract && existing.template==='parallel_split') throw new DomainError('VERIFICATION_REQUIRED','受限并行不能接管',409);
      if (rawInput.run_epoch !== existing.run_epoch + 1) {
        throw new DomainError(
          'INVALID_RUN_EPOCH',
          `Resume must advance run_epoch to ${existing.run_epoch + 1}; received ${rawInput.run_epoch}`,
          409,
        );
      }
      if (!rawInput.session_id) {
        throw new DomainError('VALIDATION_ERROR', 'Resume requires an owned active session_id', 400);
      }
      if (rawInput.control_version === undefined) {
        throw new DomainError('VALIDATION_ERROR', 'Resume requires control_version', 400);
      }
      if (rawInput.control_version < existing.control_version) {
        throw new DomainError('STALE_CONTROL_VERSION', `Stale control_version ${rawInput.control_version}; current is ${existing.control_version}`, 409);
      }
      if (rawInput.state === 'completed') {
        throw new DomainError('VALIDATION_ERROR', 'Use operation="complete" to finalize a workflow run', 400);
      }
      if (rawInput.prior_events?.length) {
        await this.appendPriorEpochEvents(projectId, existing, rawInput.run_epoch, rawInput.prior_events, nowIso);
      }
      // Section 6.2: ONLY trust authoritative SERVER state (`existing.state === 'finalizing'`), NEVER client-claimed `rawInput.state`!
      // NEVER release leases for `recovery_required` or active writing states (`implementing`/`code_review`/etc.).
      // When handing over a server-confirmed `finalizing` run to a new epoch, also stop the prior executor runtime
      // atomically so the old session is strictly fenced out and can never act as a concurrent writer.
      if (
        existing.state === 'finalizing' &&
        existing.executor_session_id &&
        existing.executor_session_id !== rawInput.session_id &&
        change.lifecycle === 'managed'
      ) {
        await this.db.update(t.runtimes)
          .set({ state: 'stopped' })
          .where(and(
            eq(t.runtimes.project_id, projectId),
            eq(t.runtimes.session_id, existing.executor_session_id),
          ));
        await this.db.update(t.claims)
          .set({ released_at: nowIso, release_reason: 'epoch_resumed' })
          .where(and(
            eq(t.claims.project_id, projectId),
            eq(t.claims.change_id, change.id),
            eq(t.claims.session_id, existing.executor_session_id),
            isNull(t.claims.released_at),
          ));
      }
      const nextResumeState = rawInput.state ?? existing.state;
      const lastEventSeq = rawInput.events?.length
        ? await this.appendFencedEvents(projectId, existing, rawInput.run_epoch, rawInput.events, nowIso)
        : 0;
      const [resumedRun] = await this.db.update(t.workflowRuns).set({
        executor_session_id: rawInput.session_id,
        state: nextResumeState,
        run_epoch: rawInput.run_epoch,
        control_version: rawInput.control_version,
        last_event_seq: lastEventSeq,
        requirement_version: goal.definition_version,
        task_definition_version: change.definition_version,
        waiting_reason: rawInput.waiting_reason !== undefined ? rawInput.waiting_reason : null,
        failure_reason: null,
        updated_at: nowIso,
      }).where(eq(t.workflowRuns.id, existing.id)).returning();

      await publish(this.db, this.actor, 'workflow.run_resumed', existing.id, {
        change_id: change.id,
        state: nextResumeState,
        run_epoch: rawInput.run_epoch,
        session_id: rawInput.session_id,
      }, this.clock);
      return { run: resumedRun!, change, goal };
    }

    // ---- STRICT EPOCH FENCE FOR UPDATE / COMPLETE: normal mutations may NEVER elevate or downgrade run_epoch! ----
    if (rawInput.run_epoch !== existing.run_epoch) {
      throw new DomainError(
        'RUN_STALE_EPOCH',
        `Run epoch mismatch: received ${rawInput.run_epoch}, current epoch is ${existing.run_epoch}. Use operation="resume" to switch epochs.`,
        409,
      );
    }
    if (rawInput.control_version !== undefined && rawInput.control_version < existing.control_version) {
      throw new DomainError('STALE_CONTROL_VERSION', `Stale control_version ${rawInput.control_version}; current is ${existing.control_version}`, 409);
    }

    if (rawInput.operation === 'update' && rawInput.state === 'completed') {
      throw new DomainError('VALIDATION_ERROR', 'Use operation="complete" to finalize a workflow run', 400);
    }

    const nextState = rawInput.operation === 'complete' ? 'completed' : (rawInput.state ?? existing.state);
    const isActiveExecution = ACTIVE_EXECUTION_STATES.includes(nextState as (typeof ACTIVE_EXECUTION_STATES)[number]);
    const isActiveMutation = rawInput.operation === 'complete' ||
      (rawInput.operation === 'update' && isActiveExecution && (rawInput.state !== undefined || rawInput.step !== undefined));
    const isOfflineCancelOnly = rawInput.operation === 'update' &&
      nextState === 'cancelled' &&
      !rawInput.session_id &&
      !rawInput.step &&
      !rawInput.subtask_binding;

    // Section 7.2: Strict session ownership & control fencing across ALL update/complete paths!
    // Never allow a mismatched session_id on ANY update (even non-active states, steps, or events-only),
    // and never allow sessionless mutations except explicit offline user cancellation (or pre-session startup failure).
    if (existing.executor_session_id && rawInput.session_id && rawInput.session_id !== existing.executor_session_id) {
      throw new DomainError(
        'STALE_SESSION',
        `Session ${rawInput.session_id} does not own run epoch ${existing.run_epoch} (owned by ${existing.executor_session_id})`,
        409,
      );
    }
    if (rawInput.step || rawInput.subtask_binding) {
      if (!rawInput.session_id) {
        throw new DomainError('VALIDATION_ERROR', 'Workflow step and subtask binding updates require session_id', 400);
      }
      if (rawInput.control_version === undefined) {
        throw new DomainError('VALIDATION_ERROR', 'Workflow step and subtask binding updates require control_version', 400);
      }
    }
    if (rawInput.operation === 'update' && existing.executor_session_id && !rawInput.session_id && !isOfflineCancelOnly) {
      throw new DomainError(
        'STALE_SESSION',
        `Workflow run epoch ${existing.run_epoch} is owned by session ${existing.executor_session_id}; non-cancel updates require matching session_id`,
        409,
      );
    }

    if (isActiveMutation) {
      if (rawInput.control_version === undefined) {
        throw new DomainError('VALIDATION_ERROR', 'Active workflow updates and completion require control_version', 400);
      }
      if (!rawInput.session_id) {
        throw new DomainError('VALIDATION_ERROR', 'Active workflow updates and completion require session_id', 400);
      }
      // Managed non-audit_only changes MUST present a valid primary lease during active execution
      // (during parallel_split implementing wave, subtasks own individual leases while coordinator releases primary lease)
      const needsPrimaryLease =
        change.lifecycle === 'managed' &&
        existing.template !== 'audit_only' &&
        (rawInput.operation === 'complete' || !(existing.template === 'parallel_split' && nextState === 'implementing'));
      if (needsPrimaryLease) {
        if (!rawInput.lease_id || !rawInput.lease_epoch) {
          throw new DomainError('LEASE_REQUIRED', 'Active workflow execution requires active lease_id and lease_epoch', 409);
        }
        await this.management.requireLease(change, rawInput.session_id, rawInput.lease_id, rawInput.lease_epoch);
      }
    }

    await appendEvidence(this.db,existing,change,rawInput);
    // Section 7.1 + Round 4 Section 6.1: Authoritative subtask-to-run binding verification.
    // Bindings MUST be established at creation time via `switchboard_start_work(workflow_run_id, subtask_id)`.
    // Ordinary run updates may ONLY advance status/SHAs of an ALREADY bound subtask owned by THIS run
    // and may NEVER fabricate bindings onto independent changes or swap `change_id`.
    if (rawInput.subtask_binding) {
      if (existing.template !== 'parallel_split') {
        throw new DomainError('FORBIDDEN', 'Subtask bindings are only permitted for parallel_split workflow runs', 403);
      }
      const sb = rawInput.subtask_binding;
      if (sb.change_id === change.id) {
        throw new DomainError('VALIDATION_ERROR', 'Subtask binding cannot reference the parent change itself', 400);
      }
      const [existingBinding] = await this.db.select().from(t.workflowRunSubtasks).where(and(
        eq(t.workflowRunSubtasks.project_id, projectId),
        eq(t.workflowRunSubtasks.run_id, existing.id),
        eq(t.workflowRunSubtasks.subtask_id, sb.subtask_id),
      ));
      if (!existingBinding) {
        throw new DomainError(
          'FORBIDDEN',
          `Subtask "${sb.subtask_id}" has no authoritative run binding; create subtasks via switchboard_start_work with workflow_run_id and subtask_id`,
          403,
        );
      }
      if (existingBinding.change_id !== sb.change_id) {
        throw new DomainError(
          'FORBIDDEN',
          `Cannot replace bound change_id for subtask "${sb.subtask_id}" (bound to ${existingBinding.change_id}, received ${sb.change_id})`,
          403,
        );
      }
      const subChange = await this.verifyChangeAccess(sb.change_id);
      if (subChange.goal_id !== change.goal_id || subChange.parent_run_id !== existing.id) {
        throw new DomainError('FORBIDDEN', `Subtask change ${sb.change_id} is not authoritatively owned by workflow run ${existing.id}`, 403);
      }

      const activeSubClaim = await this.management.currentClaim(subChange.id, projectId);
      const hasLiveSubClaim = Boolean(activeSubClaim && Date.parse(activeSubClaim.expires_at) > this.clock().getTime());
      let worker=existingBinding.worker_session_id;

      if (sb.status === 'verifying') {
        if (subChange.status !== 'verifying') {
          throw new DomainError('INVALID_TRANSITION', `Subtask change ${sb.change_id} must be in status="verifying" before marking binding verifying (current="${subChange.status}")`, 409);
        }
        if (hasLiveSubClaim) {
          throw new DomainError('LEASE_CONFLICT', `Subtask change ${sb.change_id} still has an active lease; release lease before marking verifying`, 409);
        }
        if (!sb.subtask_sha && !existingBinding.subtask_sha) {
          throw new DomainError('VALIDATION_ERROR', 'Marking subtask binding verifying requires subtask_sha', 400);
        }
        const [last]=await this.db.select().from(t.claims).where(and(eq(t.claims.project_id,projectId),eq(t.claims.change_id,subChange.id)))
          .orderBy(desc(t.claims.epoch)).limit(1);
        if (!last?.released_at) throw new DomainError('VERIFICATION_REQUIRED','子任务执行会话缺少租约释放记录',409);
        worker=last.session_id;
      } else if (sb.status === 'integrated') {
        if (!['verifying', 'integrated'].includes(existingBinding.status)) {
          throw new DomainError('INVALID_TRANSITION', `Subtask "${sb.subtask_id}" must reach verifying before integrated (current="${existingBinding.status}")`, 409);
        }
        if (subChange.status !== 'verifying') {
          throw new DomainError('INVALID_TRANSITION', `Subtask change ${sb.change_id} must be in status="verifying" before integration (current="${subChange.status}")`, 409);
        }
        if (hasLiveSubClaim) {
          throw new DomainError('LEASE_CONFLICT', `Subtask change ${sb.change_id} still has an active lease and cannot be marked integrated`, 409);
        }
        const resolvedSubSha = sb.subtask_sha ?? existingBinding.subtask_sha;
        if (resolvedSubSha!==existingBinding.subtask_sha) throw new DomainError('SUBTASK_NOT_INTEGRATED','集成时不能替换子任务候选',409);
        const resolvedIntSha = sb.integrated_sha ?? existingBinding.integrated_sha;
        if (!resolvedSubSha || !resolvedIntSha) {
          throw new DomainError('VALIDATION_ERROR', 'Marking subtask binding integrated requires both subtask_sha and integrated_sha', 400);
        }
      } else if (sb.status === 'abandoned') {
        if (hasLiveSubClaim && activeSubClaim?.session_id !== rawInput.session_id) {
          throw new DomainError('LEASE_CONFLICT', `Subtask change ${sb.change_id} has an active lease held by another session`, 409);
        }
        if (!['completed', 'abandoned'].includes(subChange.status)) {
          await this.db.update(t.changes).set({
            status: 'abandoned',
            version: subChange.version + 1,
            updated_at: nowIso,
          }).where(eq(t.changes.id, subChange.id));
        }
      }

      await this.db.update(t.workflowRunSubtasks).set({
        worker_session_id:worker,
        status: sb.status,
        subtask_sha: sb.subtask_sha !== undefined ? sb.subtask_sha : existingBinding.subtask_sha,
        integrated_sha: sb.integrated_sha !== undefined ? sb.integrated_sha : existingBinding.integrated_sha,
        updated_at: nowIso,
      }).where(eq(t.workflowRunSubtasks.id, existingBinding.id));
    }

    // R07: When cancelling a run (including offline cancel after pause/crash), release any active claim held by its executor session
    if (rawInput.operation === 'update' && nextState === 'cancelled' && change.lifecycle === 'managed') {
      const claimSessionId = rawInput.session_id ?? existing.executor_session_id;
      if (claimSessionId) {
        await this.db.update(t.claims)
          .set({ released_at: nowIso, release_reason: 'cancelled' })
          .where(and(
            eq(t.claims.project_id, projectId),
            eq(t.claims.change_id, change.id),
            eq(t.claims.session_id, claimSessionId),
            isNull(t.claims.released_at),
          ));
      }
    }

    if (rawInput.prior_events?.length) {
      await this.appendPriorEpochEvents(projectId, existing, rawInput.run_epoch, rawInput.prior_events, nowIso);
    }

    const lastEventSeq = rawInput.events?.length
      ? await this.appendFencedEvents(projectId, existing, rawInput.run_epoch, rawInput.events, nowIso)
      : existing.last_event_seq;

    // Upsert step record SCOPED TO run_epoch so newer epochs NEVER overwrite historical epoch steps (Section 6.4)!
    let savedStep: t.WorkflowStepRow | undefined;
    if (rawInput.step) {
      const s = rawInput.step;
      const stepEpoch = s.run_epoch ?? rawInput.run_epoch;
      if (stepEpoch > rawInput.run_epoch) {
        throw new DomainError('VALIDATION_ERROR', `Step run_epoch (${stepEpoch}) cannot exceed current run_epoch (${rawInput.run_epoch})`, 400);
      }
      const [foundStep] = await this.db.select().from(t.workflowSteps).where(and(
        eq(t.workflowSteps.run_id, existing.id),
        eq(t.workflowSteps.run_epoch, stepEpoch),
        eq(t.workflowSteps.phase, s.phase),
        eq(t.workflowSteps.attempt, s.attempt),
        eq(t.workflowSteps.subtask_id, s.subtask_id),
      ));
      const sanitizedArtifact = stripLocalSensitiveFields(s.artifact_summary) as Record<string, unknown>;
      if (change.acceptance_contract && foundStep && foundStep.status!=='running') {
        throw new DomainError('VERIFICATION_REQUIRED','不能改写已结束的受限步骤',409);
      }
      const sanitizedUsage = s.usage ? stripLocalSensitiveFields(s.usage) as Record<string, unknown> : null;
      const stepTaskDefVersion = s.task_definition_version ?? change.definition_version;

      if (stepEpoch < rawInput.run_epoch) {
        // Prior-epoch step updates are ONLY permitted to reconcile an existing crashed `running` step to `interrupted`!
        if (!foundStep) {
          throw new DomainError('RUN_STALE_EPOCH', `Cannot insert a new step into prior run_epoch ${stepEpoch}`, 409);
        }
        if (foundStep.status !== 'running' || s.status !== 'interrupted') {
          throw new DomainError('RUN_STALE_EPOCH', `Prior-epoch step ${foundStep.id} (status=${foundStep.status}) can only transition running -> interrupted during crash reconciliation`, 409);
        }
        [savedStep] = await this.db.update(t.workflowSteps).set({
          status: 'interrupted',
          failure_code: s.failure_code ?? 'ambiguous_crash_reconciled',
          failure_message: s.failure_message ? redact(s.failure_message) : foundStep.failure_message,
          completed_at: s.completed_at ?? nowIso,
        }).where(eq(t.workflowSteps.id, foundStep.id)).returning();
      } else if (foundStep) {
        [savedStep] = await this.db.update(t.workflowSteps).set({
          actual_model: s.actual_model ?? foundStep.actual_model,
          model_verified: s.model_verified,
          input_version: s.input_version,
          task_definition_version: stepTaskDefVersion,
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
          run_epoch: stepEpoch,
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
          task_definition_version: stepTaskDefVersion,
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

    // ---- ATOMIC COMPLETION (F2 + R09 + Round 2 evidence consistency): strict unified validation, never partial! ----
    let completedChange: t.Change | undefined;
    const completedSubtaskChanges: t.Change[] = [];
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

      // Order ALL steps chronologically; the LATEST step of each required phase MUST be valid & passing
      // (a newer failed/interrupted step ALWAYS invalidates earlier passing attempts; both goal & task definition versions must match!)
      const allSteps = await this.db.select().from(t.workflowSteps)
        .where(and(eq(t.workflowSteps.project_id, projectId), eq(t.workflowSteps.run_id, existing.id)))
        .orderBy(asc(t.workflowSteps.run_epoch), asc(t.workflowSteps.attempt), asc(t.workflowSteps.started_at), asc(t.workflowSteps.id));

      const requiredPhases = REQUIRED_TEMPLATE_PHASES[existing.template] ?? REQUIRED_TEMPLATE_PHASES.standard!;
      for (const phase of requiredPhases) {
        const phaseSteps = allSteps.filter(s => s.phase === phase);
        const latest = phaseSteps[phaseSteps.length - 1];
        if (!latest || latest.status !== 'completed') {
          throw new DomainError(
            'INCOMPLETE_WORKFLOW',
            `Latest workflow phase "${phase}" has not completed (status=${latest?.status ?? 'missing'})`,
            409,
          );
        }
        if (latest.input_version !== goal.definition_version || latest.task_definition_version !== change.definition_version) {
          throw new DomainError(
            'VERIFICATION_REQUIRED',
            `Latest workflow phase "${phase}" was executed against stale definitions (goal=${latest.input_version}/${goal.definition_version}, task=${latest.task_definition_version}/${change.definition_version})`,
            409,
          );
        }
        if (phase === 'plan_review') {
          const prArtifact = latest.artifact_summary as { verdict?: string } | undefined;
          if (prArtifact?.verdict !== 'approve') {
            throw new DomainError(
              'PLAN_REVIEW_REQUIRED',
              `Latest plan_review step verdict is "${prArtifact?.verdict ?? 'missing'}", expected "approve"`,
              409,
            );
          }
        }
      }

      // Section 7.3: Explicit requirement_version and task_definition_version MUST match current authoritative definitions!
      if (rawInput.requirement_version === undefined || rawInput.requirement_version !== goal.definition_version) {
        throw new DomainError('VERIFICATION_REQUIRED', 'Completion requires requirement_version matching current goal definition_version', 409);
      }
      if (rawInput.task_definition_version === undefined || rawInput.task_definition_version !== change.definition_version) {
        throw new DomainError('VERIFICATION_REQUIRED', 'Completion requires task_definition_version matching current change definition_version', 409);
      }

      const testSteps = allSteps.filter(s => s.phase === 'testing');
      const latestTest = testSteps[testSteps.length - 1];
      const testArtifact = latestTest?.artifact_summary as {
        overall_passed?: boolean;
        candidate_sha?: string;
        missing_criteria_indices?: number[];
      } | undefined;
      if (
        !latestTest ||
        latestTest.status !== 'completed' ||
        latestTest.input_version !== goal.definition_version ||
        latestTest.task_definition_version !== change.definition_version ||
        !testArtifact?.overall_passed ||
        testArtifact.candidate_sha !== rawInput.candidate_sha ||
        !Array.isArray(testArtifact.missing_criteria_indices) ||
        testArtifact.missing_criteria_indices.length > 0 ||
        latestTest.candidate_sha !== rawInput.candidate_sha
      ) {
        throw new DomainError('VERIFICATION_REQUIRED', 'Latest local test step must be passing, complete (empty missing_criteria_indices), version-matched, and bound to exact candidate_sha', 409);
      }

      const auditSteps = allSteps.filter(s => s.phase === 'code_review');
      const latestAudit = auditSteps[auditSteps.length - 1];
      const auditArtifact = latestAudit?.artifact_summary as { verdict?: string; reviewed_sha?: string } | undefined;
      const auditShaMatches = Boolean(
        auditArtifact?.reviewed_sha &&
        auditArtifact.reviewed_sha === rawInput.candidate_sha &&
        latestAudit?.candidate_sha === rawInput.candidate_sha,
      );
      if (
        !latestAudit ||
        latestAudit.status !== 'completed' ||
        latestAudit.input_version !== goal.definition_version ||
        latestAudit.task_definition_version !== change.definition_version ||
        auditArtifact?.verdict !== 'pass' ||
        !auditShaMatches
      ) {
        throw new DomainError('AUDIT_REQUIRED', 'Latest code audit step must have status="completed", verdict="pass", matching versions, and exact candidate_sha', 409);
      }

      // Unified domain completion validation for primary change (shared with switchboard_report_progress)
      const { verified, isolation } = await validateChangeCompletion({
        validatedWorkflowEvidence:change.acceptance_contract ? await checkEvidence(this.db,existing,change,rawInput,latestTest,latestAudit,allSteps) : false,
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

      // R09 + Section 7.1 + Round 4 Section 6.1: Atomically complete ALL & ONLY parallel child subtasks
      // authoritatively created & bound to THIS parallel_split run!
      const submittedSubtasks = rawInput.completed_subtasks ?? [];
      if (submittedSubtasks.length > 0 && existing.template !== 'parallel_split') {
        throw new DomainError('FORBIDDEN', 'completed_subtasks is only allowed for parallel_split workflow runs', 403);
      }
      if (new Set(submittedSubtasks.map(s => s.change_id)).size !== submittedSubtasks.length) {
        throw new DomainError('VALIDATION_ERROR', 'completed_subtasks contains duplicate change_id entries', 400);
      }
      const boundRows = existing.template === 'parallel_split'
        ? await this.db.select().from(t.workflowRunSubtasks).where(and(
          eq(t.workflowRunSubtasks.project_id, projectId),
          eq(t.workflowRunSubtasks.run_id, existing.id),
        ))
        : [];
      const requiredBindings = boundRows.filter(r => r.status !== 'abandoned');
      const boundByChangeId = new Map(boundRows.map(r => [r.change_id, r]));
      const submittedIds = new Set(submittedSubtasks.map(s => s.change_id));

      // Section 6.1: Parent cannot complete while omitting required bound subtasks or leaving any bound subtask unintegrated!
      for (const reqBind of requiredBindings) {
        if (reqBind.status !== 'integrated' || reqBind.integrated_sha !== rawInput.candidate_sha) {
          throw new DomainError(
            'SUBTASK_NOT_INTEGRATED',
            `Bound subtask "${reqBind.subtask_id}" (${reqBind.change_id}) is not integrated into candidate_sha ${rawInput.candidate_sha} (status=${reqBind.status})`,
            409,
          );
        }
        if (!submittedIds.has(reqBind.change_id)) {
          throw new DomainError(
            'SUBTASK_COMPLETION_MISSING',
            `Bound integrated subtask "${reqBind.subtask_id}" (${reqBind.change_id}) must be included in completed_subtasks with verification evidence`,
            409,
          );
        }
      }

      for (const sub of submittedSubtasks) {
        if (sub.change_id === change.id) {
          throw new DomainError('VALIDATION_ERROR', 'completed_subtasks cannot reference the parent change itself');
        }
        const binding = boundByChangeId.get(sub.change_id);
        if (!binding || binding.status === 'abandoned') {
          throw new DomainError('FORBIDDEN', `Subtask change ${sub.change_id} is not authoritatively bound to workflow run ${existing.id}`, 403);
        }
        if (binding.status !== 'integrated' || binding.integrated_sha !== rawInput.candidate_sha || binding.subtask_sha !== sub.subtask_sha) {
          throw new DomainError(
            'SUBTASK_NOT_INTEGRATED',
            `Subtask change ${sub.change_id} must be integrated into candidate_sha ${rawInput.candidate_sha} with matching subtask_sha before completion (status=${binding.status})`,
            409,
          );
        }
        const subChange = await this.verifyChangeAccess(sub.change_id);
        if (subChange.goal_id !== change.goal_id || subChange.parent_run_id !== existing.id) {
          throw new DomainError('FORBIDDEN', `Subtask change ${sub.change_id} is not authoritatively owned by workflow run ${existing.id}`, 403);
        }
        if (sub.verification.head_sha !== rawInput.candidate_sha) {
          throw new DomainError('SHA_MISMATCH', `Subtask ${sub.change_id} verification.head_sha must match integrated candidate_sha`, 409);
        }
        checkIntegratedProof(change,subChange,binding,sub.verification,latestTest,latestAudit);
        // Section 6.1: Subtask MUST have ZERO active unexpired leases before atomic parent-led completion!
        const activeSubClaim = await this.management.currentClaim(subChange.id, projectId);
        if (activeSubClaim && Date.parse(activeSubClaim.expires_at) > this.clock().getTime()) {
          throw new DomainError('LEASE_CONFLICT', `Subtask change ${sub.change_id} still has an active lease held by session ${activeSubClaim.session_id}`, 409);
        }

        const subCheck = await validateChangeCompletion({
          db: this.db,
          actor: this.actor,
          management: this.management,
          clock: this.clock,
          change: subChange,
          goal,
          sessionId: rawInput.session_id,
          expectedVersion: sub.expected_version,
          verification: sub.verification,
          allowFromStatus: ['verifying'],
          skipLeaseCheck: true, // Bound subtask ownership + zero foreign active lease + parent primary lease all verified above
        });
        const [updatedSub] = await this.db.update(t.changes).set({
          status: 'completed',
          version: subChange.version + 1,
          summary: redact(sub.summary),
          branch: rawInput.candidate_branch ?? subChange.branch,
          verification: subCheck.verified,
          updated_at: nowIso,
        }).where(eq(t.changes.id, subChange.id)).returning();
        if (updatedSub) completedSubtaskChanges.push(updatedSub);

        await this.db.update(t.workflowRunSubtasks).set({
          status: 'completed',
          updated_at: nowIso,
        }).where(eq(t.workflowRunSubtasks.id, binding.id));

        await recordCompletionIsolationAndReleaseLease({
          db: this.db,
          actor: this.actor,
          clock: this.clock,
          change: subChange,
          sessionId: rawInput.session_id,
          verified: subCheck.verified,
          isolation: subCheck.isolation,
          releaseReason: 'workflow_completed',
        });
        await publish(this.db, this.actor, 'change.updated', subChange.id, {
          status: 'completed',
          version: subChange.version + 1,
          session_id: rawInput.session_id,
          workflow_run_id: existing.id,
          subtask_sha: sub.subtask_sha,
          integrated_sha: rawInput.candidate_sha,
        }, this.clock);
      }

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
    // Section 7.2: NEVER allow `update` to replace an already-bound executor_session_id (only `register` or `resume` may set/change it;
    // initial first-time bind from null is permitted ONLY while transitioning from `queued`).
    const nextExecutorSessionId = existing.executor_session_id
      ?? (existing.state === 'queued' ? (rawInput.session_id ?? null) : null);
    const budget = rawInput.operation === 'update' && rawInput.budget
      ? workflowBudgetSchema.safeParse(rawInput.budget).data : undefined;
    const snapshot = rawInput.config_snapshot
      ? stripLocalSensitiveFields(rawInput.config_snapshot) as Record<string, unknown> : existing.config_snapshot;
    const [updatedRun] = await this.db.update(t.workflowRuns).set({
      ...(change.acceptance_contract && change.goal_definition_version===goal.definition_version && existing.policy_history?.at(-1)?.task !== change.definition_version ? {
        policy_history: [...(existing.policy_history ?? []), { goal: goal.definition_version, task: change.definition_version, contract: change.acceptance_contract }],
      } : {}),
      executor_session_id: nextExecutorSessionId,
      state: nextState,
      run_epoch: existing.run_epoch,
      control_version: rawInput.control_version ?? existing.control_version,
      last_event_seq: lastEventSeq,
      requirement_version: rawInput.requirement_version ?? existing.requirement_version,
      task_definition_version: rawInput.task_definition_version ?? existing.task_definition_version,
      candidate_branch: rawInput.candidate_branch !== undefined ? rawInput.candidate_branch : existing.candidate_branch,
      candidate_sha: rawInput.candidate_sha !== undefined ? rawInput.candidate_sha : existing.candidate_sha,
      waiting_reason: rawInput.waiting_reason !== undefined ? rawInput.waiting_reason : (isTerminal ? null : existing.waiting_reason),
      failure_reason: rawInput.failure_reason !== undefined ? (rawInput.failure_reason ? redact(rawInput.failure_reason) : null) : existing.failure_reason,
      budget_usage: rawInput.budget_usage ? (stripLocalSensitiveFields(rawInput.budget_usage) as Record<string, unknown>) : existing.budget_usage,
      budget: budget ?? existing.budget,
      config_snapshot: { ...snapshot, ...(budget ? { budgets: budget } : {}), ...binding },
      delivery_summary: rawInput.delivery_summary !== undefined
        ? (rawInput.delivery_summary ? stripLocalSensitiveFields(rawInput.delivery_summary) as Record<string, unknown> : null)
        : existing.delivery_summary,
      updated_at: nowIso,
      completed_at: isTerminal ? (existing.completed_at ?? nowIso) : null,
    }).where(eq(t.workflowRuns.id, existing.id)).returning();

    await publish(this.db, this.actor, rawInput.operation === 'complete' ? 'workflow.run_completed' : 'workflow.run_updated', existing.id, {
      change_id: change.id,
      state: nextState,
      run_epoch: existing.run_epoch,
      step_phase: savedStep?.phase,
      session_id: rawInput.session_id,
    }, this.clock);

    return {
      run: updatedRun!,
      ...(savedStep ? { step: savedStep } : {}),
      ...(completedChange ? { change: completedChange } : {}),
      ...(completedSubtaskChanges.length ? { completed_subtasks: completedSubtaskChanges } : {}),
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

export async function listProjectRuns(db: Database, actor: Actor, projectId: string,
  query: { before?: string; change_id?: string } = {}) {
  await assertProjectScopeForRead(db, actor, projectId);
  const r = t.workflowRuns;
  const scope = and(eq(r.project_id, projectId), sql`exists (select 1 from live_changes c where c.id = ${r.change_id})`, query.change_id ? eq(r.change_id, query.change_id) : undefined);
  const [cursor] = query.before ? await db.select({ started: r.started_at, id: r.id })
    .from(r).where(and(scope, eq(r.id, query.before))) : [];
  if (query.before && !cursor) throw new DomainError('RUN_NOT_FOUND', 'Workflow run was not found', 404);
  const page = await db.select().from(r).where(and(scope, cursor
    ? sql`(${r.started_at}, ${r.id}) < (${cursor.started}::timestamptz, ${cursor.id}::uuid)` : undefined))
    .orderBy(desc(r.started_at), desc(r.id)).limit(51);
  const runs = page.slice(0, 50);

  const runIds = runs.map(r => r.id);
  const s = t.workflowSteps;
  const steps = runIds.length
    ? await db.select({
      run_id: s.run_id, phase: s.phase, attempt: s.attempt, role: s.role, provider_id: s.provider_id,
      requested_model: s.requested_model, actual_model: s.actual_model, model_verified: s.model_verified,
      status: s.status, duration_ms: s.duration_ms,
      reconnecting: sql<boolean>`coalesce(${s.artifact_summary}->>'reconnecting' = 'true', false)`,
      verdict: sql<string | null>`${s.artifact_summary}->>'verdict'`,
    }).from(s).where(and(eq(s.project_id, projectId), inArray(s.run_id, runIds)))
      .orderBy(asc(s.run_epoch), asc(s.started_at), asc(s.id))
    : [];

  const stepsByRun = new Map<string, typeof steps>();
  for (const s of steps) {
    const arr = stepsByRun.get(s.run_id) ?? [];
    arr.push(s);
    stepsByRun.set(s.run_id, arr);
  }

  const items = runs.map(r => {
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
          reconnecting: latestStep.status === 'running' && latestStep.reconnecting,
          status: latestStep.status,
          duration_ms: latestStep.duration_ms,
        }
        : null,
      steps_count: runSteps.length,
      repair_count: repairCount,
      latest_audit_verdict: latestAudit?.verdict ?? null,
      started_at: r.started_at,
      updated_at: r.updated_at,
      completed_at: r.completed_at,
    };
  });
  return { runs: items, next_cursor: page.length > runs.length ? runs.at(-1)!.id : null };
}

export async function getProjectRunDetail(db: Database, actor: Actor, projectId: string, runId: string, ifNoneMatch?: string) {
  await assertProjectScopeForRead(db, actor, projectId);
  const [run] = await db.select({ ...getTableColumns(t.workflowRuns), revision: sql<string>`xmin::text` }).from(t.workflowRuns).where(and(
    sql`exists (select 1 from live_changes c where c.id = ${t.workflowRuns.change_id})`,
    eq(t.workflowRuns.id, runId),
    eq(t.workflowRuns.project_id, projectId),
  ));
  if (!run) throw new DomainError('RUN_NOT_FOUND', 'Workflow run was not found', 404);

  if (actor.account && run.initiator_user_id !== actor.account.user_id) {
    throw new DomainError('FORBIDDEN', 'Detailed workflow run reports are visible only to the initiating user', 403);
  }

  // A report updates the run row in the same transaction as its steps and events.
  // Include the row version so two updates in the same millisecond still invalidate the cache.
  const etag = `"run-${createHash('sha256').update(JSON.stringify({
    id: run.id, projectId, u: run.updated_at, revision: run.revision, seq: run.last_event_seq,
    uid: actor.account?.user_id ?? actor.member,
  })).digest('hex').slice(0, 24)}"`;
  if (ifNoneMatch === etag) return { etag, data: null };

  const [steps, events] = await Promise.all([
    db.select({ ...getTableColumns(t.workflowSteps), passed: passedTestEvidence }).from(t.workflowSteps)
      .where(and(eq(t.workflowSteps.project_id, projectId), eq(t.workflowSteps.run_id, runId)))
      .orderBy(asc(t.workflowSteps.run_epoch), asc(t.workflowSteps.started_at), asc(t.workflowSteps.id)),
    db.select().from(t.workflowEvents)
      .where(and(eq(t.workflowEvents.project_id, projectId), eq(t.workflowEvents.run_id, runId)))
      .orderBy(asc(t.workflowEvents.run_epoch), asc(t.workflowEvents.seq)),
  ]);

  const test = steps.filter(s => s.phase === 'testing' && !s.subtask_id).at(-1);
  const currentTest = test && testResult(test, {
    epoch: run.run_epoch, state: run.state, candidate: run.candidate_sha,
    requirement: run.requirement_version, taskVersion: run.task_definition_version,
  }) === 'passed' ? test.id : null;
  return {
    etag,
    data: {
      run: {
        id: run.id,
        passing_test_step_id: currentTest,
        revision: run.revision,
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
      steps: steps.map(({ passed: _passed, ...step }) => step),
      events,
    },
  };
}

export async function computeOrchestrationStats(db: Database, actor: Actor, projectId: string) {
  await assertProjectScopeForRead(db, actor, projectId);
  // Scope stats strictly to runs the actor is authorized to inspect in detail (privacy consistent with detail/list!)
  const r = t.workflowRuns;
  const s = t.workflowSteps;
  const runs = await db.select({ id: r.id, template: r.template, state: r.state }).from(r).where(and(
    sql`exists (select 1 from live_changes c where c.id = ${r.change_id})`,
    eq(t.workflowRuns.project_id, projectId),
    actor.account ? eq(t.workflowRuns.initiator_user_id, actor.account.user_id) : undefined,
  ));
  const visibleSteps = await db.select({
    verdict:sql<string|null>`${s.artifact_summary}->>'verdict'`,
    run_id: s.run_id, phase: s.phase, provider_id: s.provider_id, status: s.status, model_verified: s.model_verified,
    actual_model: s.actual_model, requested_model: s.requested_model, duration_ms: s.duration_ms, usage: s.usage,
    issues: sql<number>`case when jsonb_typeof(${s.artifact_summary}->'issues') = 'array'
      then jsonb_array_length(${s.artifact_summary}->'issues') else 0 end`,
  }).from(s).innerJoin(r, and(eq(r.id, s.run_id), eq(r.project_id, s.project_id)))
    .where(and(eq(s.project_id, projectId), actor.account ? eq(r.initiator_user_id, actor.account.user_id) : undefined,
      sql`${s.phase} <> 'testing' and ${s.runtime_kind} <> 'deterministic_process'`))
    .orderBy(asc(s.run_epoch),asc(s.attempt),asc(s.started_at),asc(s.id));
  const e=t.workflowEvents;
  const visibleEvents=await db.select({run_id:e.run_id,event_type:e.event_type,created_at:e.created_at,
    category:sql<string|null>`${e.payload}->>'category'`}).from(e).innerJoin(r,and(eq(r.id,e.run_id),eq(r.project_id,e.project_id)))
    .where(and(eq(e.project_id,projectId),actor.account ? eq(r.initiator_user_id,actor.account.user_id) : undefined,
      inArray(e.event_type,['run.waiting_input','run.resumed','run.completed','run.cancelled','run.failed','evidence.collecting','evidence.added',
        'control.correct','control.stop_confirmed','control.switch_role_model','control.pause','control.cancel','policy.violated'])))
    .orderBy(asc(e.run_epoch),asc(e.seq));

  const byModel = new Map<string, {
    model_label: string;
    provider_id: string;
    invocations: number;
    steps: number;
    unknown_usage_requests: number;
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
    const label = s.model_verified && s.actual_model ? s.actual_model : `模型未确认 (${s.requested_model})`;
    const key = `${s.provider_id}::${label}`;
    const entry = byModel.get(key) ?? {
      model_label: label,
      provider_id: s.provider_id,
      invocations: 0,
      steps: 0,
      unknown_usage_requests: 0,
      completed: 0,
      failed: 0,
      total_duration_ms: 0,
      duration_samples: 0,
      total_tokens: null,
      api_cost_usd: null,
      audit_findings_reported: 0,
      repair_steps: 0,
    };
    const usage = s.usage as { requests?: number; unknown_usage_requests?: number; total_tokens?: number; cost_usd?: number | null; billing_mode?: string } | null;
    // Legacy records have only a per-step usage snapshot.
    const requests = typeof usage?.requests === 'number' && Number.isSafeInteger(usage.requests) && usage.requests >= 0 ? usage.requests : 1;
    entry.invocations += requests;
    entry.steps++;
    entry.unknown_usage_requests += typeof usage?.unknown_usage_requests === 'number'
      ? Math.min(requests, Math.max(0, usage.unknown_usage_requests)) : typeof usage?.total_tokens === 'number' ? 0 : requests;
    if (s.status === 'completed') entry.completed++;
    if (s.status === 'failed') entry.failed++;
    if (typeof s.duration_ms === 'number') {
      entry.total_duration_ms += s.duration_ms;
      entry.duration_samples++;
    }
    if (usage && typeof usage.total_tokens === 'number') {
      entry.total_tokens = (entry.total_tokens ?? 0) + usage.total_tokens;
    }
    if (usage && typeof usage.cost_usd === 'number' && usage.billing_mode === 'api') {
      entry.api_cost_usd = (entry.api_cost_usd ?? 0) + usage.cost_usd;
    }
    if (s.phase === 'code_review') entry.audit_findings_reported += s.issues;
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
    audit_effects:summarizeAuditEffects(runs,visibleSteps,visibleEvents),
    active_runs: runs.filter(r => !TERMINAL_STATES.includes(r.state as (typeof TERMINAL_STATES)[number])).length,
    completed_runs: completedRuns.length,
    failed_runs: runs.filter(r => r.state === 'failed').length,
    first_pass_rate: completedRuns.length > 0 ? Number((firstPassCompleted / completedRuns.length).toFixed(3)) : null,
    total_repair_steps: visibleSteps.filter(s => s.phase === 'repairing').length,
    models: [...byModel.values()].map(m => ({
      model_label: m.model_label,
      provider_id: m.provider_id,
      invocations: m.invocations,
      steps: m.steps,
      unknown_usage_requests: m.unknown_usage_requests,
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
