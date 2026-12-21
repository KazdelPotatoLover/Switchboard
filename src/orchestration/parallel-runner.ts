import { intersectWriteScopes, type OrchestrationConfig } from './config.js';
import type { OrchestrationRunJournal, ParallelSubtaskState } from './journal.js';
import { saveRunJournal } from './journal.js';
import { integrateParallelBranches, scheduleSubtaskWaves } from './parallel.js';
import {
  isCapacityError,
  SubtaskCapacityError,
  type OrchestrationServerReporter,
  type ServerLeaseHandle,
  type SubtaskLeaseHandle,
} from './server-reporter.js';
import {
  implementationArtifactSchema,
  type ImplementationArtifact,
  type ParallelSplitArtifact,
  type RequirementSnapshot,
} from './types.js';
import {
  createCheckpointCommit,
  createRunWorktree,
  verifyCandidateWorktreeScope,
  type ManagedWorktree,
} from './workspace.js';

export type ParallelRunnerOutcome =
  | { kind: 'completed'; worktree: ManagedWorktree; integratedSha: string; implArtifacts: ImplementationArtifact[] }
  | { kind: 'pause'; reason: string; state?: 'waiting_input' | 'failed' | 'recovery_required' }
  | { kind: 'control_stop' }
  | { kind: 'replan' };

export type ParallelModelStepRunner = (params: {
  subtaskId: string;
  roleId: string;
  cwd: string;
  prompt: string;
  allowedWritePaths: string[];
}) => Promise<{ ok: true; data: ImplementationArtifact } | { ok: false; errorCode: string; reason: string }>;

/**
 * Capacity-aware, lease-safe parallel wave scheduler (R08 + R09 + F7).
 * - Respects real project capacity without modifying server concurrency limits.
 * - Gracefully degrades to bounded/serial execution on PROJECT_CAPACITY (and waits with backoff when 0 slots are free).
 * - Never duplicates proposed subtask changes on retry/resume.
 * - Registers active subtask leases for continuous background heartbeats & lease renewal.
 * - On any failure/cancellation, waits for all running workers to settle BEFORE releasing leases or cleaning up.
 * - Transitions succeeded subtasks to `verifying` (NOT `abandoned`!) for atomic domain-validated completion in Stage 5.
 */
