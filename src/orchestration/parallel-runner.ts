import type { OrchestrationConfig } from './config.js';
import type { OrchestrationRunJournal, ParallelSubtaskState } from './journal.js';
import { saveRunJournal } from './journal.js';
import { integrateParallelBranches, scheduleSubtaskWaves } from './parallel.js';
import {
  isCapacityError,
  SubtaskCapacityError,
  type OrchestrationServerReporter,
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
  activeSubtaskLeases: Map<string, SubtaskLeaseHandle>;
  existingWorktree?: ManagedWorktree;
  runSubtaskModel: ParallelModelStepRunner;
  checkControl: () => Promise<'continue' | 'replan' | 'stop'>;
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
    activeSubtaskLeases,
    runSubtaskModel,
    checkControl,
    interruptAllActive,
    checkBudgetExceeded,
  } = params;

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
  const capacityWaitTimeoutMs = params.capacityWaitTimeoutMs ?? Number(process.env.PREFLIGHT_ORCH_CAPACITY_WAIT_MS ?? 120_000);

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
      | { ok: false; kind: 'fatal'; subtaskId: string; reason: string; state?: 'waiting_input' | 'recovery_required' };

    const queue = [...remainingInWave];
    const inFlight = new Map<string, Promise<WorkerOutcome>>();
    const completedWave: { subtaskId: string; branchName: string; sha: string; summary: string }[] = [];
    let abortingWaveReason: { reason: string; state?: 'waiting_input' | 'recovery_required' } | null = null;
    let controlStopped = false;
    let replanRequested = false;
    let capacityWaitStartedMs: number | null = null;

    const launchSubtask = (subtask: ParallelSplitArtifact['subtasks'][number]): Promise<WorkerOutcome> => (async (): Promise<WorkerOutcome> => {
      const st = byId.get(subtask.subtask_id)!;
      // Section 5.4: If subtask already finished implementation & committed before pause/crash, do NOT re-run the model!
      if (st.status === 'verifying' && st.branch_name && st.subtask_sha) {
        return {
          ok: true,
          subtaskId: subtask.subtask_id,
          branchName: st.branch_name,
          sha: st.subtask_sha,
          summary: st.summary ?? st.title,
        };
      }
      let subLease: SubtaskLeaseHandle | null = null;

      try {
        if (reporter) {
          try {
            subLease = await reporter.openSubtaskLease({
              projectId: requirement.project_id,
              goalId: requirement.goal_id,
              title: st.title,
              taskAcceptance: subtask.criteria_indices.map(i => requirement.acceptance[i]?.text ?? subtask.objective),
              goalCriteriaIndices: subtask.criteria_indices,
              allowedWritePaths: subtask.allowed_write_paths,
              existingChangeId: st.change_id,
              existingChangeVersion: st.change_version,
            });
            st.change_id = subLease.change_id;
            st.change_version = subLease.change_version;
            st.definition_version = subLease.definition_version;
            st.goal_definition_version = subLease.goal_definition_version;
            st.status = 'running';
            activeSubtaskLeases.set(subtask.subtask_id, subLease);
            saveRunJournal(repoRoot, journal);
          } catch (err) {
            if (err instanceof SubtaskCapacityError && err.proposedChange) {
              st.change_id = err.proposedChange.change_id;
              st.change_version = err.proposedChange.change_version;
              st.definition_version = err.proposedChange.definition_version;
              st.goal_definition_version = err.proposedChange.goal_definition_version;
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
          `Subtask:\n${JSON.stringify(subtask)}`,
          'Return ONLY JSON matching: { summary, changed_files_claimed, unresolved_items, used_feedback, recommended_test_ids, addressed_issue_ids }.',
        ].join('\n\n');

        const subRes = await runSubtaskModel({
          subtaskId: subtask.subtask_id,
          roleId: st.role,
          cwd: subWt.worktree_path,
          prompt: subPrompt,
          allowedWritePaths: subtask.allowed_write_paths,
        });

        if (!subRes.ok) {
          if (subLease && reporter) {
            activeSubtaskLeases.delete(subtask.subtask_id);
            await reporter.releaseAndCloseSubtask(subLease, 'released').catch(() => {});
            subLease = null;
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

        const parsedImpl = implementationArtifactSchema.parse(subRes.data);
        implArtifacts.push(parsedImpl);

        // R06: Verify subtask stayed strictly within its own authorized scope!
        const scopeCheck = await verifyCandidateWorktreeScope({
          worktreePath: subWt.worktree_path,
          baseSha: cumulativeSha,
          allowedWritePaths: subtask.allowed_write_paths,
          denyWritePaths: config.workspace.deny_write_paths,
          stageLabel: `parallel subtask "${subtask.subtask_id}"`,
        });
        if (!scopeCheck.ok) {
          if (subLease && reporter) {
            activeSubtaskLeases.delete(subtask.subtask_id);
            await reporter.releaseAndCloseSubtask(subLease, 'released').catch(() => {});
            subLease = null;
          }
          st.status = 'failed';
          saveRunJournal(repoRoot, journal);
          return { ok: false, kind: 'fatal', subtaskId: subtask.subtask_id, reason: scopeCheck.reason, state: 'waiting_input' };
        }

        // Respect allow_checkpoint_commits (F6/R06)!
        if (!config.workspace.allow_checkpoint_commits && scopeCheck.inspection.dirty) {
          if (subLease && reporter) {
            activeSubtaskLeases.delete(subtask.subtask_id);
            await reporter.releaseAndCloseSubtask(subLease, 'released').catch(() => {});
            subLease = null;
          }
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
          allowedWritePaths: subtask.allowed_write_paths,
          denyWritePaths: config.workspace.deny_write_paths,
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
        saveRunJournal(repoRoot, journal);

        return { ok: true, subtaskId: subtask.subtask_id, branchName: subWt.branch_name, sha: commitRes.sha, summary: parsedImpl.summary };
      } catch (err) {
        if (subLease && reporter) {
          activeSubtaskLeases.delete(subtask.subtask_id);
          await reporter.releaseAndCloseSubtask(subLease, 'released').catch(() => {});
          subLease = null;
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

    // Bounded worker-pool scheduling loop with graceful capacity waiting & full settle on abort/failure
    while ((queue.length > 0 || inFlight.size > 0) && !abortingWaveReason && !controlStopped && !replanRequested) {
      const ctrl = await checkControl();
      if (ctrl === 'stop') {
        controlStopped = true;
        break;
      }
      if (ctrl === 'replan') {
        replanRequested = true;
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
      } else {
        abortingWaveReason = { reason: outcome.reason, state: outcome.state };
        break;
      }
    }

    // R08 #8 & #9: If aborting/cancelling/failing with remaining active workers, interrupt them and ALWAYS wait for all to settle!
    if (inFlight.size > 0) {
      const confirmed = await interruptAllActive();
      await Promise.allSettled([...inFlight.values()]);
      if (!confirmed) {
        return { kind: 'pause', reason: 'Unable to confirm parallel worker process stopped', state: 'recovery_required' };
      }
    }

    if (controlStopped) return { kind: 'control_stop' };
    if (replanRequested) return { kind: 'replan' };
    if (abortingWaveReason) {
      return { kind: 'pause', reason: abortingWaveReason.reason, state: abortingWaveReason.state };
    }

    const postWave = await checkControl();
    if (postWave === 'stop') return { kind: 'control_stop' };
    if (postWave === 'replan') return { kind: 'replan' };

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

    // R06: Verify integrated worktree stays within overall allowed scope!
    const intScope = await verifyCandidateWorktreeScope({
      worktreePath: integrated.worktree.worktree_path,
      baseSha: journal.base_sha,
      allowedWritePaths: journal.allowed_write_paths,
      denyWritePaths: config.workspace.deny_write_paths,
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
        st.integrated_sha = cumulativeSha;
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
