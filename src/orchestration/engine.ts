import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { AntigravityACPAdapter } from '../adapter/antigravity.js';
import { CodexAppServerAdapter } from '../adapter/codex-orchestration.js';
import { CompanyGPTAPIAdapter } from '../adapter/company-gpt.js';
import { assertProviderAllowedForProject, DEFAULT_TEMPLATES, sanitizeConfigForWeb, type OrchestrationConfig } from './config.js';
import {
  appendRunEvent,
  loadRunJournal,
  lockRunJournal,
  saveRunJournal,
  type OrchestrationRunJournal,
  type RunControlCommand,
  type RunStepRecord,
} from './journal.js';
import { detectParallelScopeOverlaps, integrateParallelBranches, scheduleSubtaskWaves } from './parallel.js';
import type { OrchestrationServerReporter, ServerLeaseHandle } from './server-reporter.js';
import {
  AdapterError,
  auditArtifactSchema,
  deliveryReportArtifactSchema,
  extractAndParseStructuredJson,
  implementationArtifactSchema,
  parallelSplitArtifactSchema,
  planArtifactSchema,
  planReviewArtifactSchema,
  type AdapterSessionHandle,
  type AgentAdapter,
  type AuditArtifact,
  type DeliveryReportArtifact,
  type ImplementationArtifact,
  type ParallelSplitArtifact,
  type PlanArtifact,
  type RequirementSnapshot,
  type TestReportArtifact,
  type WorkflowStepPhase,
  type WorkflowTemplateName,
} from './types.js';
import {
  createCheckpointCommit,
  createRunWorktree,
  inspectRepoBaseline,
  inspectWorktreeChanges,
  runApprovedTestCommands,
  type ManagedWorktree,
} from './workspace.js';

const execFileAsync = promisify(execFile);

export type RunStartParams = {
  runId?: string;
  repoRoot: string;
  requirement: RequirementSnapshot;
  template?: WorkflowTemplateName;
  implementerRole?: string;
  roleOverrides?: Record<string, string>;
  testCommandIds?: string[];
  initialPlan?: PlanArtifact;
  identity?: {
    serverUrl?: string;
    instanceId?: string;
    userId?: string;
    membershipId?: string;
    credentialId?: string;
    repoBindingVersion?: number;
    member?: string;
    repo?: string;
  };
  allowDirtyBase?: boolean;
  allowDisabledConfig?: boolean;
  afterStepHook?: (phase: WorkflowStepPhase, journal: OrchestrationRunJournal, worktreePath: string) => Promise<void> | void;
};

export function createAdaptersFromConfig(config: OrchestrationConfig): Record<string, AgentAdapter> {
  const out: Record<string, AgentAdapter> = {};
  for (const [providerId, provider] of Object.entries(config.providers)) {
    if (provider.kind === 'antigravity_acp') {
      out[providerId] = new AntigravityACPAdapter({
        providerId,
        binary: provider.binary ?? 'agy',
        args: provider.args.length ? provider.args : ['acp'],
      });
    } else if (provider.kind === 'codex_app_server') {
      out[providerId] = new CodexAppServerAdapter({
        providerId,
        binary: provider.binary ?? 'codex',
        args: provider.args.length ? provider.args : ['app-server', '--listen', 'stdio://'],
      });
    } else if (provider.kind === 'company_gpt_api') {
      out[providerId] = new CompanyGPTAPIAdapter({
        providerId,
        enabled: provider.enabled,
        endpointUrl: provider.endpoint_url,
        apiKeyEnv: provider.api_key_env,
        allowedProjectIds: provider.allowed_project_ids,
        allowedModels: provider.allowed_models,
        allowedDataCategories: provider.allowed_data_categories,
        maxRequestsPerRun: provider.max_requests_per_run,
        maxTokensPerRequest: provider.max_tokens_per_request,
      });
    }
  }
  return out;
}

export class OrchestrationEngine {
  private adapters: Record<string, AgentAdapter>;
  private activeAdapter: { adapter: AgentAdapter; session: AdapterSessionHandle } | null = null;

  constructor(
    private readonly config: OrchestrationConfig,
    adapters?: Record<string, AgentAdapter>,
    private readonly reporter?: OrchestrationServerReporter,
  ) {
    this.adapters = adapters ?? createAdaptersFromConfig(config);
  }

  private resolveRole(roleId: string, journal: OrchestrationRunJournal) {
    const roleCfg = this.config.roles[roleId];
    if (!roleCfg) throw new Error(`Unknown orchestration role "${roleId}"`);
    const profileId = journal.role_overrides[roleId] ?? roleCfg.model_profile;
    const modelCfg = this.config.models[profileId];
    if (!modelCfg) throw new Error(`Unknown model profile "${profileId}" for role "${roleId}"`);
    assertProviderAllowedForProject(this.config, modelCfg.provider, journal.project_id, roleCfg.access_mode, modelCfg.model_id);
    const adapter = this.adapters[modelCfg.provider];
    if (!adapter) throw new Error(`Adapter not registered for provider "${modelCfg.provider}"`);
    return { roleCfg, profileId, modelCfg, adapter };
  }

  private checkBudget(journal: OrchestrationRunJournal, startedMs: number, needsModelTask = false): string | null {
    journal.budget_usage.elapsed_ms = Date.now() - startedMs;
    if (journal.budget_usage.elapsed_ms > this.config.budgets.max_minutes * 60_000) {
      return `Budget exceeded: max_minutes (${this.config.budgets.max_minutes}m) reached`;
    }
    if (needsModelTask && journal.budget_usage.model_tasks >= this.config.budgets.max_model_tasks) {
      return `Budget exceeded: max_model_tasks (${this.config.budgets.max_model_tasks}) reached`;
    }
    return null;
  }

  private async safeSync(journal: OrchestrationRunJournal, step?: RunStepRecord): Promise<void> {
    if (!this.reporter) return;
    try {
      await this.reporter.syncRunUpdate(journal, step);
    } catch (err) {
      // Keep unsynced events in local journal so reconnect can reconcile cleanly.
      const msg = err instanceof Error ? err.message : String(err);
      if (/UNAUTHORIZED|FORBIDDEN|CREDENTIAL_REVOKED|RUN_STALE_EPOCH/i.test(msg)) {
        throw err;
      }
    }
  }

  private pollControlCommands(repoRoot: string, journal: OrchestrationRunJournal): RunControlCommand[] {
    const disk = loadRunJournal(repoRoot, journal.run_id);
    if (!disk) return [];
    const pending = disk.pending_controls.filter(c => !c.applied);
    if (pending.length) {
      journal.pending_controls = disk.pending_controls;
    }
    return pending;
  }

