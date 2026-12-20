import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { buildSanitizedTestEnv, isPathWithinAllowedScopes, normalizeRepoRelativePath } from '../adapter/env.js';
import type { TestCommandSpec } from './config.js';
import type { TestReportArtifact } from './types.js';

const execFileAsync = promisify(execFile);

export type RepoBaselineStatus = {
  repo_root: string;
  head_sha: string;
  branch: string;
  dirty: boolean;
  dirty_files: string[];
};

export type ManagedWorktree = {
  run_id: string;
  subtask_id?: string;
  repo_root: string;
  worktree_path: string;
  branch_name: string;
  base_sha: string;
  created_at: string;
};

export type WorktreeDiffInspection = {
  head_sha: string;
  dirty: boolean;
  changed_files: string[];
  untracked_files: string[];
  violations: { file: string; reason: string }[];
  diff_text: string;
  diff_truncated: boolean;
};

const MAX_DIFF_BYTES = 48 * 1024;
const MAX_TEST_EXCERPT = 3500;

export async function inspectRepoBaseline(cwd: string): Promise<RepoBaselineStatus> {
  const repoRoot = (await execFileAsync('git', ['rev-parse', '--show-toplevel'], { cwd, timeout: 5000 })).stdout.trim();
  const headSha = (await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, timeout: 5000 })).stdout.trim();
  const branch = (await execFileAsync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repoRoot, timeout: 5000 })).stdout.trim();
  const statusOut = (await execFileAsync('git', ['status', '--porcelain'], { cwd: repoRoot, timeout: 5000 })).stdout;
  const dirtyFiles = statusOut
    .split('\n')
    .map(l => l.trimEnd())
    .filter(Boolean)
    .map(l => l.slice(3).trim())
    .filter(f => f !== '.preflight' && f !== '.preflight/' && !f.startsWith('.preflight/'));
  return {
    repo_root: repoRoot,
    head_sha: headSha,
    branch,
    dirty: dirtyFiles.length > 0,
    dirty_files: dirtyFiles,
  };
}

export async function createRunWorktree(params: {
  repoRoot: string;
  worktreesDir: string;
  branchPrefix: string;
  runId: string;
  subtaskId?: string;
  baseSha: string;
}): Promise<ManagedWorktree> {
  const shortId = params.runId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 8);
  const suffix = params.subtaskId ? `-${params.subtaskId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 20)}` : '';
  const dirRoot = resolve(params.repoRoot, params.worktreesDir);
  mkdirSync(dirRoot, { recursive: true, mode: 0o700 });

  const worktreePath = resolve(dirRoot, `run-${shortId}${suffix}`);
  const branchName = `${params.branchPrefix}${shortId}${suffix}`;

  if (existsSync(worktreePath)) {
    // Reuse existing run-owned worktree on recovery
    const currentHead = (await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: worktreePath, timeout: 5000 })).stdout.trim();
    return {
      run_id: params.runId,
      subtask_id: params.subtaskId,
      repo_root: params.repoRoot,
      worktree_path: worktreePath,
      branch_name: branchName,
      base_sha: currentHead,
      created_at: new Date().toISOString(),
    };
  }

  await execFileAsync('git', ['worktree', 'add', '-b', branchName, worktreePath, params.baseSha], {
    cwd: params.repoRoot,
    timeout: 15000,
  });

  return {
    run_id: params.runId,
    subtask_id: params.subtaskId,
    repo_root: params.repoRoot,
    worktree_path: worktreePath,
    branch_name: branchName,
    base_sha: params.baseSha,
    created_at: new Date().toISOString(),
  };
}

/**
 * Inspects actual Git state inside a run worktree, checking for out-of-scope edits,
 * sensitive files, and symlink escapes outside the worktree.
 */
