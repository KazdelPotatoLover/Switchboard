import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { ConnectionConfig } from '../client/connection.js';
import type { OrchestrationRunJournal, RunStepRecord } from './journal.js';
import type { DeliveryReportArtifact, RequirementSnapshot, TestReportArtifact, WorkflowTemplateName } from './types.js';

export type ServerLeaseHandle = {
  session_id: string;
  runtime_id: string;
  runtime_epoch: number;
  runtime_version: number;
  runtime_expires_at: string;
  lease_id?: string;
  lease_epoch?: number;
  lease_expires_at?: string;
  change_version: number;
  definition_version: number;
  goal_definition_version: number;
  goal_version: number;
};

export type ServerRunInspection = {
  run: {
    id: string;
    state: string;
    run_epoch: number;
    control_version: number;
    last_event_seq: number;
    requirement_version: number;
    task_definition_version?: number;
    candidate_sha: string | null;
    candidate_branch: string | null;
  } | null;
  project_capacity?: {
    max_primary_tasks: number;
    active_claims: number;
    available_slots: number;
  };
  change: {
    id: string;
    goal_id: string;
    title: string;
    status: string;
    lifecycle: string;
    version: number;
    definition_version: number;
    goal_definition_version: number;
    task_acceptance: string[];
    goal_criteria_indices: number[];
    likely_scope: string[];
  };
  goal: {
    id: string;
    title: string;
    objective: string;
    acceptance: string[];
    plan_state: string;
    version: number;
    definition_version: number;
  };
  steps: {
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
};

export type SubtaskLeaseHandle = {
  session_id: string;
  runtime_id: string;
  runtime_epoch: number;
  runtime_version: number;
  runtime_expires_at: string;
  change_id: string;
  change_version: number;
  definition_version: number;
  goal_definition_version: number;
  lease_id: string;
  lease_epoch: number;
  lease_expires_at: string;
};

export type CompletedSubtaskCompletionItem = {
  change_id: string;
  expected_version: number;
  subtask_sha: string;
  summary: string;
  verification: {
    head_sha: string;
    command: string;
    result: 'passed';
    definition_version: number;
    goal_definition_version: number;
    criteria: { index: number; passed: boolean; evidence: string }[];
  };
};

export class SubtaskCapacityError extends Error {
  constructor(
    message: string,
    public readonly proposedChange?: {
      change_id: string;
      change_version: number;
      definition_version: number;
      goal_definition_version: number;
    },
  ) {
    super(message);
    this.name = 'SubtaskCapacityError';
  }
}

export function isCapacityError(err: unknown): boolean {
  if (err instanceof SubtaskCapacityError) return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /PROJECT_CAPACITY|CAPACITY_REACHED/i.test(msg);
}

export interface OrchestrationServerReporter {
  registerAndClaim(params: {
    journal: OrchestrationRunJournal;
    configSnapshot: Record<string, unknown>;
    expectedRequirementVersion?: number;
    modelName?: string;
  }): Promise<{
    lease: ServerLeaseHandle;
    requirement: RequirementSnapshot;
  }>;
  reclaimOnResume(params: {
    journal: OrchestrationRunJournal;
    modelName?: string;
  }): Promise<{
    lease: ServerLeaseHandle;
    requirement: RequirementSnapshot;
    serverInspection: ServerRunInspection;
  }>;
  resumeRunEpoch(params: {
    journal: OrchestrationRunJournal;
    lease: ServerLeaseHandle;
  }): Promise<void>;
  cancelRunOnServer(params: {
    runId: string;
    changeId: string;
    controlVersion: number;
    reason: string;
    requestId: string;
  }): Promise<{ outcome: 'not_registered' | 'cancelled' | 'already_completed'; serverInspection?: ServerRunInspection }>;
  inspectRun(params: { runId: string; changeId: string }): Promise<ServerRunInspection>;
  heartbeat(params: { lease: ServerLeaseHandle; state: 'running' | 'waiting' }): Promise<void>;
  renewLease(params: { changeId: string; lease: ServerLeaseHandle }): Promise<void>;
  heartbeatSubtask(handle: SubtaskLeaseHandle, state?: 'running' | 'waiting'): Promise<void>;
  renewSubtaskLease(handle: SubtaskLeaseHandle): Promise<void>;
  releaseLease(params: { changeId: string; lease: ServerLeaseHandle }): Promise<void>;
  reclaimPrimaryLease(params: { changeId: string; lease: ServerLeaseHandle }): Promise<void>;
  syncRunUpdate(journal: OrchestrationRunJournal, step?: RunStepRecord): Promise<void>;
  reportChangeStage(params: {
    changeId: string;
    lease: ServerLeaseHandle;
    status: 'implementing' | 'verifying';
    summary: string;
    branch?: string;
    modelName?: string;
  }): Promise<number>;
  applyServerCorrection(params: {
    goalId: string;
    changeId: string;
    lease: ServerLeaseHandle;
    objective?: string;
    acceptance?: string[];
    prohibitedReason?: string;
    prohibitedConditions?: string;
  }): Promise<{ requirement: RequirementSnapshot; goalVersion: number }>;
  openSubtaskLease(params: {
    projectId: string;
    goalId: string;
    title: string;
    taskAcceptance: string[];
    goalCriteriaIndices: number[];
    allowedWritePaths: string[];
    existingChangeId?: string | null;
    existingChangeVersion?: number | null;
    modelName?: string;
  }): Promise<SubtaskLeaseHandle>;
  reportSubtaskVerifying(handle: SubtaskLeaseHandle, params: { summary: string; branch?: string }): Promise<{ changeVersion: number }>;
  releaseAndCloseSubtask(handle: SubtaskLeaseHandle, status?: 'abandoned' | 'released'): Promise<void>;
  recordFeedbackUse(params: {
    changeId: string;
    sessionId: string;
    lease: ServerLeaseHandle;
    findingId: string;
    outcome: 'adopted' | 'not_applicable' | 'retest' | 'refuted';
    rationale: string;
    modelName?: string;
    requestId?: string;
  }): Promise<void>;
  publishMemoryFindings(params: {
    changeId: string;
    sessionId: string;
    lease: ServerLeaseHandle;
    findings: { kind: string; content: string; confidence?: number; detail?: string; conditions?: string }[];
    modelName?: string;
    requestId?: string;
  }): Promise<void>;
  completeRunAtomically(params: {
    journal: OrchestrationRunJournal;
    lease: ServerLeaseHandle;
    testReport: TestReportArtifact;
    delivery: DeliveryReportArtifact;
    summary: string;
    requestId: string;
    completedSubtasks?: CompletedSubtaskCompletionItem[];
  }): Promise<void>;
  closeSession(lease?: ServerLeaseHandle, state?: 'stopped' | 'error' | 'budget_exhausted'): Promise<void>;
}

export function isTransientReporterError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /UPSTREAM_UNAVAILABLE|fetch failed|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EPIPE|network|timeout|socket|503|502|504|Not connected|Connection closed|terminated|other side closed/i.test(msg);
}

