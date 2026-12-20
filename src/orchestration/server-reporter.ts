import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { ConnectionConfig } from '../client/connection.js';
import type { OrchestrationRunJournal, RunStepRecord } from './journal.js';
import type { DeliveryReportArtifact, RequirementSnapshot, TestReportArtifact } from './types.js';

export type ServerLeaseHandle = {
  session_id: string;
  runtime_id?: string;
  runtime_epoch?: number;
  lease_id: string;
  lease_epoch: number;
  change_version: number;
  definition_version: number;
  goal_definition_version: number;
};

export interface OrchestrationServerReporter {
  openSessionAndClaim(params: {
    projectId: string;
    changeId: string;
    modelName?: string;
  }): Promise<{
    lease: ServerLeaseHandle;
    requirement: RequirementSnapshot;
  }>;
  registerRun(journal: OrchestrationRunJournal, configSnapshot: Record<string, unknown>): Promise<void>;
  syncRunUpdate(journal: OrchestrationRunJournal, step?: RunStepRecord): Promise<void>;
  reportChangeStage(params: {
    changeId: string;
    lease: ServerLeaseHandle;
    status: 'implementing' | 'verifying';
    summary: string;
    branch?: string;
    modelName?: string;
  }): Promise<number>;
  renewLease(params: { changeId: string; lease: ServerLeaseHandle }): Promise<void>;
  releaseLease(params: { changeId: string; lease: ServerLeaseHandle }): Promise<void>;
  recordFeedbackUse(params: {
    changeId: string;
    sessionId: string;
    findingId: string;
    outcome: 'adopted' | 'not_applicable' | 'retest' | 'refuted';
    rationale: string;
    modelName?: string;
  }): Promise<void>;
  publishMemoryFindings(params: {
    changeId: string;
    sessionId: string;
    findings: { kind: string; content: string; confidence?: number; detail?: string; conditions?: string }[];
    modelName?: string;
  }): Promise<void>;
  completeRunAtomically(params: {
    journal: OrchestrationRunJournal;
    lease: ServerLeaseHandle;
    testReport: TestReportArtifact;
    delivery: DeliveryReportArtifact;
    summary: string;
    requestId: string;
  }): Promise<void>;
  closeSession(lease?: ServerLeaseHandle): Promise<void>;
}

/**
 * Connects the local orchestration executor to the Preflight server via official Streamable HTTP MCP.
 */
export class McpOrchestrationReporter implements OrchestrationServerReporter {
  private client: Client | null = null;
  private activeRuntime: { session_id: string; runtime_id: string; runtime_epoch: number } | null = null;

  constructor(
    private readonly connection: ConnectionConfig,
    private readonly token: string,
  ) {}

