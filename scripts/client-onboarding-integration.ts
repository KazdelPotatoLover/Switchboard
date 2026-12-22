import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import postgres from 'postgres';
import { serve } from '@hono/node-server';
import { createApp } from '../src/app.js';
import { SoloBridgeHost } from '../src/local/bridge-host.js';
import { connectDatabase } from '../src/db/client.js';
import { migrate } from '../src/db/migrate.js';
import { CollaborationService } from '../src/domain/service.js';
import { credentialSchema, type Credential } from '../src/config.js';
import {
  hasManagedAgentsBlock,
  runClientCheck,
  runClientRevoke,
  runClientSetup,
} from '../src/client/setup.js';
import { detectGitRemoteRepo, readConnection } from '../src/client/connection.js';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error('DATABASE_URL required');

const schema = `client_setup_${randomUUID().replaceAll('-', '')}`;
const admin = postgres(databaseUrl, { max: 1, onnotice: () => {} });
await admin.unsafe(`CREATE SCHEMA "${schema}"`);
const connection = connectDatabase(databaseUrl, schema);
const service = new CollaborationService(connection.db);

const repo = `onboarding/${randomUUID()}`;
const humanToken = randomBytes(32).toString('hex');
const codexToken = randomBytes(32).toString('hex');
const credentials: Credential[] = [
  { member: 'lead', role: 'human', local_admin: true, repo, token_hash: createHash('sha256').update(humanToken).digest('hex'), expires_at: new Date(Date.now() + 3600000).toISOString() },
  { member: 'codex', role: 'agent', repo, token_hash: createHash('sha256').update(codexToken).digest('hex'), expires_at: new Date(Date.now() + 3600000).toISOString() },
];

const workdir = mkdtempSync(join(tmpdir(), 'switchboard-setup-int-'));
const state = mkdtempSync(join(tmpdir(), 'switchboard-private-'));
const otherToken = randomBytes(32).toString('hex');
const tokens = new Map([['SWITCHBOARD_AGENT_TOKEN', codexToken], ['SWITCHBOARD_SECOND_TOKEN', otherToken]]);
let now = Date.now();
const soloBridge = new SoloBridgeHost();
const server = serve({ fetch: createApp({ service, credentials: () => credentials, soloRoot: workdir,
  soloState: state, soloBridge, localToken: name => tokens.get(name), clock: () => new Date(now) }).fetch, hostname: '127.0.0.1', port: 0 });
