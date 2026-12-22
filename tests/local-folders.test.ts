import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serve } from '@hono/node-server';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import type { CollaborationService } from '../src/domain/service.js';
import { credentialSchema } from '../src/config.js';

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });

async function fixture(enabled = true) {
  const root = await mkdtemp(join(tmpdir(), 'solo-folders-'));
  cleanup.push(() => rm(root, { force: true, recursive: true }));
  const tokens = [randomUUID(), randomUUID(), randomUUID()] as const;
  const credentials = tokens.map((token, i) => credentialSchema.parse({
    member: 'fixture-' + i, repo: 'test/repo', role: i === 2 ? 'agent' : 'human', local_admin: i === 0,
    token_hash: createHash('sha256').update(token).digest('hex'), expires_at: new Date(Date.now() + 90000).toISOString(),
  }));
  let now = Date.now();
  const options = { service: {} as CollaborationService, credentials: () => credentials,
    soloRoot: enabled ? root : undefined, clock: () => new Date(now) };
  const app = createApp(options);
  const server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' });
  cleanup.push(() => new Promise<void>(resolve => { server.close(() => resolve()); }));
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('测试服务器未监听');
  const origin = 'http://127.0.0.1:' + address.port;
  const login = async (token = tokens[0]) => {
    const res = await fetch(origin + '/auth/login', { method: 'POST', headers: { Origin: origin,
      'Content-Type': 'application/json' }, body: JSON.stringify({ token }) });
    expect(res.status).toBe(200);
    return { Origin: origin, Cookie: res.headers.get('set-cookie')!.split(';')[0]! };
  };
  const local = (path: string, headers: Record<string, string>, body?: unknown) => fetch(origin + '/api/v1/local/' + path, {
    headers: { ...headers, 'Content-Type': 'application/json' }, method: body ? 'POST' : 'GET',
    body: body ? JSON.stringify(body) : undefined,
  });
  const session = async () => {
    const headers = await login();
    const res = await local('session', headers);
    expect(res.status).toBe(200);
    const { data } = await res.json();
    expect(data.csrf_token).toMatch(/^[a-f0-9]{64}$/);
    return { ...headers, 'X-CSRF-Token': data.csrf_token as string };
  };
  return { app, options, origin, tokens, credentials, login, local, session, root, advance: () => { now += 180000; } };
}

