import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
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
