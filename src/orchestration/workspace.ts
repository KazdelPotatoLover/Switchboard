import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { normalize, resolve } from 'node:path';
import { promisify } from 'node:util';
import { buildSanitizedTestEnv, isPathWithinAllowedScopes, normalizeRepoRelativePath } from '../adapter/env.js';
import type { TestCommandSpec } from './config.js';
import { runProcessInGroup } from './process-tree.js';
import { capsule } from './isolation.js';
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

export type WorktreeScopeParams = {
  worktreePath: string;
  baseSha: string;
  allowedWritePaths: string[];
  denyWritePaths: string[];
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
    .filter(f => f !== '.switchboard' && f !== '.switchboard/' && !f.startsWith('.switchboard/'));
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
 * Parses `git diff --name-status -M -z` output accurately, returning every touched path
 * (including BOTH old and new paths on renames/copies, plus additions/modifications/deletions).
 */
function parseNameStatusZ(output: string): string[] {
  if (!output) return [];
  const tokens = output.split('\0');
  const paths: string[] = [];
  let i = 0;
  while (i < tokens.length) {
    const status = tokens[i++];
    if (!status) continue;
    const code = status[0];
    if (code === 'R' || code === 'C') {
      const oldPath = tokens[i++];
      const newPath = tokens[i++];
      if (oldPath) paths.push(oldPath);
      if (newPath) paths.push(newPath);
    } else {
      const filePath = tokens[i++];
      if (filePath) paths.push(filePath);
    }
  }
  return paths;
}

/**
 * Inspects actual Git state inside a run worktree from the trusted baseSha through HEAD,
 * staged index, unstaged worktree, and untracked files. Handles additions, modifications,
 * deletions, renames/copies (both old and new paths), sensitive paths, and symlink escapes.
 */
export async function inspectWorktreeChanges(params: WorktreeScopeParams): Promise<WorktreeDiffInspection> {
  const headSha = (await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: params.worktreePath, timeout: 5000 })).stdout.trim();
  const statusOut = (await execFileAsync('git', ['status', '--porcelain=v1', '-uall', '-z'], { cwd: params.worktreePath, timeout: 5000 })).stdout;

  const untracked: string[] = [];
  const workingTreeFiles = new Set<string>();
  const statusTokens = statusOut.split('\0');
  for (let i = 0; i < statusTokens.length; i++) {
    const entry = statusTokens[i];
    if (!entry || entry.length < 4) continue;
    const xy = entry.slice(0, 2);
    const filePath = entry.slice(3);
    if (!filePath) continue;
    if (xy === '??') untracked.push(filePath);
    workingTreeFiles.add(filePath);
    // In porcelain -z, R/C entries are followed by an extra NUL-terminated original path
    if (xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C') {
      const origPath = statusTokens[++i];
      if (origPath) workingTreeFiles.add(origPath);
    }
  }

  const allChangedSet = new Set<string>(workingTreeFiles);
  // Check committed diffs from trusted baseSha -> HEAD (including renames & deletions!)
  if (headSha !== params.baseSha) {
    const committedZ = (await execFileAsync(
      'git',
      ['diff', '--name-status', '-M', '-z', `${params.baseSha}..HEAD`],
      { cwd: params.worktreePath, timeout: 5000 },
    )).stdout;
    for (const p of parseNameStatusZ(committedZ)) allChangedSet.add(p);
  }
  // Also explicitly inspect staged and unstaged name-status for renames/deletes
  const stagedZ = (await execFileAsync('git', ['diff', '--cached', '--name-status', '-M', '-z'], { cwd: params.worktreePath, timeout: 5000 })).stdout;
  for (const p of parseNameStatusZ(stagedZ)) allChangedSet.add(p);
  const unstagedZ = (await execFileAsync('git', ['diff', '--name-status', '-M', '-z'], { cwd: params.worktreePath, timeout: 5000 })).stdout;
  for (const p of parseNameStatusZ(unstagedZ)) allChangedSet.add(p);

  const changedFiles = [...allChangedSet].sort();

  const violations: { file: string; reason: string }[] = [];
  for (const file of changedFiles) {
    const norm = normalizeRepoRelativePath(params.worktreePath, file);
    if (!norm.ok) {
      violations.push({ file, reason: norm.reason });
      continue;
    }
    if (!isPathWithinAllowedScopes(norm.relPath, params.allowedWritePaths, params.denyWritePaths)) {
      violations.push({ file: norm.relPath, reason: `Modified file "${norm.relPath}" is outside allowed write scope [${params.allowedWritePaths.join(', ')}]` });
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

/**
 * Unified candidate worktree scope gate used at resume, post-implementation,
 * pre-test, pre-audit, and pre-finalization checkpoints (R06).
 * Never deletes user files, reverts user commits, or widens allowlists.
 */
export async function verifyCandidateWorktreeScope(
  params: WorktreeScopeParams & { stageLabel: string },
): Promise<{ ok: true; inspection: WorktreeDiffInspection } | { ok: false; inspection: WorktreeDiffInspection; reason: string }> {
  const inspection = await inspectWorktreeChanges(params);
  if (inspection.violations.length > 0) {
    return {
      ok: false,
      inspection,
      reason: `Scope violation detected at ${params.stageLabel}: ${inspection.violations.map(v => `${v.file} (${v.reason})`).join('; ')}. Worktree and user files were preserved without modification.`,
    };
  }
  return { ok: true, inspection };
}

export async function createCheckpointCommit(
  params: WorktreeScopeParams & { message: string },
): Promise<{ committed: boolean; sha: string; changed_files: string[] }> {
  const inspection = await inspectWorktreeChanges(params);
  if (inspection.violations.length > 0) {
    throw new Error(`Refusing checkpoint commit due to scope violations: ${inspection.violations.map(v => `${v.file} (${v.reason})`).join('; ')}`);
  }
  if (!inspection.dirty) {
    return { committed: false, sha: inspection.head_sha, changed_files: inspection.changed_files };
  }

  await execFileAsync('git', ['add', '--', ...inspection.changed_files], { cwd: params.worktreePath, timeout: 10000 });
  await execFileAsync('git', [
    '-c', 'user.name=Switchboard Local Executor',
    '-c', 'user.email=switchboard-local@localhost',
    'commit', '-m', params.message,
  ], { cwd: params.worktreePath, timeout: 10000 });
  const newSha = (await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: params.worktreePath, timeout: 5000 })).stdout.trim();
  return { committed: true, sha: newSha, changed_files: inspection.changed_files };
}