describe('WSL 单人目录授权', () => {
  it('未指定私有索引时只提供浏览和预览，不注册确认、历史或画板接口', async () => {
    const f = await fixture();
    const headers = await f.session();
    expect((await (await f.local('session', headers)).json()).data.recent).toBe(false);
    expect((await f.local('projects/open', headers, {})).status).toBe(404);
    for (const path of ['recent', randomUUID() + '/atlas', randomUUID() + '/runs']) {
      expect((await f.local('projects/' + path, headers)).status).toBe(404);
    }
  });

  it('按层分页，目录标识仅在原会话、原目录且未过期时有效', async () => {
    const f = await fixture();
    const headers = await f.session();
    const child = join(f.root, 'app');
    await mkdir(join(child, 'src'), { recursive: true });
    await mkdir(join(f.root, '.switchboard'));
    await writeFile(join(f.root, 'private.txt'), '不可读取');
    await symlink(tmpdir(), join(f.root, 'escape'));
    await mkdir(join(f.root, 'denied'), { mode: 0 });
    for (let i = 0; i < 50; i++) await mkdir(join(f.root, 'item-' + i));
    const res = await f.local('folders', headers);
    expect(res.status).toBe(200);
    const first = (await res.json()).data;
    expect(first.folders).toHaveLength(50);
    expect(JSON.stringify(first)).not.toContain(f.root);
    const next = (await (await f.local('folders?cursor=' + first.next_cursor, headers)).json()).data;
    const all = [...first.folders, ...next.folders];
    expect(all.map(d => d.name).sort()).toEqual(['app', ...Array.from({ length: 50 }, (_, i) => 'item-' + i)].sort());
    const folder = all.find(d => d.name === 'app');
    const query = 'folders?parent_id=' + folder.folder_id;
    const children = (await (await f.local(query, headers)).json()).data;
    expect(children.folders.map((d: { name: string }) => d.name)).toEqual(['src']);
    expect(children.breadcrumbs).toHaveLength(2);
    expect((await f.local('folders?parent_id=' + children.breadcrumbs[0].folder_id, headers)).status).toBe(200);
    expect((await f.local(query, await f.session())).status).toBe(409);
    await rename(child, join(f.root, 'moved'));
    await mkdir(child);
    expect((await f.local(query, headers)).status).toBe(409);
    f.advance();
    expect((await f.local('folders?cursor=' + first.next_cursor, headers)).status).toBe(409);
    await chmod(join(f.root, 'denied'), 0o700);
  });

  it('拒绝越界路径、替换链接、特殊文件、运行工作树及越权参数，不返回宿主路径', async () => {
    const f = await fixture();
    const headers = await f.session();
    const child = join(f.root, 'app');
    await mkdir(child);
    const { folders } = (await (await f.local('folders', headers)).json()).data;
    await rename(child, child + '-original');
    await symlink(child + '-original', child);
    await symlink(tmpdir(), join(f.root, 'outside'));
    await mkdir(join(f.root, 'worktree', 'src'), { recursive: true });
    await writeFile(join(f.root, 'worktree', '.git'), 'gitdir: /not-authorized');
    execFileSync('mkfifo', [join(f.root, 'pipe')]);
    for (const input of [{ folder_id: folders[0].folder_id }, { path: tmpdir() }, { path: f.root + '-other' },
      { path: f.root + '/../app' }, { path: child }, { path: join(f.root, 'outside') }, { path: join(f.root, 'pipe') },
      { path: join(f.root, 'worktree', 'src') }, { path: f.root, repo: 'other/repo' }]) {
      const res = await f.local('projects/inspect', headers, input);
      expect([400, 403, 409]).toContain(res.status);
      expect(await res.text()).not.toContain(f.root);
    }
    expect((await f.local('folders?path=/', headers)).status).toBe(400);
    expect((await f.local('folders?parent_id=1&parent_id=2', headers)).status).toBe(400);
    expect(() => createApp({ ...f.options, soloRoot: join(f.root, 'worktree', 'src') })).toThrow();
    await mkdir(join(f.root, '.git'));
    expect(() => createApp({ ...f.options, soloRoot: join(f.root, '.git') })).toThrow();
  });

  it('区分普通目录、子目录、嵌套仓库和空仓库；只读取受限 Git 元数据', async () => {
    const f = await fixture();
    const headers = await f.session();
    const inspect = async (path: string) => {
      const res = await f.local('projects/inspect', headers, { path });
      expect(res.status).toBe(200);
      return (await res.json()).data;
    };
    const cwd = join(f.root, 'app');
    await mkdir(join(cwd, 'src'), { recursive: true });
    expect(await inspect(cwd)).toMatchObject({ kind: 'not_git', guidance: expect.stringContaining('Git') });
    expect(await readdir(cwd)).toEqual(['src']);
    const git = (...args: string[]) => execFileSync('git', args, { cwd });
    git('init', '-q', '-b', 'main');
    const empty = await inspect(cwd);
    expect(empty).toMatchObject({ kind: 'git', branch: 'main', unborn: true, remote: null, nested: false });
    expect(empty.guidance).toContain('首次提交');
    expect(empty).not.toHaveProperty('repo');
    expect((await inspect(join(cwd, 'src'))).kind).toBe('subdirectory');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'init');
    expect(await inspect(cwd)).toMatchObject({ branch: 'main', detached: false, unborn: false });
    git('checkout', '--detach', '-q');
    expect(await inspect(cwd)).toMatchObject({ branch: null, detached: true, unborn: false });
    git('checkout', '-q', 'main');
    git('remote', 'add', 'origin', 'git@example.invalid:org/app.git');
    git('pack-refs', '--all');
    expect(await inspect(cwd)).toMatchObject({ unborn: false, remote: 'example.invalid/org/app' });
    git('init', '-q', '-b', 'feature', 'src');
    expect(await inspect(join(cwd, 'src'))).toMatchObject({ kind: 'git', branch: 'feature', nested: true });
    git('remote', 'set-url', 'origin', 'https://fixture:private@example.invalid/org/app.git');
    const sensitive = await inspect(cwd);
    expect(sensitive.remote_status).toBe('unverified');
    expect(JSON.stringify(sensitive)).not.toContain('private');
    expect((await readdir(cwd)).sort()).toEqual(['.git', 'src']);
    await rename(join(cwd, '.git/config'), join(cwd, '.git/original'));
    await symlink('original', join(cwd, '.git/config'));
    expect((await f.local('projects/inspect', headers, { path: cwd })).status).toBe(403);
  });

  it('不展开外部配置、不信任歧义远程，不跟随引用链接或读取超限元数据', async () => {
    const f = await fixture();
    const headers = await f.session();
    const cwd = join(f.root, 'app');
    await mkdir(cwd);
    const git = (...args: string[]) => execFileSync('git', args, { cwd });
    git('init', '-q', '-b', 'test/branch');
    const inspect = () => f.local('projects/inspect', headers, { path: cwd });
    git('config', 'include.path', '/not-authorized');
    expect((await (await inspect()).json()).data.remote_status).toBe('unverified');
    git('config', '--unset', 'include.path');
    git('remote', 'add', 'origin', '/tmp/secret/app');
    expect((await (await inspect()).json()).data.remote_status).toBe('unverified');
    git('remote', 'set-url', 'origin', 'https://example.invalid/org/app.git');
    git('remote', 'add', 'upstream', 'https://example.invalid/other/app.git');
    expect((await (await inspect()).json()).data.remote_status).toBe('unverified');
    const link = join(cwd, '.git/refs/heads/test');
    await symlink(f.root, link);
    expect((await inspect()).status).toBe(403);
    await rm(link);
    await writeFile(join(cwd, '.git/config'), 'x'.repeat(128 * 1024 + 1));
    expect((await inspect()).status).toBe(409);
    await rm(join(cwd, '.git/config'));
    execFileSync('mkfifo', [join(cwd, '.git/config')]);
    expect((await inspect()).status).toBe(403);
  });

  it('默认不开放，不能与账号或代理配置混用', async () => {
    const f = await fixture(false);
    const headers = await f.login();
    expect((await f.local('session', headers)).status).toBe(404);
    expect((await f.local('folders', headers)).status).toBe(404);
    expect(() => createApp({ ...f.options, soloRoot: f.root, trustProxy: true })).toThrow();
    expect(() => createApp({ ...f.options, soloRoot: f.root, authMode: 'accounts', credentials: undefined })).toThrow();
  });

  it('仅本机管理员浏览器会话可用，拒绝令牌、错误来源、代理和跨会话防伪值', async () => {
    const f = await fixture();
    const admin = await f.login();
    expect((await f.local('session', {})).status).toBe(401);
    expect((await f.local('session', await f.login(f.tokens[1]))).status).toBe(403);
    for (const token of f.tokens) {
      expect((await f.local('session', { ...admin, Authorization: 'Bearer ' + token })).status).toBe(403);
    }
    for (const headers of [{ Cookie: admin.Cookie }, { ...admin, Origin: 'https://external.invalid' },
      { ...admin, 'X-Forwarded-For': '127.0.0.1' }, { ...admin, 'Sec-Fetch-Site': 'cross-site' }]) {
      expect((await f.local('session', headers)).status).toBe(403);
    }
    const trusted = await f.session();
    expect((await f.local('projects/inspect', admin, { path: f.root })).status).toBe(403);
    expect((await f.local('projects/inspect', { ...trusted, Cookie: admin.Cookie }, { path: f.root })).status).toBe(403);
    expect((await f.app.request(f.origin + '/api/v1/local/session', { headers: trusted })).status).toBe(403);
    f.credentials[0]!.local_admin = false;
    expect((await f.local('session', trusted)).status).toBe(403);
  });
});
