import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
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
import { reconcilePendingCancelsForChange } from './control-sync.js';
import {
  appendRunEvent,
  isPidAlive,
  loadRunJournal,
  lockRunJournal,
  markControlCommandOutcome,
  nextStepAttempt,
  readPendingControlCommands,
  saveRunJournal,
  type OrchestrationRunJournal,
  type RunControlCommand,
  type RunStepRecord,
} from './journal.js';
import { detectParallelScopeOverlaps } from './parallel.js';
import { executeParallelWaves } from './parallel-runner.js';
import {
  CapacityWaitAbortedError,
  isCapacityError,
  isFatalFenceError,
  isTransientReporterError,
  type CapacityWaitCallback,
  type CompletedSubtaskCompletionItem,
  type OrchestrationServerReporter,
  type ServerLeaseHandle,
  type ServerRunInspection,
  type SubtaskLeaseHandle,
} from './server-reporter.js';
import { reconstructResumeState } from './state-reconstruct.js';
import {
  AdapterError,
  auditArtifactSchema,
  deliveryReportArtifactSchema,
  extractAndParseStructuredJson,
  implementationArtifactSchema,
  parallelSplitArtifactSchema,
  planArtifactSchema,
  planReviewArtifactSchema,
  testReportArtifactSchema,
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
  runApprovedTestCommands,
  verifyCandidateWorktreeScope,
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
  private activeSubtaskLeases = new Map<string, SubtaskLeaseHandle>();
  private activeTestAbort: AbortController | null = null;
  private activeTestPromise: Promise<unknown> | null = null;
  private fatalFenceError: Error | null = null;
  private transientUnreachable = false;
  private stopUnconfirmed = false;
  private liveControlSignal: RunControlCommand | null = null;
  private drainingControls = false;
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
    const testPromise = this.activeTestPromise;
    if (testPromise) {
      let testTimer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          testPromise.catch(err => {
            if (err instanceof Error && /STOP_UNCONFIRMED/i.test(err.message)) {
              allConfirmed = false;
              this.stopUnconfirmed = true;
            }
          }),
          new Promise<never>((_, reject) => {
            testTimer = setTimeout(() => reject(new Error('Test process tree teardown timed out')), 5000);
            testTimer.unref?.();
          }),
        ]);
      } catch {
        allConfirmed = false;
        this.stopUnconfirmed = true;
      } finally {
        if (testTimer) clearTimeout(testTimer);
      }
    }
    const entries = [...this.activeAdapters.values()];
    await Promise.all(entries.map(async entry => {
      let adapterTimer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          entry.adapter.interrupt(entry.session),
          new Promise<never>((_, reject) => {
            adapterTimer = setTimeout(() => reject(new Error('Interrupt confirmation timed out')), 5000);
            adapterTimer.unref?.();
          }),
        ]);
      } catch {
        if (entry.isWriter) {
          allConfirmed = false;
          this.stopUnconfirmed = true;
        }
      } finally {
        if (adapterTimer) clearTimeout(adapterTimer);
      }
    }));
    return allConfirmed && !this.stopUnconfirmed;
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
      if (this.drainingControls) return;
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
    const disableHb = process.env.SWITCHBOARD_ORCH_DISABLE_HEARTBEAT === '1';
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
            // R08 #6: Also keep all active parallel subtask sessions & leases alive past 120s/600s!
            for (const subLease of this.activeSubtaskLeases.values()) {
              try {
                await this.reporter!.heartbeatSubtask(subLease, 'running');
                const subExpMs = subLease.lease_expires_at ? Date.parse(subLease.lease_expires_at) : 0;
                const subRtMs = subLease.runtime_expires_at ? Date.parse(subLease.runtime_expires_at) : 0;
                const subMarginMs = subExpMs && subRtMs ? subExpMs - subRtMs : 0;
                if (!subExpMs || !subRtMs || subMarginMs < 180_000 || subExpMs - Date.now() < 180_000) {
                  await this.reporter!.renewSubtaskLease(subLease);
                }
              } catch (subErr) {
                if (isFatalFenceError(subErr)) {
                  this.fatalFenceError = subErr instanceof Error ? subErr : new Error(String(subErr));
                  void this.interruptAllActive();
                  break;
                }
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
  ): Promise<'continue' | 'paused' | 'cancelled' | 'recovery_required' | 'waiting_input' | 'replan'> {
    const pending = readPendingControlCommands(repoRoot, journal.run_id);
    if (!pending.length) {
      this.liveControlSignal = null;
      return 'continue';
    }

    // R12/R15: Prevent background ctrlTimer from re-latching an in-flight control command while async server sync runs!
    this.drainingControls = true;
    try {
      return await this.drainPendingControls(repoRoot, journal, requirement, pending, lease);
    } finally {
      this.drainingControls = false;
      const remaining = readPendingControlCommands(repoRoot, journal.run_id);
      const nextInterrupt = remaining.find(c => c.action === 'cancel' || c.action === 'pause' || c.action === 'correct') ?? null;
      this.liveControlSignal = nextInterrupt;
    }
  }

  private async drainPendingControls(
    repoRoot: string,
    journal: OrchestrationRunJournal,
    requirement: RequirementSnapshot,
    pending: RunControlCommand[],
    lease?: ServerLeaseHandle,
  ): Promise<'continue' | 'paused' | 'cancelled' | 'recovery_required' | 'waiting_input' | 'replan'> {
    // R05: Process queued commands in strict FIFO creation order.
    // Commands queued offline against the exact same pre-drain control_version (e.g. `correct` then `resume`)
    // drain sequentially without the later `resume` invalidating the earlier `correct`!
    const batchBaseControlVersion = journal.control_version;
    let shouldReplan = false;

    for (const cmd of pending) {
      const versionAcceptable =
        cmd.expected_control_version === journal.control_version ||
        (cmd.expected_control_version >= batchBaseControlVersion && cmd.expected_control_version <= journal.control_version);
      if (!versionAcceptable) {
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
        journal.pending_completion = null;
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
        const stopOk = await this.interruptAllActive();
        this.liveControlSignal = null;
        if (!stopOk || this.stopUnconfirmed) {
          journal.state = 'recovery_required';
          journal.waiting_reason = 'Correction requested, but active write process stop could not be confirmed; inspect before resuming.';
          markControlCommandOutcome(repoRoot, journal.run_id, cmd.id, 'rejected', 'Active write process stop could not be confirmed');
          saveRunJournal(repoRoot, journal);
          await this.safeSync(journal).catch(() => {});
          return 'recovery_required';
        }

        const prevAllowed = [...journal.allowed_write_paths];
        if (cmd.correction.allowed_write_paths?.length) {
          // F1/F4: Strictly intersect with local workspace allowlist; corrections can NEVER widen local authorization!
          const intersected = intersectWriteScopes(
            cmd.correction.allowed_write_paths,
            this.config.workspace.allowed_write_paths,
            this.config.workspace.deny_write_paths,
          );
          if (intersected.length === 0) {
            markControlCommandOutcome(repoRoot, journal.run_id, cmd.id, 'rejected', 'Correction allowed_write_paths has empty intersection with local workspace allowlist');
            journal.state = 'waiting_input';
            journal.waiting_reason = 'Correction blocked: requested allowed_write_paths has empty intersection with local workspace allowlist.';
            saveRunJournal(repoRoot, journal);
            await this.safeSync(journal).catch(() => {});
            return 'waiting_input';
          }
          requirement.allowed_write_paths = intersected;
          journal.allowed_write_paths = intersected;
        }

        if (cmd.correction.prohibited_changes?.length) {
          requirement.prohibited_changes = [...new Set([...requirement.prohibited_changes, ...cmd.correction.prohibited_changes])];
          journal.prohibited_changes = requirement.prohibited_changes;
        }

        if (this.reporter && lease) {
          if (cmd.correction.objective || cmd.correction.acceptance?.length || cmd.correction.prohibited_changes?.length) {
            try {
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
              journal.task_definition_version = requirement.task_definition_version ?? lease.definition_version;
            } catch (err) {
              // R05 #10: NEVER silently continue with the old objective when correction fails to sync (e.g. STALE_VERSION conflict)!
              const reason = err instanceof Error ? err.message : String(err);
              journal.allowed_write_paths = prevAllowed;
              requirement.allowed_write_paths = prevAllowed;
              markControlCommandOutcome(repoRoot, journal.run_id, cmd.id, 'rejected', `Server correction failed: ${reason}`);
              journal.state = 'waiting_input';
              journal.waiting_reason = `Requirement correction could not be applied safely (${reason}); refusing to continue with stale objective.`;
              appendRunEvent(journal, 'control.correct_blocked', 'user_control', { control_id: cmd.id, reason });
              saveRunJournal(repoRoot, journal);
              await this.safeSync(journal).catch(() => {});
              return 'waiting_input';
            }
          }
          // R12 #9: Scope-only corrections when connected to server MUST NOT locally desync server definition versions!
        } else {
          journal.requirement_version += 1;
          journal.task_definition_version += 1;
          requirement.requirement_version = journal.requirement_version;
          requirement.task_definition_version = journal.task_definition_version;
          if (cmd.correction.objective) requirement.objective = cmd.correction.objective;
          if (cmd.correction.acceptance?.length) {
            requirement.acceptance = cmd.correction.acceptance.map((text, index) => ({ index, text }));
          }
        }

        journal.control_version += 1;
        journal.pending_completion = null;
        journal.parallel_subtasks = [];
        markControlCommandOutcome(repoRoot, journal.run_id, cmd.id, 'applied', `Requirement updated to version ${journal.requirement_version}`);
        appendRunEvent(journal, 'control.correct', 'user_control', {
          control_id: cmd.id,
          control_version: journal.control_version,
          requirement_version: journal.requirement_version,
          task_definition_version: journal.task_definition_version,
        });
        saveRunJournal(repoRoot, journal);
        await this.safeSync(journal).catch(() => {});
        if (cmd.correction.replan !== false) shouldReplan = true;
        continue;
      }

      if (cmd.action === 'resume') {
        journal.control_version += 1;
        markControlCommandOutcome(repoRoot, journal.run_id, cmd.id, 'applied', 'Resume acknowledged');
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
      task_definition_version: params.journal.task_definition_version,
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
      remainingRisks.push(`${unsyncedMem} pending memory write(s) awaiting retry sync to Switchboard server`);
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
    if (process.env.SWITCHBOARD_ORCHESTRATION_SUBAGENT === '1') {
      throw new AdapterError('policy_blocked', 'Recursive orchestration is forbidden inside a subagent process', false);
    }
    const allowDisabled = entry.mode === 'start' ? entry.startParams.allowDisabledConfig : entry.resumeParams.allowDisabledConfig;
    if (!this.config.enabled && !allowDisabled) {
      throw new AdapterError('policy_blocked', 'Orchestration is disabled in configuration; enable it explicitly in .switchboard/orchestration.json', false);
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
    this.drainingControls = false;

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
      let resumeForcedReplan = false;
      let resumeEarlyStop: { journal: OrchestrationRunJournal; delivery: DeliveryReportArtifact } | null = null;
      let resumeInspection: ServerRunInspection | null = null;
      let scopeBlockedReason: string | null = null;

      // R17: Shared capacity-wait helper used by start, resume, and post-parallel coordinator reclaim
      const makeCapacityWaitCallback = (
        getJournal: () => OrchestrationRunJournal,
        getReq: () => RequirementSnapshot | undefined,
        maxWaitMs = Number(process.env.SWITCHBOARD_ORCH_CAPACITY_WAIT_MS ?? 120_000),
      ): CapacityWaitCallback => {
        const waitStartedMs = Date.now();
        let syncedQueuedNotice = false;
        let lastHeartbeatMs = Date.now();
        return async ({ attempt, lease: waitLease }) => {
          const j = getJournal();
          const bErr = this.checkBudget(j, startedMs, baseElapsedMs, false);
          if (bErr) return 'budget';

          // Honor pause / cancel / correct immediately while waiting for a project slot!
          const pending = readPendingControlCommands(repoRoot, j.run_id);
          if (pending.length > 0) {
            const reqPlaceholder: RequirementSnapshot = getReq() ?? {
              project_id: j.project_id,
              goal_id: j.goal_id,
              change_id: j.change_id,
              title: j.change_id,
              objective: '',
              acceptance: [],
              prohibited_changes: j.prohibited_changes,
              allowed_write_paths: j.allowed_write_paths,
              requirement_version: j.requirement_version,
              task_definition_version: j.task_definition_version,
              related_work_ids: [],
              relevant_feedback: [],
            };
            const ctrl = await this.applyControlIfNeeded(repoRoot, j, reqPlaceholder, waitLease);
            if (ctrl === 'paused' || ctrl === 'cancelled' || ctrl === 'recovery_required' || ctrl === 'waiting_input') {
              return 'control_stop';
            }
            if (ctrl === 'replan') return 'replan';
          }

          if (Date.now() - waitStartedMs >= maxWaitMs) {
            return 'timeout';
          }

          if (!syncedQueuedNotice) {
            syncedQueuedNotice = true;
            j.state = 'queued';
            j.waiting_reason = 'Waiting for available project primary task slot (0 slots free)...';
            appendRunEvent(j, 'run.waiting_capacity', 'local_executor', { attempt });
            saveRunJournal(repoRoot, j);
            await this.safeSync(j).catch(() => {});
          }

          // Keep waiting session alive so runtime never expires while queued!
          if (this.reporter && Date.now() - lastHeartbeatMs >= 10_000) {
            lastHeartbeatMs = Date.now();
            await this.reporter.heartbeat({ lease: waitLease, state: 'waiting' }).catch(() => {});
          }

          const delayMs = Math.min(1000, 150 * Math.pow(1.5, Math.min(attempt - 1, 6)));
          await new Promise(r => setTimeout(r, delayMs));
          return 'retry';
        };
      };

      if (entry.mode === 'resume') {
        journal = preLoaded!;
        templateName = journal.template;
        baseElapsedMs = journal.budget_usage.elapsed_ms;
        journal.owner_pid = process.pid;
        journal.waiting_reason = null;
        journal.failure_reason = null;

        // R10: Recompute and PERSIST narrowed effective write scope from prior authorization AND latest local workspace config!
        const narrowedScope = intersectWriteScopes(
          journal.allowed_write_paths,
          this.config.workspace.allowed_write_paths,
          this.config.workspace.deny_write_paths,
        );
        journal.allowed_write_paths = narrowedScope;
        if (narrowedScope.length === 0) {
          scopeBlockedReason = 'Effective write scope is empty after intersecting persisted run permissions with current workspace allowlist/denylist.';
        } else {
          for (const st of journal.parallel_subtasks) {
            if (st.status === 'abandoned' || st.status === 'completed') continue;
            const narrowedSub = intersectWriteScopes(
              st.allowed_write_paths,
              narrowedScope,
              this.config.workspace.deny_write_paths,
            );
            if (narrowedSub.length === 0) {
              scopeBlockedReason = `Persisted parallel subtask "${st.subtask_id}" has empty write scope after applying current workspace allowlist/denylist.`;
              break;
            }
            st.allowed_write_paths = narrowedSub;
          }
        }
        saveRunJournal(repoRoot, journal);

        // R05 + R14: Inspect server FIRST, reconcile terminal states and pending_resume BEFORE advancing epoch!
        if (this.reporter) {
          const inspection = await this.reporter.inspectRun({ runId: journal.run_id, changeId: journal.change_id });
          resumeInspection = inspection;

          // F3/F5: If server already reached terminal `completed` or `cancelled`, reconcile cleanly with ZERO model calls!
          if (inspection.run?.state === 'completed') {
            journal.state = 'completed';
            journal.completed_at = journal.completed_at ?? new Date().toISOString();
            journal.lease_id = null;
            journal.lease_epoch = null;
            journal.pending_completion = null;
            journal.pending_resume = null;
            for (const st of journal.parallel_subtasks) {
              if (st.status === 'integrated') st.status = 'completed';
            }
            for (const pc of readPendingControlCommands(repoRoot, journal.run_id)) {
              markControlCommandOutcome(repoRoot, journal.run_id, pc.id, 'rejected', 'Workflow run already committed completed on server');
            }
            if (journal.pending_memory_writes.some(m => !m.synced)) {
              const memLease = await this.reporter.openExecutorSession({ projectId: journal.project_id });
              lease = memLease;
              await this.flushPendingMemoryWrites(repoRoot, journal, memLease);
            }
            const delivery = (journal.delivery_report
              ? deliveryReportArtifactSchema.parse({ ...journal.delivery_report, status: 'completed' })
              : this.buildDeliveryReport(journal, [], null, null, []));
            journal.delivery_report = delivery;
            saveRunJournal(repoRoot, journal);
            return { journal, delivery };
          }
          if (inspection.run?.state === 'cancelled') {
            journal.state = 'cancelled';
            journal.completed_at = journal.completed_at ?? new Date().toISOString();
            journal.lease_id = null;
            journal.lease_epoch = null;
            journal.pending_completion = null;
            journal.pending_server_cancel = null;
            journal.pending_resume = null;
            const delivery = this.buildDeliveryReport(journal, [], null, null, []);
            journal.delivery_report = delivery;
            saveRunJournal(repoRoot, journal);
            return { journal, delivery };
          }

          // R14: Strict confirmed-epoch reconciliation (NEVER optimistically bump journal.run_epoch before server confirms!)
          const confirmedEpoch = journal.confirmed_server_epoch ?? journal.run_epoch;
          const remoteEpoch = inspection.run?.run_epoch ?? confirmedEpoch;
          if (journal.pending_resume) {
            if (remoteEpoch === journal.pending_resume.expected_server_epoch) {
              // Prior resume request never reached server -> safe to retry targeting remoteEpoch + 1
            } else if (
              remoteEpoch === journal.pending_resume.target_epoch &&
              inspection.run?.executor_session_id === journal.pending_resume.session_id
            ) {
              // Prior resume succeeded on server, only response or local disk save was lost!
              journal.run_epoch = remoteEpoch;
              journal.confirmed_server_epoch = remoteEpoch;
              journal.pending_resume = null;
              saveRunJournal(repoRoot, journal);
            } else if (remoteEpoch > confirmedEpoch) {
              journal.state = 'recovery_required';
              journal.waiting_reason = `CONCURRENT_EXECUTOR_TAKEOVER: Server run epoch (${remoteEpoch}) advanced beyond local confirmed epoch (${confirmedEpoch}) under a different executor session.`;
              journal.pending_resume = null;
              saveRunJournal(repoRoot, journal);
              const delivery = this.buildDeliveryReport(journal, [], null, null, []);
              return { journal, delivery };
            }
          } else if (remoteEpoch > confirmedEpoch) {
            journal.state = 'recovery_required';
            journal.waiting_reason = `CONCURRENT_EXECUTOR_TAKEOVER: Server run epoch (${remoteEpoch}) advanced beyond local confirmed epoch (${confirmedEpoch}); refusing to overwrite newer executor.`;
            saveRunJournal(repoRoot, journal);
            const delivery = this.buildDeliveryReport(journal, [], null, null, []);
            return { journal, delivery };
          }

          // Open new executor session, persist pending_resume WITHOUT bumping confirmed journal.run_epoch yet, then send resume!
          lease = await this.reporter.openExecutorSession({ projectId: journal.project_id });
          const targetEpoch = remoteEpoch + 1;
          const resumeReqId = randomUUID();
          const resumeTimeIso = new Date().toISOString();
          journal.pending_resume = {
            request_id: resumeReqId,
            expected_server_epoch: remoteEpoch,
            target_epoch: targetEpoch,
            session_id: lease.session_id,
            created_at: resumeTimeIso,
          };
          journal.server_registered = true;
          saveRunJournal(repoRoot, journal);

          const resumeNewEvents = [{
            seq: 1,
            event_type: 'run.resumed',
            source: 'local_executor',
            payload: { run_epoch: targetEpoch, control_version: journal.control_version },
          }];
          try {
            await this.reporter.resumeRunEpoch({
              journal,
              lease,
              targetEpoch,
              requestId: resumeReqId,
              newEpochEvents: resumeNewEvents,
            });
          } catch (resumeErr) {
            journal.pending_resume = {
              ...journal.pending_resume,
              last_error: resumeErr instanceof Error ? resumeErr.message : String(resumeErr),
            };
            saveRunJournal(repoRoot, journal);
            throw resumeErr;
          }

          // Server confirmed targetEpoch! NOW commit local run_epoch & confirmed_server_epoch!
          journal.run_epoch = targetEpoch;
          journal.confirmed_server_epoch = targetEpoch;
          journal.last_event_seq = 1;
          journal.events.push({
            run_epoch: targetEpoch,
            seq: 1,
            event_type: 'run.resumed',
            source: 'local_executor',
            payload: { run_epoch: targetEpoch, control_version: journal.control_version },
            created_at: resumeTimeIso,
            synced: true,
          });
          journal.pending_resume = null;
          journal.executor_session_id = lease.session_id;
          saveRunJournal(repoRoot, journal);

          // Now acquire primary claim (supporting 0-slot capacity wait backoff!) and hydrate authoritative requirement
          try {
            const claimed = await this.reporter.claimAfterResume({
              journal,
              lease,
              inspection,
              waitForCapacitySlot: makeCapacityWaitCallback(() => journal!, () => undefined),
            });
            lease = claimed.lease;
            requirement = {
              ...claimed.requirement,
              allowed_write_paths: journal.allowed_write_paths,
              prohibited_changes: journal.prohibited_changes,
            };
          } catch (capErr) {
            if (capErr instanceof CapacityWaitAbortedError) {
              if (capErr.outcome === 'control_stop') {
                const delivery = this.buildDeliveryReport(journal, [], null, null, []);
                journal.delivery_report = delivery;
                saveRunJournal(repoRoot, journal);
                return { journal, delivery };
              }
              journal.state = 'waiting_input';
              journal.waiting_reason = capErr.message;
              saveRunJournal(repoRoot, journal);
              await this.safeSync(journal).catch(() => {});
              const delivery = this.buildDeliveryReport(journal, [], null, null, []);
              journal.delivery_report = delivery;
              saveRunJournal(repoRoot, journal);
              return { journal, delivery };
            }
            throw capErr;
          }

          journal.lease_id = lease.lease_id ?? null;
          journal.lease_epoch = lease.lease_epoch ?? null;
          journal.requirement_version = requirement.requirement_version;
          journal.task_definition_version = requirement.task_definition_version ?? lease.definition_version;
          saveRunJournal(repoRoot, journal);
        } else {
          if (!entry.resumeParams.requirement) {
            throw new AdapterError('unknown', 'Offline resume requires passing requirement snapshot', false);
          }
          requirement = {
            ...entry.resumeParams.requirement,
            allowed_write_paths: journal.allowed_write_paths,
          };
          journal.run_epoch += 1;
          journal.confirmed_server_epoch = journal.run_epoch;
          journal.last_event_seq = 0;
          journal.task_definition_version = requirement.task_definition_version ?? journal.task_definition_version;
          appendRunEvent(journal, 'run.resumed', 'local_executor', { run_epoch: journal.run_epoch, control_version: journal.control_version });
          saveRunJournal(repoRoot, journal);
        }

        // R05: Drain queued offline controls in strict FIFO order BEFORE reconstructing prior stage state!
        const resumeCtrl = await this.applyControlIfNeeded(repoRoot, journal, requirement, lease);
        if (resumeCtrl === 'paused' || resumeCtrl === 'cancelled' || resumeCtrl === 'recovery_required' || resumeCtrl === 'waiting_input') {
          const delivery = this.buildDeliveryReport(journal, [], null, null, []);
          journal.delivery_report = delivery;
          saveRunJournal(repoRoot, journal);
          resumeEarlyStop = { journal, delivery };
        } else if (resumeCtrl === 'replan') {
          resumeForcedReplan = true;
        }
      } else {
        // ---- FRESH OR PRE-SEEDED START ----
        const sp = entry.startParams;
        templateName = sp.template ?? preLoaded?.template ?? this.config.default_template;
        const projectId = sp.projectId ?? sp.requirement?.project_id ?? preLoaded?.project_id;
        if (!projectId) throw new AdapterError('unknown', 'projectId is required', false);

        // R07: Reconcile any previous locally cancelled run on this change_id before registering a new run!
        if (this.reporter) {
          await reconcilePendingCancelsForChange({ cwd: repoRoot, changeId, reporter: this.reporter });
        }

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
            server_registered: false,
            confirmed_server_epoch: 1,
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
            task_definition_version: sp.requirement?.task_definition_version ?? 1,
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
            parallel_subtasks: [],
            pending_resume: null,
            pending_server_cancel: null,
            pending_completion: null,
            delivery_report: null,
            started_at: nowIso,
            updated_at: nowIso,
            completed_at: null,
          };

        // Check if user already cancelled the pre-seeded queued run before startup!
        const preCancel = readPendingControlCommands(repoRoot, runId).find(c => c.action === 'cancel');
        if (preCancel || journal.state === 'cancelled' || journal.state === 'cancelling') {
          if (preCancel) markControlCommandOutcome(repoRoot, runId, preCancel.id, 'applied', 'Cancelled prior to startup');
          journal.state = 'cancelled';
          journal.pending_server_cancel = null;
          journal.completed_at = journal.completed_at ?? new Date().toISOString();
          saveRunJournal(repoRoot, journal);
          const delivery = this.buildDeliveryReport(journal, [], null, null, []);
          return { journal, delivery };
        }

        appendRunEvent(journal, 'run.queued', 'local_executor', { template: templateName, base_sha: baseline.head_sha });
        saveRunJournal(repoRoot, journal);

        // F1 + R17: Register ONCE, persist server_registered immediately, and wait gracefully on 0-slot PROJECT_CAPACITY!
        if (this.reporter) {
          try {
            const started = await this.reporter.registerAndClaim({
              journal,
              configSnapshot: sanitizeConfigForWeb(this.config),
              expectedRequirementVersion: journal.expected_requirement_version,
              onRegistered: ({ run: regRun, lease: regLease, goal: regGoal, change: regChange }) => {
                lease = regLease;
                journal!.server_registered = true;
                journal!.confirmed_server_epoch = regRun.run_epoch;
                journal!.executor_session_id = regLease.session_id;
                journal!.goal_id = regGoal.id;
                journal!.requirement_version = regGoal.definition_version;
                journal!.task_definition_version = regChange.definition_version;
                saveRunJournal(repoRoot, journal!);
              },
              waitForCapacitySlot: makeCapacityWaitCallback(() => journal!, () => undefined),
            });
            lease = started.lease;
            requirement = {
              ...started.requirement,
              allowed_write_paths: intersectedScope,
              prohibited_changes: journal.prohibited_changes,
            };
            journal.goal_id = requirement.goal_id;
            journal.requirement_version = requirement.requirement_version;
            journal.task_definition_version = requirement.task_definition_version ?? lease.definition_version;
            journal.executor_session_id = lease.session_id;
            journal.lease_id = lease.lease_id ?? null;
            journal.lease_epoch = lease.lease_epoch ?? null;
            journal.waiting_reason = null;
            saveRunJournal(repoRoot, journal);
            await this.safeSync(journal);
          } catch (startErr) {
            if (startErr instanceof CapacityWaitAbortedError) {
              if (startErr.outcome === 'control_stop') {
                const delivery = this.buildDeliveryReport(journal, [], null, null, []);
                journal.delivery_report = delivery;
                saveRunJournal(repoRoot, journal);
                return { journal, delivery };
              }
              journal.state = 'waiting_input';
              journal.waiting_reason = startErr.message;
              saveRunJournal(repoRoot, journal);
              await this.safeSync(journal).catch(() => {});
              const delivery = this.buildDeliveryReport(journal, [], null, null, []);
              journal.delivery_report = delivery;
              saveRunJournal(repoRoot, journal);
              return { journal, delivery };
            }
            throw startErr;
          }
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
          journal.task_definition_version = requirement.task_definition_version ?? 1;
          saveRunJournal(repoRoot, journal);
        }
      }

      if (resumeEarlyStop) return resumeEarlyStop;

      const template = (this.config.templates ?? DEFAULT_TEMPLATES)[templateName] ?? DEFAULT_TEMPLATES[templateName];
      const heartbeatMs = (entry.mode === 'start' ? entry.startParams.heartbeatMs : entry.resumeParams.heartbeatMs) ?? 15_000;
      const afterStepHook = entry.mode === 'start' ? entry.startParams.afterStepHook : entry.resumeParams.afterStepHook;
      const testCmdIds = (entry.mode === 'start' ? entry.startParams.testCommandIds : entry.resumeParams.testCommandIds)?.length
        ? (entry.mode === 'start' ? entry.startParams.testCommandIds! : entry.resumeParams.testCommandIds!)
        : this.config.default_test_command_ids;
      const selectedTestCmds = testCmdIds
        .map(id => this.config.test_commands.find(c => c.id === id))
        .filter((c): c is NonNullable<typeof c> => Boolean(c));

      // Start background control watcher & server heartbeat/lease renewal loop (F3/F4/R08)
      stopMonitors = this.startBackgroundMonitors(repoRoot, journal, () => lease, heartbeatMs);

      // Section 5.4: On resume, preserve existing run worktree (including integrated parallel worktree!) without overwriting
      let currentWorktree: ManagedWorktree;
      if (entry.mode === 'resume' && journal.worktree_path && journal.candidate_branch && existsSync(journal.worktree_path)) {
        const curHead = (await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: journal.worktree_path, timeout: 5000 })).stdout.trim();
        currentWorktree = {
          run_id: runId,
          repo_root: baseline.repo_root,
          worktree_path: journal.worktree_path,
          branch_name: journal.candidate_branch,
          base_sha: curHead,
          created_at: journal.started_at,
        };
      } else {
        currentWorktree = await createRunWorktree({
          repoRoot: baseline.repo_root,
          worktreesDir: this.config.workspace.worktrees_dir,
          branchPrefix: this.config.workspace.branch_prefix,
          runId,
          baseSha: journal.base_sha,
        });
      }
      journal.worktree_path = currentWorktree.worktree_path;
      journal.candidate_branch = currentWorktree.branch_name;
      journal.candidate_sha = (await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: currentWorktree.worktree_path, timeout: 5000 })).stdout.trim();
      saveRunJournal(repoRoot, journal);

      // Reconstruct completed artifacts & explicit repair state safely via state-reconstruct (Section 5.4 + R11)
      let plan: PlanArtifact | null = entry.mode === 'start' ? (entry.startParams.initialPlan ?? null) : null;
      let planReviewApproved = false;
      let hasImplementedCurrentVersion = false;
      let pendingRepairMode = false;
      let lastTestReport: TestReportArtifact | null = null;
      let lastAudit: AuditArtifact | null = null;
      let lastChangedFiles: string[] = [];
      const implArtifacts: ImplementationArtifact[] = [];
      let previousAuditIssueSignature = '';

      let repairRound = journal.budget_usage.repairs;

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
        if (state !== 'recovery_required' && !this.stopUnconfirmed && lease?.lease_id && this.reporter) {
          await this.reporter.releaseLease({ changeId: journal!.change_id, lease }).catch(() => {});
          journal!.lease_id = null;
          journal!.lease_epoch = null;
        }
        saveRunJournal(repoRoot, journal!);
        await this.safeSync(journal!).catch(() => {});
        return { journal: journal!, delivery };
      };

      // R10: Block immediately if narrowed effective write scope became empty!
      if (scopeBlockedReason) {
        return pauseForUser(scopeBlockedReason, 'waiting_input');
      }

      // R06 + R10: Immediately verify candidate worktree scope on resume BEFORE any test, audit, or pending completion replay!
      if (entry.mode === 'resume') {
        const resumeScope = await verifyCandidateWorktreeScope({
          worktreePath: currentWorktree.worktree_path,
          baseSha: journal.base_sha,
          allowedWritePaths: journal.allowed_write_paths,
          denyWritePaths: this.config.workspace.deny_write_paths,
          stageLabel: 'resume',
        });
        if (!resumeScope.ok) {
          return pauseForUser(resumeScope.reason, 'waiting_input');
        }
        lastChangedFiles = resumeScope.inspection.changed_files;

        const curHead = journal.candidate_sha;
        const curFp = (await computeWorktreeFingerprint(currentWorktree.worktree_path)).fingerprint;
        const reconstructed = reconstructResumeState({
          journal,
          requirement,
          worktreeHead: curHead,
          worktreeFingerprint: curFp,
          serverSteps: resumeInspection?.steps,
        });

        // Spec #1 (L72): Reconcile ambiguous crashed `running` model steps before re-dispatching to avoid silent double-billing!
        if (!resumeForcedReplan && reconstructed.ambiguousRunningSteps.length > 0) {
          const desc = reconstructed.ambiguousRunningSteps
            .map(s => `${s.phase}${s.subtask_id ? `/${s.subtask_id}` : ''}#attempt-${s.attempt}(epoch-${s.run_epoch})`)
            .join(', ');
          for (const amb of reconstructed.ambiguousRunningSteps) {
            const targetStep = journal.steps.find(s => s.id === amb.step_id);
            if (targetStep && targetStep.status === 'running') {
              targetStep.status = 'interrupted';
              targetStep.failure_code = 'ambiguous_crash_reconciled';
              targetStep.failure_message = 'Step remained in running state after executor crash; reconciled before retry';
              targetStep.completed_at = new Date().toISOString();
              await this.safeSync(journal, targetStep).catch(() => {});
            }
          }
          saveRunJournal(repoRoot, journal);
          return pauseForUser(
            `Detected ambiguous in-flight model step(s) from previous crashed run (${desc}); worktree HEAD=${curHead.slice(0, 12)}, dirty=${resumeScope.inspection.dirty}, changed=[${lastChangedFiles.join(', ')}]. Inspect the worktree and run resume again to safely retry without silent double-dispatch.`,
            'waiting_input',
          );
        }

        if (!resumeForcedReplan) {
          plan = reconstructed.plan;
          planReviewApproved = reconstructed.planReviewApproved;
          hasImplementedCurrentVersion = reconstructed.hasImplementedCurrentVersion;
          pendingRepairMode = reconstructed.pendingRepairMode;
          lastTestReport = reconstructed.lastTestReport;
          lastAudit = reconstructed.lastAudit;
          implArtifacts.push(...reconstructed.implArtifacts);
        }

        // Section 5.3 + 7.5: If resuming with a valid full `pending_completion` (crash before/during finalization),
        // replay the exact persisted completion request with its original request_id and ZERO duplicate model calls!
        if (!resumeForcedReplan && journal.pending_completion && lease && this.reporter) {
          const pc = journal.pending_completion;
          const parsedTest = pc.test_report ? testReportArtifactSchema.safeParse(pc.test_report) : null;
          const parsedDelivery = pc.delivery ? deliveryReportArtifactSchema.safeParse(pc.delivery) : null;
          const versionsValid =
            pc.candidate_sha === curHead &&
            !resumeScope.inspection.dirty &&
            (pc.requirement_version === undefined || pc.requirement_version === requirement.requirement_version) &&
            (pc.task_definition_version === undefined || pc.task_definition_version === (requirement.task_definition_version ?? journal.task_definition_version));
          if (versionsValid && parsedTest?.success && parsedDelivery?.success) {
            await this.flushPendingMemoryWrites(repoRoot, journal, lease);
            try {
              await this.reporter.completeRunAtomically({
                journal,
                lease,
                testReport: parsedTest.data,
                delivery: parsedDelivery.data,
                summary: pc.summary,
                requestId: pc.request_id,
                completedSubtasks: pc.completed_subtasks as CompletedSubtaskCompletionItem[],
              });
              journal.state = 'completed';
              journal.completed_at = new Date().toISOString();
              journal.waiting_reason = null;
              journal.lease_id = null;
              journal.lease_epoch = null;
              journal.pending_completion = null;
              for (const st of journal.parallel_subtasks) {
                if (st.status === 'integrated') st.status = 'completed';
              }
              journal.delivery_report = parsedDelivery.data;
              saveRunJournal(repoRoot, journal);
              return { journal, delivery: parsedDelivery.data };
            } catch (replayErr) {
              if (!isTransientReporterError(replayErr)) {
                journal.pending_completion = null;
                saveRunJournal(repoRoot, journal);
                return pauseForUser(`Pending completion replay rejected by server: ${replayErr instanceof Error ? replayErr.message : String(replayErr)}`, isFatalFenceError(replayErr) ? 'recovery_required' : 'waiting_input');
              }
              // Section 7.5: Keep `finalizing` state & preserve lease/pending_completion on transient network error!
              journal.state = 'finalizing';
              journal.waiting_reason = `Pending completion still unconfirmed due to transient network error: ${replayErr instanceof Error ? replayErr.message : String(replayErr)}`;
              const waitDelivery = this.buildDeliveryReport(journal, lastChangedFiles, lastTestReport, lastAudit, implArtifacts);
              journal.delivery_report = waitDelivery;
              saveRunJournal(repoRoot, journal);
              return { journal, delivery: waitDelivery };
            }
          }
        }
      }

      const implementerRole = (entry.mode === 'start' ? entry.startParams.implementerRole : entry.resumeParams.implementerRole)
        ?? template.default_implementer_role;
      let needsPlanning = template.steps.includes('planning') && (!plan || resumeForcedReplan);
      let needsPlanReview = template.steps.includes('plan_review') && (!planReviewApproved || resumeForcedReplan);
      let needsImplementation = (template.steps.includes('implementing') || template.steps.includes('parallel_implementing')) && (!hasImplementedCurrentVersion || resumeForcedReplan);

      // R12 + R15: Single authoritative replan-invalidation helper called IMMEDIATELY whenever ANY stage consumes `replan`!
      const invalidateForReplan = () => {
        plan = null;
        planReviewApproved = false;
        hasImplementedCurrentVersion = false;
        pendingRepairMode = false;
        lastTestReport = null;
        lastAudit = null;
        previousAuditIssueSignature = '';
        needsPlanning = template.steps.includes('planning');
        needsPlanReview = template.steps.includes('plan_review');
        needsImplementation = template.steps.includes('implementing') || template.steps.includes('parallel_implementing');
      };

      const checkFenceOrControl = async (): Promise<'continue' | 'replan' | { stop: { journal: OrchestrationRunJournal; delivery: DeliveryReportArtifact } }> => {
        if (this.fatalFenceError) {
          return { stop: await pauseForUser(`Execution authority lost: ${this.fatalFenceError.message}`, 'recovery_required') };
        }
        const ctrl = await this.applyControlIfNeeded(repoRoot, journal!, requirement, lease);
        if (ctrl === 'paused' || ctrl === 'cancelled' || ctrl === 'recovery_required' || ctrl === 'waiting_input') {
          const delivery = this.buildDeliveryReport(journal!, lastChangedFiles, lastTestReport, lastAudit, implArtifacts);
          journal!.delivery_report = delivery;
          saveRunJournal(repoRoot, journal!);
          return { stop: { journal: journal!, delivery } };
        }
        if (ctrl === 'replan') {
          invalidateForReplan();
          return 'replan';
        }
        return 'continue';
      };

      // F5: If resuming from `finalizing` with valid verified test & audit on current versions & no replan, skip directly to Stage 5!
      if (entry.mode === 'resume' && !resumeForcedReplan && journal.state === 'finalizing' && lastTestReport && lastAudit) {
        needsPlanning = false;
        needsPlanReview = false;
        needsImplementation = false;
      }

      mainLoop: while (true) {
        const check = await checkFenceOrControl();
        if (typeof check === 'object') return check.stop;
        if (check === 'replan') {
          // invalidateForReplan() already executed inside checkFenceOrControl()
        }

        // ---- STAGE 1: PLANNING + PLAN REVIEW ----
        if (needsPlanning || needsPlanReview) {
          let planFeedback = '';
          while (true) {
            const loopCheck = await checkFenceOrControl();
            if (typeof loopCheck === 'object') return loopCheck.stop;
            if (loopCheck === 'replan') {
              planFeedback = '';
              continue mainLoop;
            }

            if (!plan || planFeedback) {
              const planStepAttempt = nextStepAttempt(journal, 'planning');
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
                attempt: planStepAttempt,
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

            const reviewStepAttempt = nextStepAttempt(journal, 'plan_review');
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
              attempt: reviewStepAttempt,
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
            return pauseForUser('Switchboard server is temporarily unreachable; pausing before dispatching write work.', 'waiting_input');
          }

          const hasPendingParallelSubtasks =
            journal.parallel_subtasks.length > 0 &&
            journal.parallel_subtasks.some(st => st.status !== 'integrated' && st.status !== 'completed');
          const useParallelWaves =
            template.steps.includes('parallel_implementing') &&
            (!pendingRepairMode || hasPendingParallelSubtasks);

          if (lease?.lease_id && this.reporter) {
            const stageAttempt = nextStepAttempt(journal, pendingRepairMode ? 'repairing' : 'implementing');
            await this.reporter.reportChangeStage({
              changeId: journal.change_id,
              lease,
              status: 'implementing',
              summary: `${pendingRepairMode ? 'Repairing' : 'Implementing'} via ${templateName} (attempt ${stageAttempt})`,
              branch: currentWorktree.branch_name,
            });
          }

          if (useParallelWaves) {
            if (!this.config.workspace.allow_checkpoint_commits) {
              return pauseForUser('parallel_split requires allow_checkpoint_commits: true to integrate subtask branches safely.', 'waiting_input');
            }
            journal.state = 'implementing';
            saveRunJournal(repoRoot, journal);
            await this.safeSync(journal);

            let split: ParallelSplitArtifact;
            if (hasPendingParallelSubtasks) {
              // Section 5.4: Reuse persisted parallel subtask plan on resume without re-calling planner!
              split = {
                summary: 'Resumed parallel subtask plan',
                subtasks: journal.parallel_subtasks.map(st => ({
                  subtask_id: st.subtask_id,
                  role: st.role,
                  title: st.title.includes(': ') ? st.title.slice(st.title.indexOf(': ') + 2) : st.title,
                  objective: st.objective,
                  allowed_write_paths: st.allowed_write_paths,
                  interface_contracts: [],
                  depends_on: st.depends_on,
                  criteria_indices: st.criteria_indices,
                })),
                integration_notes: '',
              };
            } else {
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
                attempt: nextStepAttempt(journal, 'planning', 'parallel-split'),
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
              split = splitRes.data;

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
            }

            // R08/F7: Coordinator releases main change primary lease before spawning parallel workers so project lease capacity (2) is respected!
            if (lease?.lease_id && this.reporter) {
              await this.reporter.releaseLease({ changeId: journal.change_id, lease });
              journal.lease_id = null;
              journal.lease_epoch = null;
              saveRunJournal(repoRoot, journal);
            }

            let pendingParallelStop: { journal: OrchestrationRunJournal; delivery: DeliveryReportArtifact } | null = null;
            const parallelRes = await executeParallelWaves({
              repoRoot,
              baseRepoRoot: baseline.repo_root,
              runId,
              journal,
              config: this.config,
              requirement,
              split,
              implementerRole,
              reporter: this.reporter,
              coordinatorLease: lease,
              activeSubtaskLeases: this.activeSubtaskLeases,
              existingWorktree: currentWorktree.branch_name.endsWith('-integrated') ? currentWorktree : undefined,
              runSubtaskModel: async ({ subtaskId, roleId, cwd: subCwd, prompt: subPrompt, allowedWritePaths }) => {
                const r = await this.runModelStep({
                  repoRoot,
                  journal: journal!,
                  phase: 'implementing',
                  attempt: nextStepAttempt(journal!, 'implementing', subtaskId),
                  subtaskId,
                  roleId,
                  cwd: subCwd,
                  prompt: subPrompt,
                  schema: implementationArtifactSchema,
                  schemaHint: '{ summary, changed_files_claimed, unresolved_items, used_feedback, recommended_test_ids, addressed_issue_ids }',
                  startedMs,
                  baseElapsedMs,
                  allowedWritePaths,
                });
                return r.ok ? { ok: true, data: r.data } : { ok: false, errorCode: r.errorCode, reason: r.reason };
              },
              checkControl: async () => {
                const chk = await checkFenceOrControl();
                if (typeof chk === 'object') {
                  pendingParallelStop = chk.stop;
                  return 'stop';
                }
                return chk;
              },
              hasLiveControl: () =>
                Boolean(this.liveControlSignal) ||
                readPendingControlCommands(repoRoot, journal!.run_id).some(
                  c => c.action === 'cancel' || c.action === 'pause' || c.action === 'correct',
                ),
              isStopUnconfirmed: () => this.stopUnconfirmed,
              interruptAllActive: () => this.interruptAllActive(),
              checkBudgetExceeded: () => this.checkBudget(journal!, startedMs, baseElapsedMs, false),
            });

            if (parallelRes.kind === 'control_stop') {
              if (pendingParallelStop) return pendingParallelStop;
              const delivery = this.buildDeliveryReport(journal, lastChangedFiles, lastTestReport, lastAudit, implArtifacts);
              return { journal, delivery };
            }
            if (parallelRes.kind === 'replan') {
              invalidateForReplan();
              continue mainLoop;
            }
            if (parallelRes.kind === 'pause') {
              return pauseForUser(parallelRes.reason, parallelRes.state ?? 'waiting_input');
            }

            implArtifacts.push(...parallelRes.implArtifacts);
            currentWorktree = parallelRes.worktree;
            journal.worktree_path = currentWorktree.worktree_path;
            journal.candidate_branch = currentWorktree.branch_name;
            journal.candidate_sha = parallelRes.integratedSha;

            // Re-claim coordinator primary lease on main change before testing & finalization (waiting gracefully on PROJECT_CAPACITY)
            if (lease && this.reporter) {
              const waitCb = makeCapacityWaitCallback(() => journal!, () => requirement);
              let reclaimAttempt = 0;
              while (true) {
                reclaimAttempt++;
                try {
                  await this.reporter.reclaimPrimaryLease({ changeId: journal.change_id, lease });
                  break;
                } catch (reclaimErr) {
                  if (isCapacityError(reclaimErr)) {
                    const decision = await waitCb({ attempt: reclaimAttempt, lease, error: reclaimErr });
                    if (decision === 'retry') continue;
                    if (decision === 'control_stop') {
                      const delivery = this.buildDeliveryReport(journal, lastChangedFiles, lastTestReport, lastAudit, implArtifacts);
                      journal.delivery_report = delivery;
                      saveRunJournal(repoRoot, journal);
                      return { journal, delivery };
                    }
                    if (decision === 'replan') {
                      invalidateForReplan();
                      continue mainLoop;
                    }
                    return pauseForUser('Unable to reclaim primary lease after parallel integration due to project capacity saturation; resume once a slot opens.', 'waiting_input');
                  }
                  throw reclaimErr;
                }
              }
              journal.lease_id = lease.lease_id ?? null;
              journal.lease_epoch = lease.lease_epoch ?? null;
              journal.waiting_reason = null;
            }
            saveRunJournal(repoRoot, journal);
          } else {
            // R11: Strictly separate normal implementation (and pause/resume retries!) from test/audit-triggered repair rounds!
            const isRepair = pendingRepairMode;
            const stepPhase = isRepair ? 'repairing' : 'implementing';
            const stepAttempt = nextStepAttempt(journal, stepPhase);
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
              phase: stepPhase,
              attempt: stepAttempt,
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

            const implScope = await verifyCandidateWorktreeScope({
              worktreePath: currentWorktree.worktree_path,
              baseSha: journal.base_sha,
              allowedWritePaths: journal.allowed_write_paths,
              denyWritePaths: this.config.workspace.deny_write_paths,
              stageLabel: 'post-implementation',
            });
            if (!implScope.ok) {
              return pauseForUser(implScope.reason, 'waiting_input');
            }
            const inspection = implScope.inspection;
            lastChangedFiles = inspection.changed_files;

            if (this.config.workspace.allow_checkpoint_commits && inspection.dirty) {
              const cp = await createCheckpointCommit({
                worktreePath: currentWorktree.worktree_path,
                baseSha: journal.base_sha,
                allowedWritePaths: journal.allowed_write_paths,
                denyWritePaths: this.config.workspace.deny_write_paths,
                message: isRepair ? `fix(orch): repair round ${Math.max(1, repairRound)}` : `feat(orch): implement ${requirement.title.slice(0, 72)}`,
              });
              journal.candidate_sha = cp.sha;
            } else {
              journal.candidate_sha = inspection.head_sha;
            }
            const fpAfterImpl = await computeWorktreeFingerprint(currentWorktree.worktree_path);
            journal.worktree_fingerprint = fpAfterImpl.fingerprint;
            saveRunJournal(repoRoot, journal);
            await afterStepHook?.(stepPhase, journal, currentWorktree.worktree_path);
          }

          needsImplementation = false;
          pendingRepairMode = false;
          lastTestReport = null;
          lastAudit = null;
          continue mainLoop;
        }

        // ---- STAGE 3: DETERMINISTIC LOCAL TESTS (F2 PER-CRITERION MAPPING, R04 PROCESS-GROUP ABORT, R06 SCOPE GATE) ----
        if (template.steps.includes('testing') && !lastTestReport) {
          const preTest = await checkFenceOrControl();
          if (typeof preTest === 'object') return preTest.stop;
          if (preTest === 'replan') continue mainLoop;

          // R06: Verify candidate worktree scope BEFORE running local tests!
          const preTestScope = await verifyCandidateWorktreeScope({
            worktreePath: currentWorktree.worktree_path,
            baseSha: journal.base_sha,
            allowedWritePaths: journal.allowed_write_paths,
            denyWritePaths: this.config.workspace.deny_write_paths,
            stageLabel: 'pre-test',
          });
          if (!preTestScope.ok) {
            return pauseForUser(preTestScope.reason, 'waiting_input');
          }
          lastChangedFiles = preTestScope.inspection.changed_files;

          const testStepAttempt = nextStepAttempt(journal, 'testing');
          journal.state = 'testing';
          saveRunJournal(repoRoot, journal);
          await this.safeSync(journal);

          if (lease?.lease_id && this.reporter) {
            await this.reporter.reportChangeStage({
              changeId: journal.change_id,
              lease,
              status: 'verifying',
              summary: `Running local deterministic tests (attempt ${testStepAttempt})`,
              branch: currentWorktree.branch_name,
            });
          }

          const testStepStart = Date.now();
          const testStep: RunStepRecord = {
            id: randomUUID(),
            run_epoch: journal.run_epoch,
            phase: 'testing',
            attempt: testStepAttempt,
            subtask_id: '',
            role: 'local_test_runner',
            provider_id: 'local',
            runtime_kind: 'deterministic_process',
            requested_model: 'local-test-runner',
            actual_model: 'local-test-runner',
            model_verified: true,
            input_version: requirement.requirement_version,
            task_definition_version: journal.task_definition_version,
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
          const runPromise = runApprovedTestCommands({
            worktreePath: currentWorktree.worktree_path,
            commands: selectedTestCmds,
            criteriaIndices: requirement.acceptance.map(a => a.index),
            criterionCommandMap: this.buildCriterionCommandMap(plan),
            signal: abortCtrl.signal,
          });
          this.activeTestPromise = runPromise;
          try {
            testReport = await runPromise;
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (/STOP_UNCONFIRMED/i.test(msg)) {
              this.stopUnconfirmed = true;
            }
            testStep.status = 'interrupted';
            testStep.duration_ms = Date.now() - testStepStart;
            testStep.completed_at = new Date().toISOString();
            testStep.failure_code = this.stopUnconfirmed ? 'stop_unconfirmed' : 'interrupted';
            testStep.failure_message = msg;
            saveRunJournal(repoRoot, journal);
            await this.safeSync(journal, testStep).catch(() => {});
            const postAbort = await checkFenceOrControl();
            if (typeof postAbort === 'object') return postAbort.stop;
            if (postAbort === 'replan') continue mainLoop;
            return pauseForUser(`Local tests interrupted: ${msg}`, this.stopUnconfirmed ? 'recovery_required' : 'waiting_input');
          } finally {
            this.activeTestAbort = null;
            this.activeTestPromise = null;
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
            pendingRepairMode = true;
            needsImplementation = true;
            continue mainLoop;
          }
        }

        // ---- STAGE 4: INDEPENDENT READ-ONLY CODE AUDIT ----
        if (template.steps.includes('code_review') && !lastAudit) {
          const preAudit = await checkFenceOrControl();
          if (typeof preAudit === 'object') return preAudit.stop;
          if (preAudit === 'replan') continue mainLoop;

          const auditStepAttempt = nextStepAttempt(journal, 'code_review');
          journal.state = 'code_review';
          saveRunJournal(repoRoot, journal);
          await this.safeSync(journal);

          // R06: Verify candidate worktree scope BEFORE code audit (NEVER ignore violations!)
          const auditScope = await verifyCandidateWorktreeScope({
            worktreePath: currentWorktree.worktree_path,
            baseSha: journal.base_sha,
            allowedWritePaths: journal.allowed_write_paths,
            denyWritePaths: this.config.workspace.deny_write_paths,
            stageLabel: 'pre-audit',
          });
          if (!auditScope.ok) {
            return pauseForUser(auditScope.reason, 'waiting_input');
          }
          const diffInfo = auditScope.inspection;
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
            attempt: auditStepAttempt,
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
            pendingRepairMode = true;
            needsImplementation = true;
            continue mainLoop;
          }
        }

        // ---- STAGE 5: FINAL CONSISTENCY CHECK, R06 SCOPE GATE, F6 NO-COMMIT DELIVERY, F3/R09 ATOMIC COMPLETION ----
        const preFinalize = await checkFenceOrControl();
        if (typeof preFinalize === 'object') return preFinalize.stop;
        if (preFinalize === 'replan') continue mainLoop;

        // R06: Authoritative final scope gate across BOTH committed & uncommitted changes!
        const finalScope = await verifyCandidateWorktreeScope({
          worktreePath: currentWorktree.worktree_path,
          baseSha: journal.base_sha,
          allowedWritePaths: journal.allowed_write_paths,
          denyWritePaths: this.config.workspace.deny_write_paths,
          stageLabel: 'finalization',
        });
        if (!finalScope.ok) {
          return pauseForUser(finalScope.reason, 'waiting_input');
        }
        lastChangedFiles = finalScope.inspection.changed_files;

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
        if (lastAudit && lastAudit.reviewed_sha !== finalHead) {
          const staleSha = lastAudit.reviewed_sha;
          lastAudit = null;
          appendRunEvent(journal, 'verification.invalidated', 'git_fact', { reason: `HEAD ${finalHead} diverged from audited SHA ${staleSha}` });
          saveRunJournal(repoRoot, journal);
          continue mainLoop;
        }

        // F3/Section 5.3/R09: Persist `finalizing`, stable `finalize_request_id`, FULL completion request payload (including completed_subtasks), and pending memory writes BEFORE server completion!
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

        // R09 + Section 7.3: Build domain-compliant completion payloads for every integrated parallel child subtask!
        // NEVER fall back to criteria_evidence[0] when a subtask's criterion lacks exact verified passing evidence!
        const completedSubtasks: CompletedSubtaskCompletionItem[] = [];
        if (lastTestReport && journal.parallel_subtasks.length > 0) {
          const cmdSummary = lastTestReport.commands.map(c => c.command_display).join(' && ').slice(0, 200);
          for (const st of journal.parallel_subtasks) {
            if (st.status !== 'integrated' || !st.change_id || !st.change_version || !st.subtask_sha) continue;
            // If a post-integration repair commit advanced finalHead, keep server subtask binding synchronized with finalHead
            if (st.integrated_sha !== finalHead && lease && this.reporter) {
              st.integrated_sha = finalHead;
              await this.reporter.bindSubtaskToRun({
                journal,
                lease,
                subtaskId: st.subtask_id,
                changeId: st.change_id,
                status: 'integrated',
                subtaskSha: st.subtask_sha,
                integratedSha: finalHead,
              });
            }
            const criteria: CompletedSubtaskCompletionItem['verification']['criteria'] = [];
            for (let subIdx = 0; subIdx < st.criteria_indices.length; subIdx++) {
              const goalIdx = st.criteria_indices[subIdx]!;
              const matchedEv = lastTestReport.criteria_evidence.find(c => c.criterion_index === goalIdx);
              if (!matchedEv || !matchedEv.passed || !matchedEv.evidence.trim()) {
                return pauseForUser(
                  `Subtask "${st.subtask_id}" acceptance criterion #${goalIdx} lacks verified passing evidence in the integrated test report; refusing to substitute unrelated criteria evidence.`,
                  'waiting_input',
                );
              }
              criteria.push({
                index: subIdx,
                passed: true,
                evidence: `${matchedEv.evidence} [subtask_sha=${st.subtask_sha.slice(0, 12)}, integrated_sha=${finalHead.slice(0, 12)}]`,
              });
            }
            completedSubtasks.push({
              change_id: st.change_id,
              expected_version: st.change_version,
              subtask_sha: st.subtask_sha,
              summary: st.summary ?? `Parallel subtask ${st.subtask_id} integrated into ${finalHead.slice(0, 12)}`,
              verification: {
                head_sha: finalHead,
                command: cmdSummary,
                result: 'passed',
                definition_version: st.definition_version ?? 1,
                goal_definition_version: st.goal_definition_version ?? (lease?.goal_definition_version ?? requirement.requirement_version),
                criteria,
              },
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
          candidate_branch: journal.candidate_branch,
          summary: completionSummary,
          expected_change_version: lease?.change_version,
          requirement_version: journal.requirement_version,
          task_definition_version: journal.task_definition_version,
          test_report: lastTestReport ? (lastTestReport as unknown as Record<string, unknown>) : undefined,
          delivery: pendingDelivery as unknown as Record<string, unknown>,
          completed_subtasks: completedSubtasks.map(cs => ({
            change_id: cs.change_id,
            expected_version: cs.expected_version,
            subtask_sha: cs.subtask_sha,
            summary: cs.summary,
            verification: cs.verification as unknown as Record<string, unknown>,
          })),
          created_at: new Date().toISOString(),
        };
        saveRunJournal(repoRoot, journal);

        // Flush memory writes BEFORE completeRunAtomically (while lease & session are still active!)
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
                completedSubtasks: completedSubtasks.length ? completedSubtasks : undefined,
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

        // ONLY NOW (after server confirmed!) mark local journal & integrated subtasks `completed`
        journal.state = 'completed';
        journal.completed_at = new Date().toISOString();
        journal.waiting_reason = null;
        journal.pending_completion = null;
        for (const st of journal.parallel_subtasks) {
          if (st.status === 'integrated') st.status = 'completed';
        }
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
      if (journal && !['completed', 'cancelled', 'failed', 'paused', 'waiting_input', 'recovery_required', 'finalizing'].includes(journal.state)) {
        const isWait =
          (err instanceof AdapterError && ['quota_exhausted', 'not_authenticated', 'model_unavailable', 'model_mismatch', 'policy_blocked'].includes(err.code)) ||
          isTransientReporterError(err) ||
          journal.pending_resume !== null;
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
        if (!journal.pending_resume) {
          await this.safeSync(journal).catch(() => {});
        }
      }
      throw err;
    } finally {
      stopMonitors?.();
      if (lease && this.reporter) {
        // Section 7.5: When stop is unconfirmed or run is in `finalizing` / `recovery_required`,
        // NEVER release leases OR call `closeSession` (which releases all leases for that session on the server)!
        const preserveAuthority = this.stopUnconfirmed || journal?.state === 'finalizing' || journal?.state === 'recovery_required';
        if (preserveAuthority) {
          this.reporter.disconnectTransportOnly();
        } else {
          if (journal?.lease_id) {
            await this.reporter.releaseLease({ changeId: journal.change_id, lease }).catch(() => {});
            journal.lease_id = null;
            journal.lease_epoch = null;
          }
          await this.reporter.closeSession(lease, journal?.state === 'failed' ? 'error' : 'stopped').catch(() => {});
        }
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