function classifyTestFailure(exitCode: number | null, timedOut: boolean, output: string): TestReportArtifact['commands'][number]['failure_category'] {
  if (timedOut) return 'timeout';
  if (exitCode === 0) return 'none';
  // Node's TAP wrapper prefixes loader diagnostics with "# " and also prints "# fail 1".
  // Match the diagnostic itself, not error names quoted by an assertion or a missing source import.
  if (/^(?:# )?Error \[ERR_NO_TYPESCRIPT\]: Node\.js is not compiled with TypeScript support/m.test(output) ||
      /^(?:# )?TypeError \[ERR_UNKNOWN_FILE_EXTENSION\]: Unknown file extension "\.(?:[cm]?ts|tsx)" for /m.test(output)) {
    return 'test_environment';
  }
  if (/TS\d{4}|error TS|SyntaxError|Cannot find module/i.test(output)) return 'compile';
  if (/AssertionError|Expected|FAIL\s/i.test(output)) return 'assertion';
  return 'nonzero_exit';
}

export async function computeWorktreeFingerprint(worktreePath: string): Promise<{
  head_sha: string;
  dirty: boolean;
  fingerprint: string;
}> {
  const headSha = (await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: worktreePath, timeout: 5000 })).stdout.trim();
  const statusOut = (await execFileAsync('git', ['status', '--porcelain=v1', '-uall'], { cwd: worktreePath, timeout: 5000 })).stdout;
  const dirty = statusOut.trim().length > 0;
  const diffOut = (await execFileAsync('git', ['diff', 'HEAD'], {
    cwd: worktreePath,
    timeout: 10000,
    maxBuffer: 4 * 1024 * 1024,
  })).stdout;
  const hash = createHash('sha256')
    .update(headSha)
    .update('\0')
    .update(statusOut)
    .update('\0')
    .update(diffOut);
  for (const rawLine of statusOut.split('\n')) {
    const line = rawLine.trimEnd();
    if (!line.startsWith('?? ')) continue;
    const rel = line.slice(3).trim();
    try {
      hash.update('\0U:').update(rel).update('\0').update(readFileSync(resolve(worktreePath, rel)));
    } catch { /* ignore unreadable */ }
  }
  return { head_sha: headSha, dirty, fingerprint: hash.digest('hex').slice(0, 32) };
}