export async function inspectWorktreeChanges(params: {
  worktreePath: string;
  baseSha: string;
  allowedWritePaths: string[];
  denyWritePaths: string[];
}): Promise<WorktreeDiffInspection> {
  const headSha = (await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: params.worktreePath, timeout: 5000 })).stdout.trim();
  const statusOut = (await execFileAsync('git', ['status', '--porcelain=v1', '-uall'], { cwd: params.worktreePath, timeout: 5000 })).stdout;

  const untracked: string[] = [];
  const workingTreeFiles = new Set<string>();
  for (const rawLine of statusOut.split('\n')) {
    const line = rawLine.trimEnd();
    if (!line) continue;
    const code = line.slice(0, 2);
    const filePath = line.slice(3).trim();
    if (!filePath) continue;
    if (code === '??') untracked.push(filePath);
    workingTreeFiles.add(filePath);
  }

  const committedNamesOut = headSha !== params.baseSha
    ? (await execFileAsync('git', ['diff', '--name-only', `${params.baseSha}..HEAD`], { cwd: params.worktreePath, timeout: 5000 })).stdout
    : '';
  const allChangedSet = new Set<string>(workingTreeFiles);
  for (const name of committedNamesOut.split('\n').map(s => s.trim()).filter(Boolean)) {
    allChangedSet.add(name);
  }
  const changedFiles = [...allChangedSet].sort();

  const violations: { file: string; reason: string }[] = [];
  for (const file of changedFiles) {
    const norm = normalizeRepoRelativePath(params.worktreePath, file);
    if (!norm.ok) {
      violations.push({ file, reason: norm.reason });
      continue;
    }
    if (!isPathWithinAllowedScopes(norm.relPath, params.allowedWritePaths, params.denyWritePaths)) {
      violations.push({ file: norm.relPath, reason: `Modified file "${norm.relPath}" is outside allowed write scope` });
    }
  }

  const diffRange = headSha !== params.baseSha ? [params.baseSha] : ['HEAD'];
  const rawDiff = (await execFileAsync('git', ['diff', ...diffRange], {
    cwd: params.worktreePath,
    timeout: 10000,
    maxBuffer: 4 * 1024 * 1024,
  })).stdout;
  const diffTruncated = rawDiff.length > MAX_DIFF_BYTES;
  const diffText = diffTruncated ? `${rawDiff.slice(0, MAX_DIFF_BYTES)}\n...[diff truncated]` : rawDiff;

  return {
    head_sha: headSha,
    dirty: workingTreeFiles.size > 0,
    changed_files: changedFiles,
    untracked_files: untracked,
    violations,
    diff_text: diffText,
    diff_truncated: diffTruncated,
  };
}

export async function createCheckpointCommit(params: {
  worktreePath: string;
  baseSha: string;
  allowedWritePaths: string[];
  denyWritePaths: string[];
  message: string;
}): Promise<{ committed: boolean; sha: string; changed_files: string[] }> {
  const inspection = await inspectWorktreeChanges({
    worktreePath: params.worktreePath,
    baseSha: params.baseSha,
    allowedWritePaths: params.allowedWritePaths,
    denyWritePaths: params.denyWritePaths,
  });
  if (inspection.violations.length > 0) {
    throw new Error(`Refusing checkpoint commit due to scope violations: ${inspection.violations.map(v => `${v.file} (${v.reason})`).join('; ')}`);
  }
  if (!inspection.dirty) {
    return { committed: false, sha: inspection.head_sha, changed_files: inspection.changed_files };
  }

  await execFileAsync('git', ['add', '--', ...inspection.changed_files], { cwd: params.worktreePath, timeout: 10000 });
  await execFileAsync('git', [
    '-c', 'user.name=Preflight Local Executor',
    '-c', 'user.email=preflight-local@localhost',
    'commit', '-m', params.message,
  ], { cwd: params.worktreePath, timeout: 10000 });
  const newSha = (await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: params.worktreePath, timeout: 5000 })).stdout.trim();
  return { committed: true, sha: newSha, changed_files: inspection.changed_files };
}

function classifyTestFailure(exitCode: number | null, timedOut: boolean, output: string): TestReportArtifact['commands'][number]['failure_category'] {
  if (timedOut) return 'timeout';
  if (exitCode === 0) return 'none';
  if (/TS\d{4}|error TS|SyntaxError|Cannot find module/i.test(output)) return 'compile';
  if (/AssertionError|Expected|FAIL\s/i.test(output)) return 'assertion';
  return 'nonzero_exit';
}

/**
 * Executes ONLY pre-approved deterministic TestCommandSpec entries in a sanitized environment.
 * Never evaluates raw shell strings or model-generated commands.
 */
