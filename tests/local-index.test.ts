import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { ProjectIndex } from '../src/local/project-index.js';

const roots: string[] = [];
afterEach(() => { for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function fixture() {
  const base = mkdtempSync(join(tmpdir(), 'solo-index-'));
  roots.push(base);
  const state = join(base, 'private');
  const root = join(base, 'folders');
  for (const path of [state, root]) mkdirSync(path, { mode: 0o700 });
  const owner = { member: 'owner', repo: 'home/repo', instance_id: randomUUID() };
  const binding = { path: join(root, 'first/app'), directory_id: '1:2:3', git_id: '1:3:4',
    project_id: randomUUID(), connection_version: 1, fingerprint: 'a'.repeat(64), grant_fingerprint: 'b'.repeat(64) };
  return { root, state, owner, binding, index: new ProjectIndex(state, root) };
}

it('客户端凭据仅保存哈希，重开保留，过期或撤销后不可复用', () => {
  const { root, state, owner, binding, index } = fixture();
  const args = [owner, binding.project_id, binding.grant_fingerprint] as const;
  index.remember(owner, binding, randomUUID(), new Date());
  const issued = index.updateClients(...args, new Date(), { name: 'baizhi' });
  expect(issued.token).toBeTruthy();
  expect(readFileSync(join(state, readdirSync(state)[0]!), 'utf8').includes(issued.token!)).toBe(false);
  expect(() => index.updateClients(...args, new Date(), { name: 'baizhi' })).toThrow(/重复/);
  const next = new ProjectIndex(state, root);
  next.remember(owner, binding, randomUUID(), new Date());
  expect(next.updateClients(...args, new Date())).toEqual({ clients: issued.clients });
  expect(next.updateClients(...args, new Date(issued.clients[0]!.expires_at)).clients).toHaveLength(0);
  next.updateClients(...args, new Date(), { remove: issued.clients[0]!.id });
  expect(index.updateClients(...args, new Date()).clients).toHaveLength(0);
});

it('不在预览时写文件，按本机实例、用户及原授权隔离，隐藏记录不会解绑', () => {
  const { root, state, owner, binding, index } = fixture();
  expect(index.list(owner)).toEqual([]);
  expect(readdirSync(state)).toEqual([]);
  const id = randomUUID();
  const saved = index.remember(owner, binding, id, new Date(1000));
  const restarted = new ProjectIndex(state, root);
  expect(restarted.remember(owner, binding, id, new Date(2000))).toEqual(saved);
  expect(restarted.list(owner)).toEqual([expect.objectContaining({ ...binding, last_opened: new Date(1000).toISOString() })]);
  expect(statSync(join(state, readdirSync(state)[0]!)).mode & 0o777).toBe(0o600);
  for (const change of [{ instance_id: randomUUID() }, { member: 'other' }, { repo: 'other/repo' }]) {
    expect(index.list({ ...owner, ...change })).toEqual([]);
  }
  expect(() => restarted.hide(owner, binding.project_id, 'c'.repeat(64))).toThrow(/授权已变化/);
  expect(index.list(owner)).toHaveLength(1);
  restarted.hide(owner, binding.project_id, binding.grant_fingerprint);
  expect(index.list(owner)).toEqual([]);
  expect(index.match(owner, binding)).toBe(true);
  expect(() => index.remember(owner, { ...binding, project_id: randomUUID() }, randomUUID(), new Date())).toThrow();
  index.remember(owner, binding, randomUUID(), new Date(3000));
  expect(index.list(owner)).toHaveLength(1);
});

it('同名克隆各有项目，不能静默换路径、目录、Git 元数据或连接身份', () => {
  const { root, state, owner, binding, index } = fixture();
  const second = { ...binding, path: join(root, 'second/app'), directory_id: '1:4:5', git_id: '1:5:6', project_id: randomUUID() };
  const request = randomUUID();
  index.remember(owner, binding, request, new Date(1000));
  expect(index.match(owner, second)).toBe(false);
  expect(() => index.remember(owner, second, request, new Date())).toThrow();
  index.remember(owner, second, randomUUID(), new Date(2000));
  expect(index.list(owner).map(row => row.project_id)).toEqual([second.project_id, binding.project_id]);
  for (const change of [{ path: join(root, 'moved') }, { directory_id: '1:6:7' }, { git_id: '1:7:8' },
    { fingerprint: 'b'.repeat(64) }, { project_id: randomUUID() }]) {
    expect(() => index.match(owner, { ...binding, ...change })).toThrow(/重新关联/);
  }
  mkdirSync(join(root, 'first'));
  expect(new ProjectIndex(state, join(root, 'first')).list(owner)).toHaveLength(1);
});

it('预留首次接入的创建请求，重启后复用，不暴露未完成记录或跨目录复用请求', () => {
  const { root, state, owner, binding, index } = fixture();
  const { path, git_id, directory_id } = binding;
  const reservation = { path, git_id, directory_id, rule: 'c'.repeat(64), port: 3000, title: 'Test', request_id: randomUUID() };
  const job = index.reserve(owner, reservation);
  const restarted = new ProjectIndex(state, root);
  expect(restarted.pending(owner, binding)).toEqual(job);
  expect(restarted.list(owner)).toEqual([]);
  expect(restarted.reserve(owner, reservation)).toEqual(job);
  expect(() => restarted.reserve(owner, { ...reservation, title: 'Other' })).toThrow();
  expect(() => restarted.reserve(owner, { ...reservation, request_id: randomUUID() })).toThrow();
  expect(() => restarted.reserve(owner, { ...reservation, path: join(root, 'other'), git_id: '2', directory_id: '3' })).toThrow();
  expect(() => restarted.pending(owner, { ...reservation, git_id: 'changed' })).toThrow();
  expect(() => restarted.remember(owner, binding, randomUUID(), new Date())).toThrow();
  restarted.created(owner, job, binding.project_id);
  expect(restarted.pending(owner, binding)?.project_id).toBe(binding.project_id);
  expect(() => restarted.created(owner, job, randomUUID())).toThrow();
  restarted.remember(owner, binding, job.request_id, new Date(), job.creation_id);
  expect(restarted.pending(owner, binding)).toBeUndefined();
  expect(restarted.list(owner)).toHaveLength(1);
  expect(() => restarted.reserve(owner, reservation)).toThrow();
});

it('拒绝公开、位于仓库内、被调换或损坏的索引，不覆盖或泄露原内容', () => {
  const { root, state, owner, binding, index } = fixture();
  expect(() => new ProjectIndex(root, root)).toThrow();
  const nested = join(root, 'private');
  mkdirSync(nested, { mode: 0o700 });
  expect(() => new ProjectIndex(nested, root)).toThrow();
  chmodSync(state, 0o755);
  expect(() => new ProjectIndex(state, root)).toThrow();
  chmodSync(state, 0o700);
  index.remember(owner, binding, randomUUID(), new Date());
  const file = join(state, readdirSync(state)[0]!);
  writeFileSync(file, 'corrupt');
  expect(() => index.remember(owner, binding, randomUUID(), new Date())).toThrow(/私有索引/);
  expect(readFileSync(file, 'utf8')).toBe('corrupt');
  renameSync(file, file + '.original');
  symlinkSync(file + '.original', file);
  expect(() => index.list(owner)).toThrow();
  renameSync(state, state + '-moved');
  mkdirSync(state, { mode: 0o700 });
  expect(() => index.list(owner)).toThrow();
});
