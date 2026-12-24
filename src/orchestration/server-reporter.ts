import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { ConnectionConfig } from '../client/connection.js';
import { modelNameSchema } from '../domain/contracts.js';
import { currentRecords } from './collect.js';
import { decisionOptions } from './types.js';
import { appendRunCompletion, type OrchestrationRunJournal, type RunStepRecord } from './journal.js';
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

function publicEvent<T extends CurrentEventItem>(j: OrchestrationRunJournal, event:T) {
  if (!j.acceptance_contract) return event;
  if (event.event_type==='run.budget_changed') {
    const current=event.payload.current as Record<string,unknown> | undefined;
    return {...event,payload:{max_model_tasks:current?.max_model_tasks,max_minutes:current?.max_minutes}};
  }
  if (event.event_type.startsWith('policy.')) {
    const {step_id,candidate_sha,base_sha,fingerprint,policy_version,requirement_version,task_definition_version,result}=event.payload;
    return {...event,payload:{step_id,candidate_sha,base_sha,fingerprint,policy_version,requirement_version,task_definition_version,result}};
  }
  const { step_id, phase, attempt, duration_ms, candidate_sha, policy_version, round, result, control_version,category }=event.payload;
  return { ...event, payload:{ step_id, phase, attempt, duration_ms, candidate_sha, policy_version, round, result, control_version,category } };
}

export function publicStep(step:RunStepRecord) {
  const { verdict, reviewed_sha, candidate_sha, worktree_fingerprint, worktree_dirty, overall_passed, missing_criteria_indices,
    rule_results, reconnecting, activity, evidence_ids }=step.artifact_summary;
  const commands=step.phase==='testing' ? (step.artifact_summary as Partial<TestReportArtifact>).commands?.map(
    ({ command_id, passed, exit_code, timed_out, duration_ms })=>({ command_id, passed, exit_code, timed_out, duration_ms })) : undefined;
  const {audit_binding,...rest}=step;
  // Contract runs only publish fixed categories, never model-authored free text.
  const choices = verdict === 'needs_input' && decisionOptions.safeParse(step.artifact_summary.decision_options);
  return { ...rest, failure_message:null, artifact_summary:{ verdict,reviewed_sha,candidate_sha,worktree_fingerprint:audit_binding?.fingerprint ?? worktree_fingerprint,worktree_dirty,
    ...(choices && choices.success ? { decision_kinds: choices.data.map(o => o.kind) } : {}),
    overall_passed,missing_criteria_indices,rule_results,commands,reconnecting,activity,evidence_ids:audit_binding?.evidence_ids ?? evidence_ids } };
}

function publicDelivery(d:Record<string,unknown>|null) {
  if (!d) return null;
  const {status, candidate_sha, tests_passed, audit_verdict, repair_rounds}=d;
  return {status,candidate_sha,tests_passed,audit_verdict,repair_rounds};
}

function waitLabel(reason:string|null) {
  if (!reason) return null;
  if (reason.startsWith('测试环境异常')) return '测试环境异常';
  if (reason.startsWith('已确认违反限制')) return '已确认违反限制';
  if (reason.startsWith('重复提问')) return '重复提问';
  if (/^(Repair budget|Plan revision budget|Budget exceeded|workflow_timeout)/.test(reason)) return '预算不足';
  if (reason.includes('缺少历史')) return '缺少历史证据';
  if (reason.includes('隔离')) return '缺少隔离能力';
  if (reason.includes('user decision') || reason.startsWith('Plan review needs user input:')) return '需要业务决定';
  if (reason.includes('补证')) return '补证未解决';
  return '等待本地核查';
}

