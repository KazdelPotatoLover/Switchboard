import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { ParallelSplitArtifact } from './types.js';
import { createRunWorktree, type ManagedWorktree } from './workspace.js';

const execFileAsync = promisify(execFile);

export type ScopeOverlapConflict = {
  subtask_a: string;
  subtask_b: string;
  path_a: string;
  path_b: string;
};

/**
 * Checks whether two repository-relative path prefixes overlap (either equal or one is an ancestor of the other).
 */
export function pathsOverlap(a: string, b: string): boolean {
  const na = a.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/$/, '');
  const nb = b.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/$/, '');
  if (!na || !nb) return true;
  if (na === '.' || nb === '.' || na === '*' || nb === '*') return true;
  return na === nb || na.startsWith(`${nb}/`) || nb.startsWith(`${na}/`);
}

/**
 * Detects file/scope overlaps across concurrent subtasks (those without a dependency edge between them).
 */
export function detectParallelScopeOverlaps(split: ParallelSplitArtifact): ScopeOverlapConflict[] {
  const conflicts: ScopeOverlapConflict[] = [];
  const dependsMap = new Map<string, Set<string>>();
  for (const s of split.subtasks) dependsMap.set(s.subtask_id, new Set(s.depends_on));

  const isOrdered = (a: string, b: string): boolean => {
    const visited = new Set<string>();
    const stack = [...(dependsMap.get(a) ?? [])];
    while (stack.length) {
      const curr = stack.pop()!;
      if (curr === b) return true;
      if (visited.has(curr)) continue;
      visited.add(curr);
      for (const next of dependsMap.get(curr) ?? []) stack.push(next);
    }
    return false;
  };

  for (let i = 0; i < split.subtasks.length; i++) {
    for (let j = i + 1; j < split.subtasks.length; j++) {
      const sa = split.subtasks[i]!;
      const sb = split.subtasks[j]!;
      if (isOrdered(sa.subtask_id, sb.subtask_id) || isOrdered(sb.subtask_id, sa.subtask_id)) {
        continue;
      }
      for (const pa of sa.allowed_write_paths) {
        for (const pb of sb.allowed_write_paths) {
          if (pathsOverlap(pa, pb)) {
            conflicts.push({
              subtask_a: sa.subtask_id,
              subtask_b: sb.subtask_id,
              path_a: pa,
              path_b: pb,
            });
          }
        }
      }
    }
  }
  return conflicts;
}

/**
 * Groups subtasks into topological execution waves (respecting dependencies and maxConcurrency).
 * Throws if a dependency cycle or unknown dependency is present.
 */
export function scheduleSubtaskWaves(split: ParallelSplitArtifact, maxConcurrency = 2): ParallelSplitArtifact['subtasks'][] {
  const byId = new Map(split.subtasks.map(s => [s.subtask_id, s]));
  for (const s of split.subtasks) {
    for (const dep of s.depends_on) {
      if (!byId.has(dep) || dep === s.subtask_id) {
        throw new Error(`Invalid subtask dependency "${dep}" on "${s.subtask_id}"`);
      }
    }
  }

  const completed = new Set<string>();
  const waves: ParallelSplitArtifact['subtasks'][] = [];
  while (completed.size < split.subtasks.length) {
    const ready = split.subtasks.filter(
      s => !completed.has(s.subtask_id) && s.depends_on.every(d => completed.has(d)),
    );
    if (ready.length === 0) {
      throw new Error('Circular dependency detected in parallel split subtasks');
    }
    const batch = ready.slice(0, maxConcurrency);
    waves.push(batch);
    for (const item of batch) completed.add(item.subtask_id);
  }
  return waves;
}

export type IntegrationResult =
  | {
    ok: true;
    worktree: ManagedWorktree;
    integrated_sha: string;
    merged_branches: string[];
  }
  | {
    ok: false;
    worktree: ManagedWorktree;
    conflicting_branch: string;
    conflicting_files: string[];
    preserved_branches: string[];
    reason: string;
  };

/**
 * Integrates multiple subtask candidate branches onto a fresh candidate integration branch.
 * On ANY conflict, aborts merge cleanly, NEVER overwrites, and preserves all subtask branches for user review.
 */
export async function integrateParallelBranches(params: {
  repoRoot: string;
  worktreesDir: string;
  branchPrefix: string;
  runId: string;
  baseSha: string;
  subtaskBranches: { subtaskId: string; branchName: string }[];
  existingIntegration?: ManagedWorktree;
  integrationSuffix?: string;
}): Promise<IntegrationResult> {
  const integratedWt = params.existingIntegration ?? await createRunWorktree({
    repoRoot: params.repoRoot,
    worktreesDir: params.worktreesDir,
    branchPrefix: params.branchPrefix,
    runId: params.runId,
    subtaskId: params.integrationSuffix ?? 'integrated',
    baseSha: params.baseSha,
  });

  const mergedBranches: string[] = [];
  const allBranches = params.subtaskBranches.map(b => b.branchName);

  for (const entry of params.subtaskBranches) {
    try {
      await execFileAsync('git', [
        '-c', 'user.name=Switchboard Local Executor',
        '-c', 'user.email=switchboard-local@localhost',
        'merge', '--no-ff', '-m', `chore(orch): integrate ${entry.subtaskId} (${entry.branchName})`, entry.branchName,
      ], { cwd: integratedWt.worktree_path, timeout: 15000 });
      mergedBranches.push(entry.branchName);
    } catch {
      const conflictsOut = await execFileAsync('git', ['diff', '--name-only', '--diff-filter=U'], {
        cwd: integratedWt.worktree_path,
        timeout: 5000,
      }).then(r => r.stdout.trim()).catch(() => '');
      const conflictingFiles = conflictsOut.split('\n').map(s => s.trim()).filter(Boolean);
      await execFileAsync('git', ['merge', '--abort'], { cwd: integratedWt.worktree_path, timeout: 5000 }).catch(() => {});
      return {
        ok: false,
        worktree: integratedWt,
        conflicting_branch: entry.branchName,
        conflicting_files: conflictingFiles,
        preserved_branches: allBranches,
        reason: `Merge conflict while integrating branch ${entry.branchName} (${conflictingFiles.join(', ') || 'see preserved branches'}); both candidate branches preserved without overwriting.`,
      };
    }
  }

  const sha = (await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: integratedWt.worktree_path, timeout: 5000 })).stdout.trim();
  return {
    ok: true,
    worktree: integratedWt,
    integrated_sha: sha,
    merged_branches: mergedBranches,
  };
}
