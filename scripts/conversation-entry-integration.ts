import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { serve } from '@hono/node-server';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp } from '../src/app.js';
import { connectDatabase } from '../src/db/client.js';
import { migrate } from '../src/db/migrate.js';
import * as t from '../src/db/schema.js';
import { collaborationMetrics } from '../src/domain/metrics.js';
import { CollaborationService } from '../src/domain/service.js';
import type { Credential } from '../src/config.js';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error('DATABASE_URL required');

const testSchema = `conv_entry_${randomUUID().replaceAll('-', '')}`;
const admin = postgres(databaseUrl, { max: 1, onnotice: () => {} });
await admin.unsafe(`CREATE SCHEMA "${testSchema}"`);
const connection = connectDatabase(databaseUrl, testSchema);
let instant = Date.now();
const service = new CollaborationService(connection.db, () => new Date(instant));
const repo = `conv-entry/${randomUUID()}`;
const tokens = Array.from({ length: 4 }, () => randomBytes(32).toString('hex'));
const credentials: Credential[] = ['alice', 'bob', 'lead', 'outsider'].map((member, i) => ({
  member,
  repo: i === 3 ? `${repo}-foreign` : repo,
  role: i === 2 ? 'human' : 'agent',
  token_hash: createHash('sha256').update(tokens[i]!).digest('hex'),
  expires_at: new Date(Date.now() + 3600000).toISOString(),
}));

const server = serve({ fetch: createApp({ service, credentials: () => credentials }).fetch, hostname: '127.0.0.1', port: 0 });
if (!server.listening) await new Promise<void>(resolve => server.once('listening', resolve));
const address = server.address();
assert(address && typeof address !== 'string');
const base = `http://127.0.0.1:${address.port}`;
const clients = ['alice', 'bob', 'lead', 'outsider'].map(name => new Client({ name, version: '1' }));
const [alice, bob, lead, outsider] = clients as [Client, Client, Client, Client];

type BeginWorkResult = {
  goal: typeof t.goals.$inferSelect;
  change: t.Change;
  session_id: string;
  claim: null;
  related_work: { change_id: string; status: string; verification: { head_sha: string } | null }[];
  knowledge: { findings: (typeof t.findings.$inferSelect)[] };
  next_action: string;
};
type ClaimResult = { change: t.Change; claim: typeof t.claims.$inferSelect; session_id: string };
type OpenResult = { session: { id: string }; runtime: typeof t.runtimes.$inferSelect };

async function call<T>(by: Client, name: string, args: Record<string, unknown> = {}): Promise<T> {
  const result = await by.callTool({ name, arguments: args });
  assert(!result.isError, `${name} failed: ${JSON.stringify(result.content)}`);
  return (result.structuredContent as { data: T }).data;
}
async function write<T>(by: Client, name: string, args: Record<string, unknown>) {
  return call<T>(by, name, { request_id: randomUUID(), ...args });
}
async function fails(by: Client, name: string, args: Record<string, unknown>, code: string) {
  const result = await by.callTool({ name, arguments: { request_id: randomUUID(), ...args } });
  assert(result.isError, `Expected ${name} to fail with ${code}`);
  const content = (result.content as { type: string; text: string }[])[0];
  assert(content?.type === 'text');
  assert.equal(JSON.parse(content.text).error.code, code);
}