  private async applyControlIfNeeded(
    repoRoot: string,
    journal: OrchestrationRunJournal,
    requirement: RequirementSnapshot,
    lease?: ServerLeaseHandle,
  ): Promise<'continue' | 'paused' | 'cancelled' | 'replan'> {
    const pending = this.pollControlCommands(repoRoot, journal);
    if (!pending.length) return 'continue';

    for (const cmd of pending) {
      cmd.applied = true;
      journal.control_version += 1;
      appendRunEvent(journal, `control.${cmd.action}`, 'user_control', {
        control_id: cmd.id,
        control_version: journal.control_version,
        reason: cmd.reason ?? null,
      });

      if (cmd.action === 'cancel') {
        if (this.activeAdapter) {
          await this.activeAdapter.adapter.interrupt(this.activeAdapter.session).catch(() => {});
        }
        journal.state = 'cancelled';
        journal.waiting_reason = cmd.reason ?? 'Cancelled by user';
        journal.completed_at = new Date().toISOString();
        if (lease && this.reporter) {
          await this.reporter.releaseLease({ changeId: journal.change_id, lease }).catch(() => {});
          journal.lease_id = null;
          journal.lease_epoch = null;
        }
        saveRunJournal(repoRoot, journal);
        await this.safeSync(journal);
        return 'cancelled';
      }

      if (cmd.action === 'pause') {
        if (this.activeAdapter) {
          await this.activeAdapter.adapter.interrupt(this.activeAdapter.session).catch(() => {});
        }
        journal.state = 'paused';
        journal.waiting_reason = cmd.reason ?? 'Paused by user';
        if (lease && this.reporter) {
          await this.reporter.releaseLease({ changeId: journal.change_id, lease }).catch(() => {});
          journal.lease_id = null;
          journal.lease_epoch = null;
        }
        saveRunJournal(repoRoot, journal);
        await this.safeSync(journal);
        return 'paused';
      }

      if (cmd.action === 'switch_role_model' && cmd.role_override) {
        if (!this.config.roles[cmd.role_override.role]) {
          throw new Error(`Unknown role "${cmd.role_override.role}" in switch_role_model`);
        }
        if (!this.config.models[cmd.role_override.model_profile]) {
          throw new Error(`Unknown model profile "${cmd.role_override.model_profile}" in switch_role_model`);
        }
        journal.role_overrides[cmd.role_override.role] = cmd.role_override.model_profile;
        saveRunJournal(repoRoot, journal);
        await this.safeSync(journal);
      }

      if (cmd.action === 'correct' && cmd.correction) {
        journal.requirement_version += 1;
        requirement.requirement_version = journal.requirement_version;
        if (cmd.correction.objective) requirement.objective = cmd.correction.objective;
        if (cmd.correction.acceptance?.length) {
          requirement.acceptance = cmd.correction.acceptance.map((text, index) => ({ index, text }));
        }
        if (cmd.correction.allowed_write_paths?.length) {
          requirement.allowed_write_paths = cmd.correction.allowed_write_paths;
          journal.allowed_write_paths = cmd.correction.allowed_write_paths;
        }
        if (cmd.correction.prohibited_changes?.length) {
          requirement.prohibited_changes = [...new Set([...requirement.prohibited_changes, ...cmd.correction.prohibited_changes])];
          journal.prohibited_changes = requirement.prohibited_changes;
        }
        saveRunJournal(repoRoot, journal);
        await this.safeSync(journal);
        if (cmd.correction.replan) return 'replan';
      }
    }
    return 'continue';
  }