export function isFatalFenceError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /RUNTIME_EXPIRED|RUNTIME_STALE|LEASE_REQUIRED|LEASE_EXPIRED|LEASE_CONFLICT|UNAUTHORIZED|FORBIDDEN|CREDENTIAL_REVOKED|HTTP 401|HTTP 403|RUN_STALE_EPOCH|INVALID_RUN_EPOCH|STALE_SESSION|RUN_TERMINAL|STALE_CONTROL_VERSION|IDENTITY_MISMATCH/i.test(msg);
}

function buildRequirementFromServer(params: {
  projectId: string;
  goal: ServerRunInspection['goal'];
  change: ServerRunInspection['change'];
  relatedWorkIds: string[];
  relevantFeedback: RequirementSnapshot['relevant_feedback'];
}): RequirementSnapshot {
  const { projectId, goal, change, relatedWorkIds, relevantFeedback } = params;
  const isManaged = change.lifecycle === 'managed' && change.task_acceptance.length > 0;
  const acceptance = isManaged
    ? change.task_acceptance.map((text, index) => ({
      index,
      text,
      ...(change.goal_criteria_indices[index] !== undefined ? { goal_criterion_index: change.goal_criteria_indices[index] } : {}),
    }))
    : goal.acceptance.map((text, index) => ({ index, text }));

  return {
    project_id: projectId,
    goal_id: goal.id,
    change_id: change.id,
    title: change.title || goal.title,
    task_title: change.title,
    parent_goal_title: goal.title,
    objective: goal.objective,
    acceptance,
    prohibited_changes: [],
    allowed_write_paths: [],
    hint_scope: change.likely_scope,
    requirement_version: goal.definition_version,
    task_definition_version: change.definition_version,
    goal_definition_version: goal.definition_version,
    related_work_ids: relatedWorkIds,
    relevant_feedback: relevantFeedback,
  };
}

/**
 * Official Streamable HTTP MCP client reporter for the local orchestration executor.
 */
export class McpOrchestrationReporter implements OrchestrationServerReporter {
  private client: Client | null = null;
  private activeLease: ServerLeaseHandle | null = null;

  constructor(
    private readonly connection: ConnectionConfig,
    private readonly token: string,
  ) {}

  private runtimeFence(lease?: Pick<ServerLeaseHandle, 'runtime_id' | 'runtime_epoch'> | null): Record<string, unknown> {
    const target = lease ?? this.activeLease;
    if (!target?.runtime_id || !target?.runtime_epoch) return {};
    return { runtime_id: target.runtime_id, runtime_epoch: target.runtime_epoch };
  }

  private leaseFence(lease?: Pick<ServerLeaseHandle, 'lease_id' | 'lease_epoch'> | null): Record<string, unknown> {
    const target = lease ?? this.activeLease;
    if (!target?.lease_id || !target?.lease_epoch) return {};
    return { lease_id: target.lease_id, lease_epoch: target.lease_epoch };
  }

  private async connect(): Promise<Client> {
    if (this.client) return this.client;
    const c = new Client({ name: 'preflight-orchestrator', version: '0.1.0' });
    await c.connect(new StreamableHTTPClientTransport(new URL(this.connection.server_url), {
      requestInit: { headers: { Authorization: `Bearer ${this.token}` } },
    }));
    this.client = c;
    return c;
  }

  private resetClient() {
    const old = this.client;
    this.client = null;
    if (old) void old.close().catch(() => {});
  }

  private async callWithMeta<T>(name: string, args: Record<string, unknown>, requestId?: string): Promise<{ data: T; meta?: Record<string, unknown> }> {
    try {
      const c = await this.connect();
      const isRead = ['preflight_get_project', 'preflight_get_context', 'preflight_search_findings', 'preflight_get_updates'].includes(name);
      const res = await c.callTool({
        name,
        arguments: {
          ...args,
          ...(isRead ? {} : { request_id: requestId ?? randomUUID() }),
        },
      });
      if (res.isError) {
        const content = res.content as { type: string; text?: string }[];
        const parsed = JSON.parse(content[0]?.text ?? '{}') as { error?: { code?: string; message?: string } };
        throw new Error(`${parsed.error?.code ?? 'MCP_ERROR'}: ${parsed.error?.message ?? 'Tool call failed'}`);
      }
      const sc = res.structuredContent as { data: T; meta?: Record<string, unknown> };
      return { data: sc.data, meta: sc.meta };
    } catch (err) {
      if (isTransientReporterError(err)) this.resetClient();
      throw err;
    }
  }

  private async call<T>(name: string, args: Record<string, unknown>, requestId?: string): Promise<T> {
    const { data } = await this.callWithMeta<T>(name, args, requestId);
    return data;
  }

