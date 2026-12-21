import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer, request as httpRequest } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import postgres from 'postgres';
import { serve } from '@hono/node-server';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createApp } from '../src/app.js';
import { connectDatabase } from '../src/db/client.js';
import { migrate } from '../src/db/migrate.js';
import { CollaborationService } from '../src/domain/service.js';
import type { Credential } from '../src/config.js';
import { writeConnection } from '../src/client/connection.js';
import { journalPath } from '../src/client/journal.js';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error('DATABASE_URL required');

const schema = `bridge_faults_${randomUUID().replaceAll('-', '')}`;
const admin = postgres(databaseUrl, { max: 1, onnotice: () => {} });
await admin.unsafe(`CREATE SCHEMA "${schema}"`);
const connection = connectDatabase(databaseUrl, schema);
const service = new CollaborationService(connection.db);

const repo = `bridge-faults/${randomUUID()}`;
const leadToken = randomBytes(32).toString('hex');
const codexToken = randomBytes(32).toString('hex');
const geminiToken = randomBytes(32).toString('hex');
const credentials: Credential[] = [
  { member: 'lead', role: 'human', repo, token_hash: createHash('sha256').update(leadToken).digest('hex'), expires_at: new Date(Date.now() + 3600000).toISOString() },
  { member: 'codex', role: 'agent', repo, token_hash: createHash('sha256').update(codexToken).digest('hex'), expires_at: new Date(Date.now() + 3600000).toISOString() },
  { member: 'gemini', role: 'agent', repo, token_hash: createHash('sha256').update(geminiToken).digest('hex'), expires_at: new Date(Date.now() + 3600000).toISOString() },
];

const appServer = serve({ fetch: createApp({ service, credentials: () => credentials }).fetch, hostname: '127.0.0.1', port: 0 });
if (!appServer.listening) await new Promise<void>((r) => appServer.once('listening', r));
const appAddr = appServer.address();
assert(appAddr && typeof appAddr !== 'string');

// Fault-injecting HTTP proxy in front of Switchboard server.
let faultMode: 'normal' | 'offline' | 'drop_after_commit_once' = 'normal';
const requests: string[] = [];
const proxy = createServer((req, res) => {
  if (faultMode === 'offline') {
    req.socket.destroy();
    return;
  }
  const chunks: Buffer[] = [];
  req.on('data', (c: Buffer) => chunks.push(c));
  req.on('end', () => {
    const body = Buffer.concat(chunks);
    if (body.length) requests.push(JSON.parse(body.toString()).params?.name ?? '');
    const upstreamReq = httpRequest(
      { hostname: '127.0.0.1', port: appAddr.port, path: req.url, method: req.method, headers: req.headers },
      (upstreamRes) => {
        const resChunks: Buffer[] = [];
        upstreamRes.on('data', (c: Buffer) => resChunks.push(c));
        upstreamRes.on('end', () => {
          if (faultMode === 'drop_after_commit_once' && body.toString('utf8').includes('switchboard_record_feedback')) {
            faultMode = 'normal';
            req.socket.destroy();
            return;
          }
          res.writeHead(upstreamRes.statusCode ?? 500, upstreamRes.headers);
          res.end(Buffer.concat(resChunks));
        });
      },
    );
    upstreamReq.on('error', () => req.socket.destroy());
    upstreamReq.end(body);
  });
});
await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', () => r()));
const proxyAddr = proxy.address();
assert(proxyAddr && typeof proxyAddr !== 'string');
const proxyUrl = `http://127.0.0.1:${proxyAddr.port}/mcp`;

const dirA = mkdtempSync(join(tmpdir(), 'switchboard-bridge-a-'));
const dirB = mkdtempSync(join(tmpdir(), 'switchboard-bridge-b-'));
const clientIdA = randomUUID();
const clientIdB = randomUUID();

async function spawnBridgeClient(opts: { cwd: string; tokenEnv: string; token: string; clientId?: string; idleMs?: number; heartbeatMs?: number }) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [
      '--import', 'tsx', 'scripts/client-bridge.ts',
      '--cwd', opts.cwd, '--model', 'bridge-fixture',
      ...(opts.clientId ? ['--client-id', opts.clientId] : []),
      ...(opts.idleMs ? ['--idle-ms', String(opts.idleMs)] : []),
      ...(opts.heartbeatMs ? ['--heartbeat-ms', String(opts.heartbeatMs)] : []),
    ],
    cwd: process.cwd(),
    env: { ...Object.fromEntries(Object.entries(process.env).filter((p): p is [string, string] => typeof p[1] === 'string')), [opts.tokenEnv]: opts.token },
    stderr: 'pipe',
  });
  let stderrBuf = '';
  transport.stderr?.on('data', (chunk: Buffer) => { stderrBuf += chunk.toString('utf8'); });
  const client = new Client({ name: `stdio-test-${opts.clientId?.slice(0, 6)}`, version: '1' });
  await client.connect(transport);
  return { client, transport, stderr: () => stderrBuf };
}