  private async runModelStep<T>(params: {
    repoRoot: string;
    journal: OrchestrationRunJournal;
    phase: WorkflowStepPhase;
    attempt: number;
    subtaskId?: string;
    roleId: string;
    cwd: string;
    prompt: string;
    schema: Parameters<typeof extractAndParseStructuredJson<T>>[1];
    schemaHint: string;
    startedMs: number;
    candidateSha?: string | null;
    allowedWritePaths?: string[];
  }): Promise<{ ok: true; data: T; step: RunStepRecord } | { ok: false; step: RunStepRecord; reason: string; errorCode: string }> {
    const budgetErr = this.checkBudget(params.journal, params.startedMs, true);
    if (budgetErr) {
      throw new AdapterError('quota_exhausted', budgetErr, false);
    }

    const { roleCfg, modelCfg, adapter } = this.resolveRole(params.roleId, params.journal);
    const stepId = randomUUID();
    const stepStarted = new Date().toISOString();
    const stepStartMs = Date.now();

    const step: RunStepRecord = {
      id: stepId,
      phase: params.phase,
      attempt: params.attempt,
      subtask_id: params.subtaskId ?? '',
      role: params.roleId,
      provider_id: modelCfg.provider,
      runtime_kind: adapter.kind,
      requested_model: modelCfg.model_id,
      actual_model: null,
      model_verified: false,
      input_version: params.journal.requirement_version,
      status: 'running',
      artifact_summary: {},
      candidate_sha: params.candidateSha ?? null,
      duration_ms: null,
      usage: null,
      failure_code: null,
      failure_message: null,
      started_at: stepStarted,
      completed_at: null,
    };
    params.journal.steps.push(step);
    appendRunEvent(params.journal, 'step.started', 'local_executor', {
      step_id: step.id,
      phase: step.phase,
      attempt: step.attempt,
      subtask_id: step.subtask_id,
      role: step.role,
      requested_model: step.requested_model,
    });
    saveRunJournal(params.repoRoot, params.journal);
    await this.safeSync(params.journal, step);

    let session: AdapterSessionHandle | null = null;
    try {
      session = await adapter.createSession({
        role: params.roleId,
        cwd: params.cwd,
        access_mode: roleCfg.access_mode,
        requested_model: modelCfg.model_id,
        reasoning_effort: modelCfg.reasoning_effort,
        allowed_write_paths: params.allowedWritePaths ?? params.journal.allowed_write_paths,
        deny_write_paths: this.config.workspace.deny_write_paths,
        project_id: params.journal.project_id,
        run_id: params.journal.run_id,
      });
      this.activeAdapter = { adapter, session };
      params.journal.provider_sessions[`${params.phase}:${params.attempt}:${params.subtaskId ?? ''}`] = session.session_id;

      const maxRepairs = this.config.budgets.max_format_repairs_per_step;
      let currentPrompt = params.prompt;
      let lastError = '';
      let lastResult: Awaited<ReturnType<AgentAdapter['runTask']>> | null = null;

      for (let formatAttempt = 0; formatAttempt <= maxRepairs; formatAttempt++) {
        const bErr = this.checkBudget(params.journal, params.startedMs, true);
        if (bErr) throw new AdapterError('quota_exhausted', bErr, false);
        params.journal.budget_usage.model_tasks += 1;
        saveRunJournal(params.repoRoot, params.journal);

        lastResult = await adapter.runTask(session, {
          prompt: currentPrompt,
          timeout_ms: this.config.budgets.step_timeout_seconds * 1000,
          output_schema_hint: params.schemaHint,
        });

        step.actual_model = lastResult.actual_model;
        step.model_verified = lastResult.model_verified;
        step.usage = lastResult.usage ? { ...lastResult.usage } : null;

        if (lastResult.status === 'interrupted') {
          step.status = 'interrupted';
          step.duration_ms = Date.now() - stepStartMs;
          step.completed_at = new Date().toISOString();
          saveRunJournal(params.repoRoot, params.journal);
          await this.safeSync(params.journal, step);
          return { ok: false, step, reason: 'Step interrupted', errorCode: 'interrupted' };
        }

        const parsed = extractAndParseStructuredJson(lastResult.final_text, params.schema);
        if (parsed.ok) {
          step.status = 'completed';
          step.artifact_summary = parsed.data as Record<string, unknown>;
          step.duration_ms = Date.now() - stepStartMs;
          step.completed_at = new Date().toISOString();
          appendRunEvent(params.journal, 'step.completed', 'local_executor', {
            step_id: step.id,
            phase: step.phase,
            attempt: step.attempt,
            actual_model: step.actual_model,
            model_verified: step.model_verified,
            duration_ms: step.duration_ms,
          });
          saveRunJournal(params.repoRoot, params.journal);
          await this.safeSync(params.journal, step);
          return { ok: true, data: parsed.data, step };
        }

        lastError = parsed.error;
        if (formatAttempt < maxRepairs) {
          currentPrompt = `Your previous output did not conform to the required JSON schema (${lastError}). Return ONLY a valid JSON object matching:\n${params.schemaHint}`;
        }
      }

      step.status = 'failed';
      step.failure_code = 'invalid_output';
      step.failure_message = `Structured JSON validation failed after format repair: ${lastError}`;
      step.duration_ms = Date.now() - stepStartMs;
      step.completed_at = new Date().toISOString();
      appendRunEvent(params.journal, 'step.failed', 'local_executor', {
        step_id: step.id,
        phase: step.phase,
        failure_code: step.failure_code,
        failure_message: step.failure_message,
      });
      saveRunJournal(params.repoRoot, params.journal);
      await this.safeSync(params.journal, step);
      return { ok: false, step, reason: step.failure_message, errorCode: 'invalid_output' };
    } catch (err) {
      const classified = err instanceof AdapterError ? err : new AdapterError('unknown', err instanceof Error ? err.message : String(err));
      step.status = classified.code === 'interrupted' ? 'interrupted' : 'failed';
      step.failure_code = classified.code;
      step.failure_message = classified.message;
      step.duration_ms = Date.now() - stepStartMs;
      step.completed_at = new Date().toISOString();
      appendRunEvent(params.journal, 'step.failed', 'local_executor', {
        step_id: step.id,
        phase: step.phase,
        failure_code: classified.code,
        failure_message: classified.message,
      });
      saveRunJournal(params.repoRoot, params.journal);
      await this.safeSync(params.journal, step);
      return { ok: false, step, reason: classified.message, errorCode: classified.code };
    } finally {
      this.activeAdapter = null;
      if (session) await adapter.closeSession(session).catch(() => {});
    }
  }

  private buildDeliveryReport(
    journal: OrchestrationRunJournal,
    changedFiles: string[],
    testReport: TestReportArtifact | null,
    audit: AuditArtifact | null,
    impls: ImplementationArtifact[],
  ): DeliveryReportArtifact {
    const remainingRisks: string[] = [];
    if (audit?.issues.length) {
      for (const issue of audit.issues) {
        remainingRisks.push(`[${issue.severity}] ${issue.file}: ${issue.summary}`);
      }
    }
    for (const impl of impls) {
      for (const u of impl.unresolved_items) remainingRisks.push(u);
    }
    const feedbackOutcomes = impls.flatMap(impl => impl.used_feedback.map(u => ({
      finding_id: u.finding_id,
      outcome: u.outcome,
      reason: u.reason,
      source: 'model_inference' as const,
    })));
    return deliveryReportArtifactSchema.parse({
      run_id: journal.run_id,
      project_id: journal.project_id,
      change_id: journal.change_id,
      template: journal.template,
      status: journal.state,
      candidate_branch: journal.candidate_branch,
      candidate_sha: journal.candidate_sha,
      changed_files: changedFiles,
      tests_passed: Boolean(testReport?.overall_passed),
      audit_verdict: audit ? audit.verdict : 'not_run',
      repair_rounds: journal.budget_usage.repairs,
      remaining_risks: remainingRisks,
      feedback_outcomes: feedbackOutcomes,
      steps_summary: journal.steps.map(s => ({
        step_id: s.id,
        phase: s.phase,
        attempt: s.attempt,
        role: s.role,
        provider_id: s.provider_id,
        requested_model: s.requested_model,
        actual_model: s.actual_model,
        status: s.status,
        duration_ms: s.duration_ms ?? 0,
      })),
      generated_at: new Date().toISOString(),
    });
  }

