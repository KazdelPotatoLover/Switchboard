import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { serve } from '@hono/node-server';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp } from '../src/app.js';
import { connectDatabase } from '../src/db/client.js';
import { migrate } from '../src/db/migrate.js';
import * as t from '../src/db/schema.js';
import { CollaborationService } from '../src/domain/service.js';
import type { Credential } from '../src/config.js';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error('DATABASE_URL required');

const testSchema = `knowledge_coord_${randomUUID().replaceAll('-', '')}`;
const admin = postgres(databaseUrl, { max: 1, onnotice: () => {} });
await admin.unsafe(`CREATE SCHEMA "${testSchema}"`);
const connection = connectDatabase(databaseUrl, testSchema);
const instant = Date.now();
const service = new CollaborationService(connection.db, () => new Date(instant));
const repo = `knowledge/${randomUUID()}`;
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

type BeginResult = {
  goal: typeof t.goals.$inferSelect;
  change: t.Change;
  session_id: string;
  knowledge: { findings: (typeof t.findings.$inferSelect & { amended_by?: { id: string }[] })[] };
};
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
  await migrate(databaseUrl, testSchema);
  await migrate(databaseUrl, testSchema);
  for (let i = 0; i < clients.length; i++) {
    await clients[i]!.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${tokens[i]}` } },
    }));
  }

  const { project: projA } = await write<{ project: typeof t.projects.$inferSelect }>(lead, 'switchboard_manage_project', {
    operation: 'create', title: 'Main App', planning_agents: [],
  });
  const { project: projB } = await write<{ project: typeof t.projects.$inferSelect }>(lead, 'switchboard_manage_project', {
    operation: 'create', title: 'Other App', planning_agents: [],
  });

  // Subscribe bob runtime so we can verify cross-goal notification on alice's feedback.
  const bobRt = await write<OpenResult>(bob, 'switchboard_manage_session', {
    operation: 'open', project_id: projA.id, instance_id: randomUUID(), agent_type: 'codex',
  });
  const bobRtId = { session_id: bobRt.session.id, runtime_id: bobRt.runtime.instance_id, runtime_epoch: bobRt.runtime.epoch };

  // 1. Alice starts work, completes/abandons it, and STILL records user rejection feedback with null reason.
  const aliceWork = await write<BeginResult>(alice, 'switchboard_begin_work', {
    project_id: projA.id, conversation_key: randomUUID(), intent_key: randomUUID(),
    title: 'Add session caching', objective: 'Speed up auth lookup', acceptance: ['Fast auth'],
    likely_scope: ['src/auth/session.ts'],
  });
  const aliceClaim = await write<{ change: t.Change; claim: typeof t.claims.$inferSelect }>(alice, 'switchboard_manage_claim', {
    operation: 'claim', change_id: aliceWork.change.id, expected_version: aliceWork.change.version, session_id: aliceWork.session_id,
  });
  await write(alice, 'switchboard_report_progress', {
    change_id: aliceWork.change.id, session_id: aliceWork.session_id,
    lease_id: aliceClaim.claim.id, lease_epoch: aliceClaim.claim.epoch,
    expected_version: aliceClaim.change.version, status: 'abandoned', summary: 'User rejected localStorage approach',
  });

  // Test failure without evidence is rejected.
  await fails(alice, 'switchboard_record_feedback', {
    change_id: aliceWork.change.id, session_id: aliceWork.session_id,
    content: 'Redis mock failed', reason: 'Timeout', conditions: 'CI',
    basis: 'test_failure', disposition: 'failed',
  }, 'VALIDATION_ERROR');

  // Post-abandonment user feedback with unknown reason (null) succeeds without active lease.
  const { finding: rejection } = await write<{ finding: typeof t.findings.$inferSelect }>(alice, 'switchboard_record_feedback', {
    change_id: aliceWork.change.id, session_id: aliceWork.session_id,
    content: 'Do not store session tokens in localStorage', reason: null,
    conditions: 'Browser authentication flow', basis: 'user_feedback', disposition: 'rejected',
  });
  assert.equal(rejection.kind, 'user_feedback');
  assert.equal(rejection.feedback?.basis, 'user_feedback');
  assert.equal(rejection.feedback?.reason, null);
  assert.equal(rejection.feedback?.report_source, 'agent_report');
  assert.equal(rejection.feedback?.reported_by, 'alice');

  // Bob's subscribed runtime on the same project gets notified of alice's cross-goal feedback!
  const bobUpdates = await call<{ updates: { action: string; aggregate_id: string }[] }>(bob, 'switchboard_get_updates', bobRtId);
  assert(bobUpdates.updates.some(u => u.action === 'findings.published' && u.aggregate_id === aliceWork.change.id));

  // 2. Bob starts a DIFFERENT goal in projA and reads alice's rejection in both begin_work and get_context.
  const bobWork = await write<BeginResult>(bob, 'switchboard_begin_work', {
    ...bobRtId, project_id: projA.id, conversation_key: randomUUID(), intent_key: randomUUID(),
    title: 'Implement SSO remember-me', objective: 'Persist login safely', acceptance: ['Remember-me works'],
    likely_scope: ['src/auth/session.ts'],
  });
  assert(bobWork.knowledge.findings.some(f => f.id === rejection.id && f.feedback?.disposition === 'rejected'));
  const bobCtx = await call<{ knowledge: { findings: (typeof t.findings.$inferSelect)[] } }>(bob, 'switchboard_get_context', {
    change_id: bobWork.change.id, session_id: bobWork.session_id,
  });
  assert(bobCtx.knowledge.findings.some(f => f.id === rejection.id));

  // Bob cannot supersede/retract Alice's finding, but CAN refute it and record feedback use.
  await fails(bob, 'switchboard_publish_findings', {
    ...bobRtId, change_id: bobWork.change.id,
    findings: [{ kind: 'observation', content: 'Replace peer feedback', confidence: 1, supersedes_id: rejection.id }],
  }, 'FORBIDDEN');
  await fails(bob, 'switchboard_record_feedback', {
    ...bobRtId, change_id: bobWork.change.id, content: 'Override alice', reason: 'Mine',
    conditions: 'Always', basis: 'agent_hypothesis', disposition: 'superseded', supersedes_id: rejection.id,
  }, 'FORBIDDEN');
  const { finding: refutation } = await write<{ finding: typeof t.findings.$inferSelect }>(bob, 'switchboard_record_feedback', {
    ...bobRtId, change_id: bobWork.change.id, content: 'Non-sensitive UI prefs can still use localStorage',
    reason: 'Applies only to auth tokens, not theme preferences', conditions: 'Non-auth UI state',
    basis: 'agent_hypothesis', disposition: 'rejected', refutes_id: rejection.id,
  });
  assert.equal(refutation.refutes_id, rejection.id);

  // Alice CAN retract/supersede her own finding.
  const { finding: retracted } = await write<{ finding: typeof t.findings.$inferSelect }>(alice, 'switchboard_record_feedback', {
    change_id: aliceWork.change.id, session_id: aliceWork.session_id,
    content: 'Clarified: only HttpOnly cookies allowed for tokens', reason: 'Updated user guidance',
    conditions: 'Browser auth tokens', basis: 'user_feedback', disposition: 'superseded', supersedes_id: rejection.id,
  });
  assert.equal(retracted.supersedes_id, rejection.id);

  const { feedback_use } = await write<{ feedback_use: typeof t.findingFeedbackUses.$inferSelect }>(bob, 'switchboard_record_feedback_use', {
    ...bobRtId, change_id: bobWork.change.id, finding_id: rejection.id,
    outcome: 'adopted', rationale: 'Used HttpOnly cookie instead of localStorage',
  });
  assert.equal(feedback_use.outcome, 'adopted');

  // Unrelated project B cannot read projA feedback or record feedback_use against it.
  const projBWork = await write<BeginResult>(alice, 'switchboard_begin_work', {
    project_id: projB.id, conversation_key: randomUUID(), intent_key: randomUUID(),
    title: 'Other project auth', objective: 'Isolated', acceptance: ['Pass'], likely_scope: ['src/auth/session.ts'],
  });
  assert(!projBWork.knowledge.findings.some(f => f.id === rejection.id));
  const isolated = await call<Awaited<ReturnType<CollaborationService['context']>>>(alice, 'switchboard_get_context', {
    change_id: projBWork.change.id, session_id: projBWork.session_id,
  });
  assert.equal(isolated.related_work.length, 0);
  assert.equal(isolated.findings.length, 0);
  const projectB = await call<Awaited<ReturnType<CollaborationService['project']>>>(lead, 'switchboard_get_project', { project_id: projB.id });
  assert(projectB.events.some(e => e.aggregate_id === projBWork.change.id));
  assert(projectB.events.every(e => e.aggregate_id && [projB.id, projBWork.change.id, projBWork.goal.id].includes(e.aggregate_id)));
  await fails(alice, 'switchboard_publish_findings', {
    change_id: projBWork.change.id, session_id: projBWork.session_id,
    findings: [{ kind: 'hypothesis', content: 'Other project', confidence: 0.5, refutes_id: rejection.id }],
  }, 'FINDING_NOT_FOUND');
  await fails(alice, 'switchboard_record_feedback_use', {
    change_id: projBWork.change.id, session_id: projBWork.session_id,
    finding_id: rejection.id, outcome: 'adopted', rationale: 'Cross project attempt',
  }, 'FINDING_NOT_FOUND');
  await fails(outsider, 'switchboard_record_feedback', {
    change_id: aliceWork.change.id, session_id: aliceWork.session_id,
    content: 'Foreign', reason: null, conditions: 'x', basis: 'user_feedback', disposition: 'rejected',
  }, 'CHANGE_NOT_FOUND');
  console.log('✓ Cross-goal user rejection feedback, null reason, refutation/self-supersede, adoption & project isolation verified');

  // 3. Relations: single-sided collaborates stays proposed; peer confirmation promotes both to confirmed; depends_on blocks cycles & claims.
  const aliceApi = await write<BeginResult>(alice, 'switchboard_begin_work', {
    project_id: projA.id, conversation_key: randomUUID(), intent_key: randomUUID(),
    title: 'Update auth API response', objective: 'Expose token expiry', acceptance: ['API returns expires_at'],
    likely_scope: ['src/api/auth.ts'],
  });
  const { relation: proposedCollab } = await write<{ relation: typeof t.workRelations.$inferSelect }>(alice, 'switchboard_record_relation', {
    change_id: aliceApi.change.id, session_id: aliceApi.session_id,
    other_change_id: bobWork.change.id, relation: 'collaborates', rationale: 'Alice owns API, Bob owns caller',
  });
  assert.equal(proposedCollab.status, 'proposed');

  const { relation: confirmedCollab } = await write<{ relation: typeof t.workRelations.$inferSelect }>(bob, 'switchboard_record_relation', {
    ...bobRtId, change_id: bobWork.change.id,
    other_change_id: aliceApi.change.id, relation: 'collaborates', rationale: 'Agreed on API/caller split',
  });
  assert.equal(confirmedCollab.status, 'confirmed');

  // Wire depends_on and verify cycle rejection + project snapshot collaboration visibility.
  const { relation: depRel, change: dependent } = await write<{ relation: typeof t.workRelations.$inferSelect; change: t.Change }>(bob, 'switchboard_record_relation', {
    ...bobRtId, change_id: bobWork.change.id,
    other_change_id: aliceApi.change.id, relation: 'depends_on', rationale: 'Caller needs new expires_at field',
  });
  assert.equal(depRel.status, 'declared');
  assert.equal(dependent.version, bobWork.change.version + 1);
  assert.equal(dependent.definition_version, bobWork.change.definition_version + 1);
  await fails(alice, 'switchboard_record_relation', {
    change_id: aliceApi.change.id, session_id: aliceApi.session_id,
    other_change_id: bobWork.change.id, relation: 'depends_on', rationale: 'Cycle attempt',
  }, 'DEPENDENCY_CYCLE');
  await fails(bob, 'switchboard_manage_claim', {
    ...bobRtId, operation: 'claim', change_id: bobWork.change.id, expected_version: bobWork.change.version,
  }, 'STALE_VERSION');
  await fails(bob, 'switchboard_manage_claim', {
    ...bobRtId, operation: 'claim', change_id: bobWork.change.id, expected_version: dependent.version,
  }, 'DEPENDENCY_PENDING');

  // Project snapshot exposes collaboration.relations (with promoted status) and feedback_uses.
  const snap = await call<Awaited<ReturnType<CollaborationService['project']>>>(lead, 'switchboard_get_project', { project_id: projA.id });
  assert(snap.collaboration.relations.filter(r => r.relation === 'collaborates').every(r => r.status === 'confirmed'));
  assert(snap.collaboration.feedback_uses.some(u => u.finding_id === rejection.id && u.outcome === 'adopted'));
  console.log('✓ Two-sided collaboration confirmation, depends_on cycle/claim enforcement, and project snapshot collaboration payload verified');

  const peer = await write<BeginResult>(bob, 'switchboard_begin_work', {
    project_id: projB.id, conversation_key: randomUUID(), intent_key: randomUUID(),
    title: projBWork.goal.title, objective: 'Same fix', acceptance: ['Pass'],
  });
  const join = { goal_id: projBWork.goal.id, existing_change_id: projBWork.change.id, title: 'Review', agent_type: 'test' };
  const reviewer = await write<{ session_id: string }>(bob, 'switchboard_start_work', join);
  const left = { change_id: projBWork.change.id, session_id: projBWork.session_id };
  const right = { change_id: peer.change.id, session_id: peer.session_id };
  const propose = { ...right, other_change_id: left.change_id, relation: 'same_work', rationale: 'Duplicate fix' };
  const respond = { ...left, other_change_id: right.change_id, relation: 'same_work', rationale: 'Same root cause' };
  type Relation = { relation: typeof t.workRelations.$inferSelect };
  await write(bob, 'switchboard_record_relation', propose);
  const self = await write<Relation>(bob, 'switchboard_record_relation', { ...respond, session_id: reviewer.session_id });
  assert.equal(self.relation.status, 'proposed');
  const mutual = await write<Relation>(alice, 'switchboard_record_relation', respond);
  assert.equal(mutual.relation.status, 'confirmed');
  const owner = await write<{ change: t.Change; claim: typeof t.claims.$inferSelect }>(alice, 'switchboard_manage_claim', {
    ...left, operation: 'claim', expected_version: projBWork.change.version,
  });
  const claimPeer = { ...right, operation: 'claim', expected_version: peer.change.version };
  const dep = { ...respond, relation: 'depends_on', expected_version: owner.change.version };
  await fails(bob, 'switchboard_record_relation', { ...dep, session_id: reviewer.session_id }, 'LEASE_REQUIRED');
  await fails(alice, 'switchboard_record_relation', { ...dep, expected_version: owner.change.version - 1 }, 'STALE_VERSION');
  await fails(alice, 'switchboard_record_relation', {
    change_id: aliceWork.change.id, session_id: aliceWork.session_id, other_change_id: bobWork.change.id,
    relation: 'depends_on', rationale: 'Closed work',
  }, 'WORK_NOT_EDITABLE');
  await write(alice, 'switchboard_report_progress', {
    ...left, lease_id: owner.claim.id, lease_epoch: owner.claim.epoch, expected_version: owner.change.version,
    status: 'implementing', summary: 'No dependency added',
  });
  await fails(bob, 'switchboard_manage_claim', claimPeer, 'SAME_WORK_CLAIMED');
  await fails(bob, 'switchboard_start_work', {
    goal_id: peer.goal.id, existing_change_id: peer.change.id, title: peer.change.title, agent_type: 'test', mode: 'claim',
  }, 'SAME_WORK_CLAIMED');
  const busy = await call<Awaited<ReturnType<CollaborationService['project']>>>(lead, 'switchboard_get_project', { project_id: projB.id });
  assert(!busy.available_work.some(w => w.id === right.change_id));
  await write(alice, 'switchboard_manage_claim', { ...left, operation: 'release', lease_id: owner.claim.id, lease_epoch: owner.claim.epoch });
  const takeover = await write<typeof owner>(bob, 'switchboard_manage_claim', claimPeer);
  const followUp = await write<BeginResult>(alice, 'switchboard_begin_work', {
    project_id: projB.id, conversation_key: randomUUID(), intent_key: randomUUID(),
    title: 'New requirement', objective: 'Provide fixture', acceptance: ['Fixture available'],
  });
  const append = {
    ...right, relation: 'depends_on', other_change_id: followUp.change.id, rationale: 'Need the fixture',
    lease_id: takeover.claim.id, lease_epoch: takeover.claim.epoch,
  };
  await fails(bob, 'switchboard_record_relation', append, 'VALIDATION_ERROR');
  const edited = await write<{ change: t.Change }>(bob, 'switchboard_record_relation', {
    ...append, expected_version: takeover.change.version,
  });
  assert.equal(edited.change.version, takeover.change.version + 1);
  console.log('✓ Distinct confirmations, duplicate claim prevention via both paths and release');
} finally {
  await Promise.allSettled(clients.map(c => c.close()));
  await new Promise<void>(resolve => server.close(() => resolve()));
  await connection.client.end({ timeout: 2 });
  await admin.unsafe(`DROP SCHEMA "${testSchema}" CASCADE`);
  await admin.end({ timeout: 2 });
}