async function call<T>(c: Client, name: string, args: Record<string, unknown>): Promise<T> {
  const res = await c.callTool({ name, arguments: args });
  assert(!res.isError, `${name} unexpectedly failed: ${JSON.stringify(res.content)}`);
  return (res.structuredContent as { data: T }).data;
}

const activeClients: Client[] = [];

try {
  await migrate(databaseUrl, schema);
  const human = { member: 'lead', role: 'human' as const, repo };
  const { project: proj } = await service.execute(human, 'switchboard_manage_project', {
    request_id: randomUUID(), operation: 'create', title: 'Bridge Project', planning_agents: [],
  }) as { project: { id: string } };

  writeConnection(dirA, { version: 1, server_url: proxyUrl, project_id: proj.id, repo, member: 'codex', token_env_var: 'SWITCHBOARD_CODEX_TOKEN' });
  writeConnection(dirB, { version: 1, server_url: proxyUrl, project_id: proj.id, repo, member: 'gemini', token_env_var: 'SWITCHBOARD_GEMINI_TOKEN' });

  // 1. Two independent stdio bridge clients keep separate sessions, runtimes, and journals.
  const a = await spawnBridgeClient({ cwd: dirA, tokenEnv: 'SWITCHBOARD_CODEX_TOKEN', token: codexToken, clientId: clientIdA, idleMs: 60000, heartbeatMs: 10000 });
  const b = await spawnBridgeClient({ cwd: dirB, tokenEnv: 'SWITCHBOARD_GEMINI_TOKEN', token: geminiToken, clientId: clientIdB, idleMs: 60000, heartbeatMs: 10000 });
  activeClients.push(a.client, b.client);

  const toolsA = await a.client.listTools();
  assert(toolsA.tools.some((t) => t.name === 'switchboard_begin_work'));

  const workA = await call<{ goal: { id: string }; change: { id: string; version: number }; session_id: string }>(a.client, 'switchboard_begin_work', {
    conversation_key: randomUUID(), intent_key: randomUUID(),
    title: 'Fix auth timeout', objective: 'Prevent timeout', acceptance: ['Tests green'],
    likely_scope: ['src/auth.ts'],
  });
  assert.equal(requests.filter(n => n === 'switchboard_begin_work').length, 1);
  assert.equal((await service.project(human, proj.id)).changes.find(c => c.id === workA.change.id)?.model_name, 'bridge-fixture');
  const feedback = await call<{ finding: { content: string } }>(a.client, 'switchboard_record_feedback', {
    change_id: workA.change.id, session_id: workA.session_id,
    content: 'Reject token=TEST_PLACEHOLDER', reason: null, conditions: 'Local', basis: 'user_feedback', disposition: 'rejected',
  });
  assert(!feedback.finding.content.includes('TEST_PLACEHOLDER'));
  assert.equal(requests.filter(n => n === 'switchboard_record_feedback').length, 1);
  const workB = await call<{ goal: { id: string }; change: { id: string; version: number }; session_id: string }>(b.client, 'switchboard_begin_work', {
    conversation_key: randomUUID(), intent_key: randomUUID(),
    title: 'Add metrics endpoint', objective: 'Expose metrics', acceptance: ['Endpoint returns 200'],
    likely_scope: ['src/metrics.ts'],
  });
  assert.notEqual(workA.session_id, workB.session_id, 'Two stdio clients must never share a session');

  const claimA = await call<{ change: { version: number }; claim: { id: string; epoch: number } }>(a.client, 'switchboard_manage_claim', {
    operation: 'claim', change_id: workA.change.id, expected_version: workA.change.version,
  });
  assert(claimA.claim.id);
  console.log('✓ Two independent stdio MCP clients keep isolated sessions, runtimes, and leases');

  await assert.rejects(spawnBridgeClient({ cwd: dirA, tokenEnv: 'SWITCHBOARD_CODEX_TOKEN', token: codexToken, clientId: clientIdA }));
  assert.equal((await service.project(human, proj.id)).changes.find(c => c.id === workA.change.id)?.claim?.id, claimA.claim.id);

  // 2. Response drop AFTER server commit -> bridge queues & replays original request_id -> exactly 1 finding in DB!
  faultMode = 'drop_after_commit_once';
  const dropRes = await call<{ queued?: boolean; synced?: boolean; request_id?: string }>(a.client, 'switchboard_record_feedback', {
    change_id: workA.change.id, session_id: workA.session_id,
    content: 'Drop-response test rejection', reason: 'Simulated socket drop after commit',
    conditions: 'Local proxy test', basis: 'user_feedback', disposition: 'rejected',
  });
  assert.equal(dropRes.queued, true);
  assert.equal(dropRes.synced, false);

  // Next online call flushes outbox using original request_id; server idempotency guarantees exactly 1 finding row!
  await call(a.client, 'switchboard_get_project', {});
  const findingsAfterDrop = await service.readFindings(human, { scope: 'project', project_id: proj.id });
  assert.equal(findingsAfterDrop.findings.filter((f) => f.content === 'Drop-response test rejection').length, 1);
  console.log('✓ Post-commit response drop replays original request_id with zero duplicate records');

  const notified = await b.client.callTool({ name: 'switchboard_get_project', arguments: {} });
  type Updates = { updates: { action: string; delivery_id: string }[] };
  const pending = (notified.structuredContent as { pending_updates: Updates }).pending_updates;
  const delivery = pending.updates.find(u => u.action === 'findings.published');
  assert(delivery);
  assert((await call<Updates>(b.client, 'switchboard_get_updates', {})).updates.some(u => u.delivery_id === delivery.delivery_id));
  await call(b.client, 'switchboard_ack_updates', { updates: [{ delivery_id: delivery.delivery_id, outcome: 'handled' }] });
  assert(!(await call<Updates>(b.client, 'switchboard_get_updates', {})).updates.some(u => u.delivery_id === delivery.delivery_id));

  // 3. Full offline outage: safe feedback queues cleanly (synced=false); stateful report_progress is REJECTED (never faked)!
  faultMode = 'offline';
  const offlineFb = await call<{ queued?: boolean; synced?: boolean }>(a.client, 'switchboard_record_feedback', {
    change_id: workA.change.id, session_id: workA.session_id,
    content: 'Offline queued feedback', reason: null,
    conditions: 'Offline development', basis: 'user_feedback', disposition: 'rejected',
  });
  assert.equal(offlineFb.queued, true);
  assert.equal(offlineFb.synced, false);

  const offlineProgress = await a.client.callTool({
    name: 'switchboard_report_progress',
    arguments: {
      change_id: workA.change.id, session_id: workA.session_id,
      lease_id: claimA.claim.id, lease_epoch: claimA.claim.epoch,
      expected_version: claimA.change.version, status: 'implementing', summary: 'Should not fake offline',
    },
  });
  assert.equal(offlineProgress.isError, true);
  assert.match((offlineProgress.content as { text: string }[])[0]!.text, /OFFLINE_STATEFUL_REJECTED/);

  const offlineRelation = await a.client.callTool({ name: 'switchboard_record_relation', arguments: {
    change_id: workA.change.id, session_id: workA.session_id, other_change_id: workB.change.id,
    relation: 'not_related', rationale: 'Must recheck after reconnect',
  } });
  assert(offlineRelation.isError);
  // Reconnect & verify queued feedback flushes to server.
  faultMode = 'normal';
  await call(a.client, 'switchboard_get_project', {});
  const findingsAfterReconnect = await service.readFindings(human, { scope: 'project', project_id: proj.id });
  assert.equal(findingsAfterReconnect.findings.filter((f) => f.content === 'Offline queued feedback').length, 1);
  console.log('✓ Offline outages queue safe feedback honestly, reject stateful mutations, and flush cleanly on reconnect');

  // 4. Closing client A releases its lease and closes runtime cleanly; journal & stderr leak zero tokens.
  await a.client.close();
  await new Promise((r) => setTimeout(r, 350));
  const snapAfterClose = await service.project(human, proj.id);
  assert.equal(snapAfterClose.changes.find((c) => c.id === workA.change.id)?.claim, null, 'Closing stdio bridge must release active lease');
  assert(!readFileSync(journalPath(dirA, clientIdA), 'utf8').includes(codexToken));
  assert(!a.stderr().includes(codexToken));

  const resumed = await spawnBridgeClient({ cwd: dirA, tokenEnv: 'SWITCHBOARD_CODEX_TOKEN', token: codexToken, clientId: clientIdA });
  activeClients.push(resumed.client);
  await resumed.client.listTools();
  const restored = JSON.parse(readFileSync(journalPath(dirA, clientIdA), 'utf8'));
  assert.equal(restored.session_id, workA.session_id);
  assert.equal(restored.runtime_epoch, 2);
  await resumed.client.close();

  // 5. Idle bridge releases lease automatically after inactivity timeout (no eternal zombie lease).
  const idleBridge = await spawnBridgeClient({ cwd: dirB, tokenEnv: 'SWITCHBOARD_GEMINI_TOKEN', token: geminiToken, clientId: randomUUID(), idleMs: 180, heartbeatMs: 120 });
  activeClients.push(idleBridge.client);
  const started = await call<{ session_id: string; claim: { session_id: string } }>(idleBridge.client, 'switchboard_start_work', {
    mode: 'claim', goal_id: workB.goal.id, existing_change_id: workB.change.id, title: 'Add metrics endpoint', agent_type: 'test',
  });
  assert.equal(started.claim.session_id, started.session_id);
  assert.notEqual(started.session_id, workB.session_id);
  await new Promise((r) => setTimeout(r, 550));
  const snapAfterIdle = await service.project(human, proj.id);
  assert.equal(snapAfterIdle.changes.find((c) => c.id === workB.change.id)?.claim, null, 'Idle bridge must stop holding primary lease');
  console.log('✓ Stdin close & model inactivity release leases cleanly; zero tokens leaked in journal or stderr');

  const anonymous = { cwd: dirA, tokenEnv: 'SWITCHBOARD_CODEX_TOKEN', token: codexToken };
  const first = await spawnBridgeClient(anonymous);
  activeClients.push(first.client);
  await first.client.listTools();
  const original = { conversation_key: randomUUID(), intent_key: randomUUID(), title: 'Restore feedback', objective: 'Keep one change', acceptance: ['Once'] };
  type Registered = { change: { id: string }; goal: { id: string }; session_id: string };
  const registered = await call<Registered>(first.client, 'switchboard_begin_work', original);
  faultMode = 'offline';
  const queued = await call<{ queued: boolean }>(first.client, 'switchboard_begin_work', {
    conversation_key: randomUUID(), intent_key: randomUUID(), title: 'Offline restart',
    objective: 'Recover on the next launch', acceptance: ['One record'],
  });
  assert(queued.queued);
  await first.client.close();
  faultMode = 'normal';
  const next = await spawnBridgeClient(anonymous);
  activeClients.push(next.client);
  await next.client.listTools();
  const note = { change_id: registered.change.id, session_id: registered.session_id, request_id: randomUUID(),
    content: 'Planner did not finish', reason: 'timeout', conditions: 'pilot', basis: 'agent_hypothesis', disposition: 'failed' };
  const foreign = await next.client.callTool({ name: 'switchboard_record_feedback', arguments: { ...note, request_id: randomUUID(), session_id: workB.session_id } });
  assert(foreign.isError, 'Cannot borrow a peer session');
  const result = await call<{ finding: { id: string } }>(next.client, 'switchboard_record_feedback', note);
  const again = await call<{ finding: { id: string } }>(next.client, 'switchboard_record_feedback', note);
  assert.equal(again.finding.id, result.finding.id);
  await call(next.client, 'switchboard_get_context', { change_id: registered.change.id, session_id: registered.session_id });
  const same = await call<Registered>(next.client, 'switchboard_begin_work', original);
  assert.equal(same.goal.id, registered.goal.id);
  assert.equal(same.change.id, registered.change.id);
  assert.equal(same.session_id, registered.session_id);
  const findings = await service.readFindings(human, { scope: 'change', change_id: registered.change.id });
  assert.equal(findings.findings.filter(f => f.content === note.content).length, 1);
  const recovered = await service.project(human, proj.id);
  assert.equal(recovered.goals.filter(g => g.title === 'Offline restart').length, 1);
  assert.equal(recovered.goals.find(g => g.title === 'Offline restart')?.model_name, 'bridge-fixture');
  assert.equal(recovered.collaboration.relations.length, 0);
  console.log('✓ Single dispatch, exclusive ownership, peer delivery, idle start_work release and anonymous restart recovery');
} finally {
  await Promise.allSettled(activeClients.map((c) => c.close()));
  rmSync(dirA, { recursive: true, force: true });
  rmSync(dirB, { recursive: true, force: true });
  await new Promise<void>((r) => proxy.close(() => r()));
  await new Promise<void>((r) => appServer.close(() => r()));
  await connection.client.end({ timeout: 2 });
  await admin.unsafe(`DROP SCHEMA "${schema}" CASCADE`);
  await admin.end({ timeout: 2 });
}