  async run(params: RunStartParams): Promise<{ journal: OrchestrationRunJournal; delivery: DeliveryReportArtifact }> {
    if (process.env.PREFLIGHT_ORCHESTRATION_SUBAGENT === '1') {
      throw new AdapterError('policy_blocked', 'Recursive orchestration is forbidden inside a subagent process', false);
    }
    if (!this.config.enabled && !params.allowDisabledConfig) {
      throw new AdapterError('policy_blocked', 'Orchestration is disabled in configuration; enable it explicitly in .preflight/orchestration.json', false);
    }

    const templateName = params.template ?? this.config.default_template;
    const template = (this.config.templates ?? DEFAULT_TEMPLATES)[templateName] ?? DEFAULT_TEMPLATES[templateName];
    const runId = params.runId ?? randomUUID();

    // Prevent concurrent runs for the same change via kernel flock
    const unlockChange = lockRunJournal(params.repoRoot, `change-${params.requirement.change_id}`);
    const unlockRun = lockRunJournal(params.repoRoot, `run-${runId}`);
    const startedMs = Date.now();
    let lease: ServerLeaseHandle | undefined;
    let journal: OrchestrationRunJournal | null = null;

    try {
      const baseline = await inspectRepoBaseline(params.repoRoot);
      if (baseline.dirty && !params.allowDirtyBase) {
        throw new AdapterError(
          'policy_blocked',
          `Repository has uncommitted edits (${baseline.dirty_files.slice(0, 5).join(', ')}); uncommitted files are not included in isolated worktrees. Commit/stash or pass allowDirtyBase explicitly.`,
          false,
        );
      }

      const requirement: RequirementSnapshot = {
        ...params.requirement,
        allowed_write_paths: params.requirement.allowed_write_paths.length
          ? params.requirement.allowed_write_paths
          : this.config.workspace.allowed_write_paths,
      };

      const nowIso = new Date().toISOString();
      journal = {
        version: 1,
        run_id: runId,
        server_url: params.identity?.serverUrl,
        instance_id: params.identity?.instanceId,
        user_id: params.identity?.userId,
        membership_id: params.identity?.membershipId,
        credential_id: params.identity?.credentialId,
        repo_binding_version: params.identity?.repoBindingVersion,
        project_id: requirement.project_id,
        goal_id: requirement.goal_id,
        change_id: requirement.change_id,
        repo: params.identity?.repo ?? 'local/repo',
        member: params.identity?.member ?? 'local',
        template: templateName,
        state: 'queued',
        run_epoch: 1,
        control_version: 1,
        requirement_version: requirement.requirement_version,
        base_sha: baseline.head_sha,
        candidate_branch: null,
        candidate_sha: baseline.head_sha,
        worktree_path: null,
        executor_session_id: null,
        lease_id: null,
        lease_epoch: null,
        owner_pid: process.pid,
        waiting_reason: null,
        failure_reason: null,
        budget: { ...this.config.budgets },
        budget_usage: { model_tasks: 0, plan_revisions: 0, repairs: 0, elapsed_ms: 0 },
        role_overrides: { ...(params.roleOverrides ?? {}) },
        allowed_write_paths: requirement.allowed_write_paths,
        prohibited_changes: requirement.prohibited_changes,
        provider_sessions: {},
        last_event_seq: 0,
        steps: [],
        events: [],
        pending_controls: [],
        delivery_report: null,
        started_at: nowIso,
        updated_at: nowIso,
        completed_at: null,
      };
      appendRunEvent(journal, 'run.queued', 'local_executor', { template: templateName, base_sha: baseline.head_sha });
      saveRunJournal(params.repoRoot, journal);

      // Register run slot FIRST, then acquire primary lease via server reporter
      if (this.reporter) {
        await this.reporter.registerRun(journal, sanitizeConfigForWeb(this.config));
        const opened = await this.reporter.openSessionAndClaim({
          projectId: requirement.project_id,
          changeId: requirement.change_id,
        });
        lease = opened.lease;
        journal.executor_session_id = lease.session_id;
        journal.lease_id = lease.lease_id;
        journal.lease_epoch = lease.lease_epoch;
        // Merge server-retrieved feedback/knowledge if reporter returned fresher snapshot
        if (opened.requirement.relevant_feedback.length && !requirement.relevant_feedback.length) {
          requirement.relevant_feedback = opened.requirement.relevant_feedback;
        }
        saveRunJournal(params.repoRoot, journal);
        await this.safeSync(journal);
      }

      const activeWorktree: ManagedWorktree = await createRunWorktree({
        repoRoot: baseline.repo_root,
        worktreesDir: this.config.workspace.worktrees_dir,
        branchPrefix: this.config.workspace.branch_prefix,
        runId,
        baseSha: baseline.head_sha,
      });
      journal.worktree_path = activeWorktree.worktree_path;
      journal.candidate_branch = activeWorktree.branch_name;
      journal.candidate_sha = activeWorktree.base_sha;
      saveRunJournal(params.repoRoot, journal);

      const testCmdIds = params.testCommandIds?.length ? params.testCommandIds : this.config.default_test_command_ids;
      const selectedTestCmds = testCmdIds
        .map(id => this.config.test_commands.find(c => c.id === id))
        .filter((c): c is NonNullable<typeof c> => Boolean(c));

      const pauseForUser = async (reason: string, state: 'waiting_input' | 'failed' = 'waiting_input') => {
        journal!.state = state;
        if (state === 'waiting_input') journal!.waiting_reason = reason;
        else {
          journal!.failure_reason = reason;
          journal!.completed_at = new Date().toISOString();
        }
        appendRunEvent(journal!, `run.${state}`, 'local_executor', { reason });
        const delivery = this.buildDeliveryReport(journal!, lastChangedFiles, lastTestReport, lastAudit, implArtifacts);
        journal!.delivery_report = delivery;
        if (lease && this.reporter) {
          await this.reporter.releaseLease({ changeId: journal!.change_id, lease }).catch(() => {});
          journal!.lease_id = null;
          journal!.lease_epoch = null;
        }
        saveRunJournal(params.repoRoot, journal!);
        await this.safeSync(journal!);
        return { journal: journal!, delivery };
      };

      let plan: PlanArtifact | null = params.initialPlan ?? null;
      let planAttempt = 0;
      let implAttempt = 0;
      let testAttempt = 0;
      let auditAttempt = 0;
      let repairRound = 0;
      let lastTestReport: TestReportArtifact | null = null;
      let lastAudit: AuditArtifact | null = null;
      let lastChangedFiles: string[] = [];
      let currentWorktree = activeWorktree;
      const implArtifacts: ImplementationArtifact[] = [];
      let previousAuditIssueSignature = '';

      const implementerRole = params.implementerRole ?? template.default_implementer_role;
      let needsPlanning = template.steps.includes('planning') && !plan;
      let needsPlanReview = template.steps.includes('plan_review');
      let needsImplementation = template.steps.includes('implementing') || template.steps.includes('parallel_implementing');

      mainLoop: while (true) {
        const ctrl = await this.applyControlIfNeeded(params.repoRoot, journal, requirement, lease);
        if (ctrl === 'paused' || ctrl === 'cancelled') {
          const delivery = this.buildDeliveryReport(journal, lastChangedFiles, lastTestReport, lastAudit, implArtifacts);
          journal.delivery_report = delivery;
          saveRunJournal(params.repoRoot, journal);
          return { journal, delivery };
        }
        if (ctrl === 'replan') {
          plan = null;
          lastTestReport = null;
          lastAudit = null;
          needsPlanning = template.steps.includes('planning');
          needsPlanReview = template.steps.includes('plan_review');
          needsImplementation = template.steps.includes('implementing') || template.steps.includes('parallel_implementing');
        }

        // ---- STAGE 1: PLANNING + PLAN REVIEW ----
        if (needsPlanning || needsPlanReview) {
          let planFeedback = '';
          while (true) {
            if (!plan || planFeedback) {
              planAttempt++;
              journal.state = 'planning';
              saveRunJournal(params.repoRoot, journal);
              await this.safeSync(journal);

              const planPrompt = [
                'TASK: Produce a PLAN_ARTIFACT in strict JSON.',
                `Requirement snapshot:\n${JSON.stringify(requirement)}`,
                planFeedback ? `Previous plan review requested revisions:\n${planFeedback}` : '',
                'Return ONLY JSON matching: { summary, steps: [{ id, title, description, expected_files, depends_on }], expected_files, risks, verification_plan: [{ criterion_index, method, test_command_id? }], referenced_feedback_ids, open_questions }.',
              ].filter(Boolean).join('\n\n');

              const res = await this.runModelStep({
                repoRoot: params.repoRoot,
                journal,
                phase: 'planning',
                attempt: planAttempt,
                roleId: 'planner',
                cwd: currentWorktree.worktree_path,
                prompt: planPrompt,
                schema: planArtifactSchema,
                schemaHint: '{ summary, steps, expected_files, risks, verification_plan, referenced_feedback_ids, open_questions }',
                startedMs,
              });
              if (!res.ok) return pauseForUser(`Planning failed (${res.errorCode}): ${res.reason}`);
              plan = res.data;
              await params.afterStepHook?.('planning', journal, currentWorktree.worktree_path);
            }

            if (!needsPlanReview) break;

            journal.state = 'plan_review';
            saveRunJournal(params.repoRoot, journal);
            await this.safeSync(journal);

            const reviewPrompt = [
              'TASK: Produce a PLAN_REVIEW_ARTIFACT in strict JSON. You are READ-ONLY.',
              `Requirement snapshot:\n${JSON.stringify(requirement)}`,
              `Proposed plan:\n${JSON.stringify(plan)}`,
              'Return ONLY JSON matching: { verdict: "approve"|"revise"|"needs_input", summary, issues: [{ id, severity, summary, rationale, affected_criteria, suggested_fix }], questions_for_user }.',
            ].join('\n\n');

            const revRes = await this.runModelStep({
              repoRoot: params.repoRoot,
              journal,
              phase: 'plan_review',
              attempt: planAttempt,
              roleId: 'plan_reviewer',
              cwd: currentWorktree.worktree_path,
              prompt: reviewPrompt,
              schema: planReviewArtifactSchema,
              schemaHint: '{ verdict, summary, issues, questions_for_user }',
              startedMs,
            });
            if (!revRes.ok) return pauseForUser(`Plan review failed (${revRes.errorCode}): ${revRes.reason}`);
            await params.afterStepHook?.('plan_review', journal, currentWorktree.worktree_path);

            if (revRes.data.verdict === 'approve') break;
            if (revRes.data.verdict === 'needs_input') {
              return pauseForUser(`Plan review needs user input: ${revRes.data.questions_for_user.join('; ') || revRes.data.summary}`);
            }
            if (journal.budget_usage.plan_revisions >= this.config.budgets.max_plan_revisions) {
              return pauseForUser(`Plan revision budget (${this.config.budgets.max_plan_revisions}) exhausted: ${revRes.data.summary}`);
            }
            journal.budget_usage.plan_revisions += 1;
            planFeedback = JSON.stringify(revRes.data.issues);
          }
          needsPlanning = false;
          needsPlanReview = false;
          continue mainLoop;
        }

        // ---- STAGE 2: IMPLEMENTATION (SERIAL OR PARALLEL) ----
        if (needsImplementation) {
          if (lease && this.reporter) {
            await this.reporter.reportChangeStage({
              changeId: journal.change_id,
              lease,
              status: 'implementing',
              summary: `Implementing via ${templateName} (attempt ${implAttempt + 1})`,
              branch: currentWorktree.branch_name,
            });
          }

          if (template.steps.includes('parallel_implementing') && implAttempt === 0) {
            journal.state = 'implementing';
            saveRunJournal(params.repoRoot, journal);
            await this.safeSync(journal);

            const splitPrompt = [
              'TASK: Produce a PARALLEL_SPLIT_ARTIFACT splitting the approved plan into 2-4 disjoint subtasks with non-overlapping allowed_write_paths.',
              `Requirement:\n${JSON.stringify(requirement)}`,
              `Plan:\n${JSON.stringify(plan)}`,
              'Return ONLY JSON matching: { summary, subtasks: [{ subtask_id, role, title, objective, allowed_write_paths, interface_contracts, depends_on, criteria_indices }], integration_notes }.',
            ].join('\n\n');

            const splitRes = await this.runModelStep({
              repoRoot: params.repoRoot,
              journal,
              phase: 'planning',
              attempt: planAttempt + 1,
              subtaskId: 'parallel-split',
              roleId: 'planner',
              cwd: currentWorktree.worktree_path,
              prompt: splitPrompt,
              schema: parallelSplitArtifactSchema,
              schemaHint: '{ summary, subtasks, integration_notes }',
              startedMs,
            });
            if (!splitRes.ok) return pauseForUser(`Parallel split planning failed: ${splitRes.reason}`);
            const split: ParallelSplitArtifact = splitRes.data;

            const overlaps = detectParallelScopeOverlaps(split);
            if (overlaps.length > 0) {
              return pauseForUser(`Parallel subtasks have overlapping write scopes (${overlaps.map(o => `${o.subtask_a}:${o.path_a} vs ${o.subtask_b}:${o.path_b}`).join('; ')}); resolve scopes before running in parallel.`);
            }

            const waves = scheduleSubtaskWaves(split, 2);
            const subtaskBranches: { subtaskId: string; branchName: string }[] = [];
            implAttempt++;

            for (const wave of waves) {
              const waveResults = await Promise.all(wave.map(async subtask => {
                const subWt = await createRunWorktree({
                  repoRoot: baseline.repo_root,
                  worktreesDir: this.config.workspace.worktrees_dir,
                  branchPrefix: this.config.workspace.branch_prefix,
                  runId,
                  subtaskId: subtask.subtask_id,
                  baseSha: baseline.head_sha,
                });
                const subPrompt = [
                  'TASK: Implement assigned parallel subtask and return IMPLEMENTATION_ARTIFACT in strict JSON.',
                  `Requirement:\n${JSON.stringify(requirement)}`,
                  `Subtask:\n${JSON.stringify(subtask)}`,
                  'Return ONLY JSON matching: { summary, changed_files_claimed, unresolved_items, used_feedback, recommended_test_ids, addressed_issue_ids }.',
                ].join('\n\n');

                const subRes = await this.runModelStep({
                  repoRoot: params.repoRoot,
                  journal: journal!,
                  phase: 'implementing',
                  attempt: implAttempt,
                  subtaskId: subtask.subtask_id,
                  roleId: this.config.roles[subtask.role] ? subtask.role : implementerRole,
                  cwd: subWt.worktree_path,
                  prompt: subPrompt,
                  schema: implementationArtifactSchema,
                  schemaHint: '{ summary, changed_files_claimed, unresolved_items, used_feedback, recommended_test_ids, addressed_issue_ids }',
                  startedMs,
                  allowedWritePaths: subtask.allowed_write_paths,
                });
                if (!subRes.ok) return { ok: false as const, reason: `Subtask ${subtask.subtask_id} failed: ${subRes.reason}` };
                implArtifacts.push(subRes.data);

                const commitRes = await createCheckpointCommit({
                  worktreePath: subWt.worktree_path,
                  baseSha: baseline.head_sha,
                  allowedWritePaths: subtask.allowed_write_paths,
                  denyWritePaths: this.config.workspace.deny_write_paths,
                  message: `feat(orch): ${subtask.subtask_id} - ${subtask.title}`,
                });
                return { ok: true as const, subtaskId: subtask.subtask_id, branchName: subWt.branch_name, sha: commitRes.sha };
              }));

              const failedSub = waveResults.find(r => !r.ok);
              if (failedSub && !failedSub.ok) {
                return pauseForUser(failedSub.reason);
              }
              for (const r of waveResults) {
                if (r.ok) subtaskBranches.push({ subtaskId: r.subtaskId, branchName: r.branchName });
              }
            }

            const integrated = await integrateParallelBranches({
              repoRoot: baseline.repo_root,
              worktreesDir: this.config.workspace.worktrees_dir,
              branchPrefix: this.config.workspace.branch_prefix,
              runId,
              baseSha: baseline.head_sha,
              subtaskBranches,
            });
            if (!integrated.ok) {
              return pauseForUser(integrated.reason);
            }
            currentWorktree = integrated.worktree;
            journal.worktree_path = integrated.worktree.worktree_path;
            journal.candidate_branch = integrated.worktree.branch_name;
            journal.candidate_sha = integrated.integrated_sha;
            saveRunJournal(params.repoRoot, journal);
          } else {
            implAttempt++;
            const isRepair = implAttempt > 1;
            journal.state = 'implementing';
            saveRunJournal(params.repoRoot, journal);
            await this.safeSync(journal);

            const implPrompt = [
              isRepair
                ? 'TASK: Repair the verified issues below in this worktree and return IMPLEMENTATION_ARTIFACT in strict JSON.'
                : 'TASK: Implement the approved plan in this worktree and return IMPLEMENTATION_ARTIFACT in strict JSON.',
              `Requirement:\n${JSON.stringify(requirement)}`,
              plan ? `Approved Plan:\n${JSON.stringify(plan)}` : '',
              lastTestReport && !lastTestReport.overall_passed ? `Failing Test Report:\n${JSON.stringify(lastTestReport)}` : '',
              lastAudit && lastAudit.verdict === 'changes_requested' ? `Code Audit Issues to Fix:\n${JSON.stringify(lastAudit.issues)}` : '',
              'Return ONLY JSON matching: { summary, changed_files_claimed, unresolved_items, used_feedback, recommended_test_ids, addressed_issue_ids }.',
            ].filter(Boolean).join('\n\n');

            const implRes = await this.runModelStep({
              repoRoot: params.repoRoot,
              journal,
              phase: isRepair ? 'repairing' : 'implementing',
              attempt: isRepair ? repairRound : implAttempt,
              roleId: implementerRole,
              cwd: currentWorktree.worktree_path,
              prompt: implPrompt,
              schema: implementationArtifactSchema,
              schemaHint: '{ summary, changed_files_claimed, unresolved_items, used_feedback, recommended_test_ids, addressed_issue_ids }',
              startedMs,
              candidateSha: journal.candidate_sha,
            });
            if (!implRes.ok) return pauseForUser(`Implementation failed (${implRes.errorCode}): ${implRes.reason}`);
            implArtifacts.push(implRes.data);

            // Inspect real Git diff & validate allowed scopes
            const inspection = await inspectWorktreeChanges({
              worktreePath: currentWorktree.worktree_path,
              baseSha: baseline.head_sha,
              allowedWritePaths: journal.allowed_write_paths,
              denyWritePaths: this.config.workspace.deny_write_paths,
            });
            if (inspection.violations.length > 0) {
              return pauseForUser(`Implementation touched disallowed paths: ${inspection.violations.map(v => `${v.file} (${v.reason})`).join('; ')}`);
            }
            lastChangedFiles = inspection.changed_files;

            if (this.config.workspace.allow_checkpoint_commits && inspection.dirty) {
              const cp = await createCheckpointCommit({
                worktreePath: currentWorktree.worktree_path,
                baseSha: baseline.head_sha,
                allowedWritePaths: journal.allowed_write_paths,
                denyWritePaths: this.config.workspace.deny_write_paths,
                message: isRepair ? `fix(orch): repair round ${repairRound}` : `feat(orch): implement ${requirement.title.slice(0, 72)}`,
              });
              journal.candidate_sha = cp.sha;
            } else {
              journal.candidate_sha = inspection.head_sha;
            }
            saveRunJournal(params.repoRoot, journal);
            await params.afterStepHook?.(isRepair ? 'repairing' : 'implementing', journal, currentWorktree.worktree_path);
          }

          needsImplementation = false;
          // Any code change invalidates prior test and audit results
          lastTestReport = null;
          lastAudit = null;
          continue mainLoop;
        }

        // ---- STAGE 3: DETERMINISTIC LOCAL TESTS ----
        if (template.steps.includes('testing') && !lastTestReport) {
          testAttempt++;
          journal.state = 'testing';
          saveRunJournal(params.repoRoot, journal);
          await this.safeSync(journal);

          if (lease && this.reporter) {
            await this.reporter.reportChangeStage({
              changeId: journal.change_id,
              lease,
              status: 'verifying',
              summary: `Running local deterministic tests (attempt ${testAttempt})`,
              branch: currentWorktree.branch_name,
            });
          }

          const testStepStart = Date.now();
          const testStep: RunStepRecord = {
            id: randomUUID(),
            phase: 'testing',
            attempt: testAttempt,
            subtask_id: '',
            role: 'local_test_runner',
            provider_id: 'local',
            runtime_kind: 'deterministic_process',
            requested_model: 'local-test-runner',
            actual_model: 'local-test-runner',
            model_verified: true,
            input_version: requirement.requirement_version,
            status: 'running',
            artifact_summary: {},
            candidate_sha: journal.candidate_sha,
            duration_ms: null,
            usage: null,
            failure_code: null,
            failure_message: null,
            started_at: new Date().toISOString(),
            completed_at: null,
          };
          journal.steps.push(testStep);

          const testReport = await runApprovedTestCommands({
            worktreePath: currentWorktree.worktree_path,
            commands: selectedTestCmds,
            criteriaIndices: requirement.acceptance.map(a => a.index),
          });
          lastTestReport = testReport;
          journal.candidate_sha = testReport.candidate_sha;

          testStep.status = testReport.overall_passed ? 'completed' : 'failed';
          testStep.candidate_sha = testReport.candidate_sha;
          testStep.duration_ms = Date.now() - testStepStart;
          testStep.completed_at = new Date().toISOString();
          testStep.artifact_summary = testReport;
          if (!testReport.overall_passed) {
            const failedCmd = testReport.commands.find(c => !c.passed);
            testStep.failure_code = failedCmd?.failure_category ?? 'nonzero_exit';
            testStep.failure_message = `Test command "${failedCmd?.command_id}" failed (exit=${failedCmd?.exit_code}, timed_out=${failedCmd?.timed_out})`;
          }
          appendRunEvent(journal, testReport.overall_passed ? 'tests.passed' : 'tests.failed', 'test_fact', {
            candidate_sha: testReport.candidate_sha,
            overall_passed: testReport.overall_passed,
            commands: testReport.commands.map(c => ({ id: c.command_id, passed: c.passed, exit_code: c.exit_code })),
          });
          saveRunJournal(params.repoRoot, journal);
          await this.safeSync(journal, testStep);
          await params.afterStepHook?.('testing', journal, currentWorktree.worktree_path);

          if (!testReport.overall_passed) {
            if (templateName === 'audit_only') {
              return pauseForUser(`Local tests failed in audit_only mode: ${testStep.failure_message}`);
            }
            if (repairRound >= this.config.budgets.max_repairs) {
              return pauseForUser(`Repair budget (${this.config.budgets.max_repairs}) exhausted after test failure: ${testStep.failure_message}`);
            }
            repairRound++;
            journal.budget_usage.repairs = repairRound;
            needsImplementation = true;
            continue mainLoop;
          }
        }

        // ---- STAGE 4: INDEPENDENT READ-ONLY CODE AUDIT ----
        if (template.steps.includes('code_review') && !lastAudit) {
          auditAttempt++;
          journal.state = 'code_review';
          saveRunJournal(params.repoRoot, journal);
          await this.safeSync(journal);

          const diffInfo = await inspectWorktreeChanges({
            worktreePath: currentWorktree.worktree_path,
            baseSha: baseline.head_sha,
            allowedWritePaths: journal.allowed_write_paths,
            denyWritePaths: this.config.workspace.deny_write_paths,
          });
          lastChangedFiles = diffInfo.changed_files;

          // Verify candidate SHA didn't drift between test and audit!
          if (lastTestReport && (diffInfo.dirty || diffInfo.head_sha !== lastTestReport.candidate_sha)) {
            lastTestReport = null;
            continue mainLoop;
          }

          const auditPrompt = [
            'TASK: Perform an independent READ-ONLY CODE AUDIT and return AUDIT_ARTIFACT in strict JSON.',
            `CANDIDATE_SHA: ${diffInfo.head_sha}`,
            `Requirement:\n${JSON.stringify(requirement)}`,
            plan ? `Approved Plan:\n${JSON.stringify(plan)}` : '',
            lastTestReport ? `Verified Local Test Report:\n${JSON.stringify(lastTestReport)}` : '',
            `Changed Files:\n${JSON.stringify(diffInfo.changed_files)}`,
            `Git Diff:\n${diffInfo.diff_text}`,
            'Return ONLY JSON matching: { verdict: "pass"|"changes_requested"|"needs_input", reviewed_sha, summary, issues: [{ id, severity, file, line?, summary, rationale, reproduction?, affected_criteria, verification_method, evidence }], resolved_previous_issue_ids, questions_for_user }.',
          ].filter(Boolean).join('\n\n');

          const auditRes = await this.runModelStep({
            repoRoot: params.repoRoot,
            journal,
            phase: 'code_review',
            attempt: auditAttempt,
            roleId: 'auditor',
            cwd: currentWorktree.worktree_path,
            prompt: auditPrompt,
            schema: auditArtifactSchema,
            schemaHint: '{ verdict, reviewed_sha, summary, issues, resolved_previous_issue_ids, questions_for_user }',
            startedMs,
            candidateSha: diffInfo.head_sha,
          });
          if (!auditRes.ok) return pauseForUser(`Code audit failed (${auditRes.errorCode}): ${auditRes.reason}`);
          lastAudit = auditRes.data;
          await params.afterStepHook?.('code_review', journal, currentWorktree.worktree_path);

          if (lastAudit.reviewed_sha !== diffInfo.head_sha && !diffInfo.head_sha.startsWith(lastAudit.reviewed_sha)) {
            return pauseForUser(`Audit reviewed_sha (${lastAudit.reviewed_sha}) does not match candidate HEAD (${diffInfo.head_sha})`);
          }

          if (lastAudit.verdict === 'needs_input') {
            return pauseForUser(`Code audit needs user decision: ${lastAudit.questions_for_user.join('; ') || lastAudit.summary}`);
          }

          if (lastAudit.verdict === 'changes_requested') {
            if (templateName === 'audit_only') {
              return pauseForUser(`Audit requested changes: ${lastAudit.summary}`);
            }
            const issueSig = `${diffInfo.head_sha}::${lastAudit.issues.map(i => `${i.id}:${i.file}:${i.summary}`).sort().join('|')}`;
            if (previousAuditIssueSignature && previousAuditIssueSignature.split('::')[1] === issueSig.split('::')[1]) {
              return pauseForUser(`Repeated audit issues detected without resolution (${lastAudit.issues.map(i => i.id).join(', ')}); stopping early to avoid infinite loop.`);
            }
            previousAuditIssueSignature = issueSig;

            if (repairRound >= this.config.budgets.max_repairs) {
              return pauseForUser(`Repair budget (${this.config.budgets.max_repairs}) exhausted after audit findings: ${lastAudit.summary}`);
            }
            repairRound++;
            journal.budget_usage.repairs = repairRound;
            needsImplementation = true;
            continue mainLoop;
          }
        }

        // ---- STAGE 5: FINAL VERIFICATION & ATOMIC COMPLETION (T05) ----
        const finalCtrl = await this.applyControlIfNeeded(params.repoRoot, journal, requirement, lease);
        if (finalCtrl === 'paused' || finalCtrl === 'cancelled') {
          const delivery = this.buildDeliveryReport(journal, lastChangedFiles, lastTestReport, lastAudit, implArtifacts);
          journal.delivery_report = delivery;
          saveRunJournal(params.repoRoot, journal);
          return { journal, delivery };
        }
        if (finalCtrl === 'replan') {
          plan = null;
          lastTestReport = null;
          lastAudit = null;
          needsPlanning = template.steps.includes('planning');
          needsPlanReview = template.steps.includes('plan_review');
          needsImplementation = template.steps.includes('implementing') || template.steps.includes('parallel_implementing');
          continue mainLoop;
        }

        // Verify SHA consistency right before finalizing (catches post-test/post-audit file edits!)
        const finalHead = (await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: currentWorktree.worktree_path, timeout: 5000 })).stdout.trim();
        const finalStatus = (await execFileAsync('git', ['status', '--porcelain'], { cwd: currentWorktree.worktree_path, timeout: 5000 })).stdout.trim();
        if (finalStatus) {
          // Worktree was modified after tests/audit -> invalidate evidence and re-verify!
          if (this.config.workspace.allow_checkpoint_commits) {
            const cp = await createCheckpointCommit({
              worktreePath: currentWorktree.worktree_path,
              baseSha: baseline.head_sha,
              allowedWritePaths: journal.allowed_write_paths,
              denyWritePaths: this.config.workspace.deny_write_paths,
              message: 'chore(orch): capture post-audit worktree changes for re-verification',
            });
            journal.candidate_sha = cp.sha;
          }
          lastTestReport = null;
          lastAudit = null;
          appendRunEvent(journal, 'verification.invalidated', 'git_fact', { reason: 'Worktree modified after tests/audit; re-running verification' });
          saveRunJournal(params.repoRoot, journal);
          continue mainLoop;
        }
        if (lastTestReport && lastTestReport.candidate_sha !== finalHead) {
          const staleSha = lastTestReport.candidate_sha;
          lastTestReport = null;
          lastAudit = null;
          appendRunEvent(journal, 'verification.invalidated', 'git_fact', { reason: `HEAD ${finalHead} diverged from tested SHA ${staleSha}` });
          saveRunJournal(params.repoRoot, journal);
          continue mainLoop;
        }
        if (lastAudit && lastAudit.reviewed_sha !== finalHead && !finalHead.startsWith(lastAudit.reviewed_sha)) {
          const staleSha = lastAudit.reviewed_sha;
          lastAudit = null;
          appendRunEvent(journal, 'verification.invalidated', 'git_fact', { reason: `HEAD ${finalHead} diverged from audited SHA ${staleSha}` });
          saveRunJournal(params.repoRoot, journal);
          continue mainLoop;
        }

        // Write back long-term memory & feedback adoption outcomes (D2)
        journal.state = 'finalizing';
        journal.candidate_sha = finalHead;
        journal.finalize_request_id ??= randomUUID();
        saveRunJournal(params.repoRoot, journal);
        await this.safeSync(journal);

        if (lease && this.reporter) {
          for (const impl of implArtifacts) {
            for (const used of impl.used_feedback) {
              await this.reporter.recordFeedbackUse({
                changeId: journal.change_id,
                sessionId: lease.session_id,
                findingId: used.finding_id,
                outcome: used.outcome,
                rationale: used.reason,
              }).catch(() => {});
            }
          }
          if (lastAudit || implArtifacts.length) {
            const summaryFindings = [
              ...(implArtifacts.length ? [{
                kind: 'patch_summary',
                content: implArtifacts[implArtifacts.length - 1]!.summary.slice(0, 500),
                conditions: `candidate_sha=${finalHead.slice(0, 12)}, template=${templateName}`,
              }] : []),
            ];
            await this.reporter.publishMemoryFindings({
              changeId: journal.change_id,
              sessionId: lease.session_id,
              findings: summaryFindings,
            }).catch(() => {});
          }
        }

        journal.state = 'completed';
        journal.completed_at = new Date().toISOString();
        journal.budget_usage.elapsed_ms = Date.now() - startedMs;
        const delivery = this.buildDeliveryReport(journal, lastChangedFiles, lastTestReport, lastAudit, implArtifacts);
        journal.delivery_report = delivery;
        appendRunEvent(journal, 'run.completed', 'local_executor', {
          candidate_sha: finalHead,
          candidate_branch: journal.candidate_branch,
          repair_rounds: repairRound,
        });
        saveRunJournal(params.repoRoot, journal);

        if (lease && this.reporter && lastTestReport) {
          await this.reporter.completeRunAtomically({
            journal,
            lease,
            testReport: lastTestReport,
            delivery,
            summary: `Multi-model run ${journal.run_id} completed on ${journal.candidate_branch} (${finalHead.slice(0, 12)})`,
            requestId: journal.finalize_request_id,
          });
          journal.lease_id = null;
          journal.lease_epoch = null;
          saveRunJournal(params.repoRoot, journal);
        } else {
          await this.safeSync(journal);
        }

        return { journal, delivery };
      }
    } catch (err) {
      if (journal && journal.state !== 'completed' && journal.state !== 'cancelled') {
        journal.state = err instanceof AdapterError && ['quota_exhausted', 'not_authenticated', 'model_unavailable', 'model_mismatch', 'policy_blocked'].includes(err.code)
          ? 'waiting_input'
          : 'failed';
        const reason = err instanceof Error ? err.message : String(err);
        if (journal.state === 'waiting_input') journal.waiting_reason = reason;
        else {
          journal.failure_reason = reason;
          journal.completed_at = new Date().toISOString();
        }
        appendRunEvent(journal, `run.${journal.state}`, 'local_executor', { reason });
        saveRunJournal(params.repoRoot, journal);
        await this.safeSync(journal).catch(() => {});
      }
      throw err;
    } finally {
      if (lease && this.reporter) {
        if (journal?.lease_id) {
          await this.reporter.releaseLease({ changeId: journal.change_id, lease }).catch(() => {});
        }
        await this.reporter.closeSession(lease).catch(() => {});
      }
      if (journal) {
        journal.owner_pid = 0;
        saveRunJournal(params.repoRoot, journal);
      }
      unlockRun();
      unlockChange();
    }
  }

  async dispose(): Promise<void> {
    await Promise.all(Object.values(this.adapters).map(a => a.dispose().catch(() => {})));
  }
}
