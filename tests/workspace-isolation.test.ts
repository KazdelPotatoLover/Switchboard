import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { assertGitBoundary, capsule, boundaryReady } from '../src/orchestration/isolation.js';
import {
  cleanupRunWorktree,
  createCheckpointCommit,
  createRunWorktree,
  inspectRepoBaseline,
  inspectWorktreeChanges,
  runApprovedTestCommands,
} from '../src/orchestration/workspace.js';

function createTempGitRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'switchboard-wt-test-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src', 'index.ts'), 'export const value = 1;\n', 'utf8');
  writeFileSync(join(dir, 'README.md'), '# Temp Repo\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir });
  return dir;
}

describe('Git worktree & test execution isolation (B3)', () => {
  it('A04：不导入未写入的挂载占位文件，拒绝活动钩子和路径别名',()=>{
    const repo=createTempGitRepo();
    try {
      const box=capsule(repo,['src/new.ts'],[]);
      try { box.importFiles(); } finally { box.close(); }
      expect(existsSync(join(repo,'src/new.ts'))).toBe(false);
      symlinkSync('index.ts',join(repo,'src/alias.ts'));
      expect(()=>capsule(repo,['src/alias.ts'],[])).toThrow();
      writeFileSync(join(repo,'.git/hooks/pre-commit'),'exit 1');
      expect(()=>assertGitBoundary(repo)).toThrow(/钩子/);
    } finally { rmSync(repo,{recursive:true,force:true}); }
  });
  it('A03/A04：未配置拒绝写入；隔离副本不共享 Git、凭据、网络或越界路径', () => {
    expect(boundaryReady(undefined)).toBe(false);
    if (process.platform!=='linux' || !boundaryReady('/usr/bin/node')) return;
    const repo = createTempGitRepo();
    try {
      const box = capsule(repo,['src'],[]);
      try {
        const script = 'const fs=require("fs"); if(fs.existsSync(".git") || process.env.TEST_TOKEN)process.exit(2);' +
          'require("child_process").execFileSync("/usr/bin/node",["-e", "if(Object.keys(require(\'os\').networkInterfaces()).some(i=>i!==\'lo\')) process.exit(3)"]);' +
          'try{fs.writeFileSync("README.md","bad");process.exit(4)}catch{} fs.writeFileSync("src/index.ts","good");';
        execFileSync(box.binary,[...box.args,'/usr/bin/node','-e',script], { env: { TEST_TOKEN:'fixture' } });
        expect(readFileSync(join(repo,'src/index.ts'),'utf8')).not.toBe('good');
        box.importFiles();
        expect(readFileSync(join(repo,'src/index.ts'),'utf8')).toBe('good');
      } finally { box.close(); }
    } finally { rmSync(repo,{recursive:true,force:true}); }
  });
  it('A02：规则筛选优先于显式覆盖、全覆盖、计划和单项回退', async () => {
    const repo = createTempGitRepo();
    try {
      for (const mapping of [{ covers_all_criteria: true },{ covers_criteria: [0] },{}, { covers_criteria: [] }]) {
        const report = await runApprovedTestCommands({ worktreePath: repo, criteriaIndices: [0],
          commands: [{ id: 'unit', label: '单测', command: process.execPath, args: ['-v'], env_allowlist: [], timeout_seconds: 5, ...mapping }],
          criterionCommandMap: 'covers_criteria' in mapping ? new Map([[0,['unit']]]) : undefined,
          rules: [{ kind: 'execution_policy', criterion_index: 0, id: 'deny', check: 'no_push' }],
        });
        expect(report.criteria_evidence).toEqual([]);
        expect(report.overall_passed).toBe(false);
      }
    } finally { rmSync(repo, { recursive: true, force: true }); }
  });
  it('isolates edits in run worktree without touching user dirty files, validates scope/symlinks, and runs deterministic tests', async () => {
    const repo = createTempGitRepo();
    const outsideFile = join(tmpdir(), `switchboard-outside-${Date.now()}.txt`);
    writeFileSync(outsideFile, 'outside secret', 'utf8');
    try {
      // Simulate user having uncommitted edits in their main working tree
      writeFileSync(join(repo, 'README.md'), '# Uncommitted User Work\n', 'utf8');
      const baseline = await inspectRepoBaseline(repo);
      expect(baseline.dirty).toBe(true);
      expect(baseline.dirty_files).toContain('README.md');

      const wt = await createRunWorktree({
        repoRoot: repo,
        worktreesDir: '.switchboard/worktrees',
        branchPrefix: 'codex/run-',
        runId: '11111111-2222-4333-8444-555555555555',
        baseSha: baseline.head_sha,
      });

      // Worktree starts from clean HEAD without disturbing main repo uncommitted edit
      expect(readFileSync(join(wt.worktree_path, 'README.md'), 'utf8')).toBe('# Temp Repo\n');

      // Out-of-scope edit & symlink escape must be caught
      writeFileSync(join(wt.worktree_path, 'README.md'), '# Disallowed edit\n', 'utf8');
      symlinkSync(outsideFile, join(wt.worktree_path, 'src', 'escape.txt'));
      const badInspect = await inspectWorktreeChanges({
        worktreePath: wt.worktree_path,
        baseSha: baseline.head_sha,
        allowedWritePaths: ['src'],
        denyWritePaths: ['.env', '.switchboard', '.git'],
      });
      expect(badInspect.violations.length).toBe(2);
      await expect(createCheckpointCommit({
        worktreePath: wt.worktree_path,
        baseSha: baseline.head_sha,
        allowedWritePaths: ['src'],
        denyWritePaths: ['.env', '.switchboard', '.git'],
        message: 'should fail',
      })).rejects.toThrow(/scope violations/i);

      // Revert violations and make valid edit in allowed src/
      writeFileSync(join(wt.worktree_path, 'README.md'), '# Temp Repo\n', 'utf8');
      rmSync(join(wt.worktree_path, 'src', 'escape.txt'));
      writeFileSync(join(wt.worktree_path, 'src', 'index.ts'), 'export const value = 2;\n', 'utf8');

      // Dirty worktree is preserved by non-forced cleanup
      const skipCleanup = await cleanupRunWorktree(wt, { force: false });
      expect(skipCleanup.removed).toBe(false);

      // Checkpoint commit succeeds and advances candidate SHA
      const committed = await createCheckpointCommit({
        worktreePath: wt.worktree_path,
        baseSha: baseline.head_sha,
        allowedWritePaths: ['src'],
        denyWritePaths: ['.env', '.switchboard', '.git'],
        message: 'feat: update value to 2',
      });
      expect(committed.committed).toBe(true);
      expect(committed.sha).not.toBe(baseline.head_sha);

      // Run approved deterministic test commands with sanitized env
      process.env.SWITCHBOARD_AGENT_TOKEN = 'must-not-leak-to-test';
      const report = await runApprovedTestCommands({
        worktreePath: wt.worktree_path,
        commands: [
          {
            id: 'check_env_and_value',
            label: 'Check value and clean env',
            command: process.execPath,
            args: ['-e', 'const fs=require("fs"); if (process.env.SWITCHBOARD_AGENT_TOKEN) process.exit(2); if (!fs.readFileSync("src/index.ts","utf8").includes("value = 2")) process.exit(3); console.log("PASS");'],
            timeout_seconds: 15,
            env_allowlist: [],
          },
        ],
        criteriaIndices: [0],
      });
      delete process.env.SWITCHBOARD_AGENT_TOKEN;

      expect(report.overall_passed).toBe(true);
      expect(report.candidate_sha).toBe(committed.sha);
      expect(report.worktree_dirty).toBe(false);
      expect(report.criteria_evidence[0]?.passed).toBe(true);

      // Original user working directory remained completely untouched!
      expect(readFileSync(join(repo, 'README.md'), 'utf8')).toBe('# Uncommitted User Work\n');
      expect(readFileSync(join(repo, 'src', 'index.ts'), 'utf8')).toBe('export const value = 1;\n');

      // Clean worktree can be removed safely
      const cleaned = await cleanupRunWorktree(wt, { force: false, deleteBranch: true });
      expect(cleaned.removed).toBe(true);
    } finally {
      rmSync(outsideFile, { force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('只把明确的 TypeScript 加载错误归为环境故障，不吞掉业务断言或编译错误', async () => {
    const repo = createTempGitRepo();
    try {
      const messages = [
        '# TypeError [ERR_UNKNOWN_FILE_EXTENSION]: Unknown file extension ".ts" for /tmp/app.ts\n# fail 1',
        'Error [ERR_NO_TYPESCRIPT]: Node.js is not compiled with TypeScript support',
        'AssertionError [ERR_ASSERTION]: Expected ERR_NO_TYPESCRIPT or ERR_UNKNOWN_FILE_EXTENSION',
        'src/app.ts: error TS2322: Type string is not assignable to number',
        'Error: Cannot find module "./misspelled"',
      ];
      const report = await runApprovedTestCommands({
        worktreePath: repo, criteriaIndices: [0],
        commands: messages.map((message, i) => ({
          id: 'check_' + i, label: '分类测试', command: process.execPath,
          args: ['-e', 'console.error(' + JSON.stringify(message) + '); process.exit(1)'], timeout_seconds: 10, env_allowlist: [],
        })),
      });
      expect(report.commands.map(c => c.failure_category)).toEqual([
        'test_environment', 'test_environment', 'assertion', 'compile', 'compile',
      ]);
      expect(report.overall_passed).toBe(false);
    } finally { rmSync(repo, { recursive: true, force: true }); }
  });

  it('detects failing commands and timeouts honestly', async () => {
    const repo = createTempGitRepo();
    try {
      const report = await runApprovedTestCommands({
        worktreePath: repo,
        commands: [
          {
            id: 'fail_cmd',
            label: 'Failing test',
            command: process.execPath,
            args: ['-e', 'console.error("AssertionError: expected 2"); process.exit(1)'],
            timeout_seconds: 10,
            env_allowlist: [],
          },
          {
            id: 'slow_cmd',
            label: 'Timeout test',
            command: process.execPath,
            args: ['-e', 'setTimeout(() => {}, 10000)'],
            timeout_seconds: 1,
            env_allowlist: [],
          },
        ],
        criteriaIndices: [0],
      });
      expect(report.overall_passed).toBe(false);
      expect(report.commands[0]?.failure_category).toBe('assertion');
      expect(report.commands[1]?.timed_out).toBe(true);
      expect(report.commands[1]?.failure_category).toBe('timeout');
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('does not let a broad command claim a criterion explicitly excluded by its mapping', async () => {
    const repo = createTempGitRepo();
    try {
      const report = await runApprovedTestCommands({
        worktreePath: repo,
        commands: [
          {
            id: 'broad',
            label: 'Broad check',
            command: process.execPath,
            args: ['-e', 'console.log("PASS")'],
            timeout_seconds: 10,
            env_allowlist: [],
            covers_all_criteria: true,
            covers_criteria: [0],
          },
        ],
        criteriaIndices: [0, 1],
      });

      expect(report.criteria_evidence).toHaveLength(2);
      expect(report.criteria_evidence.find(c => c.criterion_index === 0)?.passed).toBe(true);
      expect(report.criteria_evidence.find(c => c.criterion_index === 1)?.command_id).toBe('unmapped');
      expect(report.missing_criteria_indices).toEqual([1]);
      expect(report.overall_passed).toBe(false);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