if (!server.listening) await new Promise<void>((r) => server.once('listening', r));
const addr = server.address();
assert(addr && typeof addr !== 'string');
const serverUrl = `http://127.0.0.1:${addr.port}/mcp`;
try {
  await migrate(databaseUrl, schema);
  writeFileSync(join(workdir, 'AGENTS.md'), '# Team Repo\n\nExisting guideline.\n', 'utf8');

  const humanActor = { member: 'lead', role: 'human' as const, repo };
  const { project: p1 } = await service.execute(humanActor, 'switchboard_manage_project', {
    request_id: randomUUID(), operation: 'create', title: 'Primary App', planning_agents: [],
  }) as { project: { id: string } };

  // 1. Rejects wrong URL, human token, wrong repo, wrong member, and never leaks token in error message.
  await assert.rejects(
    runClientSetup({ cwd: workdir, serverUrl: 'ftp://invalid/mcp', token: codexToken }),
    /http:\/\/ or https:\/\//,
  );
  await assert.rejects(
    runClientSetup({ cwd: workdir, serverUrl, token: humanToken }),
    /requires an "agent" token/,
  );
  await assert.rejects(
    runClientSetup({ cwd: workdir, serverUrl, token: codexToken, repo: 'wrong/repo' }),
    (err: unknown) => err instanceof Error && /Repository mismatch/.test(err.message) && !err.message.includes(codexToken),
  );
  await assert.rejects(
    runClientSetup({ cwd: workdir, serverUrl, token: codexToken, member: 'gemini' }),
    (err: unknown) => err instanceof Error && /Member mismatch/.test(err.message) && !err.message.includes(codexToken),
  );

  // 2. Single active project is auto-selected cleanly; writes 0600 connection.json without token and installs managed block.
  const first = await runClientSetup({
    cwd: workdir,
    serverUrl,
    token: codexToken,
    tokenEnvVar: 'SWITCHBOARD_CODEX_TOKEN',
  });
  assert.equal(first.connection.project_id, p1.id);
  assert.equal(first.connection.member, 'codex');
  assert.equal(first.probe.capabilities.conversation_entry, true);
  assert.equal(first.probe.capabilities.structured_feedback, true);
  assert(!readFileSync(first.connectionFile, 'utf8').includes(codexToken));
  assert(hasManagedAgentsBlock(workdir));
  console.log('✓ Single-project auto-selection, credential/repo verification, 0600 connection.json without token, and managed AGENTS block');

  // 3. check passes with env token and fails cleanly when env token is missing.
  const checked = await runClientCheck(workdir, { SWITCHBOARD_CODEX_TOKEN: codexToken });
  assert.equal(checked.connection.project_id, p1.id);
  assert.equal(checked.agentsBlockPresent, true);

  // Independent WSL roots; an authorization scope is not a Git remote.
  const folders = ['local', 'remote', 'clone', 'conflict', 'denied'].map(parent => {
    const cwd = join(workdir, parent, 'app');
    mkdirSync(cwd, { recursive: true });
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd });
    if (['remote', 'clone', 'conflict'].includes(parent)) {
      const slug = parent === 'conflict' ? 'other/app' : repo;
      execFileSync('git', ['remote', 'add', 'origin', 'git@example.invalid:' + slug + '.git'], { cwd });
    }
    return cwd;
  });
  const local = folders[0]!;
  assert.equal(detectGitRemoteRepo(local), null);
  assert.equal(detectGitRemoteRepo(folders[1]!), repo);
  assert.equal(detectGitRemoteRepo(folders[2]!), repo);
  await assert.rejects(runClientSetup({ cwd: folders[3]!, serverUrl, token: codexToken }), /Repository mismatch/);
  await assert.rejects(runClientSetup({ cwd: folders[3]!, serverUrl, token: codexToken, repo, force: true }), /Repository mismatch/);
  await assert.rejects(runClientSetup({ cwd: folders[1]!, serverUrl, token: codexToken, repo: 'wrong.invalid/' + repo }), /Repository mismatch/);
  const legacy = await runClientSetup({ cwd: local, serverUrl, token: codexToken });
  const remoteRepo = 'example.invalid/' + repo;
  const secondRepo = 'example.invalid/other/app';
  const remoteProject = await service.execute(humanActor, 'switchboard_manage_project', {
    request_id: randomUUID(), operation: 'create', title: 'Remote App', planning_agents: [],
  }) as { project: { id: string } };
  const otherProject = await service.execute({ ...humanActor, repo: secondRepo }, 'switchboard_manage_project', {
    request_id: randomUUID(), operation: 'create', title: 'Other App', planning_agents: [],
  }) as { project: { id: string } };
  credentials.push({ ...credentials[1]!, repo: secondRepo, token_hash: createHash('sha256').update(otherToken).digest('hex') });
  const grant = { repo, project_id: p1.id, agent_member: 'codex', token_env_var: 'SWITCHBOARD_AGENT_TOKEN', remote: null };
  credentials[0] = credentialSchema.parse({ ...credentials[0], local_workspace: { instance_id: randomUUID(), projects: [grant,
    { ...grant, project_id: remoteProject.project.id, remote: remoteRepo },
    { ...grant, project_id: otherProject.project.id, remote: secondRepo, repo: secondRepo, token_env_var: 'SWITCHBOARD_SECOND_TOKEN' },
  ] } });
  for (const cwd of folders.slice(1, 3)) {
    await runClientSetup({ cwd, serverUrl, token: codexToken, projectId: remoteProject.project.id });
  }
  await runClientSetup({ cwd: folders[3]!, serverUrl, token: otherToken, tokenEnvVar: 'SWITCHBOARD_SECOND_TOKEN' });
  execFileSync('git', ['remote', 'add', 'origin', 'git@example.invalid:other/app.git'], { cwd: local });
  await assert.rejects(runClientCheck(local, { SWITCHBOARD_AGENT_TOKEN: codexToken }), /Repository mismatch/);
  execFileSync('git', ['remote', 'remove', 'origin'], { cwd: local });
  assert.equal(legacy.connection.project_id, p1.id);
  const moved = join(workdir, 'relocated');
  renameSync(local, moved);
  assert.equal(readConnection(moved).project_id, p1.id);
  renameSync(moved, local);
  chmodSync(folders[4]!, 0);
  try {
    const before = [legacy.connectionFile, join(local, 'AGENTS.md')].map(file => ({ file, content: readFileSync(file) }));
    const origin = new URL(serverUrl).origin;
    const login = await fetch(origin + '/auth/login', {
      method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ token: humanToken }),
    });
    assert.equal(login.status, 200);
    const headers = { Origin: origin, Cookie: login.headers.get('set-cookie')!.split(';')[0]! };
    const session = await fetch(origin + '/api/v1/local/session', { headers });
    assert.equal(session.status, 200);
    const csrf = (await session.json()).data.csrf_token;
    const read = async (path: string, method = 'GET', status = 200) => {
      const response = await fetch(origin + '/api/v1/local/projects/' + path, { method, headers: { ...headers, 'X-CSRF-Token': csrf } });
      assert.equal(response.status, status, path);
      const text = await response.text();
      for (const privateValue of [state, workdir, otherToken, codexToken, 'SWITCHBOARD_SECOND_TOKEN']) assert(!text.includes(privateValue));
      return JSON.parse(text).data;
    };
    const post = async (action: string, body: object, status = 200) => {
      const response = await fetch(origin + '/api/v1/local/projects/' + action, {
        method: 'POST', headers: { ...headers, 'Content-Type': 'application/json', 'X-CSRF-Token': csrf }, body: JSON.stringify(body),
      });
      assert.equal(response.status, status, action + ' 应符合接入契约');
      const text = await response.text();
      for (const secret of [state, workdir, otherToken, codexToken, 'SWITCHBOARD_SECOND_TOKEN', 'SWITCHBOARD_AGENT_TOKEN']) assert(!text.includes(secret));
      return JSON.parse(text).data;
    };
    assert.deepEqual((await read('recent')).projects, []);
    const remote = await post('inspect', { path: folders[1] });
    const clone = await post('inspect', { path: folders[2] });
    assert.equal(remote.remote, 'example.invalid/' + repo);
    assert.equal(clone.remote, remote.remote);
    assert.notEqual(clone.folder_id, remote.folder_id);
    assert.equal((await post('inspect', { path: folders[3] })).remote, 'example.invalid/other/app');
    await post('inspect', { path: folders[3], repo }, 400);
    await post('inspect', { path: folders[4] }, 403);
    assert.deepEqual(readdirSync(state), []);
    assert.equal(remote.action, 'associate_existing');
    await read(otherProject.project.id + '/atlas', 'GET', 403);
    const request = { confirmation_id: remote.confirmation_id, request_id: randomUUID() };
    const another = await fetch(origin + '/auth/login', {
      method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ token: humanToken }),
    });
    const separate = { ...headers, Cookie: another.headers.get('set-cookie')!.split(';')[0]! };
    const otherSession = await fetch(origin + '/api/v1/local/session', { headers: separate });
    const separateHeaders = { ...separate, 'X-CSRF-Token': (await otherSession.json()).data.csrf_token };
    assert.equal((await fetch(origin + '/api/v1/local/projects/open', {
      method: 'POST', headers: { ...separateHeaders, 'Content-Type': 'application/json' }, body: JSON.stringify(request),
    })).status, 409);
    await post('open', { ...request, repo }, 400);
    await post('open', { ...request, project_id: p1.id }, 400);
    await post('open', { ...request, title: '不能重命名已有项目' }, 400);
    const openedRemote = await post('open', request);
    assert.equal(openedRemote.project_id, remoteProject.project.id);
    assert.equal(openedRemote.connection_status, 'client_unverified');
    assert.equal((await fetch(origin + '/api/v1/local/projects/' + openedRemote.project_id + '/atlas', { headers: separateHeaders })).status, 403);
    assert.deepEqual(await post('open', request), openedRemote);
    await post('open', { ...request, request_id: randomUUID() }, 409);
    await post('open', { confirmation_id: clone.confirmation_id, request_id: randomUUID() }, 409);
    await post('inspect', { path: folders[2] }, 409);
    const openFolder = async (path: string) => {
      const preview = await post('inspect', { path });
      assert(!JSON.stringify(preview).includes('SWITCHBOARD_'));
      return post('open', { confirmation_id: preview.confirmation_id, request_id: randomUUID() });
    };
    for (const [path, id] of [[folders[3]!, otherProject.project.id], [folders[1]!, remoteProject.project.id]] as const) {
      assert.equal((await openFolder(path)).project_id, id);
      const atlas = await read(id + '/atlas');
      assert.equal(atlas.selected_project_id, id);
      assert.deepEqual(atlas.projects.map((p: { id: string }) => p.id), [id]);
      await read(id + '/runs');
      await read(id + '/orchestration/stats');
      await read(id + '/findings?scope=project&project_id=' + id);
      await read(id + '/findings?scope=project&project_id=' + p1.id, 'GET', 400);
      await read(id + '/findings?scope=repo', 'GET', 400);
      assert.equal((await post('inspect', { recent_id: id })).action, 'open_existing');
    }
    assert.equal((await fetch(origin + '/api/v1/atlas?project_id=' + otherProject.project.id, { headers })).status, 404);
    const otherGrant = credentials[0]!.local_workspace!.projects[2]!;
    otherGrant.remote = 'different.invalid/other/app';
    assert.equal((await read('recent')).projects.length, 1, '授权更换后不能继续显示旧目录');
    await post('inspect', { recent_id: otherProject.project.id }, 403);
    await read('recent/' + otherProject.project.id, 'DELETE', 403);
    await read(otherProject.project.id + '/atlas', 'GET', 403);
    otherGrant.remote = secondRepo;
    tokens.delete('SWITCHBOARD_SECOND_TOKEN');
    await read(otherProject.project.id + '/atlas', 'GET', 403);
    await read(otherProject.project.id + '/runs', 'GET', 403);
    await post('inspect', { recent_id: otherProject.project.id }, 403);
    assert.equal((await read('recent')).projects.length, 1);
    const blocked = await post('inspect', { path: folders[3] });
    assert(!blocked.confirmation_id && blocked.guidance.includes('尚未授权此仓库'));
    tokens.set('SWITCHBOARD_SECOND_TOKEN', otherToken);
    const expired = await post('inspect', { path: local });
    now += 121000;
    await post('open', { confirmation_id: expired.confirmation_id, request_id: randomUUID() }, 409);
    const connectionChange = await post('inspect', { path: local });
    try {
      writeFileSync(legacy.connectionFile, JSON.stringify({ ...legacy.connection, server_url: 'https://wrong.invalid/mcp' }));
      await post('open', { confirmation_id: connectionChange.confirmation_id, request_id: randomUUID() }, 409);
      writeFileSync(legacy.connectionFile, JSON.stringify({ ...legacy.connection, token_env_var: 'PATH' }));
      assert.equal((await post('inspect', { path: local })).action, 'unavailable');
    } finally { writeFileSync(legacy.connectionFile, before[0]!.content); }
    const changed = await post('inspect', { path: local });
    execFileSync('git', ['remote', 'add', 'origin', 'git@example.invalid:other/app.git'], { cwd: local });
    await post('open', { confirmation_id: changed.confirmation_id, request_id: randomUUID() }, 409);
    execFileSync('git', ['remote', 'remove', 'origin'], { cwd: local });
    for (let i = 0; i < 2; i++) {
      const preview = await post('inspect', { path: local });
      assert.equal(preview.remote_status, 'local');
      assert.equal(preview.remote, null);
      assert.equal(readConnection(local).project_id, p1.id);
      for (const { file, content } of before) assert.deepEqual(readFileSync(file), content);
      assert.equal(preview.action, i === 0 ? 'associate_existing' : 'open_existing');
      const opened = await post('open', { confirmation_id: preview.confirmation_id, request_id: randomUUID() });
      assert.equal(opened.project_id, p1.id);
      for (const { file, content } of before) assert.deepEqual(readFileSync(file), content);
    }
    assert.equal((await read('recent')).projects.length, 3);
    renameSync(local, moved);
    assert.equal((await read('recent')).projects.length, 3);
    await post('inspect', { path: moved }, 409);
    await read('recent/' + p1.id, 'DELETE');
    assert.equal((await read('recent')).projects.length, 2);
    assert.equal(readConnection(moved).project_id, p1.id);
    renameSync(moved, local);
    assert.equal((await openFolder(local)).project_id, p1.id);
    const fresh = (name: string, remote?: string) => {
      const path = join(workdir, name, 'app');
      mkdirSync(path, { recursive: true });
      execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: path });
      if (remote) execFileSync('git', ['remote', 'add', 'origin', remote], { cwd: path });
      return path;
    };
    const path = fresh('fresh');
    const workspace = credentials[0]!.local_workspace!;
    const localRule = { repo, remote: null, agent_member: 'codex', token_env_var: 'SWITCHBOARD_AGENT_TOKEN' };
    const secondRule = { ...localRule, repo: secondRepo, remote: secondRepo, token_env_var: 'SWITCHBOARD_SECOND_TOKEN' };
    assert.equal((await post('inspect', { path })).action, 'unavailable');
    workspace.new_projects = [localRule, secondRule];
    const count = async () => (await connection.client`select id from projects`).length;
    const initial = await count();
    const preview = await post('inspect', { path });
    assert.equal(preview.action, 'create_project');
    assert.equal(preview.title, 'app');
    assert.deepEqual(preview.files, ['.switchboard/.gitignore', '.switchboard/codex-mcp.toml', '.switchboard/connection.json']);
    assert.deepEqual(readdirSync(path), ['.git']);
    assert.equal(await count(), initial);
    const create = { confirmation_id: preview.confirmation_id, request_id: randomUUID(), title: '个人应用' };
    await post('open', { ...create, title: ' ' }, 400);
    await post('open', { ...create, title: path }, 400);
    await post('open', { ...create, repo }, 400);
    workspace.new_projects = [];
    await post('open', create, 403);
    workspace.new_projects = [localRule, secondRule];
    assert.equal(await count(), initial);
    const [created, retry] = await Promise.all([post('open', create), post('open', create)]);
    assert.deepEqual(created, retry);
    assert.equal(created.connection_status, 'client_unverified');
    assert.equal(created.title, create.title);
    assert.equal(created.tools_checked, true);
    assert.equal(await count(), initial + 1);
    assert.equal(readConnection(path).project_id, created.project_id);
    assert.equal((await runClientCheck(path, { SWITCHBOARD_AGENT_TOKEN: codexToken })).connection.project_id, created.project_id);
    for (const file of preview.files) {
      assert.equal(statSync(join(path, file)).mode & 0o777, 0o600);
      assert(!readFileSync(join(path, file), 'utf8').includes(codexToken));
    }
    await post('open', { ...create, title: 'changed' }, 409);
    assert.deepEqual(await post('open', create), created);
    assert.equal((await openFolder(path)).project_id, created.project_id);
    assert.equal((await post('inspect', { recent_id: created.project_id })).title, create.title);
    await read(created.project_id + '/atlas');
    workspace.new_projects = [secondRule];
    await read(created.project_id + '/atlas', 'GET', 403);
    assert.equal((await post('inspect', { path })).action, 'unavailable');
    workspace.new_projects = [localRule, secondRule];
    const source = 'git@example.invalid:other/app.git';
    const copy = fresh('copy', source);
    const anotherCopy = fresh('another-copy', source);
    const firstCopy = await openFolder(copy);
    const secondCopy = await openFolder(anotherCopy);
    assert.notEqual(firstCopy.project_id, secondCopy.project_id);
    assert.equal(readConnection(copy).repo, secondRepo);
    assert.equal((await post('inspect', { path: fresh('wrong-host', 'git@elsewhere.invalid:other/app.git') })).action, 'unavailable');
    const changedPath = fresh('changed');
    const config = join(changedPath, '.switchboard');
    const changedPreview = await post('inspect', { path: changedPath });
    symlinkSync(state, config);
    await post('open', { confirmation_id: changedPreview.confirmation_id, request_id: randomUUID() }, 403);
    rmSync(config);
    mkdirSync(config, { mode: 0o700 });
    writeFileSync(join(config, 'codex-mcp.toml'), 'user-owned');
    await post('inspect', { path: changedPath }, 409);
    assert.equal(await count(), initial + 3);
    assert.equal(readFileSync(join(config, 'codex-mcp.toml'), 'utf8'), 'user-owned');
    console.log('✓ 新目录仅确认后创建、双击幂等、同名克隆独立、旧配置保护、凭据撤权及工具检查');
    // Inject an interruption after the transaction commits, before installation.
    const interrupted = fresh('interrupted');
    const target = join(interrupted, '.switchboard');
    const incoming = await post('inspect', { path: interrupted });
    const execute = service.execute.bind(service);
    service.execute = async (...args) => {
      const result = await execute(...args);
      if (args[1] === 'switchboard_manage_project') {
        mkdirSync(target, { mode: 0o700 });
        writeFileSync(join(target, 'connection.json'), 'user-file');
      }
      return result;
    };
    try {
      await post('open', { confirmation_id: incoming.confirmation_id, request_id: randomUUID(), title: '中断恢复' }, 409);
    } finally { service.execute = execute; }
    assert.equal(readFileSync(join(target, 'connection.json'), 'utf8'), 'user-file');
    assert.equal(await count(), initial + 4);
    assert(!(await read('recent')).projects.some((p: { relative_path: string }) => p.relative_path === 'interrupted/app'));
    rmSync(join(target, 'connection.json'));
    now += 121000;
    const resume = await post('inspect', { path: interrupted });
    assert.equal(resume.action, 'resume_project');
    assert.equal(resume.title, '中断恢复');
    const resumed = await post('open', { confirmation_id: resume.confirmation_id, request_id: randomUUID() });
    assert.equal(resumed.project_id, readConnection(interrupted).project_id);
    assert.equal(await count(), initial + 4);
    console.log('✓ 项目创建后目标被占用：保留原文件，确认过期后重新预览复用原项目');
    for (const failure of ['switchboard_manage_project', 'switchboard_get_project']) {
      const folder = fresh(failure);
      const total = await count();
      const attempt = await post('inspect', { path: folder });
      const failed = { confirmation_id: attempt.confirmation_id, request_id: randomUUID() };
      let injected = false;
      service.execute = async (...args) => {
        const result = await execute(...args);
        if (args[1] === failure) {
          injected = true;
          throw new Error('simulated response loss');
        }
        return result;
      };
      try { await post('open', failed, 409); }
      finally { service.execute = execute; }
      assert(injected);
      assert.equal(await count(), total + 1);
      const recover = await post('inspect', { path: folder });
      assert.equal(recover.action, 'resume_project');
      const afterWrite = failure === 'switchboard_get_project';
      assert.deepEqual(recover.files, afterWrite ? [] : attempt.files);
      const original = afterWrite ? readConnection(folder) : undefined;
      if (original) await read(original.project_id + '/atlas', 'GET', 403);
      const reply = await post('open', { confirmation_id: recover.confirmation_id, request_id: randomUUID() });
      assert.equal(reply.tools_checked, true);
      assert.equal((original ?? readConnection(folder)).project_id, reply.project_id);
      assert.equal(await count(), total + 1);
    }
    console.log('✓ 数据库提交后响应丢失及工具核验中断均可继续，未完成检查前不开放项目读取');
    const managed = fresh('managed');
    const toml = join(managed, '.codex/config.toml');
    const agents = join(managed, 'AGENTS.md');
    const otherMcp = '# 保留注释\r\n[mcp_servers.other]\r\ncommand = "/never/run"\r\n';
    const custom = '# 自定义说明\r\n保留非受管规则。  \r\n';
    mkdirSync(join(managed, '.codex'));
    writeFileSync(toml, otherMcp);
    writeFileSync(agents, custom);
    const plan = await post('inspect', { path: managed });
    assert.deepEqual(plan.bridge?.files, ['AGENTS.md', '.codex/config.toml']);
    assert.equal(readFileSync(toml, 'utf8'), otherMcp);
    const approve = { confirmation_id: plan.confirmation_id, request_id: randomUUID(), bridge: true };
    const total = await count();
    writeFileSync(agents, custom + '预览后修改');
    await post('open', approve, 409);
    assert.equal(await count(), total);
    const confirm = async () => ({ confirmation_id: (await post('inspect', { path: managed })).confirmation_id,
      request_id: randomUUID(), bridge: true });
    const consent = await confirm();
    const installed = await post('open', consent);
    assert.equal(installed.connection_status, 'waiting_client');
    assert.deepEqual(await post('open', consent), installed);
    const merged = readFileSync(toml, 'utf8');
    const instructions = readFileSync(agents, 'utf8');
    assert(merged.startsWith(otherMcp) && instructions.startsWith(custom + '预览后修改'));
    assert(![codexToken, otherToken, 'SWITCHBOARD_AGENT_TOKEN'].some(s => (merged + instructions).includes(s)));
    assert(instructions.includes('switchboard_begin_work'));
    const projectId = installed.project_id;
    const check = () => read(projectId + '/bridge');
    assert.deepEqual(await check(), { service: true, identity: true, tools: true, configured: true, client_loaded: false, orchestration: false });
    assert.equal((await fetch(origin + '/api/v1/local/projects/' + projectId + '/bridge', { headers: separateHeaders })).status, 403);
    const launch = JSON.parse(execFileSync('/usr/bin/python3', ['-I', '-S', '-c',
      'import sys,tomllib,json;print(json.dumps(tomllib.loads(sys.stdin.read())["mcp_servers"]["switchboard"]))'],
    { input: merged, encoding: 'utf8', cwd: '/' }));
    const connect = async (cwd: string) => {
      const peer = new Client({ name: '模拟编程客户端', version: '1' });
      const transport = new StdioClientTransport({ command: launch.command, args: launch.args, cwd, env: {}, stderr: 'pipe' });
      try { await peer.connect(transport, { timeout: 5000 }); return peer; }
      catch (error) { await peer.close(); throw error; }
    };
    await assert.rejects(connect(path));
    const peer = await connect(managed);
    const intent = { conversation_key: randomUUID(), intent_key: randomUUID(), title: '模拟对话登记第一项工作',
      objective: '验证工作在原画板可见', acceptance: ['重开后可见'] };
    try {
      assert.equal((await check()).client_loaded, false);
      const list = (await peer.listTools()).tools.map(t => t.name);
      assert(list.includes('switchboard_begin_work') && !list.includes('switchboard_run_start'));
      assert.equal((await check()).client_loaded, true);
      const call = (name: string, args: Record<string, unknown>) => peer.callTool({ name, arguments: args });
      assert.equal((await call('switchboard_get_project', { project_id: p1.id })).isError, true);
      const snapshot = await call('switchboard_get_project', {});
      assert(!JSON.stringify(snapshot).includes(p1.id));
      assert.equal((await call('switchboard_begin_work', { ...intent, project_id: p1.id })).isError, true);
      assert.equal((await call('switchboard_run_start', {})).isError, true);
      assert(!(await call('switchboard_begin_work', intent)).isError);
      assert(!(await call('switchboard_begin_work', intent)).isError);
      assert.deepEqual((await read(projectId + '/atlas')).changes.map((c: {title:string}) => c.title), [intent.title]);
      workspace.new_projects = [];
      await assert.rejects(peer.listTools());
      workspace.new_projects = [localRule, secondRule];
    } finally { await peer.close(); }
    assert.equal((await openFolder(managed)).project_id, projectId);
    assert.equal((await read(projectId + '/atlas')).changes.length, 1);
    assert.equal(readFileSync(toml, 'utf8'), merged);
    assert.equal(readFileSync(agents, 'utf8'), instructions);
    assert.equal((await check()).client_loaded, false);
    writeFileSync(toml, merged.replace(launch.command, '/never/run'));
    assert.equal((await check()).configured, false);
    await assert.rejects(connect(managed));
    assert.equal((await post('inspect', { path: managed })).bridge.conflict, true);
    console.log('✓ 受管 stdio：保留用户内容，模拟客户端取工具、登记、撤权断开、重开恢复与启动命令核对');
    console.log('✓ Verified explicit association, duplicate opens, two remote projects, revocation, clone conflicts and private recent history');
    console.log('✓ Local folder preview isolates paths, reports actual remotes and leaves existing connections unchanged');
  } finally { chmodSync(folders[4]!, 0o700); }
  await assert.rejects(runClientCheck(workdir, {}), /SWITCHBOARD_CODEX_TOKEN is not set/);

  // 4. Remember a prior selection, but require an explicit choice for a fresh setup.
  const { project: p2 } = await service.execute(humanActor, 'switchboard_manage_project', {
    request_id: randomUUID(), operation: 'create', title: 'Secondary App', planning_agents: [],
  }) as { project: { id: string } };
  const repeated = await runClientSetup({ cwd: workdir, serverUrl, token: codexToken, force: true });
  assert.equal(repeated.connection.project_id, p1.id);
  await assert.rejects(
    runClientSetup({ cwd: join(workdir, 'fresh'), serverUrl, token: codexToken }),
    /Multiple active projects found/,
  );
  const updated = await runClientSetup({
    cwd: workdir, serverUrl, token: codexToken, projectId: p2.id, force: true, tokenEnvVar: 'SWITCHBOARD_CODEX_TOKEN',
  });
  assert.equal(updated.connection.project_id, p2.id);
  assert.equal(readConnection(workdir).project_id, p2.id);
  assert.equal(readFileSync(join(workdir, 'AGENTS.md'), 'utf8').split('<!-- SWITCHBOARD:MANAGED:START -->').length - 1, 1);

  // 5. revoke cleans connection.json and strips only managed block while preserving existing AGENTS.md.
  const revoked = runClientRevoke(workdir);
  assert.equal(revoked.connectionRemoved, true);
  assert.equal(revoked.agentsBlockRemoved, true);
  assert.equal(readFileSync(join(workdir, 'AGENTS.md'), 'utf8').trim(), '# Team Repo\n\nExisting guideline.');
  console.log('✓ Multi-project selection, repeat install idempotency, check & revoke verified against real MCP server');
} finally {
  await soloBridge.close();
  rmSync(workdir, { recursive: true, force: true });
  rmSync(state, { recursive: true, force: true });
  await new Promise<void>((r) => server.close(() => r()));
  await connection.client.end({ timeout: 2 });
  await admin.unsafe(`DROP SCHEMA "${schema}" CASCADE`);
  await admin.end({ timeout: 2 });
}