  private verifyConnectionIdentity(meta?: Record<string, unknown>): void {
    if (!meta || !this.connection.instance_id) return;
    if (
      meta.instance_id !== this.connection.instance_id ||
      (this.connection.user_id && meta.user_id !== this.connection.user_id) ||
      (this.connection.membership_id && meta.membership_id !== this.connection.membership_id) ||
      (this.connection.credential_id && meta.credential_id !== this.connection.credential_id) ||
      (this.connection.project_id && meta.project_id !== this.connection.project_id) ||
      (this.connection.repo_binding_version && meta.repo_binding_version !== this.connection.repo_binding_version)
    ) {
      throw new Error('IDENTITY_MISMATCH: Server instance, user, membership, credential, project, or repo binding no longer matches .preflight/connection.json');
    }
  }

  private async fetchContextKnowledge(changeId: string, sessionId: string) {
    const ctx = await this.call<{
      goal?: { definition_version: number };
      change?: { definition_version: number; goal_definition_version: number };
      related_work?: { change_id: string }[];
      knowledge?: {
        findings?: {
          id: string;
          kind: string;
          content: string;
          conditions?: string | null;
          detail?: string | null;
          feedback?: { reason: string | null; conditions: string; basis: string } | null;
        }[];
      };
    }>('preflight_get_context', {
      change_id: changeId,
      session_id: sessionId,
    });
    return {
      goalDefVersion: ctx.goal?.definition_version,
      changeDefVersion: ctx.change?.definition_version,
      relatedWorkIds: (ctx.related_work ?? []).map(r => r.change_id),
      relevantFeedback: (ctx.knowledge?.findings ?? []).slice(0, 8).map(f => ({
        finding_id: f.id,
        kind: f.kind,
        content: f.content,
        conditions: f.feedback?.conditions ?? f.conditions ?? null,
        reason: f.feedback ? f.feedback.reason : (f.detail ?? null),
        source_type: f.feedback?.basis ?? 'agent_report',
      })),
    };
  }

  async registerAndClaim(params: {
    journal: OrchestrationRunJournal;
    configSnapshot: Record<string, unknown>;
    expectedRequirementVersion?: number;
    modelName?: string;
  }) {
    const { journal, configSnapshot, expectedRequirementVersion, modelName } = params;
    // 1. Register run slot FIRST to enforce single active run AND read authoritative non-truncated change + goal!
    const reg = await this.callWithMeta<{
      run: { id: string; state: string; run_epoch: number };
      change: ServerRunInspection['change'];
      goal: ServerRunInspection['goal'];
    }>('preflight_report_run', {
      operation: 'register',
      run_id: journal.run_id,
      change_id: journal.change_id,
      run_epoch: journal.run_epoch,
      control_version: journal.control_version,
      ...(expectedRequirementVersion !== undefined ? { expected_requirement_version: expectedRequirementVersion } : {}),
      template: journal.template,
      base_sha: journal.base_sha,
      candidate_branch: journal.candidate_branch,
      candidate_sha: journal.candidate_sha,
      budget: journal.budget,
      budget_usage: journal.budget_usage,
      config_snapshot: configSnapshot,
    }, journal.start_request_id);

    this.verifyConnectionIdentity(reg.meta);

    let openedSession: { session: { id: string }; runtime: { instance_id: string; epoch: number; version: number; expires_at: string } } | null = null;
    try {
      openedSession = await this.call<{
        session: { id: string };
        runtime: { instance_id: string; epoch: number; version: number; expires_at: string };
      }>('preflight_manage_session', {
        operation: 'open',
        project_id: journal.project_id,
        instance_id: randomUUID(),
        agent_type: 'preflight-orchestrator',
        ...(modelName ? { model_name: modelName } : {}),
      });

      const isAuditOnly = (journal.template as WorkflowTemplateName) === 'audit_only';
      let changeVersion = reg.data.change.version;
      let defVersion = reg.data.change.definition_version;
      let goalDefVersion = reg.data.goal.definition_version;
      let leaseId: string | undefined;
      let leaseEpoch: number | undefined;
      let leaseExpiresAt: string | undefined;

      if (!isAuditOnly && reg.data.change.lifecycle === 'managed') {
        const claimed = await this.call<{
          change: { version: number; definition_version: number; goal_definition_version: number };
          claim: { id: string; epoch: number; expires_at: string };
        }>('preflight_manage_claim', {
          operation: 'claim',
          change_id: journal.change_id,
          expected_version: reg.data.change.version,
          session_id: openedSession.session.id,
          runtime_id: openedSession.runtime.instance_id,
          runtime_epoch: openedSession.runtime.epoch,
          agent_type: 'preflight-orchestrator',
          ...(modelName ? { model_name: modelName } : {}),
        });
        changeVersion = claimed.change.version;
        defVersion = claimed.change.definition_version;
        goalDefVersion = claimed.change.goal_definition_version;
        leaseId = claimed.claim.id;
        leaseEpoch = claimed.claim.epoch;
        leaseExpiresAt = claimed.claim.expires_at;
      }

      // Fetch related work & relevant feedback (only after joining/claiming; for audit_only fall back to goal context)
      let relatedWorkIds: string[] = [];
      let relevantFeedback: RequirementSnapshot['relevant_feedback'] = [];
      if (leaseId) {
        const ctx = await this.fetchContextKnowledge(journal.change_id, openedSession.session.id);
        if (ctx.goalDefVersion !== undefined && ctx.goalDefVersion !== reg.data.goal.definition_version) {
          throw new Error(`STALE_VERSION: Goal definition changed during startup (${reg.data.goal.definition_version} -> ${ctx.goalDefVersion})`);
        }
        relatedWorkIds = ctx.relatedWorkIds;
        relevantFeedback = ctx.relevantFeedback;
      } else {
        const gCtx = await this.call<{
          knowledge?: { findings?: { id: string; kind: string; content: string; conditions?: string | null; detail?: string | null; feedback?: { reason: string | null; conditions: string; basis: string } | null }[] };
        }>('preflight_get_context', { goal_id: reg.data.goal.id });
        relevantFeedback = (gCtx.knowledge?.findings ?? []).slice(0, 8).map(f => ({
          finding_id: f.id,
          kind: f.kind,
          content: f.content,
          conditions: f.feedback?.conditions ?? f.conditions ?? null,
          reason: f.feedback ? f.feedback.reason : (f.detail ?? null),
          source_type: f.feedback?.basis ?? 'agent_report',
        }));
      }

      const lease: ServerLeaseHandle = {
        session_id: openedSession.session.id,
        runtime_id: openedSession.runtime.instance_id,
        runtime_epoch: openedSession.runtime.epoch,
        runtime_version: openedSession.runtime.version,
        runtime_expires_at: openedSession.runtime.expires_at,
        lease_id: leaseId,
        lease_epoch: leaseEpoch,
        lease_expires_at: leaseExpiresAt,
        change_version: changeVersion,
        definition_version: defVersion,
        goal_definition_version: goalDefVersion,
        goal_version: reg.data.goal.version,
      };
      this.activeLease = lease;

      const requirement = buildRequirementFromServer({
        projectId: journal.project_id,
        goal: reg.data.goal,
        change: reg.data.change,
        relatedWorkIds,
        relevantFeedback,
      });

      return { lease, requirement };
    } catch (err) {
      // Pre-check or claim failed -> recycle registered run slot and close opened session so change can be retried!
      const reason = err instanceof Error ? err.message : String(err);
      await this.call('preflight_report_run', {
        operation: 'update',
        run_id: journal.run_id,
        change_id: journal.change_id,
        run_epoch: journal.run_epoch,
        control_version: journal.control_version,
        state: 'failed',
        failure_reason: `Startup preflight failed: ${reason}`,
      }).catch(() => {});
      if (openedSession) {
        await this.call('preflight_manage_session', {
          operation: 'close',
          session_id: openedSession.session.id,
          runtime_id: openedSession.runtime.instance_id,
          runtime_epoch: openedSession.runtime.epoch,
          state: 'error',
        }).catch(() => {});
      }
      throw err;
    }
  }

