import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { connectDatabase } from '../src/db/client.js';
import { migrate } from '../src/db/migrate.js';
import { CollaborationService } from '../src/domain/service.js';
import { classifyLeaseVerification } from '../src/adapter/runtime.js';
import * as t from '../src/db/schema.js';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL required');

const schema = `d1_test_${randomUUID().replaceAll('-', '')}`;
const admin = postgres(url, { max: 1, onnotice: () => {} });
await admin.unsafe(`CREATE SCHEMA "${schema}"`);
const conn = connectDatabase(url, schema);

try {
  await migrate(url, schema);
  let nowMs = Date.parse('2026-06-01T12:00:00.000Z');
  const service = new CollaborationService(conn.db, () => new Date(nowMs));
  const repo = `d1/${randomUUID()}`;
  const human = { member: 'lead', role: 'human' as const, repo };
  const alice = { member: 'alice', role: 'agent' as const, repo };
  const bob = { member: 'bob', role: 'agent' as const, repo };

  const { project: projA } = (await service.execute(human, 'switchboard_manage_project', {
    request_id: randomUUID(), operation: 'create', title: 'Large Project A',
  })) as { project: { id: string } };
  const { project: projB } = (await service.execute(human, 'switchboard_manage_project', {
    request_id: randomUUID(), operation: 'create', title: 'Noisy Project B',
  })) as { project: { id: string } };

  const aliceSessionId = randomUUID();
  const bobSessionId = randomUUID();
  await conn.db.insert(t.sessions).values([
    { id: aliceSessionId, repo, member: 'alice', agent_type: 'runtime-a' },
    { id: bobSessionId, repo, member: 'bob', agent_type: 'runtime-b' },
  ]);

  const goalA0 = randomUUID();
  const leasedChangeId = randomUUID();
  const baseTs = Date.parse('2026-01-01T00:00:00.000Z');

  const milestone = randomUUID();
  await conn.db.insert(t.milestones).values({ id: milestone, repo, project_id: projA.id, title: 'Cross-page delivery' });
  // 201 goals in Project A
  const goalRows = Array.from({ length: 201 }, (_, i) => ({
    id: i === 0 ? goalA0 : randomUUID(),
    repo,
    project_id: projA.id,
    plan_state: 'ready',
    milestone_id: milestone,
    priority: i === 0 ? 1 : 2,
    rank: i,
    title: `Goal ${i}`,
    objective: `Objective ${i}`,
    acceptance: ['Criterion 0'],
    created_by: 'alice',
    created_at: new Date(baseTs + i * 1000).toISOString(),
  }));
  await conn.db.insert(t.goals).values(goalRows);

  // 501 changes in Project A; oldest change (index 0) is active & leased by Alice, belongs to goalA0,
  // and is pushed OUTSIDE the 500-change snapshot window by 500 newer completed changes.
  const changeRows = Array.from({ length: 501 }, (_, i) => ({
    id: i === 0 ? leasedChangeId : randomUUID(),
    repo,
    project_id: projA.id,
    goal_id: i === 0 ? goalA0 : goalRows[i % 201]!.id,
    title: `Change ${i}`,
    status: i === 0 ? 'implementing' : 'completed',
    created_by: 'alice',
    likely_scope: [],
    error_fingerprints: [],
    summary: `Summary ${i}`,
    lifecycle: 'managed',
    task_acceptance: ['Criterion 0'],
    goal_criteria_indices: [0],
    claim_epoch: i === 0 ? 1 : 0,
    created_at: new Date(baseTs + i * 1000).toISOString(),
    updated_at: new Date(baseTs + i * 1000).toISOString(),
  }));
  await conn.db.insert(t.changes).values(changeRows);
  await conn.db.insert(t.changeSessions).values([
    { project_id: projA.id, change_id: leasedChangeId, session_id: aliceSessionId },
    { project_id: projA.id, change_id: leasedChangeId, session_id: bobSessionId },
  ]);
  const leaseId = randomUUID();
  await conn.db.insert(t.claims).values({
    id: leaseId,
    repo,
    project_id: projA.id,
    change_id: leasedChangeId,
    session_id: aliceSessionId,
    member: 'alice',
    epoch: 1,
    expires_at: new Date(nowMs + 600_000).toISOString(),
  });

  // Add 1 critical blocking decision in Project A affecting leasedChangeId
  const decAId = randomUUID();
  await conn.db.insert(t.decisions).values({
    id: decAId,
    repo,
    project_id: projA.id,
    question: 'Project A critical blocking decision',
    context: 'Must not be evicted by Project B',
    category: 'public_api_behavior',
    urgency: 'blocking',
    status: 'negotiating',
    authority: 'within_goal',
    options: [
      { id: randomUUID(), label: 'A', description: 'Option A', pros: [], cons: [] },
      { id: randomUUID(), label: 'B', description: 'Option B', pros: [], cons: [] },
    ],
    raised_by: 'alice',
    created_at: new Date(baseTs).toISOString(),
  });
  await conn.db.insert(t.decisionImpacts).values({ project_id: projA.id, decision_id: decAId, change_id: leasedChangeId });

  // Flood Project B with 200 newer decisions
  const goalB = randomUUID();
  const changeB = randomUUID();
  await conn.db.insert(t.goals).values({
    id: goalB, repo, project_id: projB.id, plan_state: 'ready', title: 'B', objective: 'B', acceptance: ['B'], created_by: 'alice',
  });
  await conn.db.insert(t.changes).values({
    id: changeB, repo, project_id: projB.id, goal_id: goalB, title: 'CB', status: 'implementing', created_by: 'alice',
    likely_scope: [], error_fingerprints: [], summary: 'CB', lifecycle: 'managed', task_acceptance: ['B'], goal_criteria_indices: [0],
  });
  const decBRows = Array.from({ length: 200 }, (_, i) => ({
    id: randomUUID(),
    repo,
    project_id: projB.id,
    question: `Project B decision ${i}`,
    context: 'ctx',
    category: 'public_api_behavior',
    urgency: 'normal',
    status: 'negotiating',
    authority: 'within_goal',
    options: [
      { id: randomUUID(), label: 'A', description: 'A', pros: [], cons: [] },
      { id: randomUUID(), label: 'B', description: 'B', pros: [], cons: [] },
    ],
    raised_by: 'alice',
    created_at: new Date(baseTs + 10_000_000 + i * 1000).toISOString(),
  }));
  await conn.db.insert(t.decisions).values(decBRows);
  await conn.db.insert(t.decisionImpacts).values(decBRows.map(d => ({ project_id: projB.id, decision_id: d.id, change_id: changeB })));

  // 1. Verify project snapshot truncation flags, Project A decision isolation, and complete-facts goal/summary calculation.
  const t0 = performance.now();
  const snap = await service.project(alice, projA.id);
  const queryMs = Number((performance.now() - t0).toFixed(1));

  assert.equal(snap.goals.length, 200);
  assert.equal(snap.changes.length, 500);
  assert.equal(snap.changes.some(c => c.id === leasedChangeId), false, 'Leased task is outside the 500-change snapshot');
  assert.equal(snap.truncated.goals, true);
  assert.equal(snap.truncated.changes, true);
  assert.equal(snap.truncated.any, true);
  assert(snap.continuation.changes_hint);

  // Project B's 200 decisions must NOT evict Project A's decision!
  assert.equal(snap.decisions.length, 1);
  assert.equal(snap.decisions[0]?.id, decAId);

  // Goal A0 MUST NOT falsely report completed when its active leased task fell outside snapshot!
  const goalA0View = snap.goals.find(g => g.id === goalA0)!;
  assert.equal(goalA0View.task_count, 3);
  assert.equal(goalA0View.completed_tasks, 2);
  assert.notEqual(goalA0View.progress, 'reported_completed');
  assert.equal(goalA0View.progress, 'coordinating');

  // Exact summary counts reflect complete DB facts, not truncated arrays.
  assert.equal(snap.summary.goals, 201);
  assert.equal(snap.summary.active_changes, 1);
  assert.equal(snap.summary.completed_changes, 500);
  assert.equal(snap.summary.pending_decisions, 1);

  assert.equal(snap.milestones[0]?.goal_count, 201);
  assert.equal(snap.milestones[0]?.reported_completed_goals, 200);
  const older = { ...decBRows[0]!, id: randomUUID(), project_id: projA.id, status: 'deferred', created_at: new Date(baseTs - 1000).toISOString() };
  await conn.db.insert(t.decisions).values(older);
  await conn.db.insert(t.decisionImpacts).values({ project_id: projA.id, decision_id: older.id, change_id: leasedChangeId });
  const all = await service.project(alice);
  assert(all.truncated.decisions && !all.decisions.some(d => d.id === older.id));
  assert(all.milestones.find(m => m.id === milestone)?.risks.some(r => r.code === 'coordination_pending' && r.change_id === leasedChangeId));

  // 2. Direct lease verification via switchboard_get_context verifies the active lease even when missing from snapshot!
  const directCtx = await service.context(alice, leasedChangeId, aliceSessionId);
  const validVerdict = classifyLeaseVerification({ id: leaseId, epoch: 1, change_id: leasedChangeId }, aliceSessionId, directCtx, nowMs);
  assert.equal(validVerdict.status, 'valid');
  assert.equal(validVerdict.blocking, true);

  // 3. When the lease expires, direct verification detects 'expired' immediately (stopping old executor).
  nowMs += 700_000;
  const expiredCtx = await service.context(alice, leasedChangeId, aliceSessionId);
  const expiredVerdict = classifyLeaseVerification({ id: leaseId, epoch: 1, change_id: leasedChangeId }, aliceSessionId, expiredCtx, nowMs);
  assert.equal(expiredVerdict.status, 'expired');

  // 4. When Bob takes over the expired lease (still outside snapshot!), Alice's direct check detects 'taken_over'!
  await service.execute(bob, 'switchboard_manage_claim', {
    request_id: randomUUID(), operation: 'claim', change_id: leasedChangeId, expected_version: 1, session_id: bobSessionId,
  });
  const takenOverCtx = await service.context(alice, leasedChangeId, aliceSessionId);
  const takenOverVerdict = classifyLeaseVerification({ id: leaseId, epoch: 1, change_id: leasedChangeId }, aliceSessionId, takenOverCtx, nowMs);
  assert.equal(takenOverVerdict.status, 'taken_over');

  console.log(`✓ D1 scale verification passed (201 goals, 501 changes, 200 foreign decisions, snapshot=${queryMs}ms)`);
  console.log('✓ Project A blocking decision preserved, Goal A0 progress accurate (coordinating, not falsely completed), exact summary counts verified');
  console.log('✓ Direct context lease check validates active lease outside snapshot and catches expiry/takeover');
} finally {
  await conn.client.end();
  await admin.unsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => undefined);
  await admin.end();
}
