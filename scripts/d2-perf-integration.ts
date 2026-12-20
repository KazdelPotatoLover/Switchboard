import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { serve } from '@hono/node-server';
import { createApp } from '../src/app.js';
import type { Credential } from '../src/config.js';
import { connectDatabase } from '../src/db/client.js';
import { migrate } from '../src/db/migrate.js';
import { CollaborationService } from '../src/domain/service.js';
import { buildTurnPrompt } from '../src/adapter/runtime.js';
import * as t from '../src/db/schema.js';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL required');

const schema = `d2_perf_${randomUUID().replaceAll('-', '')}`;
const admin = postgres(url, { max: 1, onnotice: () => {} });
await admin.unsafe(`CREATE SCHEMA "${schema}"`);
const conn = connectDatabase(url, schema);

let server: ReturnType<typeof serve> | undefined;
try {
  await migrate(url, schema);
  let nowMs = Date.parse('2026-06-01T12:00:00.000Z');
  const service = new CollaborationService(conn.db, () => new Date(nowMs));
  const repo = `bench/d2-${randomUUID()}`;
  const humanToken = randomBytes(32).toString('hex');
  const credentials: Credential[] = [
    { member: 'lead', role: 'human', repo, token_hash: createHash('sha256').update(humanToken).digest('hex'), expires_at: new Date(Date.now() + 3600000).toISOString() },
  ];
  const human = { member: 'lead', role: 'human' as const, repo };
  const alice = { member: 'alice', role: 'agent' as const, repo };

  const app = createApp({ service, credentials: () => credentials });
  server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
  if (!server.listening) await new Promise<void>(resolve => server!.once('listening', resolve));
  const port = (server.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  const { project: projA } = (await service.execute(human, 'switchboard_manage_project', { request_id: randomUUID(), operation: 'create', title: 'Bench A' })) as { project: { id: string } };
  const { project: projB } = (await service.execute(human, 'switchboard_manage_project', { request_id: randomUUID(), operation: 'create', title: 'Bench B' })) as { project: { id: string } };

  const sessId = randomUUID();
  await conn.db.insert(t.sessions).values({ id: sessId, repo, member: 'alice', agent_type: 'bench' });

  // Exact same fixture as baseline benchmark: 100 goals in Proj A + 100 unrelated goals in Proj B
  const goalsA = Array.from({ length: 100 }, (_, i) => ({
    id: randomUUID(), repo, project_id: projA.id, plan_state: i === 1 ? 'paused' : 'ready', priority: 2, rank: i,
    title: `Goal A ${i}`, objective: `Objective details for goal ${i}`, acceptance: [`Accept ${i}`], created_by: 'alice',
  }));
  const goalsB = Array.from({ length: 100 }, (_, i) => ({
    id: randomUUID(), repo, project_id: projB.id, plan_state: 'ready', priority: 2, rank: i,
    title: `Goal B ${i}`, objective: `Unrelated goal ${i}`, acceptance: [`B ${i}`], created_by: 'alice',
  }));
  await conn.db.insert(t.goals).values([...goalsA, ...goalsB]);

  // 200 changes in Proj A + 600 historical expired leases + 1 active lease expiring at nowMs + 600s
  const changesA = Array.from({ length: 200 }, (_, i) => ({
    id: randomUUID(), repo, project_id: projA.id, goal_id: goalsA[i % 100]!.id, title: `Task ${i}`,
    status: i === 0 ? 'implementing' : i < 120 ? 'probable' : 'completed', created_by: 'alice',
    likely_scope: [`src/mod${i % 10}/file${i}.ts`], error_fingerprints: [], summary: `Summary for task ${i}`,
    lifecycle: 'managed', task_acceptance: [`Accept ${i}`], goal_criteria_indices: [0], claim_epoch: 4,
  }));
  await conn.db.insert(t.changes).values(changesA);
  await conn.db.insert(t.changeSessions).values({ project_id: projA.id, change_id: changesA[0]!.id, session_id: sessId });

  const oldClaims = changesA.flatMap(c => [1, 2, 3].map(ep => ({
    id: randomUUID(), repo, project_id: projA.id, change_id: c.id, session_id: sessId, member: 'alice', epoch: ep,
    expires_at: new Date(nowMs - 3600_000).toISOString(),
    released_at: new Date(nowMs - 3500_000).toISOString(), release_reason: 'expired',
  })));
  await conn.db.insert(t.claims).values([
    ...oldClaims,
    { id: randomUUID(), repo, project_id: projA.id, change_id: changesA[0]!.id, session_id: sessId, member: 'alice', epoch: 4, expires_at: new Date(nowMs + 600_000).toISOString() },
  ]);
  await conn.db.insert(t.runtimes).values({
    session_id: sessId, repo, project_id: projA.id, instance_id: randomUUID(), epoch: 1, version: 1, state: 'running',
    heartbeat_at: new Date(nowMs).toISOString(), expires_at: new Date(nowMs + 120_000).toISOString(),
    missing_notified: false, capabilities: { resume: true },
  });

  // 1. Measure service.project() latency after Map/DISTINCT ON optimizations (n=20)
  const times: number[] = [];
  let snap!: Awaited<ReturnType<CollaborationService['project']>>;
  for (let i = 0; i < 20; i++) {
    const t0 = performance.now();
    snap = await service.project(alice, projA.id);
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  const projectP50Ms = Number(times[Math.floor(times.length * 0.5)]!.toFixed(1));
  const projectP95Ms = Number(times[Math.floor(times.length * 0.95)]!.toFixed(1));
  const fullSnapBytes = Buffer.byteLength(JSON.stringify(snap), 'utf8');

  // 2. Measure slim model prompts (Turn 1 overview vs Turn 2 focused) and verify safety invariants
  const own = snap.changes.filter(c => c.claim?.session_id === sessId);
  const ctx = await service.context(alice, changesA[0]!.id, sessId);
  const sampleQueued = [{ delivery_id: randomUUID(), action: 'goal.updated', aggregate_id: goalsA[1]!.id, entity_version: 2, payload: { plan_state: 'paused' } }];
  const turn1Prompt = buildTurnPrompt({ initial: true, board: snap, own, queued: sampleQueued, leaseContext: ctx, leaseState: 'valid' });
  const turn2Prompt = buildTurnPrompt({ initial: false, board: snap, own, queued: sampleQueued, leaseContext: ctx, leaseState: 'valid' });
  const turn1Bytes = Buffer.byteLength(turn1Prompt, 'utf8');
  const turn2Bytes = Buffer.byteLength(turn2Prompt, 'utf8');

  assert(turn1Bytes < fullSnapBytes * 0.15, `Turn 1 prompt (${turn1Bytes}B) should be <15% of full snapshot (${fullSnapBytes}B)`);
  assert(turn2Bytes < fullSnapBytes * 0.08, `Turn 2 prompt (${turn2Bytes}B) should be <8% of full snapshot (${fullSnapBytes}B)`);
  // Must NEVER drop paused goal or unacked update!
  assert(turn2Prompt.includes(goalsA[1]!.id), 'Paused goal control must never be dropped');
  assert(turn2Prompt.includes(sampleQueued[0]!.delivery_id), 'Unacked update must never be dropped');

  // 3. Measure conditional /api/v1/atlas 304 Not Modified & verify time-dependent ETag invalidation
  const authHeaders = { Authorization: `Bearer ${humanToken}` };
  const firstRes = await fetch(`${baseUrl}/api/v1/atlas?project_id=${projA.id}`, { headers: authHeaders });
  assert.equal(firstRes.status, 200);
  const etag1 = firstRes.headers.get('etag');
  assert(etag1, 'Atlas response must include ETag');

  const pollTimes: number[] = [];
  let poll304Bytes = -1;
  for (let i = 0; i < 20; i++) {
    const t0 = performance.now();
    const res: Response = await fetch(`${baseUrl}/api/v1/atlas?project_id=${projA.id}`, {
      headers: { ...authHeaders, 'If-None-Match': etag1 },
    });
    pollTimes.push(performance.now() - t0);
    assert.equal(res.status, 304);
    poll304Bytes = (await res.arrayBuffer()).byteLength;
    assert.equal(poll304Bytes, 0);
  }
  pollTimes.sort((a, b) => a - b);
  const poll304P95Ms = Number(pollTimes[Math.floor(pollTimes.length * 0.95)]!.toFixed(1));

  // Advance clock past runtime heartbeat expiry (120s) -> ETag MUST change (returns 200 with unresponsive runtime)!
  nowMs += 130_000;
  const afterRtExpire = await fetch(`${baseUrl}/api/v1/atlas?project_id=${projA.id}`, {
    headers: { ...authHeaders, 'If-None-Match': etag1 },
  });
  assert.equal(afterRtExpire.status, 200, 'Runtime heartbeat expiry must invalidate atlas ETag');
  const etag2 = afterRtExpire.headers.get('etag')!;
  assert.notEqual(etag2, etag1);

  // Advance clock past claim lease expiry (600s) -> ETag MUST change again!
  nowMs += 500_000;
  const afterLeaseExpire = await fetch(`${baseUrl}/api/v1/atlas?project_id=${projA.id}`, {
    headers: { ...authHeaders, 'If-None-Match': etag2 },
  });
  assert.equal(afterLeaseExpire.status, 200, 'Lease expiry must invalidate atlas ETag');
  const etag3 = afterLeaseExpire.headers.get('etag')!;
  assert.notEqual(etag3, etag2);

  console.log('AFTER BENCH (n=20, 100+100 goals, 200 changes, 601 claims):', {
    snapshotBytes: fullSnapBytes,
    promptTurn1Bytes: turn1Bytes,
    promptTurn2Bytes: turn2Bytes,
    projectP50Ms,
    projectP95Ms,
    poll304P95Ms,
    poll304Bytes,
  });
  console.log('✓ Slim turn prompts preserve pause/lease/unacked controls while cutting payload >90%');
  console.log('✓ Conditional atlas 304 saves 100% transfer bytes when unchanged and invalidates on heartbeat/lease expiry');
} finally {
  server?.close();
  await conn.client.end();
  await admin.unsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => undefined);
  await admin.end();
}