  async inspectRun(params: { runId: string; changeId: string }): Promise<ServerRunInspection> {
    const res = await this.callWithMeta<ServerRunInspection>('preflight_report_run', {
      operation: 'inspect',
      run_id: params.runId,
      change_id: params.changeId,
    });
    this.verifyConnectionIdentity(res.meta);
    return res.data;
  }

  async reclaimOnResume(params: { journal: OrchestrationRunJournal; modelName?: string }) {
    const { journal, modelName } = params;
    const inspection = await this.inspectRun({ runId: journal.run_id, changeId: journal.change_id });

    const openedSession = await this.call<{
      session: { id: string };
      runtime: { instance_id: string; epoch: number; version: number; expires_at: string };
    }>('preflight_manage_session', {
      operation: 'open',
      project_id: journal.project_id,
      instance_id: randomUUID(),
      agent_type: 'preflight-orchestrator',
      ...(modelName ? { model_name: modelName } : {}),
    });

    const isAuditOnly = journal.template === 'audit_only';
    const alreadyDone = inspection.change.status === 'completed' || inspection.run?.state === 'completed' || inspection.run?.state === 'cancelled';
    let changeVersion = inspection.change.version;
    let leaseId: string | undefined;
    let leaseEpoch: number | undefined;
    let leaseExpiresAt: string | undefined;

    // If goal definition moved ahead of change.goal_definition_version while paused, sync work definition first before claiming!
    let changeDefVersion = inspection.change.definition_version;
    let goalDefVersion = inspection.change.goal_definition_version;
    if (!isAuditOnly && !alreadyDone && inspection.change.lifecycle === 'managed' && inspection.change.goal_definition_version !== inspection.goal.definition_version) {
      const synced = await this.call<{ change: { version: number; definition_version: number; goal_definition_version: number } }>('preflight_manage_work', {
        change_id: journal.change_id,
        expected_version: changeVersion,
        session_id: openedSession.session.id,
        runtime_id: openedSession.runtime.instance_id,
        runtime_epoch: openedSession.runtime.epoch,
      });
      changeVersion = synced.change.version;
      changeDefVersion = synced.change.definition_version;
      goalDefVersion = synced.change.goal_definition_version;
    }

    if (!isAuditOnly && !alreadyDone && inspection.change.lifecycle === 'managed') {
      const claimed = await this.call<{
        change: { version: number };
        claim: { id: string; epoch: number; expires_at: string };
      }>('preflight_manage_claim', {
        operation: 'claim',
        change_id: journal.change_id,
        expected_version: changeVersion,
        session_id: openedSession.session.id,
        runtime_id: openedSession.runtime.instance_id,
        runtime_epoch: openedSession.runtime.epoch,
        agent_type: 'preflight-orchestrator',
        ...(modelName ? { model_name: modelName } : {}),
      });
      changeVersion = claimed.change.version;
      leaseId = claimed.claim.id;
      leaseEpoch = claimed.claim.epoch;
      leaseExpiresAt = claimed.claim.expires_at;
    }

    let relatedWorkIds: string[] = [];
    let relevantFeedback: RequirementSnapshot['relevant_feedback'] = [];
    if (leaseId) {
      const ctx = await this.fetchContextKnowledge(journal.change_id, openedSession.session.id);
      relatedWorkIds = ctx.relatedWorkIds;
      relevantFeedback = ctx.relevantFeedback;
    }

    const lease: ServerLeaseHandle = {
      session_id: openedSession.session.id,
      runtime_id: openedSession.runtime.instance_id,
      runtime_epoch: openedSession.runtime.epoch,
      runtime_version: openedSession.runtime.version,
      runtime_expires_at: openedSession.runtime.expires_at,
      lease_id: leaseId,
      lease_epoch: leaseEpoch,
      lease_expires_at: leaseExpiresAt,
      change_version: changeVersion,
      definition_version: changeDefVersion,
      goal_definition_version: goalDefVersion,
      goal_version: inspection.goal.version,
    };
    this.activeLease = lease;

    const requirement = buildRequirementFromServer({
      projectId: journal.project_id,
      goal: inspection.goal,
      change: { ...inspection.change, version: changeVersion, definition_version: changeDefVersion, goal_definition_version: goalDefVersion },
      relatedWorkIds,
      relevantFeedback,
    });

    return { lease, requirement, serverInspection: inspection };
  }

