import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { AntigravityACPAdapter } from '../adapter/antigravity.js';
import { CodexAppServerAdapter } from '../adapter/codex-orchestration.js';
import { CompanyGPTAPIAdapter } from '../adapter/company-gpt.js';
import {
  assertProviderAllowedForProject,
  DEFAULT_TEMPLATES,
  intersectWriteScopes,
  sanitizeConfigForWeb,
  type OrchestrationConfig,
} from './config.js';
import {
  appendRunEvent,
  isPidAlive,
  loadRunJournal,
  lockRunJournal,
  markControlCommandOutcome,
  readPendingControlCommands,
  saveRunJournal,
  type OrchestrationRunJournal,
  type RunControlCommand,
  type RunStepRecord,
} from './journal.js';
import { detectParallelScopeOverlaps, integrateParallelBranches, scheduleSubtaskWaves } from './parallel.js';
import {
  isFatalFenceError,
  isTransientReporterError,
  type OrchestrationServerReporter,
  type ServerLeaseHandle,
  type SubtaskLeaseHandle,
} from './server-reporter.js';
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
  computeWorktreeFingerprint,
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
  projectId?: string;
  changeId?: string;
  expectedRequirementVersion?: number;
  requirement?: RequirementSnapshot;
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
  heartbeatMs?: number;
  afterStepHook?: (phase: WorkflowStepPhase, journal: OrchestrationRunJournal, worktreePath: string) => Promise<void> | void;
};