export type ServerRunInspection = {
  run: {
    id: string;
    state: string;
    run_epoch: number;
    control_version: number;
    last_event_seq: number;
    requirement_version: number;
    task_definition_version?: number;
    executor_session_id?: string | null;
    candidate_sha: string | null;
    candidate_branch: string | null;
  } | null;
  bound_subtasks?: {
    subtask_id: string;
    change_id: string;
    status: string;
    subtask_sha: string | null;
    integrated_sha: string | null;
  }[];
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
    acceptance_contract?: RequirementSnapshot['acceptance_contract'] | null;
    goal_criteria_indices: number[];
    likely_scope: string[];
  };
  goal: {
    id: string;
    title: string;
    objective: string;
    acceptance: string[];
    conversation_key?: string | null;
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
    integration: import('../domain/contracts.js').IntegrationProof;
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

export class CapacityWaitAbortedError extends Error {
  constructor(
    public readonly outcome: 'control_stop' | 'timeout' | 'budget' | 'replan',
    message: string,
  ) {
    super(message);
    this.name = 'CapacityWaitAbortedError';
  }
}

export function isCapacityError(err: unknown): boolean {
  if (err instanceof SubtaskCapacityError) return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /PROJECT_CAPACITY|CAPACITY_REACHED/i.test(msg);
}

export type CapacityWaitCallback = (context: {
  attempt: number;
  lease: ServerLeaseHandle;
  error: unknown;
}) => Promise<'retry' | 'control_stop' | 'replan' | 'timeout' | 'budget'>;

export type PriorEventItem = {
  run_epoch: number;
  seq: number;
  event_type: string;
  source: string;
  payload: Record<string, unknown>;
};

export type CurrentEventItem = {
  seq: number;
  event_type: string;
  source: string;
  payload: Record<string, unknown>;
};

export type RegisterAndClaimParams = {
  journal: OrchestrationRunJournal;
  configSnapshot: Record<string, unknown>;
  expectedRequirementVersion?: number;
  modelName?: string;
  onRegistered?: (info: {
    run: { id: string; state: string; run_epoch: number };
    lease: ServerLeaseHandle;
    goal: ServerRunInspection['goal'];
    change: ServerRunInspection['change'];
  }) => void;
  waitForCapacitySlot?: CapacityWaitCallback;
};

export type ClaimAfterResumeParams = {
  journal: OrchestrationRunJournal;
  lease: ServerLeaseHandle;
  inspection: ServerRunInspection;
  expectedRequirementVersion?: number;
  modelName?: string;
  waitForCapacitySlot?: CapacityWaitCallback;
};

export type ResumeRunEpochParams = {
  journal: OrchestrationRunJournal;
  lease: ServerLeaseHandle;
  targetEpoch: number;
  requestId: string;
  controlVersion?: number;
  requirementVersion?: number;
  taskDefinitionVersion?: number;
  state?: OrchestrationRunJournal['state'];
  waitingReason?: string | null;
  priorEvents?: PriorEventItem[];
  newEpochEvents?: CurrentEventItem[];
};

export type BindSubtaskParams = {
  journal: OrchestrationRunJournal;
  lease: ServerLeaseHandle;
  subtaskId: string;
  changeId: string;
  status: 'bound' | 'verifying' | 'integrated' | 'abandoned';
  subtaskSha?: string | null;
  integratedSha?: string | null;
};

export type CancelRunParams = {
  runId: string;
  changeId: string;
  expectedRunEpoch?: number;
  controlVersion: number;
  reason: string;
  requestId: string;
};

export type OpenSubtaskLeaseParams = {
  projectId: string;
  goalId: string;
  workflowRunId?: string;
  subtaskId?: string;
  title: string;
  taskAcceptance: string[];
  goalCriteriaIndices: number[];
  allowedWritePaths: string[];
  existingChangeId?: string | null;
  existingChangeVersion?: number | null;
  modelName?: string;
};

export interface OrchestrationServerReporter {
  registerAndClaim(params: RegisterAndClaimParams): Promise<{
    lease: ServerLeaseHandle;
    requirement: RequirementSnapshot;
    definitionChanged?: boolean;
  }>;
  openExecutorSession(params: {
    projectId: string;
    modelName?: string;
  }): Promise<ServerLeaseHandle>;
  claimAfterResume(params: ClaimAfterResumeParams): Promise<{
    lease: ServerLeaseHandle;
    requirement: RequirementSnapshot;
    definitionChanged?: boolean;
  }>;
  resumeRunEpoch(params: ResumeRunEpochParams): Promise<{ reconciledAlreadyApplied: boolean }>;
  bindSubtaskToRun(params: BindSubtaskParams): Promise<void>;
  cancelRunOnServer(params: CancelRunParams): Promise<{ outcome: 'not_registered' | 'cancelled' | 'already_completed' | 'stale_epoch'; serverInspection?: ServerRunInspection }>;
  attachCompletedRunMemorySession?(params: { runId: string; changeId: string; lease: ServerLeaseHandle }): Promise<void>;
  setActiveLease?(lease: ServerLeaseHandle): void;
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
    conversationKey?: string;
    contract?: RequirementSnapshot['acceptance_contract'];
    confirmUpgrade?:boolean;
    goalId: string;
    changeId: string;
    lease: ServerLeaseHandle;
    objective?: string;
    acceptance?: string[];
    prohibitedReason?: string;
    prohibitedConditions?: string;
  }): Promise<{ requirement: RequirementSnapshot; goalVersion: number }>;
  openSubtaskLease(params: OpenSubtaskLeaseParams): Promise<SubtaskLeaseHandle>;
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
  disconnectTransportOnly(): void;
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
    ...(change.acceptance_contract ? { acceptance_contract: change.acceptance_contract } : {}),
    prohibited_changes: change.acceptance_contract ? ['no_merge','no_push'] : [],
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
    const c = new Client({ name: 'switchboard-orchestrator', version: '0.1.0' });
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
      const isRead = ['switchboard_get_project', 'switchboard_get_context', 'switchboard_search_findings', 'switchboard_get_updates'].includes(name);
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
      throw new Error('IDENTITY_MISMATCH: Server instance, user, membership, credential, project, or repo binding no longer matches .switchboard/connection.json');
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
    }>('switchboard_get_context', {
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

  async openExecutorSession(params: { projectId: string; modelName?: string }): Promise<ServerLeaseHandle> {
    const opened = await this.call<{
      session: { id: string };
      runtime: { instance_id: string; epoch: number; version: number; expires_at: string };
    }>('switchboard_manage_session', {
      operation: 'open',
      project_id: params.projectId,
      instance_id: randomUUID(),
      agent_type: 'switchboard-orchestrator',
      ...(params.modelName ? { model_name: params.modelName } : {}),
    });
    const handle: ServerLeaseHandle = {
      session_id: opened.session.id,
      runtime_id: opened.runtime.instance_id,
      runtime_epoch: opened.runtime.epoch,
      runtime_version: opened.runtime.version,
      runtime_expires_at: opened.runtime.expires_at,
      change_version: 1,
      definition_version: 1,
      goal_definition_version: 1,
      goal_version: 1,
    };
    this.activeLease = handle;
    return handle;
  }

  setActiveLease(lease: ServerLeaseHandle): void {
    this.activeLease = lease;
  }

  private async hydrateAuthoritativeRequirementAfterClaim(params: {
    runId: string;
    projectId: string;
    changeId: string;
    lease: ServerLeaseHandle;
    expectedRequirementVersion?: number;
    claimedChangeVersion?: number;
    claimedDefinitionVersion?: number;
  }): Promise<{ requirement: RequirementSnapshot; inspection: ServerRunInspection }> {
    const { runId, projectId, changeId, lease, expectedRequirementVersion } = params;
    // R19: ALWAYS fetch a fresh, single consistent authoritative snapshot (goal + change + context)
    // AFTER acquiring the lease. NEVER splice newer version numbers onto pre-queue/pre-claim text!
    for (let snapAttempt = 0; snapAttempt < 2; snapAttempt++) {
      const postClaim = await this.inspectRun({ runId, changeId });
      if (expectedRequirementVersion !== undefined && postClaim.goal.definition_version !== expectedRequirementVersion) {
        throw new Error(
          `STALE_VERSION: Goal definition_version changed from expected ${expectedRequirementVersion} to ${postClaim.goal.definition_version} before execution`,
        );
      }
      if (postClaim.change.lifecycle === 'managed' && postClaim.change.goal_definition_version !== postClaim.goal.definition_version) {
        throw new Error(
          `REPLAN_REQUIRED: Parent goal definition changed (${postClaim.change.goal_definition_version} -> ${postClaim.goal.definition_version}) before execution`,
        );
      }
      if (params.claimedChangeVersion !== undefined && postClaim.change.version < params.claimedChangeVersion) {
        if (snapAttempt === 0) continue;
        throw new Error(
          `STALE_VERSION: Server inspect returned older change version (${postClaim.change.version} < claimed ${params.claimedChangeVersion})`,
        );
      }
      if (params.claimedDefinitionVersion !== undefined && postClaim.change.definition_version !== params.claimedDefinitionVersion) {
        if (snapAttempt === 0) continue;
        throw new Error(
          `STALE_VERSION: Task definition_version drifted after claim (${params.claimedDefinitionVersion} -> ${postClaim.change.definition_version})`,
        );
      }

      let relatedWorkIds: string[] = [];
      let relevantFeedback: RequirementSnapshot['relevant_feedback'] = [];
      if (lease.lease_id) {
        const ctx = await this.fetchContextKnowledge(changeId, lease.session_id);
        if (
          (ctx.goalDefVersion !== undefined && ctx.goalDefVersion !== postClaim.goal.definition_version) ||
          (ctx.changeDefVersion !== undefined && ctx.changeDefVersion !== postClaim.change.definition_version)
        ) {
          if (snapAttempt === 0) continue;
          throw new Error(
            `STALE_VERSION: Requirement definitions changed while reading execution context (goal=${postClaim.goal.definition_version}/${ctx.goalDefVersion}, task=${postClaim.change.definition_version}/${ctx.changeDefVersion})`,
          );
        }
        relatedWorkIds = ctx.relatedWorkIds;
        relevantFeedback = ctx.relevantFeedback;
      } else {
        const gCtx = await this.call<{
          goal?: { definition_version: number };
          knowledge?: { findings?: { id: string; kind: string; content: string; conditions?: string | null; detail?: string | null; feedback?: { reason: string | null; conditions: string; basis: string } | null }[] };
        }>('switchboard_get_context', { goal_id: postClaim.goal.id });
        if (gCtx.goal?.definition_version !== undefined && gCtx.goal.definition_version !== postClaim.goal.definition_version) {
          if (snapAttempt === 0) continue;
          throw new Error(`STALE_VERSION: Goal definition changed while reading audit context (${postClaim.goal.definition_version} -> ${gCtx.goal.definition_version})`);
        }
        relevantFeedback = (gCtx.knowledge?.findings ?? []).slice(0, 8).map(f => ({
          finding_id: f.id,
          kind: f.kind,
          content: f.content,
          conditions: f.feedback?.conditions ?? f.conditions ?? null,
          reason: f.feedback ? f.feedback.reason : (f.detail ?? null),
          source_type: f.feedback?.basis ?? 'agent_report',
        }));
      }

      lease.change_version = postClaim.change.version;
      lease.definition_version = postClaim.change.definition_version;
      lease.goal_definition_version = postClaim.change.goal_definition_version;
      lease.goal_version = postClaim.goal.version;

      const requirement = buildRequirementFromServer({
        projectId,
        goal: postClaim.goal,
        change: postClaim.change,
        relatedWorkIds,
        relevantFeedback,
      });
      return { requirement, inspection: postClaim };
    }
    throw new Error('STALE_VERSION: Requirement definitions kept changing during post-claim snapshot hydration');
  }

  private async claimPrimaryWithCapacityWait(params: {
    runId: string;
    changeId: string;
    initialChangeVersion: number;
    initialDefinitionVersion: number;
    initialGoalDefinitionVersion: number;
    expectedRequirementVersion?: number;
    lease: ServerLeaseHandle;
    modelName?: string;
    waitForCapacitySlot?: CapacityWaitCallback;
  }): Promise<{
    change: { version: number; definition_version: number; goal_definition_version: number };
    claim: { id: string; epoch: number; expires_at: string };
    definitionChangedWhileWaiting: boolean;
  }> {
    let expectedVersion = params.initialChangeVersion;
    let definitionChangedWhileWaiting = false;
    let staleRetries = 0;
    let attempt = 0;
    while (true) {
      attempt += 1;
      try {
        const res = await this.call<{
          change: { version: number; definition_version: number; goal_definition_version: number };
          claim: { id: string; epoch: number; expires_at: string };
        }>('switchboard_manage_claim', {
          operation: 'claim',
          change_id: params.changeId,
          expected_version: expectedVersion,
          session_id: params.lease.session_id,
          ...this.runtimeFence(params.lease),
          agent_type: 'switchboard-orchestrator',
          ...(params.modelName ? { model_name: params.modelName } : {}),
        });
        if (
          res.change.definition_version !== params.initialDefinitionVersion ||
          res.change.goal_definition_version !== params.initialGoalDefinitionVersion
        ) {
          definitionChangedWhileWaiting = true;
        }
        return { ...res, definitionChangedWhileWaiting };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!isCapacityError(err) || !params.waitForCapacitySlot) {
          // R19: On STALE_VERSION race during queued claim competition, distinguish metadata vs definition change
          // and ALWAYS honor explicit expectedRequirementVersion and REPLAN_REQUIRED!
          if (/STALE_VERSION/i.test(msg) && params.waitForCapacitySlot && staleRetries < 5) {
            staleRetries += 1;
            const refreshed = await this.inspectRun({ runId: params.runId, changeId: params.changeId });
            if (
              params.expectedRequirementVersion !== undefined &&
              refreshed.goal.definition_version !== params.expectedRequirementVersion
            ) {
              throw new Error(
                `STALE_VERSION: Goal definition_version changed from expected ${params.expectedRequirementVersion} to ${refreshed.goal.definition_version} while claiming`,
              );
            }
            if (
              refreshed.change.lifecycle === 'managed' &&
              refreshed.change.goal_definition_version !== refreshed.goal.definition_version
            ) {
              throw new Error(
                `REPLAN_REQUIRED: Parent goal definition changed (${refreshed.change.goal_definition_version} -> ${refreshed.goal.definition_version}) while claiming`,
              );
            }
            if (
              refreshed.change.definition_version !== params.initialDefinitionVersion ||
              refreshed.goal.definition_version !== params.initialGoalDefinitionVersion
            ) {
              definitionChangedWhileWaiting = true;
            }
            expectedVersion = refreshed.change.version;
            continue;
          }
          throw err;
        }
        const decision = await params.waitForCapacitySlot({ attempt, lease: params.lease, error: err });
        if (decision !== 'retry') {
          throw new CapacityWaitAbortedError(
            decision,
            decision === 'control_stop'
              ? 'Capacity wait stopped by user control'
              : decision === 'replan'
                ? 'Capacity wait interrupted for replan'
                : decision === 'budget'
                  ? 'Workflow budget exhausted while waiting for project task slot'
                  : 'Project capacity saturated (0 available primary task slots); paused cleanly until a slot opens',
          );
        }
        // R19: Refresh version AND enforce expected_requirement_version / definition-change detection while queued!
        try {
          const refreshed = await this.inspectRun({ runId: params.runId, changeId: params.changeId });
          if (
            params.expectedRequirementVersion !== undefined &&
            refreshed.goal.definition_version !== params.expectedRequirementVersion
          ) {
            throw new Error(
              `STALE_VERSION: Goal definition_version changed from expected ${params.expectedRequirementVersion} to ${refreshed.goal.definition_version} while queued`,
            );
          }
          if (
            refreshed.change.definition_version !== params.initialDefinitionVersion ||
            refreshed.goal.definition_version !== params.initialGoalDefinitionVersion
          ) {
            definitionChangedWhileWaiting = true;
          }
          expectedVersion = refreshed.change.version;
        } catch (refreshErr) {
          if (!isTransientReporterError(refreshErr)) throw refreshErr;
          // Keep previous expectedVersion only on transient inspect failure
        }
      }
    }
  }

  async registerAndClaim(params: RegisterAndClaimParams) {
    const { journal, configSnapshot, expectedRequirementVersion, modelName } = params;
    if (journal.restricted_transport === 'online_proposal') throw new Error('online_evidence_unavailable');
    // Open session BEFORE registering so workflow_runs.executor_session_id is bound atomically from the start!
    const lease = await this.openExecutorSession({ projectId: journal.project_id, modelName });
    let registeredOnServer = false;

    try {
      const reg = await this.callWithMeta<{
        run: { id: string; state: string; run_epoch: number };
        change: ServerRunInspection['change'];
        goal: ServerRunInspection['goal'];
      }>('switchboard_report_run', {
        operation: 'register',
        acceptance_protocol:2,
        run_id: journal.run_id,
        change_id: journal.change_id,
        session_id: lease.session_id,
        ...this.runtimeFence(lease),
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
      registeredOnServer = true;

      lease.change_version = reg.data.change.version;
      lease.definition_version = reg.data.change.definition_version;
      lease.goal_definition_version = reg.data.goal.definition_version;
      lease.goal_version = reg.data.goal.version;
      params.onRegistered?.({ run: reg.data.run, lease, goal: reg.data.goal, change: reg.data.change });

      let definitionChanged = false;
      let claimedChangeVersion: number | undefined;
      let claimedDefinitionVersion: number | undefined;

      const isAuditOnly = (journal.template as WorkflowTemplateName) === 'audit_only';
      if (!isAuditOnly && reg.data.change.lifecycle === 'managed') {
        const claimed = await this.claimPrimaryWithCapacityWait({
          runId: journal.run_id,
          changeId: journal.change_id,
          initialChangeVersion: reg.data.change.version,
          initialDefinitionVersion: reg.data.change.definition_version,
          initialGoalDefinitionVersion: reg.data.goal.definition_version,
          expectedRequirementVersion,
          lease,
          modelName,
          waitForCapacitySlot: params.waitForCapacitySlot,
        });
        lease.change_version = claimed.change.version;
        lease.definition_version = claimed.change.definition_version;
        lease.goal_definition_version = claimed.change.goal_definition_version;
        lease.lease_id = claimed.claim.id;
        lease.lease_epoch = claimed.claim.epoch;
        lease.lease_expires_at = claimed.claim.expires_at;
        claimedChangeVersion = claimed.change.version;
        claimedDefinitionVersion = claimed.change.definition_version;
        definitionChanged = claimed.definitionChangedWhileWaiting;
      }

      // R19: ALWAYS re-hydrate authoritative requirement snapshot AFTER claiming!
      const { requirement, inspection: postClaim } = await this.hydrateAuthoritativeRequirementAfterClaim({
        runId: journal.run_id,
        projectId: journal.project_id,
        changeId: journal.change_id,
        lease,
        expectedRequirementVersion,
        claimedChangeVersion,
        claimedDefinitionVersion,
      });
      if (
        postClaim.goal.definition_version !== reg.data.goal.definition_version ||
        postClaim.change.definition_version !== reg.data.change.definition_version
      ) {
        definitionChanged = true;
      }

      return { lease, requirement, definitionChanged };
    } catch (err) {
      if (err instanceof CapacityWaitAbortedError) {
        // R17: NEVER mark the server run `failed` when user cancelled/paused or capacity wait timed out!
        // Engine handles the clean cancelled/paused/waiting_input transition using the still-open session.
        throw err;
      }
      // Genuine startup failure -> recycle registered run slot (using our owning session_id) and close session
      const reason = err instanceof Error ? err.message : String(err);
      if (lease.lease_id) {
        await this.releaseLease({ changeId: journal.change_id, lease }).catch(() => {});
      }
      if (registeredOnServer) {
        await this.call('switchboard_report_run', {
          operation: 'update',
          run_id: journal.run_id,
          change_id: journal.change_id,
          session_id: lease.session_id,
          ...this.runtimeFence(lease),
          run_epoch: journal.run_epoch,
          control_version: journal.control_version,
          state: 'failed',
          failure_reason: `Startup switchboard failed: ${reason}`,
        }).catch(() => {});
      }
      await this.closeSession(lease, 'error').catch(() => {});
      throw err;
    }
  }

  async inspectRun(params: { runId: string; changeId: string }): Promise<ServerRunInspection> {
    const res = await this.callWithMeta<ServerRunInspection>('switchboard_report_run', {
      operation: 'inspect',
      run_id: params.runId,
      change_id: params.changeId,
    });
    this.verifyConnectionIdentity(res.meta);
    return res.data;
  }

  async claimAfterResume(params: ClaimAfterResumeParams) {
    const { journal, lease, inspection, expectedRequirementVersion, modelName } = params;
    const isAuditOnly = journal.template === 'audit_only';
    const alreadyDone = inspection.change.status === 'completed' || inspection.run?.state === 'completed' || inspection.run?.state === 'cancelled';

    const changeVersion = inspection.change.version;
    let claimedChangeVersion: number | undefined;
    let claimedDefinitionVersion: number | undefined;
    let definitionChanged =
      inspection.goal.definition_version !== journal.requirement_version ||
      inspection.change.definition_version !== journal.task_definition_version;

    if (!isAuditOnly && !alreadyDone && inspection.change.lifecycle === 'managed') {
      const claimed = await this.claimPrimaryWithCapacityWait({
        runId: journal.run_id,
        changeId: journal.change_id,
        initialChangeVersion: changeVersion,
        initialDefinitionVersion: inspection.change.definition_version,
        initialGoalDefinitionVersion: inspection.goal.definition_version,
        expectedRequirementVersion,
        lease,
        modelName,
        waitForCapacitySlot: params.waitForCapacitySlot,
      });
      lease.change_version = claimed.change.version;
      lease.definition_version = claimed.change.definition_version;
      lease.goal_definition_version = claimed.change.goal_definition_version;
      lease.lease_id = claimed.claim.id;
      lease.lease_epoch = claimed.claim.epoch;
      lease.lease_expires_at = claimed.claim.expires_at;
      claimedChangeVersion = claimed.change.version;
      claimedDefinitionVersion = claimed.change.definition_version;
      if (claimed.definitionChangedWhileWaiting) definitionChanged = true;
    }

    this.activeLease = lease;

    // R19: ALWAYS re-hydrate authoritative requirement snapshot AFTER acquiring resume claim!
    const { requirement, inspection: postClaim } = await this.hydrateAuthoritativeRequirementAfterClaim({
      runId: journal.run_id,
      projectId: journal.project_id,
      changeId: journal.change_id,
      lease,
      expectedRequirementVersion,
      claimedChangeVersion,
      claimedDefinitionVersion,
    });
    if (
      postClaim.goal.definition_version !== journal.requirement_version ||
      postClaim.change.definition_version !== journal.task_definition_version
    ) {
      definitionChanged = true;
    }

    return { lease, requirement, definitionChanged };
  }

  private getUnsyncedPriorEventBatches(journal: OrchestrationRunJournal, beforeEpoch: number): (typeof journal.events)[] {
    const allPrior = journal.events
      .filter(e => !e.synced && e.run_epoch < beforeEpoch)
      .sort((a, b) => (a.run_epoch - b.run_epoch) || (a.seq - b.seq));
    const batches: (typeof journal.events)[] = [];
    for (let i = 0; i < allPrior.length; i += 100) {
      batches.push(allPrior.slice(i, i + 100));
    }
    return batches;
  }

  async resumeRunEpoch(params: ResumeRunEpochParams): Promise<{ reconciledAlreadyApplied: boolean }> {
    const priorBatch = params.priorEvents
      ? null
      : (this.getUnsyncedPriorEventBatches(params.journal, params.targetEpoch)[0] ?? []);
    const priorPayload = params.priorEvents ?? (priorBatch ?? []).map(e => ({
      run_epoch: e.run_epoch,
      seq: e.seq,
      event_type: e.event_type,
      source: e.source,
      payload: e.payload,
    }));

    const payload = {
      operation: 'resume',
      acceptance_protocol:2,
      run_id: params.journal.run_id,
      change_id: params.journal.change_id,
      session_id: params.lease.session_id,
      ...this.runtimeFence(params.lease),
      ...this.leaseFence(params.lease),
      run_epoch: params.targetEpoch,
      control_version: params.controlVersion ?? params.journal.control_version,
      requirement_version: params.requirementVersion ?? params.journal.requirement_version,
      task_definition_version: params.taskDefinitionVersion ?? params.journal.task_definition_version,
      state: params.state ?? params.journal.state,
      waiting_reason: params.journal.acceptance_contract ? waitLabel(params.waitingReason ?? null) : params.waitingReason !== undefined ? params.waitingReason : params.journal.waiting_reason,
      ...(priorPayload.length ? { prior_events: priorPayload.slice(0, 100).map(e=>publicEvent(params.journal,e)) } : {}),
      ...(params.newEpochEvents?.length ? {
        events: params.newEpochEvents.slice(0, 50).map(e=>publicEvent(params.journal,e)),
      } : {}),
    };

    const markPriorBatchSynced = () => {
      if (priorBatch) {
        for (const ev of priorBatch) ev.synced = true;
      } else if (params.priorEvents?.length) {
        const keys = new Set(params.priorEvents.map(p => `${p.run_epoch}:${p.seq}`));
        for (const ev of params.journal.events) {
          if (keys.has(`${ev.run_epoch}:${ev.seq}`)) ev.synced = true;
        }
      }
    };

    try {
      await this.call('switchboard_report_run', payload, params.requestId);
      markPriorBatchSynced();
      return { reconciledAlreadyApplied: false };
    } catch (err) {
      // R14: If the response was lost in transit after the server already committed this exact resume,
      // inspect server once to reconcile cleanly without bumping epoch again!
      if (isTransientReporterError(err)) {
        try {
          const check = await this.inspectRun({ runId: params.journal.run_id, changeId: params.journal.change_id });
          if (check.run && check.run.run_epoch === params.targetEpoch && check.run.executor_session_id === params.lease.session_id) {
            markPriorBatchSynced();
            return { reconciledAlreadyApplied: true };
          }
        } catch {
          // Still unreachable; rethrow original transient error so pending_resume stays durable for next retry
        }
      }
      throw err;
    }
  }

  async bindSubtaskToRun(params: BindSubtaskParams): Promise<void> {
    await this.call('switchboard_report_run', {
      operation: 'update',
      run_id: params.journal.run_id,
      change_id: params.journal.change_id,
      session_id: params.lease.session_id,
      ...this.runtimeFence(params.lease),
      run_epoch: params.journal.run_epoch,
      control_version: params.journal.control_version,
      subtask_binding: {
        subtask_id: params.subtaskId,
        change_id: params.changeId,
        status: params.status,
        ...(params.subtaskSha !== undefined ? { subtask_sha: params.subtaskSha } : {}),
        ...(params.integratedSha !== undefined ? { integrated_sha: params.integratedSha } : {}),
      },
    });
  }

  async attachCompletedRunMemorySession(params: { runId: string; changeId: string; lease: ServerLeaseHandle }): Promise<void> {
    await this.call('switchboard_report_run', {
      operation: 'attach_memory_session',
      run_id: params.runId,
      change_id: params.changeId,
      session_id: params.lease.session_id,
      ...this.runtimeFence(params.lease),
    });
  }

  async cancelRunOnServer(params: CancelRunParams): Promise<{ outcome: 'not_registered' | 'cancelled' | 'already_completed' | 'stale_epoch'; serverInspection?: ServerRunInspection }> {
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
    // R18 + Section 7.2: NEVER cancel a newer resumed epoch with a stale offline cancel command!
    if (params.expectedRunEpoch !== undefined && inspection.run.run_epoch > params.expectedRunEpoch) {
      return { outcome: 'stale_epoch', serverInspection: inspection };
    }
    const targetEpoch = params.expectedRunEpoch ?? inspection.run.run_epoch;
    await this.call('switchboard_report_run', {
      operation: 'update',
      run_id: params.runId,
      change_id: params.changeId,
      run_epoch: targetEpoch,
      control_version: params.controlVersion,
      state: 'cancelled',
      waiting_reason: params.reason,
    }, params.requestId);
    return { outcome: 'cancelled', serverInspection: inspection };
  }

  async heartbeat(params: { lease: ServerLeaseHandle; state: 'running' | 'waiting' }): Promise<void> {
    const res = await this.call<{ runtime: { version: number; expires_at: string } }>('switchboard_manage_session', {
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
    const res = await this.call<{ claim: { expires_at: string } }>('switchboard_manage_claim', {
      operation: 'renew',
      change_id: params.changeId,
      session_id: params.lease.session_id,
      ...this.leaseFence(params.lease),
      ...this.runtimeFence(params.lease),
    });
    params.lease.lease_expires_at = res.claim.expires_at;
  }

  async heartbeatSubtask(handle: SubtaskLeaseHandle, state: 'running' | 'waiting' = 'running'): Promise<void> {
    const res = await this.call<{ runtime: { version: number; expires_at: string } }>('switchboard_manage_session', {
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
    const res = await this.call<{ claim: { expires_at: string } }>('switchboard_manage_claim', {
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
    await this.call('switchboard_manage_claim', {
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
    }>('switchboard_manage_claim', {
      operation: 'claim',
      change_id: params.changeId,
      expected_version: insp.change.version,
      session_id: params.lease.session_id,
      ...this.runtimeFence(params.lease),
      agent_type: 'switchboard-orchestrator',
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
    if (journal.restricted_transport === 'online_proposal') throw new Error('online_evidence_unavailable');
    const unsyncedAll = journal.events
      .filter(e => !e.synced && e.run_epoch === journal.run_epoch)
      .sort((a, b) => a.seq - b.seq);
    // Section 6.4: Flush ALL unsynced prior-epoch events across multiple 100-event batches (never drop >100 events!)
    const priorBatches = this.getUnsyncedPriorEventBatches(journal, journal.run_epoch);

    const currentBatches: typeof unsyncedAll[] = [];
    for (let i = 0; i < unsyncedAll.length; i += 50) {
      currentBatches.push(unsyncedAll.slice(i, i + 50));
    }

    const totalIterations = Math.max(1, currentBatches.length, priorBatches.length);
    const evidence=journal.acceptance_contract && ['code_review','finalizing'].includes(journal.state)
      ? currentRecords(journal,journal.candidate_sha ?? '',journal.worktree_fingerprint ?? '') : [];
    const confirmedModel = step?.model_verified && !step.subtask_id && !step.artifact_summary.reconnecting &&
      step.phase !== 'testing' && step.runtime_kind !== 'deterministic_process'
      ? modelNameSchema.safeParse(step.actual_model).data : undefined;

    for (let b = 0; b < totalIterations; b++) {
      const batch = currentBatches[b] ?? [];
      const priorBatch = priorBatches[b] ?? [];
      const isLast = b === totalIterations - 1;
      await this.call('switchboard_report_run', {
        operation: 'update',
        run_id: journal.run_id,
        ...(isLast && evidence.length ? {evidence} : {}),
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
        waiting_reason: journal.acceptance_contract ? waitLabel(journal.waiting_reason) : journal.waiting_reason,
        failure_reason: journal.acceptance_contract ? waitLabel(journal.failure_reason) : journal.failure_reason,
        budget: journal.budget,
        budget_usage: journal.budget_usage,
        delivery_summary: journal.acceptance_contract ? publicDelivery(journal.delivery_report) : journal.delivery_report,
        // Section 6.4: Preserve the step's TRUE original run_epoch (NEVER strip it and overwrite into current epoch!)
        ...(isLast && step ? { step: journal.acceptance_contract ? publicStep(step) : { ...step } } : {}),
        ...(isLast && confirmedModel && step?.run_epoch === journal.run_epoch ? { model_name: confirmedModel } : {}),
        ...(priorBatch.length ? {
          prior_events: priorBatch.map(e => ({
            run_epoch: e.run_epoch,
            seq: e.seq,
            event_type: e.event_type,
            source: e.source,
            payload: publicEvent(journal,e).payload,
          })),
        } : {}),
        ...(batch.length ? {
          events: batch.map(e => ({
            seq: e.seq,
            event_type: e.event_type,
            source: e.source,
            payload: publicEvent(journal,e).payload,
          })),
        } : {}),
      });
      for (const ev of priorBatch) ev.synced = true;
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
    const res = await this.call<{ change: { version: number } }>('switchboard_report_progress', {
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
    conversationKey?: string;
    contract?: RequirementSnapshot['acceptance_contract'];
    confirmUpgrade?:boolean;
    goalId: string;
    changeId: string;
    lease: ServerLeaseHandle;
    objective?: string;
    acceptance?: string[];
    prohibitedReason?: string;
    prohibitedConditions?: string;
  }) {
    if (params.objective || params.acceptance?.length || params.contract) {
      const prevGoalDefVer = params.lease.goal_definition_version;
      const updated = await this.call<{ goal: ServerRunInspection['goal'] }>('switchboard_update_intent', {
        goal_id: params.goalId,
        expected_version: params.lease.goal_version,
        ...(params.contract ? { conversation_key: params.conversationKey, acceptance_contract: params.contract, correction_reason: params.prohibitedConditions } : {}),
        ...(params.confirmUpgrade ? {confirm_upgrade:true} : {}),
        ...(params.objective ? { objective: params.objective } : {}),
        ...(params.acceptance?.length ? { acceptance: params.acceptance } : {}),
      });
      params.lease.goal_version = updated.goal.version;
      params.lease.goal_definition_version = updated.goal.definition_version;

      // R05: Sync managed task definition whenever goal.definition_version advanced (whether objective OR acceptance changed!)
      if (params.acceptance?.length || updated.goal.definition_version !== prevGoalDefVer) {
        const wRes = await this.call<{ change: { version: number; definition_version: number; goal_definition_version: number } }>('switchboard_manage_work', {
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
      await this.call('switchboard_record_feedback', {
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

  async openSubtaskLease(params: OpenSubtaskLeaseParams): Promise<SubtaskLeaseHandle> {
    const opened = await this.call<{
      session: { id: string };
      runtime: { instance_id: string; epoch: number; version: number; expires_at: string };
    }>('switchboard_manage_session', {
      operation: 'open',
      project_id: params.projectId,
      instance_id: randomUUID(),
      agent_type: 'switchboard-parallel-worker',
      ...(params.modelName ? { model_name: params.modelName } : {}),
    });

    let changeId = params.existingChangeId ?? '';
    let changeVersion = params.existingChangeVersion ?? 1;
    let defVersion = 1;
    let goalDefVersion = 1;

    try {
      if (!changeId) {
        // Section 6.1: Propose subtask with workflow_run_id & subtask_id so the server establishes
        // authoritative subtask ownership atomically in `changes.parent_run_id` and `workflow_run_subtasks`!
        const proposed = await this.call<{
          change: { id: string; version: number; definition_version: number; goal_definition_version: number };
        }>('switchboard_start_work', {
          goal_id: params.goalId,
          title: params.title,
          agent_type: 'switchboard-parallel-worker',
          session_id: opened.session.id,
          runtime_id: opened.runtime.instance_id,
          runtime_epoch: opened.runtime.epoch,
          mode: 'propose',
          task_acceptance: params.taskAcceptance,
          goal_criteria_indices: params.goalCriteriaIndices,
          likely_scope: params.allowedWritePaths,
          ...(params.workflowRunId && params.subtaskId ? {
            workflow_run_id: params.workflowRunId,
            subtask_id: params.subtaskId,
          } : {}),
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
      }>('switchboard_manage_claim', {
        operation: 'claim',
        change_id: changeId,
        expected_version: changeVersion,
        session_id: opened.session.id,
        runtime_id: opened.runtime.instance_id,
        runtime_epoch: opened.runtime.epoch,
        agent_type: 'switchboard-parallel-worker',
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
      await this.call('switchboard_manage_session', {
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
    const implRes = await this.call<{ change: { version: number } }>('switchboard_report_progress', {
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

    const verRes = await this.call<{ change: { version: number } }>('switchboard_report_progress', {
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

    const relRes = await this.call<{ change: { version: number } }>('switchboard_manage_claim', {
      operation: 'release',
      change_id: handle.change_id,
      session_id: handle.session_id,
      lease_id: handle.lease_id,
      lease_epoch: handle.lease_epoch,
      runtime_id: handle.runtime_id,
      runtime_epoch: handle.runtime_epoch,
    });
    handle.change_version = relRes.change.version;

    await this.call('switchboard_manage_session', {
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
      await this.call('switchboard_report_progress', {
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
      await this.call('switchboard_manage_claim', {
        operation: 'release',
        change_id: handle.change_id,
        session_id: handle.session_id,
        lease_id: handle.lease_id,
        lease_epoch: handle.lease_epoch,
        runtime_id: handle.runtime_id,
        runtime_epoch: handle.runtime_epoch,
      }).catch(() => {});
    }
    await this.call('switchboard_manage_session', {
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
    await this.call('switchboard_record_feedback_use', {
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
    await this.call('switchboard_publish_findings', {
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
    if (params.journal.restricted_transport === 'online_proposal') throw new Error('online_evidence_unavailable');
    // Reserve one of the 50 slots for run.completed. Never send it in an ordinary update.
    const unsyncedCurrent = params.journal.events.filter(e => !e.synced && e.run_epoch === params.journal.run_epoch);
    const hasUnsyncedPrior = params.journal.events.some(e => !e.synced && e.run_epoch < params.journal.run_epoch);
    if (unsyncedCurrent.length >= 50 || hasUnsyncedPrior) {
      await this.syncRunUpdate(params.journal);
    }
    // Stage the final sequence number off-journal until the transaction is acknowledged.
    const completion = appendRunCompletion({ ...params.journal, events: [] }, params.testReport.candidate_sha);
    const remaining = unsyncedCurrent.filter(e => !e.synced);

    const rules=params.journal.acceptance_contract?.rules;
    const rows=currentRecords(params.journal,params.testReport.candidate_sha,params.testReport.worktree_fingerprint ?? '');
    const refs=rules?.map(r=>{
      const e=rows.find(row=>row.rule_id===r.id && row.summary!=='file_manifest');
      if (!e || !['verified','enforced'].includes(e.judgment)) throw new Error('缺少必要证据：'+r.id);
      return {rule_id:r.id,evidence_id:e.evidence_id};
    });
    const indices=[...new Set(rules?.map(r=>r.criterion_index).filter(i=>i!==null))].sort((a,b)=>a-b);
    await this.call('switchboard_report_run', {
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
      delivery_summary: params.journal.acceptance_contract ? publicDelivery(params.delivery) : params.delivery,
      expected_change_version: params.lease.change_version,
      completion_summary: params.journal.acceptance_contract ? '已验证本地候选' : params.summary,
      verification: {
        head_sha: params.testReport.candidate_sha,
        command: rules ? 'approved_tests' : params.testReport.commands.map(c => c.command_display).join(' && ').slice(0, 200),
        result: 'passed',
        definition_version: params.lease.definition_version,
        goal_definition_version: params.lease.goal_definition_version,
        rule_refs:refs,
        criteria: rules && refs ? indices.map(index=>({index,passed:true,evidence:'verified_rules',
          rule_refs:refs.filter((_,i)=>rules[i]!.criterion_index===index)})) : params.testReport.criteria_evidence.map(c => ({
          index: c.criterion_index,
          passed: c.passed,
          evidence: c.evidence,
        })),
      },
      ...(params.completedSubtasks?.length ? { completed_subtasks: params.completedSubtasks } : {}),
      events: [...remaining, completion].map(e => ({
        seq: e.seq,
        event_type: e.event_type,
        source: e.source,
        payload: publicEvent(params.journal, e).payload,
      })),
    }, params.requestId);
    for (const ev of remaining) ev.synced = true;
    completion.synced = true;
    params.journal.events.push(completion);
    params.journal.last_event_seq = completion.seq;
    params.lease.lease_id = undefined;
    params.lease.lease_epoch = undefined;
    params.lease.lease_expires_at = undefined;
  }

  async closeSession(lease?: ServerLeaseHandle, state: 'stopped' | 'error' | 'budget_exhausted' = 'stopped'): Promise<void> {
    const target = lease ?? this.activeLease;
    if (this.client && target?.session_id && target.runtime_id && target.runtime_epoch) {
      await this.call('switchboard_manage_session', {
        operation: 'close',
        session_id: target.session_id,
        ...this.runtimeFence(target),
        state,
      }).catch(() => {});
    }
    this.activeLease = null;
    this.resetClient();
  }

  /**
   * Tears down only the local MCP transport without closing the server runtime/session,
   * preserving active leases in `recovery_required`, `finalizing`, or unconfirmed-stop states (Section 7.5).
   */
  disconnectTransportOnly(): void {
    this.activeLease = null;
    this.resetClient();
  }
}
