import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { serve } from '@hono/node-server';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp } from '../src/app.js';
import { connectDatabase } from '../src/db/client.js';
import { migrate } from '../src/db/migrate.js';
import { CollaborationService } from '../src/domain/service.js';
import type { Credential } from '../src/config.js';
import * as t from '../src/db/schema.js';
import type { RankedFinding } from '../src/domain/knowledge.js';

const baseUrl = process.env.DATABASE_URL;
if (!baseUrl) throw new Error('DATABASE_URL is required');
const schema = `b2_test_${randomUUID().replace(/-/g, '')}`;
const admin = postgres(baseUrl, { max: 1, onnotice: () => {} });
const repo = `test/b2-knowledge-${randomUUID()}`;
const secretTokens = {
  lead: randomBytes(32).toString('hex'),
  alice: randomBytes(32).toString('hex'),
  bob: randomBytes(32).toString('hex'),
};
const credentials: Credential[] = [
  { member: 'lead', role: 'human', repo, token_hash: createHash('sha256').update(secretTokens.lead).digest('hex'), expires_at: new Date(Date.now() + 3600000).toISOString() },
  { member: 'alice', role: 'agent', repo, token_hash: createHash('sha256').update(secretTokens.alice).digest('hex'), expires_at: new Date(Date.now() + 3600000).toISOString() },
  { member: 'bob', role: 'agent', repo, token_hash: createHash('sha256').update(secretTokens.bob).digest('hex'), expires_at: new Date(Date.now() + 3600000).toISOString() },
];

async function call<T>(client: Client, name: string, args: Record<string, unknown>): Promise<T> {
  const res = await client.callTool({ name, arguments: args });
  assert(!res.isError, `${name} failed: ${JSON.stringify(res.content)}`);
  return (res.structuredContent as { data: T }).data;
}
async function write<T>(client: Client, name: string, args: Record<string, unknown>) {
  return call<T>(client, name, { request_id: randomUUID(), ...args });
}

type BeginRes = {
  goal: typeof t.goals.$inferSelect;
  change: t.Change;
  session_id: string;
  knowledge: {
    findings: RankedFinding[];
    ranking_mode: string;
  };
};
type ClaimRes = { change: t.Change; claim: typeof t.claims.$inferSelect };

const clients: Client[] = [];
let connection: ReturnType<typeof connectDatabase> | undefined;
let server: ReturnType<typeof serve> | undefined;

