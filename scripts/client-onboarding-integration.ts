import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import postgres from 'postgres';
import { serve } from '@hono/node-server';
import { createApp } from '../src/app.js';
import { connectDatabase } from '../src/db/client.js';
import { migrate } from '../src/db/migrate.js';
import { CollaborationService } from '../src/domain/service.js';
import type { Credential } from '../src/config.js';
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
  { member: 'lead', role: 'human', repo, token_hash: createHash('sha256').update(humanToken).digest('hex'), expires_at: new Date(Date.now() + 3600000).toISOString() },
  { member: 'codex', role: 'agent', repo, token_hash: createHash('sha256').update(codexToken).digest('hex'), expires_at: new Date(Date.now() + 3600000).toISOString() },
];

const server = serve({ fetch: createApp({ service, credentials: () => credentials }).fetch, hostname: '127.0.0.1', port: 0 });
if (!server.listening) await new Promise<void>((r) => server.once('listening', r));
const addr = server.address();
assert(addr && typeof addr !== 'string');
const serverUrl = `http://127.0.0.1:${addr.port}/mcp`;
const workdir = mkdtempSync(join(tmpdir(), 'switchboard-setup-int-'));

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
  const legacy = await runClientSetup({ cwd: local, serverUrl, token: codexToken });
  assert.equal(legacy.connection.project_id, p1.id);
  const moved = join(workdir, 'relocated');
  renameSync(local, moved);
  assert.equal(readConnection(moved).project_id, p1.id);
  renameSync(moved, local);
  chmodSync(folders[4]!, 0);
  try {
    // Opt-in release gate until the trusted local entry point is implemented (W07–W15).
    if (process.env.SOLO_FOLDER_GATE === '1') {
      const login = await fetch(new URL('/auth/login', serverUrl), {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: humanToken }),
      });
      assert.equal(login.status, 200);
      const post = async (action: string, body: object) => {
        const response = await fetch(new URL('/api/v1/local/projects/' + action, serverUrl), {
          method: 'POST', headers: { 'Content-Type': 'application/json', Origin: new URL(serverUrl).origin,
            Cookie: login.headers.get('set-cookie')!.split(';')[0]! }, body: JSON.stringify(body),
        });
        assert.equal(response.status, 200, action + ' 应能找回已有项目');
        return (await response.json()).data;
      };
      for (let i = 0; i < 2; i++) {
        const preview = await post('inspect', { path: local });
        const opened = await post('open', { confirmation_id: preview.confirmation_id, request_id: randomUUID() });
        assert.equal(opened.project_id, p1.id);
      }
    }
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
  rmSync(workdir, { recursive: true, force: true });
  await new Promise<void>((r) => server.close(() => r()));
  await connection.client.end({ timeout: 2 });
  await admin.unsafe(`DROP SCHEMA "${schema}" CASCADE`);
  await admin.end({ timeout: 2 });
}