export async function executeParallelWaves(params: {
  repoRoot: string;
  baseRepoRoot: string;
  runId: string;
  journal: OrchestrationRunJournal;
  config: OrchestrationConfig;
  requirement: RequirementSnapshot;
  split: ParallelSplitArtifact;
  implementerRole: string;
  reporter?: OrchestrationServerReporter;
  coordinatorLease?: ServerLeaseHandle;
  activeSubtaskLeases: Map<string, SubtaskLeaseHandle>;
  existingWorktree?: ManagedWorktree;
  runSubtaskModel: ParallelModelStepRunner;
  checkControl: () => Promise<'continue' | 'replan' | 'stop'>;
  hasLiveControl: () => boolean;
  getLivePolicyViolation?: () => string | null;
  refreshWorkspacePolicy?: (stageLabel: string) => { ok: true; effectiveRunScope: string[]; denyWritePaths: string[] } | { ok: false; reason: string };
  isStopUnconfirmed: () => boolean;
  interruptAllActive: () => Promise<boolean>;
  checkBudgetExceeded: () => string | null;
  capacityWaitTimeoutMs?: number;
}): Promise<ParallelRunnerOutcome> {
  const {
    repoRoot,
    baseRepoRoot,
    runId,
    journal,
    config,
    requirement,
    split,
    implementerRole,
    reporter,
    coordinatorLease,
    activeSubtaskLeases,
    runSubtaskModel,
    checkControl,
    hasLiveControl,
    getLivePolicyViolation,
    refreshWorkspacePolicy,
    isStopUnconfirmed,
    interruptAllActive,
    checkBudgetExceeded,
  } = params;

  const resolveLatestPolicy = (stageLabel: string): { ok: true; effectiveRunScope: string[]; denyWritePaths: string[] } | { ok: false; reason: string } => {
    if (refreshWorkspacePolicy) return refreshWorkspacePolicy(stageLabel);
    return {
      ok: true,
      effectiveRunScope: [...journal.allowed_write_paths],
      denyWritePaths: [...config.workspace.deny_write_paths],
    };
  };

  const resolveSubtaskEffectiveScope = (
    st: ParallelSubtaskState,
    effectiveRunScope: string[],
    denyWritePaths: string[],
  ): { ok: true; paths: string[] } | { ok: false; reason: string } => {
    const auth = st.authorized_write_paths ?? (st.allowed_write_paths.length > 0 ? [...st.allowed_write_paths] : []);
    if (auth.length === 0) {
      return { ok: false, reason: `Parallel subtask "${st.subtask_id}" has empty authorized write scope.` };
    }
    const effective = intersectWriteScopes(auth, effectiveRunScope, denyWritePaths);
    st.allowed_write_paths = effective;
    if (effective.length === 0) {
      return {
        ok: false,
        reason: `Parallel subtask "${st.subtask_id}" effective write scope became empty after intersecting with current workspace permissions.`,
      };
    }
    return { ok: true, paths: effective };
  };

  const cleanupSubtaskLease = async (
    subtaskId: string,
    subLease: SubtaskLeaseHandle | null,
    mode: 'released' | 'abandoned' = 'released',
  ): Promise<void> => {
    if (!subLease || !reporter) return;
    activeSubtaskLeases.delete(subtaskId);
    // Section 7.5: Never release a subtask lease if writer process stop could not be confirmed!
    if (isStopUnconfirmed()) return;
    await reporter.releaseAndCloseSubtask(subLease, mode).catch(() => {});
  };

  const syncSubtaskBinding = async (
    st: ParallelSubtaskState,
    status: 'bound' | 'verifying' | 'integrated' | 'abandoned',
    subtaskSha?: string | null,
    integratedSha?: string | null,
  ): Promise<void> => {
    if (!reporter || !coordinatorLease || !st.change_id) return;
    await reporter.bindSubtaskToRun({
      journal,
      lease: coordinatorLease,
      subtaskId: st.subtask_id,
      changeId: st.change_id,
      status,
      subtaskSha,
      integratedSha,
    });
  };

  const waves = scheduleSubtaskWaves(split, 2);
  if (waves.length === 0) {
    return { kind: 'pause', reason: 'Parallel split produced no schedulable waves' };
  }

  // Initialize or reconcile durable journal.parallel_subtasks (never recreating completed/integrated subtasks on resume!)
  const byId = new Map<string, ParallelSubtaskState>(journal.parallel_subtasks.map(st => [st.subtask_id, st]));
  for (const sub of split.subtasks) {
    if (!byId.has(sub.subtask_id)) {
      const rec: ParallelSubtaskState = {
        subtask_id: sub.subtask_id,
        title: `${sub.subtask_id}: ${sub.title}`,
        objective: sub.objective,
        role: config.roles[sub.role] ? sub.role : implementerRole,
        authorized_write_paths: [...sub.allowed_write_paths],
        allowed_write_paths: [...sub.allowed_write_paths],
        criteria_indices: [...sub.criteria_indices],
        depends_on: [...sub.depends_on],
        change_id: null,
        change_version: null,
        definition_version: null,
        goal_definition_version: null,
        branch_name: null,
        subtask_sha: null,
        integrated_sha: null,
        summary: null,
        status: 'pending',
      };
      journal.parallel_subtasks.push(rec);
      byId.set(sub.subtask_id, rec);
    }
  }
  saveRunJournal(repoRoot, journal);

  let cumulativeSha = journal.candidate_sha ?? journal.base_sha;
  let cumulativeWt: ManagedWorktree | undefined = params.existingWorktree;
  const implArtifacts: ImplementationArtifact[] = [];
  const capacityWaitTimeoutMs = params.capacityWaitTimeoutMs ?? Number(process.env.SWITCHBOARD_ORCH_CAPACITY_WAIT_MS ?? 120_000);

  for (const wave of waves) {
    const preWave = await checkControl();
    if (preWave === 'stop') return { kind: 'control_stop' };
    if (preWave === 'replan') return { kind: 'replan' };

    // Filter out subtasks already integrated from a previous epoch/resume!
    const remainingInWave = wave.filter(sub => {
      const st = byId.get(sub.subtask_id);
      return !st || (st.status !== 'integrated' && st.status !== 'completed');
    });
    if (remainingInWave.length === 0) continue;

    // Query live available project slots if connected
    let concurrencyLimit = remainingInWave.length;
    if (reporter) {
      try {
        const insp = await reporter.inspectRun({ runId, changeId: journal.change_id });
        if (insp.project_capacity) {
          concurrencyLimit = Math.max(1, Math.min(remainingInWave.length, insp.project_capacity.available_slots || 1));
        }
      } catch {
        // Proceed with dynamic PROJECT_CAPACITY handling
      }
    }

    type WorkerOutcome =
      | { ok: true; subtaskId: string; branchName: string; sha: string; summary: string }
      | { ok: false; kind: 'capacity'; subtask: ParallelSplitArtifact['subtasks'][number] }
      | { ok: false; kind: 'interrupted'; subtaskId: string; reason: string }
      | { ok: false; kind: 'fatal'; subtaskId: string; reason: string; state?: 'waiting_input' | 'recovery_required' };

    const queue = [...remainingInWave];
    const inFlight = new Map<string, Promise<WorkerOutcome>>();
    const completedWave: { subtaskId: string; branchName: string; sha: string; summary: string }[] = [];
    let abortingWaveReason: { reason: string; state?: 'waiting_input' | 'recovery_required' } | null = null;
    let interruptedBySignal = false;
    let controlStopped = false;
    let replanRequested = false;
    let capacityWaitStartedMs: number | null = null;

    const launchSubtask = (subtask: ParallelSplitArtifact['subtasks'][number]): Promise<WorkerOutcome> => (async (): Promise<WorkerOutcome> => {
      const st = byId.get(subtask.subtask_id)!;
      let subLease: SubtaskLeaseHandle | null = null;

      // Section 6.5: Wrap ALL subtask operations (including resumed `verifying` worktree check & binding sync)
      // inside try/catch so exceptions NEVER bypass Promise.race or orphan sibling writers/leases!
      try {
        const preLaunchPol = resolveLatestPolicy(`parallel subtask "${subtask.subtask_id}" start`);
        if (!preLaunchPol.ok) {
          return { ok: false, kind: 'fatal', subtaskId: subtask.subtask_id, reason: preLaunchPol.reason, state: 'waiting_input' };
        }
        const subScopeInit = resolveSubtaskEffectiveScope(st, preLaunchPol.effectiveRunScope, preLaunchPol.denyWritePaths);
        if (!subScopeInit.ok) {
          saveRunJournal(repoRoot, journal);
          return { ok: false, kind: 'fatal', subtaskId: subtask.subtask_id, reason: subScopeInit.reason, state: 'waiting_input' };
        }

        // R10 + Section 5.4 + R21: If subtask already finished implementation & committed before pause/crash,
        // re-verify its worktree against CURRENT effective narrowed scope before reusing (NEVER re-run model unnecessarily!).
        if (st.status === 'verifying' && st.branch_name && st.subtask_sha) {
          const subWt = await createRunWorktree({
            repoRoot: baseRepoRoot,
            worktreesDir: config.workspace.worktrees_dir,
            branchPrefix: config.workspace.branch_prefix,
            runId,
            subtaskId: subtask.subtask_id,
            baseSha: cumulativeSha,
          });
          const resumeSubScope = await verifyCandidateWorktreeScope({
            worktreePath: subWt.worktree_path,
            baseSha: cumulativeSha,
            allowedWritePaths: subScopeInit.paths,
            denyWritePaths: preLaunchPol.denyWritePaths,
            stageLabel: `resumed parallel subtask "${subtask.subtask_id}"`,
          });
          if (!resumeSubScope.ok) {
            return { ok: false, kind: 'fatal', subtaskId: subtask.subtask_id, reason: resumeSubScope.reason, state: 'waiting_input' };
          }
          await syncSubtaskBinding(st, 'verifying', st.subtask_sha, null);
          return {
            ok: true,
            subtaskId: subtask.subtask_id,
            branchName: st.branch_name,
            sha: st.subtask_sha,
            summary: st.summary ?? st.title,
          };
        }

        if (reporter) {
          try {
            subLease = await reporter.openSubtaskLease({
              projectId: requirement.project_id,
              goalId: requirement.goal_id,
              workflowRunId: runId,
              subtaskId: subtask.subtask_id,
              title: st.title,
              taskAcceptance: subtask.criteria_indices.map(i => requirement.acceptance[i]?.text ?? subtask.objective),
              goalCriteriaIndices: subtask.criteria_indices.map(i=>requirement.acceptance[i]?.goal_criterion_index ?? i),
              allowedWritePaths: st.allowed_write_paths,
              existingChangeId: st.change_id,
              existingChangeVersion: st.change_version,
            });
            st.change_id = subLease.change_id;
            st.change_version = subLease.change_version;
            st.definition_version = subLease.definition_version;
            st.goal_definition_version = subLease.goal_definition_version;
            st.status = 'running';
            activeSubtaskLeases.set(subtask.subtask_id, subLease);
            await syncSubtaskBinding(st, 'bound', null, null);
            saveRunJournal(repoRoot, journal);
          } catch (err) {
            if (err instanceof SubtaskCapacityError && err.proposedChange) {
              st.change_id = err.proposedChange.change_id;
              st.change_version = err.proposedChange.change_version;
              st.definition_version = err.proposedChange.definition_version;
              st.goal_definition_version = err.proposedChange.goal_definition_version;
              await syncSubtaskBinding(st, 'bound', null, null).catch(() => {});
              saveRunJournal(repoRoot, journal);
            }
            if (isCapacityError(err)) {
              return { ok: false, kind: 'capacity', subtask };
            }
            throw err;
          }
        } else {
          st.status = 'running';
          saveRunJournal(repoRoot, journal);
        }

        const subWt = await createRunWorktree({
          repoRoot: baseRepoRoot,
          worktreesDir: config.workspace.worktrees_dir,
          branchPrefix: config.workspace.branch_prefix,
          runId,
          subtaskId: subtask.subtask_id,
          baseSha: cumulativeSha,
        });
        st.branch_name = subWt.branch_name;
        saveRunJournal(repoRoot, journal);

        const subPrompt = [
          'TASK: Implement assigned parallel subtask and return IMPLEMENTATION_ARTIFACT in strict JSON.',
          `Upstream Base SHA (includes completed dependencies): ${cumulativeSha}`,
          `Requirement:\n${JSON.stringify(requirement)}`,
          `Subtask:\n${JSON.stringify({ ...subtask, allowed_write_paths: st.allowed_write_paths })}`,
          'Return ONLY JSON matching: { summary, changed_files_claimed, unresolved_items, used_feedback, recommended_test_ids, addressed_issue_ids }.',
        ].join('\n\n');

        const subRes = await runSubtaskModel({
          subtaskId: subtask.subtask_id,
          roleId: st.role,
          cwd: subWt.worktree_path,
          prompt: subPrompt,
          allowedWritePaths: st.allowed_write_paths,
        });

        // R21 + Scenario Q: Check if live workspace policy changed while this subtask was writing!
        const livePolicyErr = getLivePolicyViolation?.();
        if (livePolicyErr) {
          await cleanupSubtaskLease(subtask.subtask_id, subLease, 'released');
          subLease = null;
          st.status = 'pending';
          saveRunJournal(repoRoot, journal);
          return { ok: false, kind: 'fatal', subtaskId: subtask.subtask_id, reason: livePolicyErr, state: 'waiting_input' };
        }

        // R13 + R16: User control interruptions MUST NOT be misclassified as fatal subtask failures!
        if (!subRes.ok) {
          await cleanupSubtaskLease(subtask.subtask_id, subLease, 'released');
          subLease = null;
          if (subRes.errorCode === 'interrupted' || hasLiveControl()) {
            st.status = 'pending';
            saveRunJournal(repoRoot, journal);
            return { ok: false, kind: 'interrupted', subtaskId: subtask.subtask_id, reason: subRes.reason };
          }
          st.status = 'failed';
          saveRunJournal(repoRoot, journal);
          return {
            ok: false,
            kind: 'fatal',
            subtaskId: subtask.subtask_id,
            reason: `Subtask ${subtask.subtask_id} failed (${subRes.errorCode}): ${subRes.reason}`,
          };
        }

        // Discard late model completion if user cancel/pause/correct arrived concurrently!
        if (hasLiveControl()) {
          await cleanupSubtaskLease(subtask.subtask_id, subLease, 'released');
          subLease = null;
          st.status = 'pending';
          saveRunJournal(repoRoot, journal);
          return { ok: false, kind: 'interrupted', subtaskId: subtask.subtask_id, reason: 'Interrupted by user control' };
        }

        const parsedImpl = implementationArtifactSchema.parse(subRes.data);
        implArtifacts.push(parsedImpl);

        // R06 + R10 + R21: Reload LATEST workspace policy before checking post-implementation scope & committing!
        const postImplPol = resolveLatestPolicy(`parallel subtask "${subtask.subtask_id}" post-implementation`);
        if (!postImplPol.ok) {
          await cleanupSubtaskLease(subtask.subtask_id, subLease, 'released');
          subLease = null;
          st.status = 'pending';
          saveRunJournal(repoRoot, journal);
          return { ok: false, kind: 'fatal', subtaskId: subtask.subtask_id, reason: postImplPol.reason, state: 'waiting_input' };
        }
        const postSubScope = resolveSubtaskEffectiveScope(st, postImplPol.effectiveRunScope, postImplPol.denyWritePaths);
        if (!postSubScope.ok) {
          await cleanupSubtaskLease(subtask.subtask_id, subLease, 'released');
          subLease = null;
          st.status = 'pending';
          saveRunJournal(repoRoot, journal);
          return { ok: false, kind: 'fatal', subtaskId: subtask.subtask_id, reason: postSubScope.reason, state: 'waiting_input' };
        }

        const scopeCheck = await verifyCandidateWorktreeScope({
          worktreePath: subWt.worktree_path,
          baseSha: cumulativeSha,
          allowedWritePaths: postSubScope.paths,
          denyWritePaths: postImplPol.denyWritePaths,
          stageLabel: `parallel subtask "${subtask.subtask_id}"`,
        });
        if (!scopeCheck.ok) {
          await cleanupSubtaskLease(subtask.subtask_id, subLease, 'released');
          subLease = null;
          st.status = 'failed';
          saveRunJournal(repoRoot, journal);
          return { ok: false, kind: 'fatal', subtaskId: subtask.subtask_id, reason: scopeCheck.reason, state: 'waiting_input' };
        }

        // Respect allow_checkpoint_commits (F6/R06)!
        if (!config.workspace.allow_checkpoint_commits && scopeCheck.inspection.dirty) {
          await cleanupSubtaskLease(subtask.subtask_id, subLease, 'released');
          subLease = null;
          st.status = 'verifying';
          saveRunJournal(repoRoot, journal);
          return {
            ok: false,
            kind: 'fatal',
            subtaskId: subtask.subtask_id,
            reason: `Parallel subtask "${subtask.subtask_id}" produced uncommitted edits on branch "${subWt.branch_name}" while allow_checkpoint_commits=false; commit manually before integrating.`,
            state: 'waiting_input',
          };
        }

        const commitRes = await createCheckpointCommit({
          worktreePath: subWt.worktree_path,
          baseSha: cumulativeSha,
          allowedWritePaths: postSubScope.paths,
          denyWritePaths: postImplPol.denyWritePaths,
          message: `feat(orch): ${subtask.subtask_id} - ${subtask.title}`,
        });

        st.subtask_sha = commitRes.sha;
        st.summary = parsedImpl.summary;
        st.status = 'verifying';

        // R09: Transition succeeded subtask to `verifying` and release its slot cleanly (NEVER `abandoned`!)
        if (subLease && reporter) {
          activeSubtaskLeases.delete(subtask.subtask_id);
          const { changeVersion } = await reporter.reportSubtaskVerifying(subLease, {
            summary: parsedImpl.summary,
            branch: subWt.branch_name,
          });
          st.change_version = changeVersion;
          subLease = null;
        }
        await syncSubtaskBinding(st, 'verifying', commitRes.sha, null);
        saveRunJournal(repoRoot, journal);

        return { ok: true, subtaskId: subtask.subtask_id, branchName: subWt.branch_name, sha: commitRes.sha, summary: parsedImpl.summary };
      } catch (err) {
        await cleanupSubtaskLease(subtask.subtask_id, subLease, 'released');
        subLease = null;
        if (hasLiveControl()) {
          st.status = 'pending';
          saveRunJournal(repoRoot, journal);
          return { ok: false, kind: 'interrupted', subtaskId: subtask.subtask_id, reason: 'Interrupted by user control' };
        }
        st.status = 'failed';
        saveRunJournal(repoRoot, journal);
        return {
          ok: false,
          kind: 'fatal',
          subtaskId: subtask.subtask_id,
          reason: `Subtask ${subtask.subtask_id} threw error: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    })();

    // Section 6.5: Guarantee all in-flight workers are interrupted & settled even on unexpected errors!
    try {
      // Bounded worker-pool scheduling loop with graceful capacity waiting & full settle on abort/failure
      while ((queue.length > 0 || inFlight.size > 0) && !abortingWaveReason && !interruptedBySignal && !controlStopped && !replanRequested) {
        const ctrl = await checkControl();
        if (ctrl === 'stop') {
          controlStopped = true;
          break;
        }
        if (ctrl === 'replan') {
          replanRequested = true;
          break;
        }
        const livePol = getLivePolicyViolation?.();
        if (livePol) {
          abortingWaveReason = { reason: livePol, state: 'waiting_input' };
          break;
        }
        const budgetErr = checkBudgetExceeded();
        if (budgetErr) {
          abortingWaveReason = { reason: budgetErr, state: 'waiting_input' };
          break;
        }

        // Fill up to concurrencyLimit
        while (queue.length > 0 && inFlight.size < concurrencyLimit) {
          const nextSub = queue.shift()!;
          const p = launchSubtask(nextSub);
          inFlight.set(nextSub.subtask_id, p);
        }

        if (inFlight.size === 0) break;

        // Wait for ANY in-flight worker to finish
        const [finishedId, outcome] = await Promise.race(
          [...inFlight.entries()].map(async ([id, p]) => [id, await p] as const),
        );
        inFlight.delete(finishedId);

        if (outcome.ok) {
          capacityWaitStartedMs = null;
          completedWave.push({
            subtaskId: outcome.subtaskId,
            branchName: outcome.branchName,
            sha: outcome.sha,
            summary: outcome.summary,
          });
        } else if (outcome.kind === 'capacity') {
          // Re-queue without duplicating subtask!
          queue.unshift(outcome.subtask);
          if (inFlight.size > 0) {
            // Degrade concurrency to active count; will retry as soon as an in-flight worker releases its slot!
            concurrencyLimit = Math.max(1, inFlight.size);
          } else {
            // 0 free slots across the entire project right now -> wait with bounded backoff, respecting cancel/pause/budget!
            concurrencyLimit = 1;
            if (capacityWaitStartedMs === null) capacityWaitStartedMs = Date.now();
            if (Date.now() - capacityWaitStartedMs >= capacityWaitTimeoutMs) {
              abortingWaveReason = {
                reason: `Project capacity saturated (0 available primary task slots after waiting ${Math.round(capacityWaitTimeoutMs / 1000)}s); pausing cleanly until a slot is released.`,
                state: 'waiting_input',
              };
              break;
            }
            await new Promise(r => setTimeout(r, 200));
          }
        } else if (outcome.kind === 'interrupted') {
          interruptedBySignal = true;
          break;
        } else {
          abortingWaveReason = { reason: outcome.reason, state: outcome.state };
          break;
        }
      }
    } finally {
      if (inFlight.size > 0) {
        const confirmed = await interruptAllActive();
        await Promise.allSettled([...inFlight.values()]);
        inFlight.clear();
        if (!confirmed || isStopUnconfirmed()) {
          abortingWaveReason = { reason: 'Unable to confirm parallel worker process stopped', state: 'recovery_required' };
        }
      }
    }

    if (abortingWaveReason?.state === 'recovery_required' || isStopUnconfirmed()) {
      return { kind: 'pause', reason: abortingWaveReason?.reason ?? 'Unable to confirm parallel worker process stopped', state: 'recovery_required' };
    }

    // R13 + R16: ALWAYS drain pending user control commands after workers settle so pause/cancel/correct
    // are consumed cleanly on the FIRST try instead of being left in `accepted` behind `waiting_input`!
    if (controlStopped) return { kind: 'control_stop' };
    if (replanRequested) return { kind: 'replan' };
    const settleCtrl = await checkControl();
    if (settleCtrl === 'stop') return { kind: 'control_stop' };
    if (settleCtrl === 'replan') return { kind: 'replan' };

    if (interruptedBySignal) {
      return {
        kind: 'pause',
        reason: 'Parallel subtask execution interrupted',
        state: isStopUnconfirmed() ? 'recovery_required' : 'waiting_input',
      };
    }
    if (abortingWaveReason) {
      return { kind: 'pause', reason: abortingWaveReason.reason, state: abortingWaveReason.state };
    }

    // R21 + Scenario Q: Reload LATEST workspace policy & re-check ALL completed wave subtask worktrees BEFORE integrating!
    const preIntPol = resolveLatestPolicy('pre-parallel-integration');
    if (!preIntPol.ok) {
      return { kind: 'pause', reason: preIntPol.reason, state: 'waiting_input' };
    }
    for (const c of completedWave) {
      const st = byId.get(c.subtaskId);
      if (!st) continue;
      const reScope = resolveSubtaskEffectiveScope(st, preIntPol.effectiveRunScope, preIntPol.denyWritePaths);
      if (!reScope.ok) {
        saveRunJournal(repoRoot, journal);
        return { kind: 'pause', reason: reScope.reason, state: 'waiting_input' };
      }
      const subWt = await createRunWorktree({
        repoRoot: baseRepoRoot,
        worktreesDir: config.workspace.worktrees_dir,
        branchPrefix: config.workspace.branch_prefix,
        runId,
        subtaskId: st.subtask_id,
        baseSha: cumulativeSha,
      });
      const subScopeCheck = await verifyCandidateWorktreeScope({
        worktreePath: subWt.worktree_path,
        baseSha: cumulativeSha,
        allowedWritePaths: reScope.paths,
        denyWritePaths: preIntPol.denyWritePaths,
        stageLabel: `pre-integration subtask "${st.subtask_id}"`,
      });
      if (!subScopeCheck.ok) {
        return { kind: 'pause', reason: subScopeCheck.reason, state: 'waiting_input' };
      }
    }

    // Integrate completed wave branches cumulatively so subsequent waves read real upstream commits!
    const integrated = await integrateParallelBranches({
      repoRoot: baseRepoRoot,
      worktreesDir: config.workspace.worktrees_dir,
      branchPrefix: config.workspace.branch_prefix,
      runId,
      baseSha: cumulativeSha,
      subtaskBranches: completedWave.map(c => ({ subtaskId: c.subtaskId, branchName: c.branchName })),
      existingIntegration: cumulativeWt,
      integrationSuffix: 'integrated',
    });
    if (!integrated.ok) {
      return { kind: 'pause', reason: integrated.reason, state: 'waiting_input' };
    }

    // R06 + R10 + R21: Verify integrated worktree stays within LATEST overall allowed scope!
    const postIntPol = resolveLatestPolicy('post-parallel-integration');
    if (!postIntPol.ok) {
      return { kind: 'pause', reason: postIntPol.reason, state: 'waiting_input' };
    }
    const intScope = await verifyCandidateWorktreeScope({
      worktreePath: integrated.worktree.worktree_path,
      baseSha: journal.base_sha,
      allowedWritePaths: postIntPol.effectiveRunScope,
      denyWritePaths: postIntPol.denyWritePaths,
      stageLabel: 'parallel wave integration',
    });
    if (!intScope.ok) {
      return { kind: 'pause', reason: intScope.reason, state: 'waiting_input' };
    }

    cumulativeWt = integrated.worktree;
    cumulativeSha = integrated.integrated_sha;
    journal.worktree_path = cumulativeWt.worktree_path;
    journal.candidate_branch = cumulativeWt.branch_name;
    journal.candidate_sha = cumulativeSha;
    for (const c of completedWave) {
      const st = byId.get(c.subtaskId);
      if (st) {
        st.status = 'integrated';
      }
    }
    // Keep ALL integrated subtasks (including earlier waves) bound to the latest cumulative integrated SHA!
    for (const st of journal.parallel_subtasks) {
      if (st.status === 'integrated') {
        st.integrated_sha = cumulativeSha;
        await syncSubtaskBinding(st, 'integrated', st.subtask_sha, cumulativeSha);
      }
    }
    saveRunJournal(repoRoot, journal);
  }

  return {
    kind: 'completed',
    worktree: cumulativeWt!,
    integratedSha: cumulativeSha,
    implArtifacts,
  };
}