  async resumeRunEpoch(params: { journal: OrchestrationRunJournal; lease: ServerLeaseHandle }): Promise<void> {
    const unsynced = params.journal.events
      .filter(e => !e.synced && e.run_epoch === params.journal.run_epoch)
      .sort((a, b) => a.seq - b.seq)
      .slice(0, 50);
    await this.call('preflight_report_run', {
      operation: 'resume',
      run_id: params.journal.run_id,
      change_id: params.journal.change_id,
      session_id: params.lease.session_id,
      ...this.runtimeFence(params.lease),
      ...this.leaseFence(params.lease),
      run_epoch: params.journal.run_epoch,
      control_version: params.journal.control_version,
      requirement_version: params.journal.requirement_version,
      task_definition_version: params.journal.task_definition_version,
      state: params.journal.state,
      waiting_reason: params.journal.waiting_reason,
      ...(unsynced.length ? {
        events: unsynced.map(e => ({
          seq: e.seq,
          event_type: e.event_type,
          source: e.source,
          payload: e.payload,
        })),
      } : {}),
    });
    for (const ev of unsynced) ev.synced = true;
  }

  async cancelRunOnServer(params: {
    runId: string;
    changeId: string;
    controlVersion: number;
    reason: string;
    requestId: string;
  }): Promise<{ outcome: 'not_registered' | 'cancelled' | 'already_completed'; serverInspection?: ServerRunInspection }> {
    const inspection = await this.inspectRun({ runId: params.runId, changeId: params.changeId });
    if (!inspection.run) {
      return { outcome: 'not_registered', serverInspection: inspection };
    }
    if (inspection.run.state === 'completed') {
      return { outcome: 'already_completed', serverInspection: inspection };
    }
    if (inspection.run.state === 'cancelled') {
      return { outcome: 'cancelled', serverInspection: inspection };
    }
    await this.call('preflight_report_run', {
      operation: 'update',
      run_id: params.runId,
      change_id: params.changeId,
      run_epoch: inspection.run.run_epoch,
      control_version: Math.max(params.controlVersion, inspection.run.control_version),
      state: 'cancelled',
      waiting_reason: params.reason,
    }, params.requestId);
    return { outcome: 'cancelled', serverInspection: inspection };
  }

  async heartbeat(params: { lease: ServerLeaseHandle; state: 'running' | 'waiting' }): Promise<void> {
    const res = await this.call<{ runtime: { version: number; expires_at: string } }>('preflight_manage_session', {
      operation: 'heartbeat',
      session_id: params.lease.session_id,
      ...this.runtimeFence(params.lease),
      state: params.state,
    });
    params.lease.runtime_version = res.runtime.version;
    params.lease.runtime_expires_at = res.runtime.expires_at;
  }

  async renewLease(params: { changeId: string; lease: ServerLeaseHandle }): Promise<void> {
    if (!params.lease.lease_id || !params.lease.lease_epoch) return;
    const res = await this.call<{ claim: { expires_at: string } }>('preflight_manage_claim', {
      operation: 'renew',
      change_id: params.changeId,
      session_id: params.lease.session_id,
      ...this.leaseFence(params.lease),
      ...this.runtimeFence(params.lease),
    });
    params.lease.lease_expires_at = res.claim.expires_at;
  }

  async heartbeatSubtask(handle: SubtaskLeaseHandle, state: 'running' | 'waiting' = 'running'): Promise<void> {
    const res = await this.call<{ runtime: { version: number; expires_at: string } }>('preflight_manage_session', {
      operation: 'heartbeat',
      session_id: handle.session_id,
      runtime_id: handle.runtime_id,
      runtime_epoch: handle.runtime_epoch,
      state,
    });
    handle.runtime_version = res.runtime.version;
    handle.runtime_expires_at = res.runtime.expires_at;
  }

  async renewSubtaskLease(handle: SubtaskLeaseHandle): Promise<void> {
    const res = await this.call<{ claim: { expires_at: string } }>('preflight_manage_claim', {
      operation: 'renew',
      change_id: handle.change_id,
      session_id: handle.session_id,
      lease_id: handle.lease_id,
      lease_epoch: handle.lease_epoch,
      runtime_id: handle.runtime_id,
      runtime_epoch: handle.runtime_epoch,
    });
    handle.lease_expires_at = res.claim.expires_at;
  }

  async releaseLease(params: { changeId: string; lease: ServerLeaseHandle }): Promise<void> {
    if (!params.lease.lease_id || !params.lease.lease_epoch) return;
    await this.call('preflight_manage_claim', {
      operation: 'release',
      change_id: params.changeId,
      session_id: params.lease.session_id,
      ...this.leaseFence(params.lease),
      ...this.runtimeFence(params.lease),
    });
    params.lease.lease_id = undefined;
    params.lease.lease_epoch = undefined;
    params.lease.lease_expires_at = undefined;
  }

  async reclaimPrimaryLease(params: { changeId: string; lease: ServerLeaseHandle }): Promise<void> {
    const insp = await this.inspectRun({ runId: randomUUID(), changeId: params.changeId });
    const claimed = await this.call<{
      change: { version: number; definition_version: number; goal_definition_version: number };
      claim: { id: string; epoch: number; expires_at: string };
    }>('preflight_manage_claim', {
      operation: 'claim',
      change_id: params.changeId,
      expected_version: insp.change.version,
      session_id: params.lease.session_id,
      ...this.runtimeFence(params.lease),
      agent_type: 'preflight-orchestrator',
    });
    params.lease.change_version = claimed.change.version;
    params.lease.lease_id = claimed.claim.id;
    params.lease.lease_epoch = claimed.claim.epoch;
    params.lease.lease_expires_at = claimed.claim.expires_at;
  }