/**
 * Executes ONLY pre-approved deterministic TestCommandSpec entries in a sanitized environment.
 * Never evaluates raw shell strings or model-generated commands.
 * Maps each acceptance criterion explicitly to approved commands; missing coverage fails honestly.
 */
export async function runApprovedTestCommands(params: {
  worktreePath: string;
  commands: TestCommandSpec[];
  criteriaIndices: number[];
  isolatedDeny?: string[];
  requireTapTests?: boolean;
  rules?: import('../domain/acceptance.js').AcceptanceRule[];
  criterionCommandMap?: Map<number, string[]>;
  signal?: AbortSignal;
}): Promise<TestReportArtifact> {
  if (params.commands.length === 0) {
    throw new Error('No approved test commands configured; refusing to claim tests passed without running real checks');
  }
  const fp = await computeWorktreeFingerprint(params.worktreePath);
  const headSha = fp.head_sha;
  const worktreeDirty = fp.dirty;

  const outcomes: TestReportArtifact['commands'] = [];
  for (const spec of params.commands) {
    if (params.signal?.aborted) {
      throw new Error('TEST_INTERRUPTED: Local test execution cancelled by user control');
    }
    const started = Date.now();
    const env = buildSanitizedTestEnv(spec.env_allowlist);
    if (params.isolatedDeny && !['node','/usr/bin/node',process.execPath].includes(spec.command)) throw new Error('隔离环境仅支持已批准的 Node 测试');
    const box = params.isolatedDeny ? capsule(params.worktreePath,[],params.isolatedDeny) : undefined;
    const procRes = await runProcessInGroup({
      command: box?.binary ?? spec.command,
      args: box ? [...box.args,'/usr/bin/node',...spec.args] : spec.args,
      cwd: params.worktreePath,
      env: box ? {} : env,
      timeoutMs: spec.timeout_seconds * 1000,
      maxBuffer: 2 * 1024 * 1024,
      signal: params.signal,
    }).finally(()=>box?.close());

    if (procRes.aborted || params.signal?.aborted) {
      if (!procRes.confirmedStopped) {
        throw new Error('STOP_UNCONFIRMED: Test process tree could not be confirmed stopped after cancellation');
      }
      throw new Error('TEST_INTERRUPTED: Local test execution cancelled by user control');
    }
    if (!procRes.confirmedStopped) {
      throw new Error(`STOP_UNCONFIRMED: Descendant process tree for test "${spec.id}" remained active after exit/timeout`);
    }

    const timedOut = procRes.timedOut;
    const spawnError = procRes.spawnErrorCode !== undefined;
    const exitCode = spawnError ? null : (timedOut ? 1 : (procRes.exitCode ?? 1));
    const combined = procRes.spawnErrorCode === 'ENOENT'
      ? `Executable "${spec.command}" not found`
      : `${procRes.stdout}\n${procRes.stderr}${procRes.spawnErrorMessage ? `\n${procRes.spawnErrorMessage}` : ''}`.trim();

    const truncated = combined.length > MAX_TEST_EXCERPT;
    const excerpt = truncated ? `${combined.slice(0, MAX_TEST_EXCERPT)}\n...[output truncated]` : combined;
    if (params.requireTapTests) {
      // Node 22 reports the script itself as a passing subtest when no tests
      // register. A filename-only result is ambiguous, not acceptance evidence.
      const lines = procRes.stdout.split('\n');
      const script = spec.args.at(-1);
      const counts = (label:string) => lines.filter(l => l.startsWith('# '+label+' '));
      const tests = counts('tests');
      if (!script || !lines.some(l => l.startsWith('# Subtest: ') && l !== '# Subtest: ' + normalize(script)) ||
          tests.length !== 1 || !/^# tests [1-9][0-9]*$/.test(tests[0]!) ||
          counts('pass').length !== 1 || counts('pass')[0] !== tests[0]!.replace('tests','pass') ||
          ['fail','cancelled','skipped','todo'].some(label=>counts(label).length !== 1 || counts(label)[0] !== '# '+label+' 0')) {
        throw new Error('missing_or_skipped_tests');
      }
    }
    const passed = !spawnError && !timedOut && exitCode === 0;
    outcomes.push({
      command_id: spec.id,
      command_display: box ? spec.id : `${spec.command} ${spec.args.join(' ')}`.trim(),
      exit_code: exitCode,
      timed_out: timedOut,
      passed,
      duration_ms: Date.now() - started,
      output_excerpt: box ? '' : excerpt,
      truncated,
      failure_category: spawnError ? 'spawn_error' : classifyTestFailure(exitCode, timedOut, combined),
    });
  }

  // Build explicit per-criterion command coverage map (F2)
  const outcomeById = new Map(outcomes.map(o => [o.command_id, o]));
  const specById = new Map(params.commands.map(c => [c.id, c]));
  const missingCriteriaIndices: number[] = [];
  const criteriaEvidence: TestReportArtifact['criteria_evidence'] = [];

  const ruleResults: NonNullable<TestReportArtifact['rule_results']> = [];
  for (const index of params.criteriaIndices) {
    const rules = params.rules?.filter(r => r.kind === 'functional' && r.criterion_index === index);
    if (rules && !rules.length) continue;
    const mappedIds = new Set<string>();
    // 1. Explicit config coverage on command spec
    for (const spec of params.commands) {
      // An explicit covers_criteria list is a narrower declaration and must
      // win over covers_all_criteria. This prevents one broad command from
      // silently satisfying unrelated acceptance criteria.
      if (spec.covers_criteria) {
        if (spec.covers_criteria.includes(index)) mappedIds.add(spec.id);
      } else if (spec.covers_all_criteria) {
        mappedIds.add(spec.id);
      }
    }
    // 2. Validated planner verification_plan mapping (only referencing approved executed commands)
    for (const cmdId of params.criterionCommandMap?.get(index) ?? []) {
      const spec = specById.get(cmdId);
      // Do not allow planner to force a command onto a criterion if the command explicitly declared covers_criteria excluding it
      if (spec && (!spec.covers_criteria || spec.covers_criteria.includes(index))) {
        mappedIds.add(cmdId);
      }
    }
    // 3. Single-criterion fallback when command did not restrict covers_criteria
    if (mappedIds.size === 0 && params.criteriaIndices.length === 1) {
      for (const spec of params.commands) {
        if (!spec.covers_criteria || spec.covers_criteria.includes(index)) {
          mappedIds.add(spec.id);
        }
      }
    }

    const requiredIds = rules?.flatMap(r => r.kind==='functional' ? r.command_ids : []) ?? [];
    for (const id of requiredIds) {
      const spec = specById.get(id);
      if (spec && (!spec.covers_criteria || spec.covers_criteria.includes(index))) mappedIds.add(id);
    }
    for (const r of rules ?? []) {
      if (r.kind!=='functional') continue;
      const ids = r.command_ids.length ? r.command_ids : [...mappedIds];
      const status = ids.some(id=>!outcomeById.has(id)) ? 'not_run' : !ids.length || ids.some(id=>!mappedIds.has(id)) ? 'unmapped'
        : ids.every(id=>outcomeById.get(id)?.passed) ? 'passed' : 'failed';
      ruleResults.push({ rule_id:r.id, command_ids:ids, status });
    }
    const coveredOutcomes = [...mappedIds]
      .map(id => outcomeById.get(id))
      .filter((o): o is NonNullable<typeof o> => Boolean(o));

    if (coveredOutcomes.length === 0 || requiredIds.some(id=>!mappedIds.has(id))) {
      missingCriteriaIndices.push(index);
      criteriaEvidence.push({
        criterion_index: index,
        passed: false,
        command_id: 'unmapped',
        evidence: `No approved test command mapped to verify acceptance criterion #${index}`,
      });
      continue;
    }

    const critPassed = coveredOutcomes.every(o => o.passed);
    const primary = coveredOutcomes[0]!;
    const summary = coveredOutcomes
      .map(o => `${o.command_id}=${o.passed ? 'passed' : `failed(${o.failure_category},exit=${o.exit_code})`}`)
      .join(', ');
    criteriaEvidence.push({
      criterion_index: index,
      passed: critPassed,
      command_id: primary.command_id,
      evidence: `Local test run on ${headSha.slice(0, 12)} (fp=${fp.fingerprint.slice(0, 10)}): ${summary}`,
    });
  }

  const allCommandsPassed = outcomes.every(o => o.passed);
  const allCriteriaPassed = criteriaEvidence.length > 0 && criteriaEvidence.every(c => c.passed) && missingCriteriaIndices.length === 0;
  const overallPassed = allCommandsPassed && allCriteriaPassed;

  return {
    candidate_sha: headSha,
    worktree_dirty: worktreeDirty,
    worktree_fingerprint: fp.fingerprint,
    overall_passed: overallPassed,
    missing_criteria_indices: missingCriteriaIndices,
    commands: outcomes,
    criteria_evidence: criteriaEvidence,
    ...(params.rules ? { rule_results: ruleResults } : {}),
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
