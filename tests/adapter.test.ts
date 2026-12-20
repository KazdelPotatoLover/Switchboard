import { describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { isCheckpointOnlyTurn, workspacePermissions } from '../src/adapter/codex.js';

describe('external model checkpoint replies', () => {
  it('detects an unusable completed checkpoint response', () => {
    expect(isCheckpointOnlyTurn({ id: 'turn', status: 'completed', items: [{ type: 'agentMessage', text: 'Conversation compacted. Continue from the encrypted checkpoint.\n\n[checkpoint-ref:test]' }] })).toBe(true);
  });
  it('allows normal completions and replies that contain actual results', () => {
    for (const items of [undefined, [], [{ type: 'agentMessage', text: 'No eligible work is available.' }], [{ type: 'agentMessage', text: 'Conversation compacted. Continue from the encrypted checkpoint.' }, { type: 'agentMessage', text: 'Task claimed and verified.' }]]) {
      expect(isCheckpointOnlyTurn({ id: 'turn', status: 'completed', items })).toBe(false);
    }
  });
});

describe('worktree commit permissions', () => {
  it('allows shared Git metadata on start/resume without making the parent workspace writable', async () => {
    const root = await mkdtemp(join(tmpdir(), 'switchboard-permissions-'));
    const git = promisify(execFile);
    try {
      const repo = join(root, 'repo'), worktree = join(root, 'worktree');
      await mkdir(repo);await git('git', ['init', '-q'], { cwd: repo });
      await git('git', ['-c','user.name=Test','-c','user.email=test@example.com','commit','--allow-empty','-qm','chore: initialize fixture'], { cwd: repo });
      await git('git', ['worktree', 'add', '-b', 'codex/test', worktree], { cwd: repo });
      const metadata = await realpath(join(repo, '.git'));
      const worktreeMetadata = await realpath((await git('git', ['rev-parse','--path-format=absolute','--git-dir'], { cwd: worktree })).stdout.trim());
      expect(await workspacePermissions(worktree)).toEqual({ sandbox: 'workspace-write', config: { 'sandbox_workspace_write.writable_roots': [metadata, worktreeMetadata] } });
      const nested = join(worktree, 'nested');await mkdir(nested);
      expect(await workspacePermissions(nested)).toEqual({ sandbox: 'workspace-write' });
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});