  async syncRunUpdate(
    journal: OrchestrationRunJournal,
    step?: RunStepRecord,
    leaseOverride?: Pick<ServerLeaseHandle, 'runtime_id' | 'runtime_epoch'>,
  ): Promise<void> {
    const unsyncedAll = journal.events
      .filter(e => !e.synced && e.run_epoch === journal.run_epoch)
      .sort((a, b) => a.seq - b.seq);

    // Send in sequential batches of 50 so multi-batch backlogs flush reliably without gaps (F3/F8)
    const batches: typeof unsyncedAll[] = [];
    for (let i = 0; i < unsyncedAll.length; i += 50) {
      batches.push(unsyncedAll.slice(i, i + 50));
    }
    if (batches.length === 0) batches.push([]);

    for (let b = 0; b < batches.length; b++) {
      const batch = batches[b]!;
      const isLast = b === batches.length - 1;
      await this.call('preflight_report_run', {
        operation: 'update',
        run_id: journal.run_id,
        change_id: journal.change_id,
        ...(journal.executor_session_id ? { session_id: journal.executor_session_id, ...this.runtimeFence(leaseOverride) } : {}),
        ...(journal.lease_id && journal.lease_epoch ? { lease_id: journal.lease_id, lease_epoch: journal.lease_epoch } : {}),
        run_epoch: journal.run_epoch,
        control_version: journal.control_version,
        candidate_branch: journal.candidate_branch,
        candidate_sha: journal.candidate_sha,
        requirement_version: journal.requirement_version,
        task_definition_version: journal.task_definition_version,
        state: journal.state,
        waiting_reason: journal.waiting_reason,
        failure_reason: journal.failure_reason,
        budget_usage: journal.budget_usage,
        delivery_summary: journal.delivery_report,
        ...(isLast && step ? { step: { ...step, run_epoch: undefined } } : {}),
        ...(batch.length ? {
          events: batch.map(e => ({
            seq: e.seq,
            event_type: e.event_type,
            source: e.source,
            payload: e.payload,
          })),
        } : {}),
      });
      for (const ev of batch) ev.synced = true;
    }
  }

  async reportChangeStage(params: {
    changeId: string;
    lease: ServerLeaseHandle;
    status: 'implementing' | 'verifying';
    summary: string;
    branch?: string;
    modelName?: string;
  }): Promise<number> {
    const res = await this.call<{ change: { version: number } }>('preflight_report_progress', {
      change_id: params.changeId,
      session_id: params.lease.session_id,
      expected_version: params.lease.change_version,
      status: params.status,
      summary: params.summary,
      ...this.leaseFence(params.lease),
      ...this.runtimeFence(params.lease),
      ...(params.branch ? { branch: params.branch } : {}),
      ...(params.modelName ? { model_name: params.modelName } : {}),
    });
    params.lease.change_version = res.change.version;
    return res.change.version;
  }

  async applyServerCorrection(params: {
    goalId: string;
    changeId: string;
    lease: ServerLeaseHandle;
    objective?: string;
    acceptance?: string[];
    prohibitedReason?: string;
    prohibitedConditions?: string;
  }) {
    if (params.objective || params.acceptance?.length) {
      const prevGoalDefVer = params.lease.goal_definition_version;
      const updated = await this.call<{ goal: ServerRunInspection['goal'] }>('preflight_update_intent', {
        goal_id: params.goalId,
        expected_version: params.lease.goal_version,
        ...(params.objective ? { objective: params.objective } : {}),
        ...(params.acceptance?.length ? { acceptance: params.acceptance } : {}),
      });
      params.lease.goal_version = updated.goal.version;
      params.lease.goal_definition_version = updated.goal.definition_version;

      // R05: Sync managed task definition whenever goal.definition_version advanced (whether objective OR acceptance changed!)
      if (params.acceptance?.length || updated.goal.definition_version !== prevGoalDefVer) {
        const wRes = await this.call<{ change: { version: number; definition_version: number; goal_definition_version: number } }>('preflight_manage_work', {
          change_id: params.changeId,
          expected_version: params.lease.change_version,
          session_id: params.lease.session_id,
          ...this.leaseFence(params.lease),
          ...this.runtimeFence(params.lease),
          ...(params.acceptance?.length ? {
            task_acceptance: params.acceptance,
            goal_criteria_indices: params.acceptance.map((_, idx) => idx),
          } : {}),
        });
        params.lease.change_version = wRes.change.version;
        params.lease.definition_version = wRes.change.definition_version;
        params.lease.goal_definition_version = wRes.change.goal_definition_version;
      }
    }

    if (params.prohibitedReason) {
      await this.call('preflight_record_feedback', {
        change_id: params.changeId,
        session_id: params.lease.session_id,
        ...this.runtimeFence(params.lease),
        content: params.prohibitedReason,
        reason: params.prohibitedReason,
        conditions: params.prohibitedConditions ?? 'User mid-run correction constraint',
        basis: 'user_feedback',
        disposition: 'rejected',
      });
    }

    const insp = await this.inspectRun({ runId: randomUUID(), changeId: params.changeId });
    const ctx = await this.fetchContextKnowledge(params.changeId, params.lease.session_id);
    const requirement = buildRequirementFromServer({
      projectId: this.connection.project_id,
      goal: insp.goal,
      change: insp.change,
      relatedWorkIds: ctx.relatedWorkIds,
      relevantFeedback: ctx.relevantFeedback,
    });
    params.lease.goal_version = insp.goal.version;
    params.lease.goal_definition_version = insp.goal.definition_version;
    params.lease.change_version = insp.change.version;
    params.lease.definition_version = insp.change.definition_version;
    return { requirement, goalVersion: insp.goal.version };
  }

