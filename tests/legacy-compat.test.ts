import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installAgentsBlock, removeAgentsBlock } from '../src/client/setup.js';
import { resolveServerConfig } from '../src/config.js';
import { resolveStateRelative, stateDirName, statePath, withLegacyEnv } from '../src/legacy.js';

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'switchboard-legacy-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('legacy Preflight compatibility', () => {
  it('mirrors PREFLIGHT_* env vars without overriding SWITCHBOARD_*', () => {
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const env = withLegacyEnv({ PREFLIGHT_PORT: '4000', PREFLIGHT_HOST: '0.0.0.0', SWITCHBOARD_HOST: '127.0.0.1' });
    expect(env.SWITCHBOARD_PORT).toBe('4000');
    expect(env.SWITCHBOARD_HOST).toBe('127.0.0.1');
    expect(env.PREFLIGHT_PORT).toBe('4000');
  });

  it('accepts legacy env vars in server config resolution', () => {
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const config = resolveServerConfig({ PREFLIGHT_AUTH_MODE: 'local', PREFLIGHT_PORT: '4555', PREFLIGHT_AUTH_FILE: '.preflight/auth.json', DATABASE_URL: 'postgres://u:p@127.0.0.1:5432/db' });
    expect(config.port).toBe(4555);
    expect(config.authMode).toBe('local');
    expect(config.authMode === 'local' && config.authFile).toBe('.preflight/auth.json');
  });

  it('uses .switchboard by default and falls back to an existing .preflight directory', () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const fresh = tempDir();
    expect(stateDirName(fresh)).toBe('.switchboard');
    expect(resolveStateRelative(fresh, '.switchboard/connection.json')).toBe('.switchboard/connection.json');

    const legacy = tempDir();
    mkdirSync(join(legacy, '.preflight'));
    expect(stateDirName(legacy)).toBe('.preflight');
    expect(statePath(legacy, 'connection.json')).toBe(join(legacy, '.preflight', 'connection.json'));
    expect(resolveStateRelative(legacy, '.switchboard/worktrees')).toBe('.preflight/worktrees');
    expect(resolveStateRelative(legacy, 'custom/worktrees')).toBe('custom/worktrees');
    expect(stderr).toHaveBeenCalled();

    mkdirSync(join(legacy, '.switchboard'));
    expect(stateDirName(legacy)).toBe('.switchboard');
  });

  it('replaces and removes a legacy managed AGENTS.md block', () => {
    const cwd = tempDir();
    writeFileSync(join(cwd, 'AGENTS.md'), '# Repo\n\n<!-- PREFLIGHT:MANAGED:START -->\nold\n<!-- PREFLIGHT:MANAGED:END -->\n\ntail\n', 'utf8');
    const config = {
      version: 1 as const,
      server_url: 'http://127.0.0.1:3000/mcp',
      project_id: '00000000-0000-4000-8000-000000000001',
      repo: 'acme/repo',
      member: 'alice',
      token_env_var: 'SWITCHBOARD_AGENT_TOKEN',
    };
    expect(installAgentsBlock(cwd, config).status).toBe('updated');
    const updated = readFileSync(join(cwd, 'AGENTS.md'), 'utf8');
    expect(updated).not.toContain('PREFLIGHT:MANAGED');
    expect(updated).toContain('SWITCHBOARD:MANAGED:START');
    expect(updated).toContain('tail');

    writeFileSync(join(cwd, 'AGENTS.md'), '<!-- PREFLIGHT:MANAGED:START -->\nold\n<!-- PREFLIGHT:MANAGED:END -->\n', 'utf8');
    expect(removeAgentsBlock(cwd)).toBe(true);
    expect(readFileSync(join(cwd, 'AGENTS.md'), 'utf8')).toBe('');
  });
});