try {
  await admin.unsafe(`CREATE SCHEMA "${schema}"`);
  connection = connectDatabase(baseUrl, schema);
  await migrate(baseUrl, schema);
  let nowMs = Date.parse('2026-01-01T00:00:00.000Z');
  const service = new CollaborationService(connection.db, () => new Date(nowMs));
  const app = createApp({ service, credentials: () => credentials });
  server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' });
  if (!server.listening) await new Promise<void>(resolve => server!.once('listening', resolve));
  const port = (server.address() as { port: number }).port;
  const mcpUrl = new URL(`http://127.0.0.1:${port}/mcp`);

  const connect = async (token: string) => {
    const client = new Client({ name: 'b2-test', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(mcpUrl, {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }));
    clients.push(client);
    return client;
  };
  const [lead, alice, bob] = await Promise.all([connect(secretTokens.lead), connect(secretTokens.alice), connect(secretTokens.bob)]);

  const { project: projA } = await write<{ project: typeof t.projects.$inferSelect }>(lead, 'switchboard_manage_project', { operation: 'create', title: 'Project A' });
  const { project: projB } = await write<{ project: typeof t.projects.$inferSelect }>(lead, 'switchboard_manage_project', { operation: 'create', title: 'Project B' });

  // 1. Create strongly relevant historical feedback on a COMPLETED work in Project A (with null reason).
  const oldWork = await write<BeginRes>(alice, 'switchboard_begin_work', {
    project_id: projA.id, conversation_key: randomUUID(), intent_key: randomUUID(),
    title: 'Fix login timeout', objective: 'Avoid auth database pool exhaustion on login',
    acceptance: ['Login succeeds under 2s'], likely_scope: ['src/auth/login.ts'], error_fingerprints: ['ETIMEDOUT_POOL'],
  });
  const oldClaim = await write<ClaimRes>(alice, 'switchboard_manage_claim', {
    operation: 'claim', change_id: oldWork.change.id, expected_version: oldWork.change.version, session_id: oldWork.session_id,
  });
  let oc = oldClaim.change;
  for (const status of ['implementing', 'verifying']) {
    ({ change: oc } = await write<{ change: t.Change }>(alice, 'switchboard_report_progress', {
      change_id: oc.id, session_id: oldWork.session_id, lease_id: oldClaim.claim.id, lease_epoch: oldClaim.claim.epoch,
      expected_version: oc.version, status, summary: status,
    }));
  }
  await write(alice, 'switchboard_report_progress', {
    change_id: oc.id, session_id: oldWork.session_id, lease_id: oldClaim.claim.id, lease_epoch: oldClaim.claim.epoch,
    expected_version: oc.version, status: 'completed', summary: 'Completed pool fix',
    verification: {
      head_sha: 'c'.repeat(40), command: 'npm test', result: 'passed',
      definition_version: oc.definition_version, goal_definition_version: oldWork.goal.definition_version,
      criteria: [{ index: 0, passed: true, evidence: 'All green' }],
    },
  });
  const { finding: oldFeedback } = await write<{ finding: typeof t.findings.$inferSelect }>(alice, 'switchboard_record_feedback', {
    change_id: oldWork.change.id, session_id: oldWork.session_id,
    content: 'User rejected raising global Postgres max_connections to solve login timeout',
    reason: null,
    conditions: 'Production auth pool under burst traffic',
    basis: 'user_feedback',
    disposition: 'rejected',
    head_sha: 'c'.repeat(40),
  });

  // Record a correction (supersedes_id) and a not_applicable use from Bob, plus bump goal definition version.
  nowMs += 3600_000;
  const { finding: latestCorrection } = await write<{ finding: typeof t.findings.$inferSelect }>(alice, 'switchboard_record_feedback', {
    change_id: oldWork.change.id, session_id: oldWork.session_id,
    content: 'Narrowed scope: local dev max_connections adjustment is acceptable, only prod cluster is restricted',
    reason: 'User clarified environment boundary',
    conditions: 'Production RDS cluster only',
    basis: 'user_feedback',
    disposition: 'superseded',
    supersedes_id: oldFeedback.id,
  });

  // Bump oldWork goal definition version so version_applicability.goal_definition_changed is exercised.
  await write(alice, 'switchboard_update_intent', {
    goal_id: oldWork.goal.id, expected_version: oldWork.goal.version,
    acceptance: ['Login succeeds under 2s', 'Pool metrics emitted'],
  });

  // Record a not_applicable use on oldFeedback.
  const otherWork = await write<BeginRes>(bob, 'switchboard_begin_work', {
    project_id: projA.id, conversation_key: randomUUID(), intent_key: randomUUID(),
    title: 'Local seed script', objective: 'Seed local database fixtures', acceptance: ['Seed succeeds'],
    likely_scope: ['scripts/seed.ts'],
  });
  await write(bob, 'switchboard_record_feedback_use', {
    change_id: otherWork.change.id, session_id: otherWork.session_id, finding_id: oldFeedback.id,
    outcome: 'not_applicable', rationale: 'Local seed script does not run against production RDS',
  });

  // 2. Insert a strongly matching finding in Project B (MUST NEVER leak into Project A).
  const projBWork = await write<BeginRes>(alice, 'switchboard_begin_work', {
    project_id: projB.id, conversation_key: randomUUID(), intent_key: randomUUID(),
    title: 'Fix login timeout', objective: 'Avoid auth database pool exhaustion on login',
    acceptance: ['Login succeeds under 2s'], likely_scope: ['src/auth/login.ts'], error_fingerprints: ['ETIMEDOUT_POOL'],
  });
  const { finding: crossProjectFinding } = await write<{ finding: typeof t.findings.$inferSelect }>(alice, 'switchboard_record_feedback', {
    change_id: projBWork.change.id, session_id: projBWork.session_id,
    content: 'PROJECT_B_SECRET_FEEDBACK_DO_NOT_LEAK',
    reason: 'Cross project test', conditions: 'Project B only', basis: 'user_feedback', disposition: 'rejected',
  });

  // 3. Insert 32 unrelated newer findings in Project A (pushing oldFeedback well past top 20 by time).
  for (let i = 0; i < 32; i++) {
    nowMs += 60_000;
    await write(bob, 'switchboard_publish_findings', {
      change_id: otherWork.change.id, session_id: otherWork.session_id,
      findings: [{ kind: 'observation', content: `Unrelated footer layout spacing check #${i}`, confidence: 0.6 }],
    });
  }

  // 4. Compare original time-sorted search top 5 vs relevance-ranked begin_work & get_context top 5.
  nowMs += 60_000;
  const timeSorted = await call<{ findings: { id: string }[] }>(bob, 'switchboard_search_findings', {
    project_id: projA.id, limit: 5,
  });
  const timeTop5Ids = timeSorted.findings.map(f => f.id);
  assert(!timeTop5Ids.includes(oldFeedback.id), 'Time-sorted top 5 should be saturated by newer unrelated findings');
  assert(!timeTop5Ids.includes(latestCorrection.id), 'Time-sorted top 5 should not include old correction');

  const newBobWork = await write<BeginRes>(bob, 'switchboard_begin_work', {
    project_id: projA.id, conversation_key: randomUUID(), intent_key: randomUUID(),
    title: 'Fix login timeout retries', objective: 'Prevent auth database pool exhaustion during login retries',
    acceptance: ['Login succeeds under 2s'], likely_scope: ['src/auth/login.ts'], error_fingerprints: ['ETIMEDOUT_POOL'],
  });
  assert.equal(newBobWork.knowledge.ranking_mode, 'relevance');
  const rankedTop5 = newBobWork.knowledge.findings.slice(0, 5);
  const rankedTop5Ids = rankedTop5.map(f => f.id);
  assert(rankedTop5Ids.includes(oldFeedback.id), 'Relevance top 5 must include strongly relevant old feedback');
  assert(rankedTop5Ids.includes(latestCorrection.id), 'Relevance top 5 must include latest correction');
  assert(!newBobWork.knowledge.findings.some(f => f.id === crossProjectFinding.id), 'Cross-project finding must never appear');

  const oldRanked = rankedTop5.find(f => f.id === oldFeedback.id)!;
  assert.equal(oldRanked.feedback?.reason, null, 'Unknown user reason must remain null');
  assert.equal(oldRanked.origin.change_status, 'completed');
  assert.equal(oldRanked.version_applicability.goal_definition_changed, true);
  assert.equal(oldRanked.correction_status, 'superseded');
  assert.equal(rankedTop5.find(f => f.id === latestCorrection.id)?.correction_status, 'active');
  assert.equal(oldRanked.correction_chain[0]?.id, latestCorrection.id);
  assert.equal(oldRanked.use_summary.not_applicable, 1);
  assert(oldRanked.relevance_reasons.some(r => r.feature === 'scope_module'));
  assert(oldRanked.relevance_reasons.some(r => r.feature === 'error_fingerprint'));

  // Verify switchboard_get_context also returns the same relevance-ranked knowledge.
  const ctx = await call<{ knowledge: { findings: RankedFinding[]; ranking_mode: string } }>(bob, 'switchboard_get_context', {
    change_id: newBobWork.change.id, session_id: newBobWork.session_id,
  });
  assert.equal(ctx.knowledge.ranking_mode, 'relevance');
  const ctxTop5Ids = ctx.knowledge.findings.slice(0, 5).map(f => f.id);
  assert(ctxTop5Ids.includes(oldFeedback.id));
  assert(ctxTop5Ids.includes(latestCorrection.id));
  assert(!ctx.knowledge.findings.some(f => f.id === crossProjectFinding.id));

  console.log('✓ Relevance-ranked knowledge surfaces old feedback + correction in top 5 over 32 newer noise items');
  console.log('✓ Preserves null reason, completed origin, version drift, not_applicable uses, and strict project isolation');
  console.log('ALL B2 KNOWLEDGE RANKING CHECKS PASSED');
} finally {
  await Promise.all(clients.map(c => c.close().catch(() => undefined)));
  server?.close();
  await connection?.client.end();
  await admin.unsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => undefined);
  await admin.end();
}