export async function runApprovedTestCommands(params: {
  worktreePath: string;
  commands: TestCommandSpec[];
  criteriaIndices: number[];
}): Promise<TestReportArtifact> {
  if (params.commands.length === 0) {
    throw new Error('No approved test commands configured; refusing to claim tests passed without running real checks');
  }
  const headSha = (await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: params.worktreePath, timeout: 5000 })).stdout.trim();
  const statusOut = (await execFileAsync('git', ['status', '--porcelain'], { cwd: params.worktreePath, timeout: 5000 })).stdout.trim();
  const worktreeDirty = statusOut.length > 0;

  const outcomes: TestReportArtifact['commands'] = [];
  for (const spec of params.commands) {
    const started = Date.now();
    const env = buildSanitizedTestEnv(spec.env_allowlist);
    let exitCode: number | null = 0;
    let timedOut = false;
    let combined = '';
    let spawnError = false;

    try {
      const res = await execFileAsync(spec.command, spec.args, {
        cwd: params.worktreePath,
        env,
        timeout: spec.timeout_seconds * 1000,
        maxBuffer: 2 * 1024 * 1024,
      });
      combined = `${res.stdout}${res.stderr}`.trim();
    } catch (err) {
      const e = err as NodeJS.ErrnoException & { code?: string | number; killed?: boolean; signal?: string; stdout?: string; stderr?: string };
      timedOut = Boolean(e.killed && e.signal === 'SIGTERM');
      if (e.code === 'ENOENT') {
        spawnError = true;
        exitCode = null;
        combined = `Executable "${spec.command}" not found`;
      } else {
        exitCode = typeof e.code === 'number' ? e.code : 1;
        combined = `${e.stdout ?? ''}\n${e.stderr ?? ''}\n${e.message ?? ''}`.trim();
      }
    }

    const truncated = combined.length > MAX_TEST_EXCERPT;
    const excerpt = truncated ? `${combined.slice(0, MAX_TEST_EXCERPT)}\n...[output truncated]` : combined;
    const passed = !spawnError && !timedOut && exitCode === 0;
    outcomes.push({
      command_id: spec.id,
      command_display: `${spec.command} ${spec.args.join(' ')}`.trim(),
      exit_code: exitCode,
      timed_out: timedOut,
      passed,
      duration_ms: Date.now() - started,
      output_excerpt: excerpt,
      truncated,
      failure_category: spawnError ? 'spawn_error' : classifyTestFailure(exitCode, timedOut, combined),
    });
  }

  const overallPassed = outcomes.every(o => o.passed);
  const summaryEvidence = outcomes
    .map(o => `${o.command_id}=${o.passed ? 'passed' : `failed(${o.failure_category},exit=${o.exit_code})`}`)
    .join(', ');
  const primaryCmd = outcomes[0]!.command_id;

  return {
    candidate_sha: headSha,
    worktree_dirty: worktreeDirty,
    overall_passed: overallPassed,
    commands: outcomes,
    criteria_evidence: params.criteriaIndices.map(index => ({
      criterion_index: index,
      passed: overallPassed,
      command_id: primaryCmd,
      evidence: `Local test run on ${headSha.slice(0, 12)}: ${summaryEvidence}`,
    })),
    executed_at: new Date().toISOString(),
  };
}

/**
 * Safely cleans up a run-owned worktree ONLY if it is clean (or explicitly forced).
 * Never removes undelivered/dirty work automatically on interrupt or crash.
 */
export async function cleanupRunWorktree(worktree: ManagedWorktree, opts: { force?: boolean; deleteBranch?: boolean } = {}): Promise<{ removed: boolean; reason: string }> {
  if (!existsSync(worktree.worktree_path)) {
    return { removed: false, reason: 'Worktree directory does not exist' };
  }
  const statusOut = (await execFileAsync('git', ['status', '--porcelain'], { cwd: worktree.worktree_path, timeout: 5000 })).stdout.trim();
  if (statusOut && !opts.force) {
    return { removed: false, reason: 'Worktree has uncommitted changes; preserved for user inspection/recovery' };
  }
  await execFileAsync('git', ['worktree', 'remove', ...(opts.force ? ['--force'] : []), worktree.worktree_path], {
    cwd: worktree.repo_root,
    timeout: 15000,
  });
  if (existsSync(worktree.worktree_path)) {
    rmSync(worktree.worktree_path, { recursive: true, force: true });
  }
  if (opts.deleteBranch) {
    await execFileAsync('git', ['branch', '-D', worktree.branch_name], { cwd: worktree.repo_root, timeout: 5000 }).catch(() => {});
  }
  return { removed: true, reason: 'Worktree cleaned up' };
}