export type RunResumeParams = {
  runId: string;
  repoRoot: string;
  implementerRole?: string;
  testCommandIds?: string[];
  allowDisabledConfig?: boolean;
  heartbeatMs?: number;
  requirement?: RequirementSnapshot;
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
  private activeAdapters = new Map<string, { adapter: AgentAdapter; session: AdapterSessionHandle; isWriter: boolean }>();
  private activeTestAbort: AbortController | null = null;
  private fatalFenceError: Error | null = null;
  private transientUnreachable = false;
  private stopUnconfirmed = false;
  private liveControlSignal: RunControlCommand | null = null;
  private busy = false;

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

  private checkBudget(journal: OrchestrationRunJournal, startedMs: number, baseElapsedMs: number, needsModelTask = false): string | null {
    journal.budget_usage.elapsed_ms = baseElapsedMs + (Date.now() - startedMs);
    if (journal.budget_usage.elapsed_ms > this.config.budgets.max_minutes * 60_000) {
      return `Budget exceeded: max_minutes (${this.config.budgets.max_minutes}m) reached`;
    }
    if (needsModelTask && journal.budget_usage.model_tasks >= this.config.budgets.max_model_tasks) {
      return `Budget exceeded: max_model_tasks (${this.config.budgets.max_model_tasks}) reached`;
    }
    return null;
  }

  private async interruptAllActive(): Promise<boolean> {
    if (this.activeTestAbort && !this.activeTestAbort.signal.aborted) {
      this.activeTestAbort.abort();
    }
    let allConfirmed = true;
    const entries = [...this.activeAdapters.values()];
    await Promise.all(entries.map(async entry => {
      try {
        await Promise.race([
          entry.adapter.interrupt(entry.session),
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Interrupt confirmation timed out')), 5000)),
        ]);
      } catch {
        if (entry.isWriter) {
          allConfirmed = false;
          this.stopUnconfirmed = true;
        }
      }
    }));
    return allConfirmed;
  }

  private async safeSync(journal: OrchestrationRunJournal, step?: RunStepRecord): Promise<void> {
    if (!this.reporter) return;
    try {
      await this.reporter.syncRunUpdate(journal, step);
      this.transientUnreachable = false;
    } catch (err) {
      if (isFatalFenceError(err)) {
        this.fatalFenceError = err instanceof Error ? err : new Error(String(err));
        throw err;
      }
      if (isTransientReporterError(err)) {
        this.transientUnreachable = true;
        return; // Keep unsynced events in journal for next flush
      }
      throw err;
    }
  }

  private startBackgroundMonitors(repoRoot: string, journal: OrchestrationRunJournal, getLease: () => ServerLeaseHandle | undefined, heartbeatMs: number) {
    const timers: NodeJS.Timeout[] = [];

    // 1. Live control watcher (F4): detects cancel/pause/correct in `<runId>.controls.json` during active steps/tests
    const ctrlTimer = setInterval(() => {
      try {
        const pending = readPendingControlCommands(repoRoot, journal.run_id);
        const interrupting = pending.find(c => c.action === 'cancel' || c.action === 'pause' || c.action === 'correct');
        if (interrupting && !this.liveControlSignal) {
          this.liveControlSignal = interrupting;
          void this.interruptAllActive();
        }
      } catch {
        // Ignore transient read contention; next tick retries
      }
    }, 50);
    ctrlTimer.unref?.();
    timers.push(ctrlTimer);

    // 2. Continuous server heartbeat & lease renewal loop (F3)
    const disableHb = process.env.PREFLIGHT_ORCH_DISABLE_HEARTBEAT === '1';
    if (this.reporter && !disableHb) {
      let tickBusy = false;
      const hbTimer = setInterval(() => {
        if (tickBusy || this.fatalFenceError) return;
        const lease = getLease();
        if (!lease) return;
        tickBusy = true;
        void (async () => {
          try {
            await this.reporter!.heartbeat({ lease, state: this.busy ? 'running' : 'waiting' });
            this.transientUnreachable = false;
            if (lease.lease_id && lease.lease_epoch) {
              const expMs = lease.lease_expires_at ? Date.parse(lease.lease_expires_at) : 0;
              const rtExpMs = lease.runtime_expires_at ? Date.parse(lease.runtime_expires_at) : 0;
              // Compare server-issued timestamps to stay immune to client/server clock skew
              // (runtime TTL is 120s, lease TTL is 600s; renew whenever < ~300s remain on server clock)
              const serverMarginMs = expMs && rtExpMs ? expMs - rtExpMs : 0;
              if (!expMs || !rtExpMs || serverMarginMs < 180_000 || expMs - Date.now() < 180_000) {
                await this.reporter!.renewLease({ changeId: journal.change_id, lease });
              }
            }
          } catch (err) {
            if (isFatalFenceError(err)) {
              this.fatalFenceError = err instanceof Error ? err : new Error(String(err));
              void this.interruptAllActive();
            } else if (isTransientReporterError(err)) {
              this.transientUnreachable = true;
            }
          } finally {
            tickBusy = false;
          }
        })();
      }, heartbeatMs);
      hbTimer.unref?.();
      timers.push(hbTimer);
    }

    return () => {
      for (const t of timers) clearInterval(t);
    };
  }

  private async flushPendingMemoryWrites(repoRoot: string, journal: OrchestrationRunJournal, lease?: ServerLeaseHandle): Promise<number> {
    if (!this.reporter || !lease) return 0;
    let remaining = 0;
    for (const item of journal.pending_memory_writes) {
      if (item.synced) continue;
      try {
        if (item.kind === 'feedback_use') {
          const p = item.payload as { finding_id: string; outcome: 'adopted' | 'not_applicable' | 'retest' | 'refuted'; rationale: string };
          await this.reporter.recordFeedbackUse({
            changeId: journal.change_id,
            sessionId: lease.session_id,
            lease,
            findingId: p.finding_id,
            outcome: p.outcome,
            rationale: p.rationale,
            requestId: item.id,
          });
        } else if (item.kind === 'finding') {
          const p = item.payload as { kind: string; content: string; conditions?: string };
          await this.reporter.publishMemoryFindings({
            changeId: journal.change_id,
            sessionId: lease.session_id,
            lease,
            findings: [p],
            requestId: item.id,
          });
        }
        item.synced = true;
        item.last_error = undefined;
      } catch (err) {
        item.last_error = err instanceof Error ? err.message : String(err);
        remaining++;
      }
      saveRunJournal(repoRoot, journal);
    }
    return remaining;
  }

  private async applyControlIfNeeded(
    repoRoot: string,
    journal: OrchestrationRunJournal,
    requirement: RequirementSnapshot,
    lease?: ServerLeaseHandle,
  ): Promise<'continue' | 'paused' | 'cancelled' | 'recovery_required' | 'replan'> {
    const pending = readPendingControlCommands(repoRoot, journal.run_id);
    if (!pending.length) return 'continue';

    let shouldReplan = false;
    for (const cmd of pending) {
      if (cmd.expected_control_version !== journal.control_version) {
        markControlCommandOutcome(
          repoRoot,
          journal.run_id,
          cmd.id,
          'rejected',
          `Stale control_version ${cmd.expected_control_version} (current ${journal.control_version})`,
        );
        continue;
      }

      if (cmd.action === 'cancel') {
        const stopOk = await this.interruptAllActive();
        this.liveControlSignal = null;
        journal.control_version += 1;
        markControlCommandOutcome(repoRoot, journal.run_id, cmd.id, 'applied', stopOk ? 'Cancelled cleanly' : 'Stop unconfirmed; entered recovery_required');

        if (!stopOk || this.stopUnconfirmed) {
          journal.state = 'recovery_required';
          journal.waiting_reason = 'Cancel requested, but write process stop could not be confirmed; inspect worktree before resuming.';
          appendRunEvent(journal, 'control.cancel_unconfirmed', 'user_control', { control_id: cmd.id, control_version: journal.control_version });
          saveRunJournal(repoRoot, journal);
          await this.safeSync(journal).catch(() => {});
          return 'recovery_required';
        }

        journal.state = 'cancelled';
        journal.waiting_reason = cmd.reason ?? 'Cancelled by user';
        journal.completed_at = new Date().toISOString();
        appendRunEvent(journal, 'control.cancel', 'user_control', { control_id: cmd.id, control_version: journal.control_version, reason: cmd.reason ?? null });
        if (lease?.lease_id && this.reporter) {
          await this.reporter.releaseLease({ changeId: journal.change_id, lease }).catch(() => {});
          journal.lease_id = null;
          journal.lease_epoch = null;
        }
        saveRunJournal(repoRoot, journal);
        await this.safeSync(journal).catch(() => {});
        return 'cancelled';
      }

      if (cmd.action === 'pause') {
        const stopOk = await this.interruptAllActive();
        this.liveControlSignal = null;
        journal.control_version += 1;
        markControlCommandOutcome(repoRoot, journal.run_id, cmd.id, 'applied', stopOk ? 'Paused cleanly' : 'Stop unconfirmed');

        if (!stopOk || this.stopUnconfirmed) {
          journal.state = 'recovery_required';
          journal.waiting_reason = 'Pause requested, but write process stop could not be confirmed; inspect before resuming.';
          appendRunEvent(journal, 'control.pause_unconfirmed', 'user_control', { control_id: cmd.id });
          saveRunJournal(repoRoot, journal);
          await this.safeSync(journal).catch(() => {});
          return 'recovery_required';
        }

        journal.state = 'paused';
        journal.waiting_reason = cmd.reason ?? 'Paused by user';
        appendRunEvent(journal, 'control.pause', 'user_control', { control_id: cmd.id, control_version: journal.control_version, reason: cmd.reason ?? null });
        if (lease?.lease_id && this.reporter) {
          await this.reporter.releaseLease({ changeId: journal.change_id, lease }).catch(() => {});
          journal.lease_id = null;
          journal.lease_epoch = null;
        }
        saveRunJournal(repoRoot, journal);
        await this.safeSync(journal).catch(() => {});
        return 'paused';
      }

      if (cmd.action === 'switch_role_model' && cmd.role_override) {
        if (!this.config.roles[cmd.role_override.role] || !this.config.models[cmd.role_override.model_profile]) {
          markControlCommandOutcome(repoRoot, journal.run_id, cmd.id, 'rejected', 'Unknown role or model_profile');
          continue;
        }
        journal.control_version += 1;
        journal.role_overrides[cmd.role_override.role] = cmd.role_override.model_profile;
        markControlCommandOutcome(repoRoot, journal.run_id, cmd.id, 'applied', `Switched ${cmd.role_override.role} -> ${cmd.role_override.model_profile}`);
        appendRunEvent(journal, 'control.switch_role_model', 'user_control', {
          control_id: cmd.id,
          role: cmd.role_override.role,
          model_profile: cmd.role_override.model_profile,
        });
        saveRunJournal(repoRoot, journal);
        await this.safeSync(journal).catch(() => {});
        continue;
      }

      if (cmd.action === 'correct' && cmd.correction) {
        await this.interruptAllActive();
        this.liveControlSignal = null;
        journal.control_version += 1;

        if (cmd.correction.allowed_write_paths?.length) {
          // F1/F4: Strictly intersect with local workspace allowlist; corrections can NEVER widen local authorization!
          const intersected = intersectWriteScopes(
            cmd.correction.allowed_write_paths,
            this.config.workspace.allowed_write_paths,
            this.config.workspace.deny_write_paths,
          );
          if (intersected.length === 0) {
            markControlCommandOutcome(repoRoot, journal.run_id, cmd.id, 'rejected', 'Correction allowed_write_paths has empty intersection with local workspace allowlist');
            journal.control_version -= 1;
            continue;
          }
          requirement.allowed_write_paths = intersected;
          journal.allowed_write_paths = intersected;
        }

        if (cmd.correction.prohibited_changes?.length) {
          requirement.prohibited_changes = [...new Set([...requirement.prohibited_changes, ...cmd.correction.prohibited_changes])];
          journal.prohibited_changes = requirement.prohibited_changes;
        }

        if (this.reporter && lease && (cmd.correction.objective || cmd.correction.acceptance?.length || cmd.correction.prohibited_changes?.length)) {
          const updated = await this.reporter.applyServerCorrection({
            goalId: requirement.goal_id,
            changeId: requirement.change_id,
            lease,
            objective: cmd.correction.objective,
            acceptance: cmd.correction.acceptance,
            prohibitedReason: cmd.correction.prohibited_changes?.join('; '),
            prohibitedConditions: cmd.reason ?? 'User mid-run correction',
          });
          Object.assign(requirement, {
            ...updated.requirement,
            allowed_write_paths: journal.allowed_write_paths,
            prohibited_changes: journal.prohibited_changes,
          });
          journal.requirement_version = requirement.requirement_version;
        } else {
          journal.requirement_version += 1;
          requirement.requirement_version = journal.requirement_version;
          if (cmd.correction.objective) requirement.objective = cmd.correction.objective;
          if (cmd.correction.acceptance?.length) {
            requirement.acceptance = cmd.correction.acceptance.map((text, index) => ({ index, text }));
          }
        }

        markControlCommandOutcome(repoRoot, journal.run_id, cmd.id, 'applied', `Requirement updated to version ${journal.requirement_version}`);
        appendRunEvent(journal, 'control.correct', 'user_control', {
          control_id: cmd.id,
          control_version: journal.control_version,
          requirement_version: journal.requirement_version,
        });
        saveRunJournal(repoRoot, journal);
        await this.safeSync(journal).catch(() => {});
        if (cmd.correction.replan !== false) shouldReplan = true;
        continue;
      }

      if (cmd.action === 'resume') {
        journal.control_version += 1;
        markControlCommandOutcome(repoRoot, journal.run_id, cmd.id, 'applied', 'Resume acknowledged by active runner');
        saveRunJournal(repoRoot, journal);
      }
    }

    return shouldReplan ? 'replan' : 'continue';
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
    baseElapsedMs: number;
    candidateSha?: string | null;
    allowedWritePaths?: string[];
  }): Promise<{ ok: true; data: T; step: RunStepRecord } | { ok: false; step: RunStepRecord; reason: string; errorCode: string }> {
    if (this.fatalFenceError) {
      throw this.fatalFenceError;
    }
    const budgetErr = this.checkBudget(params.journal, params.startedMs, params.baseElapsedMs, true);
    if (budgetErr) {
      throw new AdapterError('quota_exhausted', budgetErr, false);
    }

    const { roleCfg, modelCfg, adapter } = this.resolveRole(params.roleId, params.journal);
    const stepId = randomUUID();
    const stepStarted = new Date().toISOString();
    const stepStartMs = Date.now();

    const step: RunStepRecord = {
      id: stepId,
      run_epoch: params.journal.run_epoch,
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

    const activeKey = `${stepId}`;
    let session: AdapterSessionHandle | null = null;
    this.busy = true;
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
      this.activeAdapters.set(activeKey, { adapter, session, isWriter: roleCfg.access_mode === 'workspace_write' });
      params.journal.provider_sessions[`${params.phase}:${params.attempt}:${params.subtaskId ?? ''}`] = session.session_id;

      const maxRepairs = this.config.budgets.max_format_repairs_per_step;
      let currentPrompt = params.prompt;
      let lastError = '';
      let lastResult: Awaited<ReturnType<AgentAdapter['runTask']>> | null = null;

      for (let formatAttempt = 0; formatAttempt <= maxRepairs; formatAttempt++) {
        if (this.fatalFenceError) throw this.fatalFenceError;
        if (this.liveControlSignal) {
          step.status = 'interrupted';
          step.duration_ms = Date.now() - stepStartMs;
          step.completed_at = new Date().toISOString();
          saveRunJournal(params.repoRoot, params.journal);
          await this.safeSync(params.journal, step).catch(() => {});
          return { ok: false, step, reason: 'Interrupted by user control', errorCode: 'interrupted' };
        }
        const bErr = this.checkBudget(params.journal, params.startedMs, params.baseElapsedMs, true);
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

        // F4: Late model response after cancel/pause/correct or fatal fence MUST be discarded!
        if (lastResult.status === 'interrupted' || this.liveControlSignal || this.fatalFenceError) {
          step.status = 'interrupted';
          step.duration_ms = Date.now() - stepStartMs;
          step.completed_at = new Date().toISOString();
          appendRunEvent(params.journal, 'step.interrupted', 'local_executor', { step_id: step.id, phase: step.phase });
          saveRunJournal(params.repoRoot, params.journal);
          await this.safeSync(params.journal, step).catch(() => {});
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
      await this.safeSync(params.journal, step).catch(() => {});
      return { ok: false, step, reason: classified.message, errorCode: classified.code };
    } finally {
      this.activeAdapters.delete(activeKey);
      this.busy = this.activeAdapters.size > 0;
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
    const unsyncedMem = journal.pending_memory_writes.filter(m => !m.synced).length;
    if (unsyncedMem > 0) {
      remainingRisks.push(`${unsyncedMem} pending memory write(s) awaiting retry sync to Preflight server`);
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

  private buildCriterionCommandMap(plan: PlanArtifact | null): Map<number, string[]> {
    const map = new Map<number, string[]>();
    if (!plan) return map;
    const approvedIds = new Set(this.config.test_commands.map(c => c.id));
    for (const item of plan.verification_plan) {
      if (item.test_command_id && approvedIds.has(item.test_command_id)) {
        const list = map.get(item.criterion_index) ?? [];
        if (!list.includes(item.test_command_id)) list.push(item.test_command_id);
        map.set(item.criterion_index, list);
      }
    }
    return map;
  }

  /**
   * Public entry for starting a fresh (or pre-seeded queued) orchestration run.
   */
  async run(params: RunStartParams): Promise<{ journal: OrchestrationRunJournal; delivery: DeliveryReportArtifact }> {
    return this.executeLifecycle({ mode: 'start', startParams: params });
  }

  /**
   * Public entry for F5: resuming a paused / waiting_input / recovery_required / finalizing run after process exit.
   */
  async resume(params: RunResumeParams): Promise<{ journal: OrchestrationRunJournal; delivery: DeliveryReportArtifact }> {
    return this.executeLifecycle({ mode: 'resume', resumeParams: params });
  }

  private async executeLifecycle(
    entry: { mode: 'start'; startParams: RunStartParams } | { mode: 'resume'; resumeParams: RunResumeParams },
  ): Promise<{ journal: OrchestrationRunJournal; delivery: DeliveryReportArtifact }> {
    if (process.env.PREFLIGHT_ORCHESTRATION_SUBAGENT === '1') {
      throw new AdapterError('policy_blocked', 'Recursive orchestration is forbidden inside a subagent process', false);
    }
    const allowDisabled = entry.mode === 'start' ? entry.startParams.allowDisabledConfig : entry.resumeParams.allowDisabledConfig;
    if (!this.config.enabled && !allowDisabled) {
      throw new AdapterError('policy_blocked', 'Orchestration is disabled in configuration; enable it explicitly in .preflight/orchestration.json', false);
    }

    const repoRoot = entry.mode === 'start' ? entry.startParams.repoRoot : entry.resumeParams.repoRoot;
    const preLoaded = entry.mode === 'resume'
      ? loadRunJournal(repoRoot, entry.resumeParams.runId)
      : (entry.startParams.runId ? loadRunJournal(repoRoot, entry.startParams.runId) : null);

    if (entry.mode === 'resume') {
      if (!preLoaded) throw new AdapterError('unknown', `Run ${entry.resumeParams.runId} not found in local journals`, false);
      if (['completed', 'cancelled', 'failed'].includes(preLoaded.state)) {
        throw new AdapterError('policy_blocked', `Run ${preLoaded.run_id} is already in terminal state "${preLoaded.state}" and cannot be resumed`, false);
      }
      if (preLoaded.owner_pid && preLoaded.owner_pid !== process.pid && isPidAlive(preLoaded.owner_pid)) {
        throw new AdapterError('policy_blocked', `Previous executor PID ${preLoaded.owner_pid} is still alive; refusing to start a second writer`, false);
      }
    }

    const runId = entry.mode === 'resume' ? preLoaded!.run_id : (entry.startParams.runId ?? randomUUID());
    const changeId = entry.mode === 'resume'
      ? preLoaded!.change_id
      : (entry.startParams.changeId ?? entry.startParams.requirement?.change_id ?? preLoaded?.change_id);
    if (!changeId) throw new AdapterError('unknown', 'changeId is required to start an orchestration run', false);

    // Reset per-execution transient flags
    this.fatalFenceError = null;
    this.transientUnreachable = false;
    this.stopUnconfirmed = false;
    this.liveControlSignal = null;

    const unlockChange = lockRunJournal(repoRoot, `change-${changeId}`);
    const unlockRun = lockRunJournal(repoRoot, `run-${runId}`);
    const startedMs = Date.now();
    let lease: ServerLeaseHandle | undefined;
    let journal: OrchestrationRunJournal | null = null;
    let stopMonitors: (() => void) | null = null;

    try {
      const baseline = await inspectRepoBaseline(repoRoot);
      if (entry.mode === 'start' && baseline.dirty && !entry.startParams.allowDirtyBase) {
        throw new AdapterError(
          'policy_blocked',
          `Repository has uncommitted edits (${baseline.dirty_files.slice(0, 5).join(', ')}); uncommitted files are not included in isolated worktrees. Commit/stash or pass allowDirtyBase explicitly.`,
          false,
        );
      }

      let requirement: RequirementSnapshot;
      let templateName: WorkflowTemplateName;
      let baseElapsedMs = 0;

      if (entry.mode === 'resume') {
        journal = preLoaded!;
        templateName = journal.template;
        baseElapsedMs = journal.budget_usage.elapsed_ms;
        journal.owner_pid = process.pid;
        journal.waiting_reason = null;
        journal.failure_reason = null;

        // Check if a resume control command is pending and mark it applied
        const resumeCtrls = readPendingControlCommands(repoRoot, journal.run_id).filter(c => c.action === 'resume');
        for (const rc of resumeCtrls) {
          journal.control_version += 1;
          markControlCommandOutcome(repoRoot, journal.run_id, rc.id, 'applied', 'Resumed by new executor process');
        }

        if (this.reporter) {
          const reclaimed = await this.reporter.reclaimOnResume({ journal });
          lease = reclaimed.lease;
          requirement = {
            ...reclaimed.requirement,
            allowed_write_paths: intersectWriteScopes(
              journal.allowed_write_paths,
              this.config.workspace.allowed_write_paths,
              this.config.workspace.deny_write_paths,
            ),
            prohibited_changes: journal.prohibited_changes,
          };

          // F3/F5: If server already completed this run (e.g. lost response during finalizing), reconcile cleanly without re-running models!
          if (reclaimed.serverInspection.run?.state === 'completed') {
            journal.state = 'completed';
            journal.completed_at = journal.completed_at ?? new Date().toISOString();
            journal.lease_id = null;
            journal.lease_epoch = null;
            journal.pending_completion = null;
            await this.flushPendingMemoryWrites(repoRoot, journal, lease);
            const delivery = (journal.delivery_report
              ? deliveryReportArtifactSchema.parse({ ...journal.delivery_report, status: 'completed' })
              : this.buildDeliveryReport(journal, [], null, null, []));
            journal.delivery_report = delivery;
            saveRunJournal(repoRoot, journal);
            return { journal, delivery };
          }

          // F5: Bump run_epoch on resume so stale old processes can NEVER write back!
          journal.run_epoch = Math.max(journal.run_epoch, reclaimed.serverInspection.run?.run_epoch ?? journal.run_epoch) + 1;
          journal.last_event_seq = 0;
          journal.executor_session_id = lease.session_id;
          journal.lease_id = lease.lease_id ?? null;
          journal.lease_epoch = lease.lease_epoch ?? null;
          journal.requirement_version = requirement.requirement_version;
        } else {
          if (!entry.resumeParams.requirement) {
            throw new AdapterError('unknown', 'Offline resume requires passing requirement snapshot', false);
          }
          requirement = {
            ...entry.resumeParams.requirement,
            allowed_write_paths: intersectWriteScopes(
              journal.allowed_write_paths,
              this.config.workspace.allowed_write_paths,
              this.config.workspace.deny_write_paths,
            ),
          };
          journal.run_epoch += 1;
          journal.last_event_seq = 0;
        }

        appendRunEvent(journal, 'run.resumed', 'local_executor', { run_epoch: journal.run_epoch, control_version: journal.control_version });
        saveRunJournal(repoRoot, journal);
        await this.safeSync(journal);
      } else {
        // ---- FRESH OR PRE-SEEDED START ----
        const sp = entry.startParams;
        templateName = sp.template ?? preLoaded?.template ?? this.config.default_template;
        const projectId = sp.projectId ?? sp.requirement?.project_id ?? preLoaded?.project_id;
        if (!projectId) throw new AdapterError('unknown', 'projectId is required', false);

        const nowIso = new Date().toISOString();
        const intersectedScope = intersectWriteScopes(
          sp.requirement?.allowed_write_paths ?? preLoaded?.allowed_write_paths ?? [],
          this.config.workspace.allowed_write_paths,
          this.config.workspace.deny_write_paths,
        );

        // F1: Preserve pre-seeded journal fields (role_overrides, expected_requirement_version, start_request_id)
        journal = preLoaded
          ? {
            ...preLoaded,
            base_sha: baseline.head_sha,
            candidate_sha: baseline.head_sha,
            owner_pid: process.pid,
            template: templateName,
            role_overrides: { ...preLoaded.role_overrides, ...(sp.roleOverrides ?? {}) },
            allowed_write_paths: intersectedScope,
            expected_requirement_version: sp.expectedRequirementVersion ?? preLoaded.expected_requirement_version,
            updated_at: nowIso,
          }
          : {
            version: 1,
            run_id: runId,
            server_url: sp.identity?.serverUrl,
            instance_id: sp.identity?.instanceId,
            user_id: sp.identity?.userId,
            membership_id: sp.identity?.membershipId,
            credential_id: sp.identity?.credentialId,
            repo_binding_version: sp.identity?.repoBindingVersion,
            project_id: projectId,
            goal_id: sp.requirement?.goal_id ?? '00000000-0000-4000-8000-000000000000',
            change_id: changeId,
            repo: sp.identity?.repo ?? 'local/repo',
            member: sp.identity?.member ?? 'local',
            template: templateName,
            state: 'queued',
            run_epoch: 1,
            control_version: 1,
            requirement_version: sp.expectedRequirementVersion ?? sp.requirement?.requirement_version ?? 1,
            expected_requirement_version: sp.expectedRequirementVersion,
            base_sha: baseline.head_sha,
            candidate_branch: null,
            candidate_sha: baseline.head_sha,
            worktree_path: null,
            worktree_fingerprint: null,
            executor_session_id: null,
            lease_id: null,
            lease_epoch: null,
            owner_pid: process.pid,
            waiting_reason: null,
            failure_reason: null,
            budget: { ...this.config.budgets },
            budget_usage: { model_tasks: 0, plan_revisions: 0, repairs: 0, elapsed_ms: 0 },
            role_overrides: { ...(sp.roleOverrides ?? {}) },
            allowed_write_paths: intersectedScope,
            prohibited_changes: sp.requirement?.prohibited_changes ?? [],
            provider_sessions: {},
            last_event_seq: 0,
            steps: [],
            events: [],
            pending_controls: [],
            pending_memory_writes: [],
            pending_completion: null,
            delivery_report: null,
            started_at: nowIso,
            updated_at: nowIso,
            completed_at: null,
          };

        // Check if user already cancelled the pre-seeded queued run before startup!
        const preCancel = readPendingControlCommands(repoRoot, runId).find(c => c.action === 'cancel');
        if (preCancel || journal.state === 'cancelled') {
          if (preCancel) markControlCommandOutcome(repoRoot, runId, preCancel.id, 'applied', 'Cancelled prior to startup');
          journal.state = 'cancelled';
          journal.completed_at = journal.completed_at ?? new Date().toISOString();
          saveRunJournal(repoRoot, journal);
          const delivery = this.buildDeliveryReport(journal, [], null, null, []);
          return { journal, delivery };
        }

        appendRunEvent(journal, 'run.queued', 'local_executor', { template: templateName, base_sha: baseline.head_sha });
        saveRunJournal(repoRoot, journal);

        // F1: Register & load authoritative requirement snapshot from server BEFORE any model runs!
        if (this.reporter) {
          const started = await this.reporter.registerAndClaim({
            journal,
            configSnapshot: sanitizeConfigForWeb(this.config),
            expectedRequirementVersion: journal.expected_requirement_version,
          });
          lease = started.lease;
          requirement = {
            ...started.requirement,
            allowed_write_paths: intersectedScope,
            prohibited_changes: journal.prohibited_changes,
          };
          journal.goal_id = requirement.goal_id;
          journal.requirement_version = requirement.requirement_version;
          journal.executor_session_id = lease.session_id;
          journal.lease_id = lease.lease_id ?? null;
          journal.lease_epoch = lease.lease_epoch ?? null;
          saveRunJournal(repoRoot, journal);
          await this.safeSync(journal);
        } else {
          if (!sp.requirement) {
            throw new AdapterError('unknown', 'Offline execution without a server reporter requires an explicit requirement snapshot', false);
          }
          requirement = {
            ...sp.requirement,
            allowed_write_paths: intersectedScope,
          };
          journal.goal_id = requirement.goal_id;
          journal.requirement_version = requirement.requirement_version;
          saveRunJournal(repoRoot, journal);
        }
      }

      const template = (this.config.templates ?? DEFAULT_TEMPLATES)[templateName] ?? DEFAULT_TEMPLATES[templateName];
      const heartbeatMs = (entry.mode === 'start' ? entry.startParams.heartbeatMs : entry.resumeParams.heartbeatMs) ?? 15_000;
      const afterStepHook = entry.mode === 'start' ? entry.startParams.afterStepHook : entry.resumeParams.afterStepHook;
      const testCmdIds = (entry.mode === 'start' ? entry.startParams.testCommandIds : entry.resumeParams.testCommandIds)?.length
        ? (entry.mode === 'start' ? entry.startParams.testCommandIds! : entry.resumeParams.testCommandIds!)
        : this.config.default_test_command_ids;
      const selectedTestCmds = testCmdIds
        .map(id => this.config.test_commands.find(c => c.id === id))
        .filter((c): c is NonNullable<typeof c> => Boolean(c));

      // Start background control watcher & server heartbeat/lease renewal loop (F3/F4)
      stopMonitors = this.startBackgroundMonitors(repoRoot, journal, () => lease, heartbeatMs);

      // Prepare or reuse run-owned Git worktree
      let currentWorktree: ManagedWorktree = await createRunWorktree({
        repoRoot: baseline.repo_root,
        worktreesDir: this.config.workspace.worktrees_dir,
        branchPrefix: this.config.workspace.branch_prefix,
        runId,
        baseSha: journal.base_sha,
      });
      journal.worktree_path = currentWorktree.worktree_path;
      journal.candidate_branch = currentWorktree.branch_name;
      journal.candidate_sha = (await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: currentWorktree.worktree_path, timeout: 5000 })).stdout.trim();
      saveRunJournal(repoRoot, journal);

      // F5: Reconstruct completed artifacts & attempt counters on resume (never zeroing consumed attempts/budget!)
      let plan: PlanArtifact | null = entry.mode === 'start' ? (entry.startParams.initialPlan ?? null) : null;
      let planReviewApproved = false;
      let hasImplementedCurrentVersion = false;
      let lastTestReport: TestReportArtifact | null = null;
      let lastAudit: AuditArtifact | null = null;
      let lastChangedFiles: string[] = [];
      const implArtifacts: ImplementationArtifact[] = [];
      let previousAuditIssueSignature = '';

      let planAttempt = 0;
      let implAttempt = 0;
      let testAttempt = 0;
      let auditAttempt = 0;
      let repairRound = journal.budget_usage.repairs;

      if (entry.mode === 'resume') {
        const curHead = journal.candidate_sha;
        const curFp = (await computeWorktreeFingerprint(currentWorktree.worktree_path)).fingerprint;
        for (const s of journal.steps) {
          if (s.phase === 'planning') planAttempt = Math.max(planAttempt, s.attempt);
          if (s.phase === 'implementing') implAttempt = Math.max(implAttempt, s.attempt);
          if (s.phase === 'testing') testAttempt = Math.max(testAttempt, s.attempt);
          if (s.phase === 'code_review') auditAttempt = Math.max(auditAttempt, s.attempt);
          if (s.input_version !== requirement.requirement_version || s.status !== 'completed') continue;
          if (s.phase === 'planning' && s.subtask_id === '') {
            const p = planArtifactSchema.safeParse(s.artifact_summary);
            if (p.success) plan = p.data;
          } else if (s.phase === 'plan_review') {
            const pr = planReviewArtifactSchema.safeParse(s.artifact_summary);
            if (pr.success && pr.data.verdict === 'approve') planReviewApproved = true;
          } else if (s.phase === 'implementing' || s.phase === 'repairing') {
            const im = implementationArtifactSchema.safeParse(s.artifact_summary);
            if (im.success) {
              implArtifacts.push(im.data);
              hasImplementedCurrentVersion = true;
            }
          } else if (s.phase === 'testing') {
            const tr = s.artifact_summary as TestReportArtifact;
            if (tr.overall_passed && tr.candidate_sha === curHead && (!tr.worktree_fingerprint || tr.worktree_fingerprint === curFp)) {
              lastTestReport = tr;
            }
          } else if (s.phase === 'code_review') {
            const au = auditArtifactSchema.safeParse(s.artifact_summary);
            if (au.success && au.data.verdict === 'pass' && (au.data.reviewed_sha === curHead || curHead.startsWith(au.data.reviewed_sha))) {
              lastAudit = au.data;
            }
          }
        }
      }

      const pauseForUser = async (reason: string, state: 'waiting_input' | 'failed' | 'recovery_required' = 'waiting_input') => {
        journal!.state = state;
        if (state === 'failed') {
          journal!.failure_reason = reason;
          journal!.completed_at = new Date().toISOString();
        } else {
          journal!.waiting_reason = reason;
        }
        appendRunEvent(journal!, `run.${state}`, 'local_executor', { reason });
        const delivery = this.buildDeliveryReport(journal!, lastChangedFiles, lastTestReport, lastAudit, implArtifacts);
        journal!.delivery_report = delivery;
        // Release lease ONLY when stop is confirmed (never blindly in recovery_required)
        if (state !== 'recovery_required' && lease?.lease_id && this.reporter) {
          await this.reporter.releaseLease({ changeId: journal!.change_id, lease }).catch(() => {});
          journal!.lease_id = null;
          journal!.lease_epoch = null;
        }
        saveRunJournal(repoRoot, journal!);
        await this.safeSync(journal!).catch(() => {});
        return { journal: journal!, delivery };
      };

      const checkFenceOrControl = async (): Promise<'continue' | 'replan' | { stop: { journal: OrchestrationRunJournal; delivery: DeliveryReportArtifact } }> => {
        if (this.fatalFenceError) {
          return { stop: await pauseForUser(`Execution authority lost: ${this.fatalFenceError.message}`, 'recovery_required') };
        }
        const ctrl = await this.applyControlIfNeeded(repoRoot, journal!, requirement, lease);
        if (ctrl === 'paused' || ctrl === 'cancelled' || ctrl === 'recovery_required') {
          const delivery = this.buildDeliveryReport(journal!, lastChangedFiles, lastTestReport, lastAudit, implArtifacts);
          journal!.delivery_report = delivery;
          saveRunJournal(repoRoot, journal!);
          return { stop: { journal: journal!, delivery } };
        }
        if (ctrl === 'replan') return 'replan';
        return 'continue';
      };

      const implementerRole = (entry.mode === 'start' ? entry.startParams.implementerRole : entry.resumeParams.implementerRole)
        ?? template.default_implementer_role;
      let needsPlanning = template.steps.includes('planning') && !plan;
      let needsPlanReview = template.steps.includes('plan_review') && !planReviewApproved;
      let needsImplementation = (template.steps.includes('implementing') || template.steps.includes('parallel_implementing')) && !hasImplementedCurrentVersion;

      // F5: If resuming from `finalizing` with valid pending completion & matching SHA, skip directly to Stage 5!
      if (entry.mode === 'resume' && journal.state === 'finalizing' && lastTestReport && lastAudit) {
        needsPlanning = false;
        needsPlanReview = false;
        needsImplementation = false;
      }

      mainLoop: while (true) {
        const check = await checkFenceOrControl();
        if (typeof check === 'object') return check.stop;
        if (check === 'replan') {
          plan = null;
          planReviewApproved = false;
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
            const loopCheck = await checkFenceOrControl();
            if (typeof loopCheck === 'object') return loopCheck.stop;
            if (loopCheck === 'replan') {
              plan = null;
              planFeedback = '';
              continue mainLoop;
            }

            if (!plan || planFeedback) {
              planAttempt++;
              journal.state = 'planning';
              saveRunJournal(repoRoot, journal);
              await this.safeSync(journal);

              const planPrompt = [
                'TASK: Produce a PLAN_ARTIFACT in strict JSON. You are READ-ONLY.',
                `Requirement snapshot:\n${JSON.stringify(requirement)}`,
                `Approved local test command IDs:\n${JSON.stringify(selectedTestCmds.map(c => ({ id: c.id, label: c.label })))}`,
                planFeedback ? `Previous plan review requested revisions:\n${planFeedback}` : '',
                'Return ONLY JSON matching: { summary, steps: [{ id, title, description, expected_files, depends_on }], expected_files, risks, verification_plan: [{ criterion_index, method, test_command_id? }], referenced_feedback_ids, open_questions }.',
              ].filter(Boolean).join('\n\n');

              const res = await this.runModelStep({
                repoRoot,
                journal,
                phase: 'planning',
                attempt: planAttempt,
                roleId: 'planner',
                cwd: currentWorktree.worktree_path,
                prompt: planPrompt,
                schema: planArtifactSchema,
                schemaHint: '{ summary, steps, expected_files, risks, verification_plan, referenced_feedback_ids, open_questions }',
                startedMs,
                baseElapsedMs,
              });
              const postPlan = await checkFenceOrControl();
              if (typeof postPlan === 'object') return postPlan.stop;
              if (postPlan === 'replan') continue mainLoop;
              if (!res.ok) return pauseForUser(`Planning failed (${res.errorCode}): ${res.reason}`);
              plan = res.data;
              await afterStepHook?.('planning', journal, currentWorktree.worktree_path);
            }

            if (!needsPlanReview) break;

            const preRev = await checkFenceOrControl();
            if (typeof preRev === 'object') return preRev.stop;
            if (preRev === 'replan') continue mainLoop;

            journal.state = 'plan_review';
            saveRunJournal(repoRoot, journal);
            await this.safeSync(journal);

            const reviewPrompt = [
              'TASK: Produce a PLAN_REVIEW_ARTIFACT in strict JSON. You are READ-ONLY.',
              `Requirement snapshot:\n${JSON.stringify(requirement)}`,
              `Proposed plan:\n${JSON.stringify(plan)}`,
              'Return ONLY JSON matching: { verdict: "approve"|"revise"|"needs_input", summary, issues: [{ id, severity, summary, rationale, affected_criteria, suggested_fix }], questions_for_user }.',
            ].join('\n\n');

            const revRes = await this.runModelStep({
              repoRoot,
              journal,
              phase: 'plan_review',
              attempt: planAttempt,
              roleId: 'plan_reviewer',
              cwd: currentWorktree.worktree_path,
              prompt: reviewPrompt,
              schema: planReviewArtifactSchema,
              schemaHint: '{ verdict, summary, issues, questions_for_user }',
              startedMs,
              baseElapsedMs,
            });
            const postRev = await checkFenceOrControl();
            if (typeof postRev === 'object') return postRev.stop;
            if (postRev === 'replan') continue mainLoop;
            if (!revRes.ok) return pauseForUser(`Plan review failed (${revRes.errorCode}): ${revRes.reason}`);
            await afterStepHook?.('plan_review', journal, currentWorktree.worktree_path);

            if (revRes.data.verdict === 'approve') {
              planReviewApproved = true;
              break;
            }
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

        // ---- STAGE 2: IMPLEMENTATION (SERIAL OR PARALLEL WITH WAVE DEPENDENCIES & LEASES) ----
        if (needsImplementation) {
          if (this.transientUnreachable) {
            return pauseForUser('Preflight server is temporarily unreachable; pausing before dispatching write work.', 'waiting_input');
          }

          if (lease?.lease_id && this.reporter) {
            await this.reporter.reportChangeStage({
              changeId: journal.change_id,
              lease,
              status: 'implementing',
              summary: `Implementing via ${templateName} (attempt ${implAttempt + 1})`,
              branch: currentWorktree.branch_name,
            });
          }

          if (template.steps.includes('parallel_implementing') && implAttempt === 0) {
            if (!this.config.workspace.allow_checkpoint_commits) {
              return pauseForUser('parallel_split requires allow_checkpoint_commits: true to integrate subtask branches safely.', 'waiting_input');
            }
            journal.state = 'implementing';
            saveRunJournal(repoRoot, journal);
            await this.safeSync(journal);

            const splitPrompt = [
              'TASK: Produce a PARALLEL_SPLIT_ARTIFACT splitting the approved plan into 2-4 disjoint subtasks with non-overlapping allowed_write_paths within the authorized scope.',
              `Requirement:\n${JSON.stringify(requirement)}`,
              `Plan:\n${JSON.stringify(plan)}`,
              'Return ONLY JSON matching: { summary, subtasks: [{ subtask_id, role, title, objective, allowed_write_paths, interface_contracts, depends_on, criteria_indices }], integration_notes }.',
            ].join('\n\n');

            const splitRes = await this.runModelStep({
              repoRoot,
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
              baseElapsedMs,
            });
            const postSplit = await checkFenceOrControl();
            if (typeof postSplit === 'object') return postSplit.stop;
            if (postSplit === 'replan') continue mainLoop;
            if (!splitRes.ok) return pauseForUser(`Parallel split planning failed: ${splitRes.reason}`);
            const split: ParallelSplitArtifact = splitRes.data;

            // F7: Intersect EVERY subtask scope with authorized local + user scopes!
            for (const sub of split.subtasks) {
              const intersected = intersectWriteScopes(
                sub.allowed_write_paths,
                journal.allowed_write_paths,
                this.config.workspace.deny_write_paths,
              );
              if (intersected.length === 0) {
                return pauseForUser(`Parallel subtask "${sub.subtask_id}" requested write paths outside authorized scope (${sub.allowed_write_paths.join(', ')})`);
              }
              sub.allowed_write_paths = intersected;
            }

            const overlaps = detectParallelScopeOverlaps(split);
            if (overlaps.length > 0) {
              return pauseForUser(`Parallel subtasks have overlapping write scopes (${overlaps.map(o => `${o.subtask_a}:${o.path_a} vs ${o.subtask_b}:${o.path_b}`).join('; ')}); resolve scopes before running in parallel.`);
            }

            // F7: Coordinator releases main change primary lease before spawning parallel workers so project lease capacity (2) is respected!
            if (lease?.lease_id && this.reporter) {
              await this.reporter.releaseLease({ changeId: journal.change_id, lease });
              journal.lease_id = null;
              journal.lease_epoch = null;
              saveRunJournal(repoRoot, journal);
            }

            const waves = scheduleSubtaskWaves(split, 2);
            implAttempt++;
            let cumulativeSha = baseline.head_sha;
            let cumulativeWt: ManagedWorktree | undefined;
            const activeSubLeases: SubtaskLeaseHandle[] = [];

            try {
              for (let wIdx = 0; wIdx < waves.length; wIdx++) {
                const wave = waves[wIdx]!;
                const preWave = await checkFenceOrControl();
                if (typeof preWave === 'object') return preWave.stop;
                if (preWave === 'replan') continue mainLoop;

                const waveBranches: { subtaskId: string; branchName: string }[] = [];
                const runSingleSubtask = async (subtask: ParallelSplitArtifact['subtasks'][number]) => {
                  // F7: Wave N branches from cumulativeSha (merged Wave N-1 result!), so dependent subtasks read real upstream edits!
                  const subWt = await createRunWorktree({
                    repoRoot: baseline.repo_root,
                    worktreesDir: this.config.workspace.worktrees_dir,
                    branchPrefix: this.config.workspace.branch_prefix,
                    runId,
                    subtaskId: subtask.subtask_id,
                    baseSha: cumulativeSha,
                  });

                  let subLease: SubtaskLeaseHandle | null = null;
                  if (this.reporter) {
                    subLease = await this.reporter.openSubtaskLease({
                      projectId: requirement.project_id,
                      goalId: requirement.goal_id,
                      title: `${subtask.subtask_id}: ${subtask.title}`,
                      taskAcceptance: subtask.criteria_indices.map(i => requirement.acceptance[i]?.text ?? subtask.objective),
                      goalCriteriaIndices: subtask.criteria_indices,
                      allowedWritePaths: subtask.allowed_write_paths,
                    });
                    activeSubLeases.push(subLease);
                  }

                  try {
                    const subPrompt = [
                      'TASK: Implement assigned parallel subtask and return IMPLEMENTATION_ARTIFACT in strict JSON.',
                      `Upstream Base SHA (includes completed dependencies): ${cumulativeSha}`,
                      `Requirement:\n${JSON.stringify(requirement)}`,
                      `Subtask:\n${JSON.stringify(subtask)}`,
                      'Return ONLY JSON matching: { summary, changed_files_claimed, unresolved_items, used_feedback, recommended_test_ids, addressed_issue_ids }.',
                    ].join('\n\n');

                    const subRes = await this.runModelStep({
                      repoRoot,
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
                      baseElapsedMs,
                      allowedWritePaths: subtask.allowed_write_paths,
                    });
                    if (!subRes.ok) return { ok: false as const, reason: `Subtask ${subtask.subtask_id} failed (${subRes.errorCode}): ${subRes.reason}` };
                    implArtifacts.push(subRes.data);

                    const commitRes = await createCheckpointCommit({
                      worktreePath: subWt.worktree_path,
                      baseSha: cumulativeSha,
                      allowedWritePaths: subtask.allowed_write_paths,
                      denyWritePaths: this.config.workspace.deny_write_paths,
                      message: `feat(orch): ${subtask.subtask_id} - ${subtask.title}`,
                    });
                    return { ok: true as const, subtaskId: subtask.subtask_id, branchName: subWt.branch_name, sha: commitRes.sha };
                  } finally {
                    if (subLease && this.reporter) {
                      await this.reporter.releaseAndCloseSubtask(subLease, 'abandoned');
                    }
                  }
                };

                // Try parallel execution; if server capacity is full (CAPACITY_REACHED), gracefully fall back to sequential wave execution!
                const waveResults: Awaited<ReturnType<typeof runSingleSubtask>>[] = [];
                try {
                  const parallelRes = await Promise.all(wave.map(runSingleSubtask));
                  waveResults.push(...parallelRes);
                } catch (err) {
                  if (err instanceof Error && /CAPACITY_REACHED/i.test(err.message)) {
                    for (const sub of wave) {
                      waveResults.push(await runSingleSubtask(sub));
                    }
                  } else {
                    throw err;
                  }
                }

                const postWave = await checkFenceOrControl();
                if (typeof postWave === 'object') return postWave.stop;
                if (postWave === 'replan') continue mainLoop;

                const failedSub = waveResults.find(r => !r.ok);
                if (failedSub && !failedSub.ok) {
                  return pauseForUser(failedSub.reason);
                }
                for (const r of waveResults) {
                  if (r.ok) waveBranches.push({ subtaskId: r.subtaskId, branchName: r.branchName });
                }

                // Integrate this wave immediately so the next wave can read its merged changes!
                const integrated = await integrateParallelBranches({
                  repoRoot: baseline.repo_root,
                  worktreesDir: this.config.workspace.worktrees_dir,
                  branchPrefix: this.config.workspace.branch_prefix,
                  runId,
                  baseSha: cumulativeSha,
                  subtaskBranches: waveBranches,
                  existingIntegration: cumulativeWt,
                  integrationSuffix: 'integrated',
                });
                if (!integrated.ok) {
                  return pauseForUser(integrated.reason);
                }
                cumulativeWt = integrated.worktree;
                cumulativeSha = integrated.integrated_sha;
              }
            } finally {
              // Ensure all subtask leases are cleaned up even on error/cancel
              if (this.reporter) {
                for (const sl of activeSubLeases) {
                  await this.reporter.releaseAndCloseSubtask(sl, 'abandoned').catch(() => {});
                }
              }
            }

            if (cumulativeWt) {
              currentWorktree = cumulativeWt;
              journal.worktree_path = cumulativeWt.worktree_path;
              journal.candidate_branch = cumulativeWt.branch_name;
              journal.candidate_sha = cumulativeSha;
            }
            // Re-claim coordinator primary lease on main change before testing & finalization
            if (lease && this.reporter) {
              await this.reporter.reclaimPrimaryLease({ changeId: journal.change_id, lease });
              journal.lease_id = lease.lease_id ?? null;
              journal.lease_epoch = lease.lease_epoch ?? null;
            }
            saveRunJournal(repoRoot, journal);
          } else {
            implAttempt++;
            const isRepair = implAttempt > 1;
            journal.state = 'implementing';
            saveRunJournal(repoRoot, journal);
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
              repoRoot,
              journal,
              phase: isRepair ? 'repairing' : 'implementing',
              attempt: isRepair ? repairRound : implAttempt,
              roleId: implementerRole,
              cwd: currentWorktree.worktree_path,
              prompt: implPrompt,
              schema: implementationArtifactSchema,
              schemaHint: '{ summary, changed_files_claimed, unresolved_items, used_feedback, recommended_test_ids, addressed_issue_ids }',
              startedMs,
              baseElapsedMs,
              candidateSha: journal.candidate_sha,
            });
            const postImpl = await checkFenceOrControl();
            if (typeof postImpl === 'object') return postImpl.stop;
            if (postImpl === 'replan') continue mainLoop;
            if (!implRes.ok) return pauseForUser(`Implementation failed (${implRes.errorCode}): ${implRes.reason}`);
            implArtifacts.push(implRes.data);

            const inspection = await inspectWorktreeChanges({
              worktreePath: currentWorktree.worktree_path,
              baseSha: journal.base_sha,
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
                baseSha: journal.base_sha,
                allowedWritePaths: journal.allowed_write_paths,
                denyWritePaths: this.config.workspace.deny_write_paths,
                message: isRepair ? `fix(orch): repair round ${repairRound}` : `feat(orch): implement ${requirement.title.slice(0, 72)}`,
              });
              journal.candidate_sha = cp.sha;
            } else {
              journal.candidate_sha = inspection.head_sha;
            }
            const fpAfterImpl = await computeWorktreeFingerprint(currentWorktree.worktree_path);
            journal.worktree_fingerprint = fpAfterImpl.fingerprint;
            saveRunJournal(repoRoot, journal);
            await afterStepHook?.(isRepair ? 'repairing' : 'implementing', journal, currentWorktree.worktree_path);
          }

          needsImplementation = false;
          lastTestReport = null;
          lastAudit = null;
          continue mainLoop;
        }

        // ---- STAGE 3: DETERMINISTIC LOCAL TESTS (F2 PER-CRITERION MAPPING & F4 ABORTABLE) ----
        if (template.steps.includes('testing') && !lastTestReport) {
          const preTest = await checkFenceOrControl();
          if (typeof preTest === 'object') return preTest.stop;
          if (preTest === 'replan') continue mainLoop;

          testAttempt++;
          journal.state = 'testing';
          saveRunJournal(repoRoot, journal);
          await this.safeSync(journal);

          if (lease?.lease_id && this.reporter) {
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
            run_epoch: journal.run_epoch,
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

          const abortCtrl = new AbortController();
          this.activeTestAbort = abortCtrl;
          let testReport: TestReportArtifact;
          try {
            testReport = await runApprovedTestCommands({
              worktreePath: currentWorktree.worktree_path,
              commands: selectedTestCmds,
              criteriaIndices: requirement.acceptance.map(a => a.index),
              criterionCommandMap: this.buildCriterionCommandMap(plan),
              signal: abortCtrl.signal,
            });
          } catch (err) {
            testStep.status = 'interrupted';
            testStep.duration_ms = Date.now() - testStepStart;
            testStep.completed_at = new Date().toISOString();
            testStep.failure_code = 'interrupted';
            testStep.failure_message = err instanceof Error ? err.message : String(err);
            saveRunJournal(repoRoot, journal);
            await this.safeSync(journal, testStep).catch(() => {});
            const postAbort = await checkFenceOrControl();
            if (typeof postAbort === 'object') return postAbort.stop;
            if (postAbort === 'replan') continue mainLoop;
            return pauseForUser(`Local tests interrupted: ${testStep.failure_message}`);
          } finally {
            this.activeTestAbort = null;
          }

          const postTestCtrl = await checkFenceOrControl();
          if (typeof postTestCtrl === 'object') return postTestCtrl.stop;
          if (postTestCtrl === 'replan') continue mainLoop;

          lastTestReport = testReport;
          journal.candidate_sha = testReport.candidate_sha;
          journal.worktree_fingerprint = testReport.worktree_fingerprint ?? journal.worktree_fingerprint;

          testStep.status = testReport.overall_passed ? 'completed' : 'failed';
          testStep.candidate_sha = testReport.candidate_sha;
          testStep.duration_ms = Date.now() - testStepStart;
          testStep.completed_at = new Date().toISOString();
          testStep.artifact_summary = testReport;

          if (!testReport.overall_passed) {
            if (testReport.missing_criteria_indices.length > 0) {
              testStep.failure_code = 'missing_evidence';
              testStep.failure_message = `Missing approved verification command mapping for acceptance criteria: [${testReport.missing_criteria_indices.join(', ')}]`;
            } else {
              const failedCmd = testReport.commands.find(c => !c.passed);
              testStep.failure_code = failedCmd?.failure_category ?? 'nonzero_exit';
              testStep.failure_message = `Test command "${failedCmd?.command_id}" failed (exit=${failedCmd?.exit_code}, timed_out=${failedCmd?.timed_out})`;
            }
          }
          appendRunEvent(journal, testReport.overall_passed ? 'tests.passed' : 'tests.failed', 'test_fact', {
            candidate_sha: testReport.candidate_sha,
            overall_passed: testReport.overall_passed,
            missing_criteria_indices: testReport.missing_criteria_indices,
            commands: testReport.commands.map(c => ({ id: c.command_id, passed: c.passed, exit_code: c.exit_code })),
          });
          saveRunJournal(repoRoot, journal);
          await this.safeSync(journal, testStep);
          await afterStepHook?.('testing', journal, currentWorktree.worktree_path);

          if (!testReport.overall_passed) {
            // F2: If criteria lack approved test commands, stop immediately instead of spinning repair loops!
            if (testReport.missing_criteria_indices.length > 0) {
              return pauseForUser(`Insufficient verification coverage: acceptance criteria [${testReport.missing_criteria_indices.join(', ')}] have no approved test command mapping. Configure covers_criteria or add approved test commands.`, 'waiting_input');
            }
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
          const preAudit = await checkFenceOrControl();
          if (typeof preAudit === 'object') return preAudit.stop;
          if (preAudit === 'replan') continue mainLoop;

          auditAttempt++;
          journal.state = 'code_review';
          saveRunJournal(repoRoot, journal);
          await this.safeSync(journal);

          const diffInfo = await inspectWorktreeChanges({
            worktreePath: currentWorktree.worktree_path,
            baseSha: journal.base_sha,
            allowedWritePaths: journal.allowed_write_paths,
            denyWritePaths: this.config.workspace.deny_write_paths,
          });
          const curFp = await computeWorktreeFingerprint(currentWorktree.worktree_path);
          lastChangedFiles = diffInfo.changed_files;

          // Verify candidate SHA/fingerprint didn't drift between test and audit!
          if (lastTestReport) {
            const shaDrifted = diffInfo.head_sha !== lastTestReport.candidate_sha;
            const fpDrifted = lastTestReport.worktree_fingerprint && curFp.fingerprint !== lastTestReport.worktree_fingerprint;
            const dirtyDrifted = this.config.workspace.allow_checkpoint_commits && diffInfo.dirty;
            if (shaDrifted || fpDrifted || dirtyDrifted) {
              lastTestReport = null;
              continue mainLoop;
            }
          }

          const auditPrompt = [
            'TASK: Perform an independent READ-ONLY CODE AUDIT and return AUDIT_ARTIFACT in strict JSON.',
            `CANDIDATE_SHA: ${diffInfo.head_sha}`,
            `WORKTREE_FINGERPRINT: ${curFp.fingerprint}`,
            `Requirement:\n${JSON.stringify(requirement)}`,
            plan ? `Approved Plan:\n${JSON.stringify(plan)}` : '',
            lastTestReport ? `Verified Local Test Report:\n${JSON.stringify(lastTestReport)}` : '',
            `Changed Files:\n${JSON.stringify(diffInfo.changed_files)}`,
            `Git Diff:\n${diffInfo.diff_text}`,
            'Return ONLY JSON matching: { verdict: "pass"|"changes_requested"|"needs_input", reviewed_sha, summary, issues: [{ id, severity, file, line?, summary, rationale, reproduction?, affected_criteria, verification_method, evidence }], resolved_previous_issue_ids, questions_for_user }.',
          ].filter(Boolean).join('\n\n');

          const auditRes = await this.runModelStep({
            repoRoot,
            journal,
            phase: 'code_review',
            attempt: auditAttempt,
            roleId: 'auditor',
            cwd: currentWorktree.worktree_path,
            prompt: auditPrompt,
            schema: auditArtifactSchema,
            schemaHint: '{ verdict, reviewed_sha, summary, issues, resolved_previous_issue_ids, questions_for_user }',
            startedMs,
            baseElapsedMs,
            candidateSha: diffInfo.head_sha,
          });
          const postAudit = await checkFenceOrControl();
          if (typeof postAudit === 'object') return postAudit.stop;
          if (postAudit === 'replan') continue mainLoop;
          if (!auditRes.ok) return pauseForUser(`Code audit failed (${auditRes.errorCode}): ${auditRes.reason}`);
          lastAudit = auditRes.data;
          await afterStepHook?.('code_review', journal, currentWorktree.worktree_path);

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
            const issueSig = `${curFp.fingerprint}::${lastAudit.issues.map(i => `${i.id}:${i.file}:${i.summary}`).sort().join('|')}`;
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

        // ---- STAGE 5: FINAL CONSISTENCY CHECK, F6 NO-COMMIT DELIVERY, F3 ATOMIC COMPLETION ----
        const preFinalize = await checkFenceOrControl();
        if (typeof preFinalize === 'object') return preFinalize.stop;
        if (preFinalize === 'replan') continue mainLoop;

        const finalFp = await computeWorktreeFingerprint(currentWorktree.worktree_path);
        const finalHead = finalFp.head_sha;

        // F2: audit_only template NEVER completes an open change; deliver read-only audit findings in waiting_input!
        if (templateName === 'audit_only') {
          return pauseForUser(`Read-only audit finished with verdict "${lastAudit?.verdict ?? 'unknown'}" on ${finalHead.slice(0, 12)}. Open change remains active for implementation.`, 'waiting_input');
        }

        // F6: When allow_checkpoint_commits is FALSE, never auto-commit, never loop infinitely, never fake committed SHA completion!
        if (!this.config.workspace.allow_checkpoint_commits && finalFp.dirty) {
          if (lastTestReport?.worktree_fingerprint && finalFp.fingerprint !== lastTestReport.worktree_fingerprint) {
            lastTestReport = null;
            lastAudit = null;
            appendRunEvent(journal, 'verification.invalidated', 'git_fact', { reason: 'Uncommitted worktree modified after tests/audit; re-running verification' });
            saveRunJournal(repoRoot, journal);
            continue mainLoop;
          }
          const finalInsp = await inspectWorktreeChanges({
            worktreePath: currentWorktree.worktree_path,
            baseSha: journal.base_sha,
            allowedWritePaths: journal.allowed_write_paths,
            denyWritePaths: this.config.workspace.deny_write_paths,
          });
          if (finalInsp.violations.length > 0) {
            return pauseForUser(`Scope violations found in uncommitted worktree: ${finalInsp.violations.map(v => v.file).join(', ')}`, 'waiting_input');
          }
          lastChangedFiles = finalInsp.changed_files;
          return pauseForUser(
            `Patch verified (tests & audit passed, fingerprint=${finalFp.fingerprint.slice(0, 12)}) without creating a local commit because allow_checkpoint_commits=false. Inspect worktree branch "${currentWorktree.branch_name}" and commit manually to finalize.`,
            'waiting_input',
          );
        }

        // Standard committed path: verify zero uncommitted drift & exact SHA match across test & audit!
        if (finalFp.dirty) {
          const cp = await createCheckpointCommit({
            worktreePath: currentWorktree.worktree_path,
            baseSha: journal.base_sha,
            allowedWritePaths: journal.allowed_write_paths,
            denyWritePaths: this.config.workspace.deny_write_paths,
            message: 'chore(orch): capture post-audit worktree changes for re-verification',
          });
          journal.candidate_sha = cp.sha;
          lastTestReport = null;
          lastAudit = null;
          appendRunEvent(journal, 'verification.invalidated', 'git_fact', { reason: 'Worktree modified after tests/audit; re-running verification' });
          saveRunJournal(repoRoot, journal);
          continue mainLoop;
        }
        if (lastTestReport && lastTestReport.candidate_sha !== finalHead) {
          const staleSha = lastTestReport.candidate_sha;
          lastTestReport = null;
          lastAudit = null;
          appendRunEvent(journal, 'verification.invalidated', 'git_fact', { reason: `HEAD ${finalHead} diverged from tested SHA ${staleSha}` });
          saveRunJournal(repoRoot, journal);
          continue mainLoop;
        }
        if (lastAudit && lastAudit.reviewed_sha !== finalHead && !finalHead.startsWith(lastAudit.reviewed_sha)) {
          const staleSha = lastAudit.reviewed_sha;
          lastAudit = null;
          appendRunEvent(journal, 'verification.invalidated', 'git_fact', { reason: `HEAD ${finalHead} diverged from audited SHA ${staleSha}` });
          saveRunJournal(repoRoot, journal);
          continue mainLoop;
        }

        // F3: Persist `finalizing`, stable `finalize_request_id`, pending completion payload, and pending memory writes BEFORE server completion!
        journal.state = 'finalizing';
        journal.candidate_sha = finalHead;
        journal.finalize_request_id ??= randomUUID();
        journal.budget_usage.elapsed_ms = baseElapsedMs + (Date.now() - startedMs);

        // Queue durable memory writes once (deduplicated)
        if (journal.pending_memory_writes.length === 0) {
          for (const impl of implArtifacts) {
            for (const used of impl.used_feedback) {
              journal.pending_memory_writes.push({
                id: randomUUID(),
                kind: 'feedback_use',
                payload: { finding_id: used.finding_id, outcome: used.outcome, rationale: used.reason },
                synced: false,
              });
            }
          }
          if (implArtifacts.length) {
            journal.pending_memory_writes.push({
              id: randomUUID(),
              kind: 'finding',
              payload: {
                kind: 'patch_summary',
                content: implArtifacts[implArtifacts.length - 1]!.summary.slice(0, 500),
                conditions: `candidate_sha=${finalHead.slice(0, 12)}, template=${templateName}`,
              },
              synced: false,
            });
          }
        }

        const pendingDelivery = this.buildDeliveryReport(
          { ...journal, state: 'completed' },
          lastChangedFiles,
          lastTestReport,
          lastAudit,
          implArtifacts,
        );
        const completionSummary = `Multi-model run ${journal.run_id} completed on ${journal.candidate_branch} (${finalHead.slice(0, 12)})`;
        journal.pending_completion = {
          request_id: journal.finalize_request_id,
          candidate_sha: finalHead,
          summary: completionSummary,
        };
        saveRunJournal(repoRoot, journal);

        // Flush memory writes BEFORE completeRunAtomically (while lease & session are still active!)
        // Wait: findings/feedback_use only need active session, and can also run after or before complete; running BEFORE complete ensures they're recorded before session closes!
        await this.flushPendingMemoryWrites(repoRoot, journal, lease);

        // F3: Server MUST confirm completion BEFORE local journal writes `completed`!
        if (lease && this.reporter && lastTestReport) {
          let serverConfirmed = false;
          for (let attempt = 0; attempt < 2 && !serverConfirmed; attempt++) {
            try {
              await this.reporter.completeRunAtomically({
                journal,
                lease,
                testReport: lastTestReport,
                delivery: pendingDelivery,
                summary: completionSummary,
                requestId: journal.finalize_request_id,
              });
              serverConfirmed = true;
            } catch (err) {
              if (isTransientReporterError(err)) {
                // Lost response / transient network error -> inspect server first before retrying same request_id!
                try {
                  const checkSrv = await this.reporter.inspectRun({ runId: journal.run_id, changeId: journal.change_id });
                  if (checkSrv.run?.state === 'completed') {
                    serverConfirmed = true;
                    break;
                  }
                } catch {
                  // Still unreachable; next loop retries or pauses cleanly in finalizing/waiting_input
                }
                if (attempt === 1) {
                  // Leave journal in `finalizing` (NEVER `completed`!) and preserve lease for reconciliation on resume!
                  journal.waiting_reason = `Server completion unconfirmed due to network error (${err instanceof Error ? err.message : String(err)}); run resume to reconcile with original request_id.`;
                  saveRunJournal(repoRoot, journal);
                  const waitingDelivery = this.buildDeliveryReport(journal, lastChangedFiles, lastTestReport, lastAudit, implArtifacts);
                  journal.delivery_report = waitingDelivery;
                  saveRunJournal(repoRoot, journal);
                  return { journal, delivery: waitingDelivery };
                }
              } else {
                // Fatal fence / validation error (e.g. RUNTIME_EXPIRED, VERIFICATION_REQUIRED, STALE_VERSION) -> NEVER mark local completed!
                const msg = err instanceof Error ? err.message : String(err);
                return pauseForUser(`Server rejected completion: ${msg}`, isFatalFenceError(err) ? 'recovery_required' : 'waiting_input');
              }
            }
          }
          journal.lease_id = null;
          journal.lease_epoch = null;
        }

        // F4: Reconcile any late cancel command that arrived concurrently with committed server completion
        const lateControls = readPendingControlCommands(repoRoot, journal.run_id);
        for (const lc of lateControls) {
          markControlCommandOutcome(repoRoot, journal.run_id, lc.id, 'rejected', 'Workflow run already committed completed on server');
        }

        // ONLY NOW (after server confirmed!) mark local journal `completed`
        journal.state = 'completed';
        journal.completed_at = new Date().toISOString();
        journal.waiting_reason = null;
        journal.pending_completion = null;
        const finalDelivery = this.buildDeliveryReport(journal, lastChangedFiles, lastTestReport, lastAudit, implArtifacts);
        journal.delivery_report = finalDelivery;
        appendRunEvent(journal, 'run.completed', 'local_executor', {
          candidate_sha: finalHead,
          candidate_branch: journal.candidate_branch,
          repair_rounds: repairRound,
        });
        saveRunJournal(repoRoot, journal);
        return { journal, delivery: finalDelivery };
      }
    } catch (err) {
      if (journal && !['completed', 'cancelled', 'failed', 'paused', 'waiting_input', 'recovery_required'].includes(journal.state)) {
        const isWait = err instanceof AdapterError && ['quota_exhausted', 'not_authenticated', 'model_unavailable', 'model_mismatch', 'policy_blocked'].includes(err.code);
        const isRecovery = isFatalFenceError(err);
        journal.state = isRecovery ? 'recovery_required' : isWait ? 'waiting_input' : 'failed';
        const reason = err instanceof Error ? err.message : String(err);
        if (journal.state === 'failed') {
          journal.failure_reason = reason;
          journal.completed_at = new Date().toISOString();
        } else {
          journal.waiting_reason = reason;
        }
        appendRunEvent(journal, `run.${journal.state}`, 'local_executor', { reason });
        saveRunJournal(repoRoot, journal);
        await this.safeSync(journal).catch(() => {});
      }
      throw err;
    } finally {
      stopMonitors?.();
      if (lease && this.reporter) {
        // Never release lease prematurely if journal is still `finalizing` or `recovery_required`
        if (journal?.lease_id && journal.state !== 'finalizing' && journal.state !== 'recovery_required') {
          await this.reporter.releaseLease({ changeId: journal.change_id, lease }).catch(() => {});
          journal.lease_id = null;
          journal.lease_epoch = null;
        }
        await this.reporter.closeSession(lease, journal?.state === 'failed' ? 'error' : 'stopped').catch(() => {});
      }
      if (journal) {
        journal.owner_pid = 0;
        saveRunJournal(repoRoot, journal);
      }
      unlockRun();
      unlockChange();
    }
  }

  async dispose(): Promise<void> {
    await Promise.all(Object.values(this.adapters).map(a => a.dispose().catch(() => {})));
  }
}