  async openSubtaskLease(params: {
    projectId: string;
    goalId: string;
    title: string;
    taskAcceptance: string[];
    goalCriteriaIndices: number[];
    allowedWritePaths: string[];
    existingChangeId?: string | null;
    existingChangeVersion?: number | null;
    modelName?: string;
  }): Promise<SubtaskLeaseHandle> {
    const opened = await this.call<{
      session: { id: string };
      runtime: { instance_id: string; epoch: number; version: number; expires_at: string };
    }>('preflight_manage_session', {
      operation: 'open',
      project_id: params.projectId,
      instance_id: randomUUID(),
      agent_type: 'preflight-parallel-worker',
      ...(params.modelName ? { model_name: params.modelName } : {}),
    });

    let changeId = params.existingChangeId ?? '';
    let changeVersion = params.existingChangeVersion ?? 1;
    let defVersion = 1;
    let goalDefVersion = 1;

    try {
      if (!changeId) {
        // Propose subtask first so if claim hits PROJECT_CAPACITY we preserve changeId and never duplicate rows on retry!
        const proposed = await this.call<{
          change: { id: string; version: number; definition_version: number; goal_definition_version: number };
        }>('preflight_start_work', {
          goal_id: params.goalId,
          title: params.title,
          agent_type: 'preflight-parallel-worker',
          session_id: opened.session.id,
          runtime_id: opened.runtime.instance_id,
          runtime_epoch: opened.runtime.epoch,
          mode: 'propose',
          task_acceptance: params.taskAcceptance,
          goal_criteria_indices: params.goalCriteriaIndices,
          likely_scope: params.allowedWritePaths,
          ...(params.modelName ? { model_name: params.modelName } : {}),
        });
        changeId = proposed.change.id;
        changeVersion = proposed.change.version;
        defVersion = proposed.change.definition_version;
        goalDefVersion = proposed.change.goal_definition_version;
      } else {
        // Refresh existing proposed subtask's latest version before claiming
        const insp = await this.inspectRun({ runId: randomUUID(), changeId });
        changeVersion = insp.change.version;
        defVersion = insp.change.definition_version;
        goalDefVersion = insp.change.goal_definition_version;
      }

      const claimed = await this.call<{
        change: { id: string; version: number; definition_version: number; goal_definition_version: number };
        claim: { id: string; epoch: number; expires_at: string };
      }>('preflight_manage_claim', {
        operation: 'claim',
        change_id: changeId,
        expected_version: changeVersion,
        session_id: opened.session.id,
        runtime_id: opened.runtime.instance_id,
        runtime_epoch: opened.runtime.epoch,
        agent_type: 'preflight-parallel-worker',
        ...(params.modelName ? { model_name: params.modelName } : {}),
      });

      return {
        session_id: opened.session.id,
        runtime_id: opened.runtime.instance_id,
        runtime_epoch: opened.runtime.epoch,
        runtime_version: opened.runtime.version,
        runtime_expires_at: opened.runtime.expires_at,
        change_id: claimed.change.id,
        change_version: claimed.change.version,
        definition_version: claimed.change.definition_version ?? defVersion,
        goal_definition_version: claimed.change.goal_definition_version ?? goalDefVersion,
        lease_id: claimed.claim.id,
        lease_epoch: claimed.claim.epoch,
        lease_expires_at: claimed.claim.expires_at,
      };
    } catch (err) {
      // Close unused subtask session on any claim failure so no leaked runtime remains!
      await this.call('preflight_manage_session', {
        operation: 'close',
        session_id: opened.session.id,
        runtime_id: opened.runtime.instance_id,
        runtime_epoch: opened.runtime.epoch,
        state: 'stopped',
      }).catch(() => {});
      if (isCapacityError(err)) {
        throw new SubtaskCapacityError(
          err instanceof Error ? err.message : String(err),
          changeId
            ? {
              change_id: changeId,
              change_version: changeVersion,
              definition_version: defVersion,
              goal_definition_version: goalDefVersion,
            }
            : undefined,
        );
      }
      throw err;
    }
  }

  async reportSubtaskVerifying(handle: SubtaskLeaseHandle, params: { summary: string; branch?: string }): Promise<{ changeVersion: number }> {
    const implRes = await this.call<{ change: { version: number } }>('preflight_report_progress', {
      change_id: handle.change_id,
      session_id: handle.session_id,
      expected_version: handle.change_version,
      status: 'implementing',
      summary: params.summary,
      ...(params.branch ? { branch: params.branch } : {}),
      lease_id: handle.lease_id,
      lease_epoch: handle.lease_epoch,
      runtime_id: handle.runtime_id,
      runtime_epoch: handle.runtime_epoch,
    });
    handle.change_version = implRes.change.version;

    const verRes = await this.call<{ change: { version: number } }>('preflight_report_progress', {
      change_id: handle.change_id,
      session_id: handle.session_id,
      expected_version: handle.change_version,
      status: 'verifying',
      summary: `${params.summary} (awaiting integrated verification & audit)`,
      ...(params.branch ? { branch: params.branch } : {}),
      lease_id: handle.lease_id,
      lease_epoch: handle.lease_epoch,
      runtime_id: handle.runtime_id,
      runtime_epoch: handle.runtime_epoch,
    });
    handle.change_version = verRes.change.version;

    const relRes = await this.call<{ change: { version: number } }>('preflight_manage_claim', {
      operation: 'release',
      change_id: handle.change_id,
      session_id: handle.session_id,
      lease_id: handle.lease_id,
      lease_epoch: handle.lease_epoch,
      runtime_id: handle.runtime_id,
      runtime_epoch: handle.runtime_epoch,
    });
    handle.change_version = relRes.change.version;

    await this.call('preflight_manage_session', {
      operation: 'close',
      session_id: handle.session_id,
      runtime_id: handle.runtime_id,
      runtime_epoch: handle.runtime_epoch,
      state: 'stopped',
    }).catch(() => {});

    return { changeVersion: handle.change_version };
  }