  private runtimeFence(sessionId?: string | null): Record<string, unknown> {
    if (!sessionId || !this.activeRuntime || this.activeRuntime.session_id !== sessionId) return {};
    return { runtime_id: this.activeRuntime.runtime_id, runtime_epoch: this.activeRuntime.runtime_epoch };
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

  private async call<T>(name: string, args: Record<string, unknown>, requestId?: string): Promise<T> {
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
    return (res.structuredContent as { data: T }).data;
  }

  async openSessionAndClaim(params: { projectId: string; changeId: string; modelName?: string }) {
    const opened = await this.call<{ session: { id: string }; runtime: { instance_id: string; epoch: number } }>('preflight_manage_session', {
      operation: 'open',
      project_id: params.projectId,
      instance_id: randomUUID(),
      agent_type: 'preflight-orchestrator',
      ...(params.modelName ? { model_name: params.modelName } : {}),
    });

    this.activeRuntime = {
      session_id: opened.session.id,
      runtime_id: opened.runtime.instance_id,
      runtime_epoch: opened.runtime.epoch,
    };

    const snap = await this.call<{
      goals: { id: string; title: string; objective: string; acceptance: string[]; definition_version: number }[];
      changes: { id: string; goal_id: string; title: string; version: number; definition_version: number; goal_definition_version: number; likely_scope: string[] }[];
    }>('preflight_get_project', { project_id: params.projectId });
    const change = snap.changes.find(c => c.id === params.changeId);
    if (!change) throw new Error(`CHANGE_NOT_FOUND: Change ${params.changeId} was not found in project ${params.projectId}`);
    const goal = snap.goals.find(g => g.id === change.goal_id);
    if (!goal) throw new Error(`GOAL_NOT_FOUND: Goal ${change.goal_id} was not found`);

    const claimed = await this.call<{
      change: { version: number; definition_version: number; goal_definition_version: number };
      claim: { id: string; epoch: number };
    }>('preflight_manage_claim', {
      operation: 'claim',
      change_id: params.changeId,
      expected_version: change.version,
      session_id: opened.session.id,
      runtime_id: opened.runtime.instance_id,
      runtime_epoch: opened.runtime.epoch,
      agent_type: 'preflight-orchestrator',
      ...(params.modelName ? { model_name: params.modelName } : {}),
    });

    const ctx = await this.call<{
      related_work?: { change_id: string }[];
      knowledge?: { findings?: { id: string; kind: string; content: string; conditions?: string | null; detail?: string | null; feedback?: { reason: string | null; conditions: string; basis: string } | null }[] };
    }>('preflight_get_context', {
      change_id: params.changeId,
      session_id: opened.session.id,
    });

    const requirement: RequirementSnapshot = {
      project_id: params.projectId,
      goal_id: goal.id,
      change_id: change.id,
      title: goal.title,
      objective: goal.objective,
      acceptance: goal.acceptance.map((text, index) => ({ index, text })),
      prohibited_changes: [],
      allowed_write_paths: change.likely_scope.length ? change.likely_scope : [],
      requirement_version: goal.definition_version,
      related_work_ids: (ctx.related_work ?? []).map(r => r.change_id),
      relevant_feedback: (ctx.knowledge?.findings ?? []).slice(0, 8).map(f => ({
        finding_id: f.id,
        kind: f.kind,
        content: f.content,
        conditions: f.feedback?.conditions ?? f.conditions ?? null,
        reason: f.feedback ? f.feedback.reason : (f.detail ?? null),
        source_type: f.feedback?.basis ?? 'agent_report',
      })),
    };

    return {
      lease: {
        session_id: opened.session.id,
        runtime_id: opened.runtime.instance_id,
        runtime_epoch: opened.runtime.epoch,
        lease_id: claimed.claim.id,
        lease_epoch: claimed.claim.epoch,
        change_version: claimed.change.version,
        definition_version: claimed.change.definition_version,
        goal_definition_version: claimed.change.goal_definition_version,
      },
      requirement,
    };
  }

  async registerRun(journal: OrchestrationRunJournal, configSnapshot: Record<string, unknown>): Promise<void> {
    await this.call('preflight_report_run', {
      operation: 'register',
      run_id: journal.run_id,
      change_id: journal.change_id,
      ...(journal.executor_session_id ? { session_id: journal.executor_session_id } : {}),
      run_epoch: journal.run_epoch,
      control_version: journal.control_version,
      template: journal.template,
      base_sha: journal.base_sha,
      candidate_branch: journal.candidate_branch,
      candidate_sha: journal.candidate_sha,
      requirement_version: journal.requirement_version,
      state: journal.state,
      budget: journal.budget,
      budget_usage: journal.budget_usage,
      config_snapshot: configSnapshot,
    });
  }

  async syncRunUpdate(journal: OrchestrationRunJournal, step?: RunStepRecord): Promise<void> {
    const unsynced = journal.events.filter(e => !e.synced && e.run_epoch === journal.run_epoch).slice(0, 50);
    await this.call('preflight_report_run', {
      operation: 'update',
      run_id: journal.run_id,
      change_id: journal.change_id,
      ...(journal.executor_session_id ? { session_id: journal.executor_session_id, ...this.runtimeFence(journal.executor_session_id) } : {}),
      ...(journal.lease_id && journal.lease_epoch ? { lease_id: journal.lease_id, lease_epoch: journal.lease_epoch } : {}),
      run_epoch: journal.run_epoch,
      control_version: journal.control_version,
      candidate_branch: journal.candidate_branch,
      candidate_sha: journal.candidate_sha,
      requirement_version: journal.requirement_version,
      state: journal.state,
      waiting_reason: journal.waiting_reason,
      failure_reason: journal.failure_reason,
      budget_usage: journal.budget_usage,
      delivery_summary: journal.delivery_report,
      ...(step ? { step } : {}),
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
      lease_id: params.lease.lease_id,
      lease_epoch: params.lease.lease_epoch,
      ...(params.lease.runtime_id && params.lease.runtime_epoch ? {
        runtime_id: params.lease.runtime_id,
        runtime_epoch: params.lease.runtime_epoch,
      } : {}),
      ...(params.branch ? { branch: params.branch } : {}),
      ...(params.modelName ? { model_name: params.modelName } : {}),
    });
    params.lease.change_version = res.change.version;
    return res.change.version;
  }

  async renewLease(params: { changeId: string; lease: ServerLeaseHandle }): Promise<void> {
    await this.call('preflight_manage_claim', {
      operation: 'renew',
      change_id: params.changeId,
      session_id: params.lease.session_id,
      lease_id: params.lease.lease_id,
      lease_epoch: params.lease.lease_epoch,
      ...(params.lease.runtime_id && params.lease.runtime_epoch ? {
        runtime_id: params.lease.runtime_id,
        runtime_epoch: params.lease.runtime_epoch,
      } : {}),
    });
  }

  async releaseLease(params: { changeId: string; lease: ServerLeaseHandle }): Promise<void> {
    await this.call('preflight_manage_claim', {
      operation: 'release',
      change_id: params.changeId,
      session_id: params.lease.session_id,
      lease_id: params.lease.lease_id,
      lease_epoch: params.lease.lease_epoch,
      ...(params.lease.runtime_id && params.lease.runtime_epoch ? {
        runtime_id: params.lease.runtime_id,
        runtime_epoch: params.lease.runtime_epoch,
      } : {}),
    });
  }

  async recordFeedbackUse(params: {
    changeId: string;
    sessionId: string;
    findingId: string;
    outcome: 'adopted' | 'not_applicable' | 'retest' | 'refuted';
    rationale: string;
    modelName?: string;
  }): Promise<void> {
    await this.call('preflight_record_feedback_use', {
      change_id: params.changeId,
      session_id: params.sessionId,
      ...this.runtimeFence(params.sessionId),
      finding_id: params.findingId,
      outcome: params.outcome,
      rationale: params.rationale,
      ...(params.modelName ? { model_name: params.modelName } : {}),
    });
  }

  async publishMemoryFindings(params: {
    changeId: string;
    sessionId: string;
    findings: { kind: string; content: string; confidence?: number; detail?: string; conditions?: string }[];
    modelName?: string;
  }): Promise<void> {
    if (!params.findings.length) return;
    await this.call('preflight_publish_findings', {
      change_id: params.changeId,
      session_id: params.sessionId,
      ...this.runtimeFence(params.sessionId),
      findings: params.findings.map(f => ({
        kind: f.kind,
        content: f.content,
        confidence: f.confidence ?? 0.85,
        ...(f.detail ? { detail: f.detail } : {}),
        ...(f.conditions ? { conditions: f.conditions } : {}),
      })),
      ...(params.modelName ? { model_name: params.modelName } : {}),
    });
  }

  async completeRunAtomically(params: {
    journal: OrchestrationRunJournal;
    lease: ServerLeaseHandle;
    testReport: TestReportArtifact;
    delivery: DeliveryReportArtifact;
    summary: string;
    requestId: string;
  }): Promise<void> {
    const unsynced = params.journal.events.filter(e => !e.synced && e.run_epoch === params.journal.run_epoch).slice(0, 50);
    await this.call('preflight_report_run', {
      operation: 'complete',
      run_id: params.journal.run_id,
      change_id: params.journal.change_id,
      session_id: params.lease.session_id,
      ...this.runtimeFence(params.lease.session_id),
      lease_id: params.lease.lease_id,
      lease_epoch: params.lease.lease_epoch,
      run_epoch: params.journal.run_epoch,
      control_version: params.journal.control_version,
      candidate_branch: params.journal.candidate_branch,
      candidate_sha: params.testReport.candidate_sha,
      requirement_version: params.journal.requirement_version,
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
      ...(unsynced.length ? {
        events: unsynced.map(e => ({
          seq: e.seq,
          event_type: e.event_type,
          source: e.source,
          payload: e.payload,
        })),
      } : {}),
    }, params.requestId);
    for (const ev of unsynced) ev.synced = true;
  }

  async closeSession(lease?: ServerLeaseHandle): Promise<void> {
    if (this.client && lease?.session_id && lease.runtime_id && lease.runtime_epoch) {
      await this.call('preflight_manage_session', {
        operation: 'close',
        session_id: lease.session_id,
        runtime_id: lease.runtime_id,
        runtime_epoch: lease.runtime_epoch,
        state: 'stopped',
      }).catch(() => {});
    }
    if (this.client) {
      await this.client.close().catch(() => {});
      this.client = null;
    }
  }
}
