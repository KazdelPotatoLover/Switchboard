import { randomUUID } from 'node:crypto';
import { fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseConnection, type ConnectionConfig } from '../client/connection.js';
import { renderCodexTomlSnippet } from '../client/setup.js';
import type { NewProjectRule } from '../config.js';
import { DomainError } from '../domain/contracts.js';
import { directoryId, optionalStat, stale, withDirectory, type Directory } from './directories.js';
import { metadata } from './git-preview.js';

const names = ['.gitignore', 'codex-mcp.toml', 'connection.json'] as const;
const blocked = () => new DomainError('LOCAL_SETUP_CONFLICT', '本机配置目录权限不足或文件冲突。请检查 .switchboard 后重新预览，不会覆盖原文件。', 409);

export function localConnection(rule: NewProjectRule, projectId: string, port: number) {
  return parseConnection({ version: 1, server_url: 'http://127.0.0.1' + (port === 80 ? '' : ':' + port) + '/mcp',
    project_id: projectId, repo: rule.repo, member: rule.agent_member, token_env_var: rule.token_env_var });
}

export function connectionText(config: ConnectionConfig) {
  return JSON.stringify(config, null, 2) + '\n';
}

function pin(dir: Directory) {
  const info = fstatSync(dir.handle.fd, { bigint: true });
  if (realpathSync(dir.fdPath) !== dir.path || directoryId(info) !== dir.id) throw stale();
  return info;
}

// Publish a complete file without replacing a competing writer's destination.
// All names are constants, accessed through the pinned, owner-only directory.
function publish(dir: Directory, name: string, content: string) {
  const tmp = join(dir.fdPath, '.' + randomUUID() + '.tmp');
  writeFileSync(tmp, content, { mode: 0o600, flag: 'wx', flush: true });
  try {
    if (pin(dir).mode & 0o077n) throw blocked();
    linkSync(tmp, join(dir.fdPath, name));
  } finally { unlinkSync(tmp); }
  fsyncSync(dir.handle.fd);
}

// No configuration means a fresh preview: even a seemingly identical file
// is foreign. Only a private recovery record permits recognizing our output.
export async function setupFiles(root: Directory, config?: ConnectionConfig,
  write?: { directory: string | null; files: string[]; authorize: () => void }) {
  const base = join(root.fdPath, '.switchboard');
  const expected = config && { '.gitignore': '*\n', 'codex-mcp.toml': renderCodexTomlSnippet(config), 'connection.json': connectionText(config) };
  const relative = (name: string) => '.switchboard/' + name;
  try {
    const before = await optionalStat(base);
    if (write && (before ? directoryId(before) : null) !== write.directory) throw stale();
    if (!before) {
      if (!write) return { directory: null, files: names.map(relative) };
      pin(root);
      write.authorize();
      mkdirSync(base, { mode: 0o700 });
      fsyncSync(root.handle.fd);
    }
    return await withDirectory(root, '.switchboard', async dir => {
      if ((before && directoryId(before) !== dir.id) || (pin(dir).mode & 0o077n)) throw blocked();
      const missing: (typeof names)[number][] = [];
      for (const name of names) {
        const actual = await metadata(dir, name, 16384, blocked);
        if (actual === null) missing.push(name);
        else if (!expected || actual !== expected[name] || (lstatSync(join(dir.fdPath, name)).mode & 0o777) !== 0o600) throw blocked();
      }
      if (write && expected) {
        if (missing.some(name => !write.files.includes(relative(name)))) throw stale();
        pin(root);
        write.authorize();
        for (const name of missing) publish(dir, name, expected[name]);
      }
      return { directory: dir.id, files: missing.map(relative) };
    });
  } catch (error) {
    if (error instanceof DomainError) throw error;
    throw blocked();
  }
}