  async releaseAndCloseSubtask(handle: SubtaskLeaseHandle, status: 'abandoned' | 'released' = 'released'): Promise<void> {
    if (status === 'abandoned') {
      await this.call('preflight_report_progress', {
        change_id: handle.change_id,
        session_id: handle.session_id,
        expected_version: handle.change_version,
        status: 'abandoned',
        summary: 'Parallel subtask cancelled or failed before integration',
        lease_id: handle.lease_id,
        lease_epoch: handle.lease_epoch,
        runtime_id: handle.runtime_id,
        runtime_epoch: handle.runtime_epoch,
      }).catch(() => {});
    } else {
      await this.call('preflight_manage_claim', {
        operation: 'release',
        change_id: handle.change_id,
        session_id: handle.session_id,
        lease_id: handle.lease_id,
        lease_epoch: handle.lease_epoch,
        runtime_id: handle.runtime_id,
        runtime_epoch: handle.runtime_epoch,
      }).catch(() => {});
    }
    await this.call('preflight_manage_session', {
      operation: 'close',
      session_id: handle.session_id,
      runtime_id: handle.runtime_id,
      runtime_epoch: handle.runtime_epoch,
      state: 'stopped',
    }).catch(() => {});
  }

  async recordFeedbackUse(params: {
    changeId: string;
    sessionId: string;
    lease: ServerLeaseHandle;
    findingId: string;
    outcome: 'adopted' | 'not_applicable' | 'retest' | 'refuted';
    rationale: string;
    modelName?: string;
    requestId?: string;
  }): Promise<void> {
    await this.call('preflight_record_feedback_use', {
      change_id: params.changeId,
      session_id: params.sessionId,
      ...this.runtimeFence(params.lease),
      finding_id: params.findingId,
      outcome: params.outcome,
      rationale: params.rationale,
      ...(params.modelName ? { model_name: params.modelName } : {}),
    }, params.requestId);
  }

  async publishMemoryFindings(params: {
    changeId: string;
    sessionId: string;
    lease: ServerLeaseHandle;
    findings: { kind: string; content: string; confidence?: number; detail?: string; conditions?: string }[];
    modelName?: string;
    requestId?: string;
  }): Promise<void> {
    if (!params.findings.length) return;
    await this.call('preflight_publish_findings', {
      change_id: params.changeId,
      session_id: params.sessionId,
      ...this.runtimeFence(params.lease),
      findings: params.findings.map(f => ({
        kind: f.kind,
        content: f.content,
        confidence: f.confidence ?? 0.85,
        ...(f.detail ? { detail: f.detail } : {}),
        ...(f.conditions ? { conditions: f.conditions } : {}),
      })),
      ...(params.modelName ? { model_name: params.modelName } : {}),
    }, params.requestId);
  }

  async completeRunAtomically(params: {
    journal: OrchestrationRunJournal;
    lease: ServerLeaseHandle;
    testReport: TestReportArtifact;
    delivery: DeliveryReportArtifact;
    summary: string;
    requestId: string;
    completedSubtasks?: CompletedSubtaskCompletionItem[];
  }): Promise<void> {
    // Flush any remaining older event batches first so the final complete batch stays within 50 events
    const unsynced = params.journal.events
      .filter(e => !e.synced && e.run_epoch === params.journal.run_epoch)
      .sort((a, b) => a.seq - b.seq);
    if (unsynced.length > 50) {
      await this.syncRunUpdate(params.journal);
    }
    const remaining = params.journal.events
      .filter(e => !e.synced && e.run_epoch === params.journal.run_epoch)
      .sort((a, b) => a.seq - b.seq)
      .slice(0, 50);

    await this.call('preflight_report_run', {
      operation: 'complete',
      run_id: params.journal.run_id,
      change_id: params.journal.change_id,
      session_id: params.lease.session_id,
      ...this.runtimeFence(params.lease),
      ...this.leaseFence(params.lease),
      run_epoch: params.journal.run_epoch,
      control_version: params.journal.control_version,
      candidate_branch: params.journal.candidate_branch,
      candidate_sha: params.testReport.candidate_sha,
      requirement_version: params.journal.requirement_version,
      task_definition_version: params.journal.task_definition_version,
      state: 'completed',
      budget_usage: params.journal.budget_usage,
      delivery_summary: params.delivery,
      expected_change_version: params.lease.change_version,
      completion_summary: params.summary,
      verification: {
        head_sha: params.testReport.candidate_sha,
        command: params.testReport.commands.map(c => c.command_display).join(' && ').slice(0, 200),
        result: 'passed',
        definition_version: params.lease.definition_version,
        goal_definition_version: params.lease.goal_definition_version,
        criteria: params.testReport.criteria_evidence.map(c => ({
          index: c.criterion_index,
          passed: c.passed,
          evidence: c.evidence,
        })),
      },
      ...(params.completedSubtasks?.length ? { completed_subtasks: params.completedSubtasks } : {}),
      ...(remaining.length ? {
        events: remaining.map(e => ({
          seq: e.seq,
          event_type: e.event_type,
          source: e.source,
          payload: e.payload,
        })),
      } : {}),
    }, params.requestId);
    for (const ev of remaining) ev.synced = true;
    params.lease.lease_id = undefined;
    params.lease.lease_epoch = undefined;
    params.lease.lease_expires_at = undefined;
  }

  async closeSession(lease?: ServerLeaseHandle, state: 'stopped' | 'error' | 'budget_exhausted' = 'stopped'): Promise<void> {
    const target = lease ?? this.activeLease;
    if (this.client && target?.session_id && target.runtime_id && target.runtime_epoch) {
      await this.call('preflight_manage_session', {
        operation: 'close',
        session_id: target.session_id,
        ...this.runtimeFence(target),
        state,
      }).catch(() => {});
    }
    this.activeLease = null;
    this.resetClient();
  }
}