try {
  // 1. Upgrade from 001 -> 005 twice; legacy goals stay non-conversation-origin.
  await connection.client.unsafe(readFileSync('migrations/001_initial.sql', 'utf8'));
  await connection.client`CREATE TABLE schema_migrations(version INT PRIMARY KEY)`;
  await connection.client`INSERT INTO schema_migrations VALUES (1)`;
  const legacyGoalId = randomUUID();
  await connection.client`INSERT INTO goals(id,repo,title,objective,acceptance,created_by) VALUES(${legacyGoalId},${repo},'Legacy goal','Preserve history','["old criterion"]','lead')`;
  await migrate(databaseUrl, testSchema);
  await migrate(databaseUrl, testSchema);
  const [legacyRow] = await connection.client`SELECT id, origin_source, origin_member, conversation_key, intent_key FROM goals WHERE id=${legacyGoalId}`;
  assert.equal(legacyRow?.id, legacyGoalId);
  assert.equal(legacyRow?.origin_source, null);
  assert.equal(legacyRow?.origin_member, null);
  assert.equal(legacyRow?.conversation_key, null);
  assert.equal(legacyRow?.intent_key, null);
  console.log('✓ 001 -> 005 migration twice preserves legacy goals without backfilling conversation origin');

  for (let i = 0; i < clients.length; i++) {
    await clients[i]!.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${tokens[i]}` } },
    }));
  }

  // Create two active projects with planning_agents = [].
  const { project: projA } = await write<{ project: typeof t.projects.$inferSelect }>(lead, 'switchboard_manage_project', {
    operation: 'create', title: 'Project A', description: 'Zero planning_agents project', planning_agents: [],
  });
  const { project: projB } = await write<{ project: typeof t.projects.$inferSelect }>(lead, 'switchboard_manage_project', {
    operation: 'create', title: 'Project B', description: 'Separate project for isolation check', planning_agents: [],
  });

  // Old register_goal behavior stays unchanged.
  const { goal: backlogGoal } = await write<{ goal: typeof t.goals.$inferSelect }>(alice, 'switchboard_register_goal', {
    project_id: projA.id, title: 'Manual backlog goal', objective: 'Legacy entry', acceptance: ['Done'],
  });
  assert.equal(backlogGoal.plan_state, 'backlog');
  await fails(alice, 'switchboard_register_goal', {
    project_id: projA.id, title: 'Forbidden ready', objective: 'Should fail without planning authority', acceptance: ['Done'], plan_state: 'ready',
  }, 'FORBIDDEN');

  // 2. alice registers work directly from conversation with planning_agents = [].
  const convA = randomUUID(), intentA = randomUUID();
  const beginReqId = randomUUID();
  const beginPayload = {
    request_id: beginReqId,
    project_id: projA.id,
    conversation_key: convA,
    intent_key: intentA,
    title: 'Fix login timeout',
    objective: 'Eliminate connection leak causing login timeouts',
    acceptance: ['Login succeeds under load', 'Unit tests pass'],
    likely_scope: ['src/auth/login.ts'],
    error_fingerprints: ['LOGIN_POOL_TIMEOUT'],
    agent_type: 'codex', model_name: 'model-planner',
  };
  const started = await call<BeginWorkResult>(alice, 'switchboard_begin_work', beginPayload);
  assert.equal(started.goal.plan_state, 'ready');
  assert.equal(started.goal.origin_source, 'agent_report');
  assert.equal(started.goal.origin_member, 'alice');
  assert.equal(started.goal.conversation_key, convA);
  assert.equal(started.goal.intent_key, intentA);
  assert.equal(started.change.lifecycle, 'managed');
  assert.equal(started.goal.model_name, 'model-planner');
  assert.equal(started.change.model_name, 'model-planner');
  assert.equal(started.change.status, 'probable');
  assert.deepEqual(started.change.goal_criteria_indices, [0, 1]);
  assert.equal(started.claim, null);
  assert.equal(started.next_action, 'review_context');

  // Same request_id retry -> exact replay.
  const sameReqReplay = await call<BeginWorkResult>(alice, 'switchboard_begin_work', beginPayload);
  assert.equal(sameReqReplay.goal.id, started.goal.id);
  assert.equal(sameReqReplay.change.id, started.change.id);

  // Different request_id, same intent & same content -> idempotent return without duplicate rows.
  const diffReqReplay = await write<BeginWorkResult>(alice, 'switchboard_begin_work', {
    ...beginPayload,
    request_id: randomUUID(),
  });
  assert.equal(diffReqReplay.goal.id, started.goal.id);
  assert.equal(diffReqReplay.change.id, started.change.id);

  // Different request_id, same intent & changed content -> INTENT_CONFLICT.
  await fails(alice, 'switchboard_begin_work', {
    ...beginPayload,
    request_id: randomUUID(),
    title: 'Fix login timeout differently',
  }, 'INTENT_CONFLICT');
  console.log('✓ Conversation entry works with planning_agents=[]; retries idempotent; changed intent returns INTENT_CONFLICT');

  // 3. Permission isolation.
  await fails(bob, 'switchboard_update_intent', { goal_id: started.goal.id, expected_version: started.goal.version, title: 'Hijack' }, 'FORBIDDEN');
  await fails(alice, 'switchboard_update_intent', { goal_id: legacyGoalId, expected_version: 1, title: 'Edit legacy' }, 'FORBIDDEN');
  await fails(alice, 'switchboard_update_intent', { goal_id: backlogGoal.id, expected_version: backlogGoal.version, plan_state: 'ready' }, 'FORBIDDEN');
  await fails(lead, 'switchboard_begin_work', { ...beginPayload, request_id: randomUUID(), intent_key: randomUUID() }, 'FORBIDDEN');
  await fails(outsider, 'switchboard_begin_work', { ...beginPayload, request_id: randomUUID(), intent_key: randomUUID() }, 'PROJECT_NOT_FOUND');
  await fails(outsider, 'switchboard_update_intent', { goal_id: started.goal.id, expected_version: started.goal.version, title: 'Foreign' }, 'GOAL_NOT_FOUND');
  console.log('✓ Ownership, legacy goal, human role and repository boundaries enforced');

  // 4. alice reads context, claims, publishes finding, and completes; bob starts related work in same project and sees completed evidence + project knowledge.
  const ctx = await call<{ goal: typeof t.goals.$inferSelect; current_change: t.Change }>(alice, 'switchboard_get_context', {
    change_id: started.change.id, session_id: started.session_id,
  });
  assert.equal(ctx.goal.id, started.goal.id);
  const claimed = await write<ClaimResult>(alice, 'switchboard_manage_claim', {
    operation: 'claim', model_name: 'model-builder', change_id: started.change.id, expected_version: started.change.version, session_id: started.session_id,
  });
  assert.equal(claimed.change.model_name, 'model-builder');
  await write(alice, 'switchboard_publish_findings', {
    change_id: started.change.id, session_id: started.session_id,
    findings: [{ kind: 'root_cause', content: 'Pool client leaked on rejected auth retry', confidence: 0.95 }],
  });
  // Put an unrelated finding in Project B to verify project isolation.
  const projBWork = await write<BeginWorkResult>(bob, 'switchboard_begin_work', {
    project_id: projB.id, conversation_key: randomUUID(), intent_key: randomUUID(),
    title: 'Fix login timeout', objective: 'Other project', acceptance: ['Done'],
    likely_scope: ['src/auth/login.ts'], error_fingerprints: ['LOGIN_POOL_TIMEOUT'],
  });
  await write(bob, 'switchboard_publish_findings', {
    change_id: projBWork.change.id, session_id: projBWork.session_id,
    findings: [{ kind: 'observation', content: 'Project B private finding', confidence: 0.9 }],
  });

  // Complete alice's task.
  let currentChange = claimed.change;
  for (const status of ['implementing', 'verifying', 'completed']) {
    const res = await write<{ change: t.Change }>(alice, 'switchboard_report_progress', {
      change_id: currentChange.id, session_id: started.session_id,
      lease_id: claimed.claim.id, lease_epoch: claimed.claim.epoch,
      expected_version: currentChange.version, status, summary: `Moved to ${status}`,
      ...(status === 'completed' ? {
        model_name: 'model-reviewer',
        collaboration_effect: { extra_user_actions: 0, avoided_work: [
          { step: 'investigation', evidence: { description: 'Reused peer trace token=TEST_PLACEHOLDER' } },
        ] },
        verification: {
          head_sha: 'a'.repeat(40), command: 'npm test', result: 'passed',
          definition_version: currentChange.definition_version, goal_definition_version: started.goal.definition_version,
          criteria: [
            { index: 0, passed: true, evidence: 'Load test passed' },
            { index: 1, passed: true, evidence: 'Unit tests passed' },
          ],
        },
      } : {}),
    });
    currentChange = res.change;
  }

  const attribution = await service.project({ repo, role: 'human', member: 'lead' }, projA.id);
  const session = attribution.sessions.find(s => s.id === started.session_id);
  assert.equal(session?.model_name, 'model-reviewer');
  assert.equal(session?.member, 'alice');
  assert.equal(session?.agent_type, 'codex');
  assert.equal(attribution.changes.find(c => c.id === started.change.id)?.model_name, 'model-reviewer');
  const records = await service.readFindings({ repo, role: 'human', member: 'lead' }, { scope: 'change', change_id: started.change.id });
  assert.equal(records.findings[0]?.model_name, 'model-builder');
  console.log('✓ Model changes preserve the original goal, historical finding, member and harness attribution');

  const metrics = await collaborationMetrics(connection.db, repo, projA.id);
  assert.equal(metrics.totals.requirements_with_action_counts, 1);
  assert.equal(metrics.totals.reported_extra_user_actions, 0);
  assert.equal(metrics.totals.reported_avoided_steps, 1);
  assert.equal(metrics.requirements.find(r => r.goal_id === started.goal.id)?.reported_avoided_work[0]?.step, 'investigation');
  assert(!JSON.stringify(metrics).includes('TEST_PLACEHOLDER'));
  assert.equal((await collaborationMetrics(connection.db, repo, projB.id)).totals.reported_extra_user_actions, null);

  // Same conversation_key & intent_key used by bob does NOT collide with alice, and sees alice's completed work + finding, NOT Project B.
  const bobSameKey = await write<BeginWorkResult>(bob, 'switchboard_begin_work', {
    project_id: projA.id, conversation_key: convA, intent_key: intentA,
    title: 'Fix login timeout', objective: 'Investigate login timeout for bob', acceptance: ['Verified'],
    likely_scope: ['src/auth/login.ts'], error_fingerprints: ['LOGIN_POOL_TIMEOUT'],
  });
  assert.notEqual(bobSameKey.goal.id, started.goal.id);
  assert.equal(bobSameKey.claim, null);
  const completedRef = bobSameKey.related_work.find(r => r.change_id === started.change.id);
  assert(completedRef, 'Expected bob to see alice completed work in same project');
  assert.equal(completedRef.status, 'completed');
  assert.equal(completedRef.verification?.head_sha, 'a'.repeat(40));
  assert(!bobSameKey.related_work.some(r => r.change_id === projBWork.change.id), 'Must not leak Project B changes');
  assert(bobSameKey.knowledge.findings.some(f => f.content.includes('Pool client leaked')));
  assert(!bobSameKey.knowledge.findings.some(f => f.content.includes('Project B private finding')));
  console.log('✓ Cross-member same keys isolated; completed peer evidence and project-scoped knowledge returned without cross-project leaks');

  // 5. Concurrent begin_work preserves both identities and second transaction sees first.
  const [conc1, conc2] = await Promise.all([
    write<BeginWorkResult>(alice, 'switchboard_begin_work', {
      project_id: projA.id, conversation_key: randomUUID(), intent_key: randomUUID(),
      title: 'Refactor session store', objective: 'Split store adapter', acceptance: ['Tests green'],
      likely_scope: ['src/session/store.ts'], error_fingerprints: ['STORE_RACE'],
    }),
    write<BeginWorkResult>(bob, 'switchboard_begin_work', {
      project_id: projA.id, conversation_key: randomUUID(), intent_key: randomUUID(),
      title: 'Refactor session store', objective: 'Clean up store adapter', acceptance: ['Tests green'],
      likely_scope: ['src/session/store.ts'], error_fingerprints: ['STORE_RACE'],
    }),
  ]);
  assert.notEqual(conc1.goal.id, conc2.goal.id);
  assert.notEqual(conc1.change.id, conc2.change.id);
  assert.equal(conc1.claim, null);
  assert.equal(conc2.claim, null);
  assert(
    conc1.related_work.some(r => r.change_id === conc2.change.id) || conc2.related_work.some(r => r.change_id === conc1.change.id),
    'Later concurrent transaction must observe earlier peer work',
  );
  console.log('✓ Concurrent begin_work keeps distinct identities, never auto-claims, and exposes peer candidate');

  // 6. Acceptance change invalidates old verification; pause/cancel blocks claims and emits control event; runtime fencing respected.
  const bobClaim = await write<ClaimResult>(bob, 'switchboard_manage_claim', {
    operation: 'claim', change_id: bobSameKey.change.id, expected_version: bobSameKey.change.version, session_id: bobSameKey.session_id,
  });
  let bobChange = bobClaim.change;
  for (const status of ['implementing', 'verifying']) {
    ({ change: bobChange } = await write<{ change: t.Change }>(bob, 'switchboard_report_progress', {
      change_id: bobChange.id, session_id: bobSameKey.session_id,
      lease_id: bobClaim.claim.id, lease_epoch: bobClaim.claim.epoch,
      expected_version: bobChange.version, status, summary: `Moved to ${status}`,
    }));
  }
  const { goal: updatedBobGoal } = await write<{ goal: typeof t.goals.$inferSelect }>(bob, 'switchboard_update_intent', {
    goal_id: bobSameKey.goal.id, expected_version: bobSameKey.goal.version,
    acceptance: ['Verified', 'Added regression test'],
  });
  assert.equal(updatedBobGoal.definition_version, bobSameKey.goal.definition_version + 1);
  // Attempting to complete against stale goal_definition_version fails (blocked by replan_required).
  await fails(bob, 'switchboard_report_progress', {
    change_id: bobChange.id, session_id: bobSameKey.session_id,
    lease_id: bobClaim.claim.id, lease_epoch: bobClaim.claim.epoch,
    expected_version: bobChange.version, status: 'completed', summary: 'Old verification',
    verification: {
      head_sha: 'b'.repeat(40), command: 'npm test', result: 'passed',
      definition_version: bobChange.definition_version, goal_definition_version: bobSameKey.goal.definition_version,
      criteria: [{ index: 0, passed: true, evidence: 'Old check' }],
    },
  }, 'WORK_BLOCKED');

  // Subscribed runtime receives goal.updated control event on pause, and stale runtime epoch is fenced.
  const rt = await write<OpenResult>(alice, 'switchboard_manage_session', {
    operation: 'open', project_id: projA.id, instance_id: randomUUID(),
  });
  const rtId = { session_id: rt.session.id, runtime_id: rt.runtime.instance_id, runtime_epoch: rt.runtime.epoch };
  const rtWork = await write<BeginWorkResult>(alice, 'switchboard_begin_work', {
    ...rtId, project_id: projA.id, conversation_key: randomUUID(), intent_key: randomUUID(),
    title: 'Controlled runtime conversation task', objective: 'Test fencing', acceptance: ['Pass'],
  });
  const { goal: pausedRtGoal } = await write<{ goal: typeof t.goals.$inferSelect }>(alice, 'switchboard_update_intent', {
    ...rtId, goal_id: rtWork.goal.id, expected_version: rtWork.goal.version, plan_state: 'paused',
  });
  assert.equal(pausedRtGoal.plan_state, 'paused');
  await fails(alice, 'switchboard_manage_claim', {
    ...rtId, operation: 'claim', change_id: rtWork.change.id, expected_version: rtWork.change.version,
  }, 'GOAL_NOT_READY');
  const updates = await call<{ updates: { action: string; aggregate_id: string; entity_version: number }[] }>(alice, 'switchboard_get_updates', rtId);
  assert(updates.updates.some(u => u.action === 'goal.updated' && u.aggregate_id === rtWork.goal.id && u.entity_version === pausedRtGoal.version));

  // Stale runtime epoch & wrong project runtime are rejected.
  await fails(alice, 'switchboard_begin_work', {
    ...rtId, project_id: projB.id, conversation_key: randomUUID(), intent_key: randomUUID(),
    title: 'Wrong project', objective: 'Mismatch', acceptance: ['Fail'],
  }, 'RUNTIME_PROJECT_MISMATCH');
  instant += 120001;
  await service.maintain();
  const recovered = await write<{ runtime: typeof t.runtimes.$inferSelect }>(alice, 'switchboard_manage_session', {
    operation: 'recover', session_id: rt.session.id, instance_id: randomUUID(), expected_version: rt.runtime.version,
  });
  assert.equal(recovered.runtime.epoch, 2);
  await fails(alice, 'switchboard_update_intent', {
    ...rtId, goal_id: rtWork.goal.id, expected_version: pausedRtGoal.version, plan_state: 'cancelled',
  }, 'RUNTIME_STALE');
  console.log('✓ Acceptance change invalidates stale completion; pause blocks claims & delivers control update; runtime fencing preserved');
} finally {
  await Promise.allSettled(clients.map(c => c.close()));
  await new Promise<void>(resolve => server.close(() => resolve()));
  await connection.client.end({ timeout: 2 });
  await admin.unsafe(`DROP SCHEMA "${testSchema}" CASCADE`);
  await admin.end({ timeout: 2 });
}
