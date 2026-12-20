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

const baseUrl = process.env.DATABASE_URL;
if (!baseUrl) throw new Error('DATABASE_URL is required');
const schema = `b1_test_${randomUUID().replace(/-/g, '')}`;
const admin = postgres(baseUrl, { max: 1, onnotice: () => {} });
const repo = `test/b1-dedup-${randomUUID()}`;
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

type ToolPayload<T> = { data?: T; error?: { code: string; message: string } };
async function call<T>(client: Client, name: string, args: Record<string, unknown>): Promise<T> {
  const res = await client.callTool({ name, arguments: args });
  const text = (res.content as { type: string; text: string }[])[0]?.text ?? '{}';
  const parsed = JSON.parse(text) as ToolPayload<T>;
  if (res.isError) throw Object.assign(new Error(parsed.error?.message ?? 'Tool failed'), { code: parsed.error?.code });
  return parsed.data as T;
}
async function write<T>(client: Client, name: string, args: Record<string, unknown>) {
  return call<T>(client, name, { request_id: randomUUID(), ...args });
}
async function fails(client: Client, name: string, args: Record<string, unknown>, code: string) {
  let err: { code?: string; message?: string } | undefined;
  try {
    await write(client, name, args);
  } catch (e) {
    err = e as { code?: string; message?: string };
  }
  assert.equal(err?.code, code, `Expected ${code} for ${name}, got ${err?.code ?? 'SUCCESS'} (${err?.message ?? ''})`);
}

type BeginRes = {
  goal: typeof t.goals.$inferSelect;
  change: t.Change;
  session_id: string;
  related_work: {
    change_id: string;
    relation: string;
    high_confidence_duplicate: boolean;
    candidate_kind: string;
    recommended_action: string;
    evidence: { kind: string; source: string; value: string }[];
    reuse_guidance: {
      source_change_id: string;
      head_sha: string | null;
      verification_source: string | null;
      remaining_to_verify: string[];
    } | null;
  }[];
};
type ClaimRes = { change: t.Change; claim: typeof t.claims.$inferSelect; session_id: string; coordination_hints?: unknown[] };
type RelRes = { relation: typeof t.workRelations.$inferSelect; change?: t.Change };
type CtxRes = {
  related_work: BeginRes['related_work'];
  relations: (typeof t.workRelations.$inferSelect & { stale: boolean; stale_reasons: string[]; superseded_by: string | null })[];
};

const clients: Client[] = [];
let connection: ReturnType<typeof connectDatabase> | undefined;
let server: ReturnType<typeof serve> | undefined;

try {
  await admin.unsafe(`CREATE SCHEMA "${schema}"`);
  connection = connectDatabase(baseUrl, schema);
  await migrate(baseUrl, schema);
  const service = new CollaborationService(connection.db);
  const app = createApp({ service, credentials: () => credentials });
  server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' });
  if (!server.listening) await new Promise<void>(resolve => server!.once('listening', resolve));
  const port = (server.address() as { port: number }).port;
  const mcpUrl = new URL(`http://127.0.0.1:${port}/mcp`);

  const connect = async (token: string) => {
    const client = new Client({ name: 'b1-test', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(mcpUrl, {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }));
    clients.push(client);
    return client;
  };
  const [lead, alice, bob] = await Promise.all([connect(secretTokens.lead), connect(secretTokens.alice), connect(secretTokens.bob)]);

  const { project: proj } = await write<{ project: typeof t.projects.$inferSelect }>(lead, 'switchboard_manage_project', {
    operation: 'create', title: 'B1 Verification Project',
  });

  // 1. Concurrent same-fix registration + concurrent claim -> 1 winner, 1 COORDINATION_REQUIRED (no deadlock, no duplicate active lease).
  const [dupA, dupB] = await Promise.all([
    write<BeginRes>(alice, 'switchboard_begin_work', {
      project_id: proj.id, conversation_key: randomUUID(), intent_key: randomUUID(),
      title: 'Fix login timeout', objective: 'Resolve auth login timeout under load',
      acceptance: ['Login succeeds under 2s'], likely_scope: ['src/auth/login.ts'], error_fingerprints: ['ETIMEDOUT_LOGIN'],
    }),
    write<BeginRes>(bob, 'switchboard_begin_work', {
      project_id: proj.id, conversation_key: randomUUID(), intent_key: randomUUID(),
      title: 'Fix login timeout', objective: 'Resolve auth login timeout under load',
      acceptance: ['Login succeeds under 2s'], likely_scope: ['src/auth/login.ts'], error_fingerprints: ['ETIMEDOUT_LOGIN'],
    }),
  ]);
  assert(
    dupA.related_work.some(r => r.change_id === dupB.change.id && r.high_confidence_duplicate) ||
    dupB.related_work.some(r => r.change_id === dupA.change.id && r.high_confidence_duplicate),
  );

  const race = await Promise.allSettled([
    write<ClaimRes>(alice, 'switchboard_manage_claim', {
      operation: 'claim', change_id: dupA.change.id, expected_version: dupA.change.version, session_id: dupA.session_id,
    }),
    write<ClaimRes>(bob, 'switchboard_manage_claim', {
      operation: 'claim', change_id: dupB.change.id, expected_version: dupB.change.version, session_id: dupB.session_id,
    }),
  ]);
  const fulfilled = race.filter((r): r is PromiseFulfilledResult<ClaimRes> => r.status === 'fulfilled');
  const rejected = race.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
  assert.equal(fulfilled.length, 1, 'Exactly one concurrent duplicate claim must succeed');
  assert.equal(rejected.length, 1, 'The other concurrent duplicate claim must pause for coordination');
  assert.equal((rejected[0]!.reason as { code?: string }).code, 'COORDINATION_REQUIRED');

  const winnerIsAlice = fulfilled[0]!.value.change.id === dupA.change.id;
  const winnerClient = winnerIsAlice ? alice : bob;
  const loserClient = winnerIsAlice ? bob : alice;
  const winnerWork = winnerIsAlice ? dupA : dupB;
  const loserWork = winnerIsAlice ? dupB : dupA;
  const winnerClaim = fulfilled[0]!.value;

  // Also verify switchboard_start_work(mode='claim') hits COORDINATION_REQUIRED under lock.
  await fails(loserClient, 'switchboard_start_work', {
    goal_id: loserWork.goal.id, existing_change_id: loserWork.change.id,
    title: loserWork.change.title, agent_type: 'test', mode: 'claim', session_id: loserWork.session_id,
  }, 'COORDINATION_REQUIRED');

  // If loser inspects context and explicitly declares related_but_distinct, claiming is allowed.
  await write<RelRes>(loserClient, 'switchboard_record_relation', {
    change_id: loserWork.change.id, session_id: loserWork.session_id, other_change_id: winnerWork.change.id,
    relation: 'related_but_distinct', rationale: 'Handling client retry backoff separately',
  });
  const loserClaimed = await write<ClaimRes>(loserClient, 'switchboard_manage_claim', {
    operation: 'claim', change_id: loserWork.change.id, expected_version: loserWork.change.version, session_id: loserWork.session_id,
  });
  assert(loserClaimed.claim.id);

  // Clean up both leases (complete winner so we also test completed result reuse below!).
  let wChange = winnerClaim.change;
  for (const status of ['implementing', 'verifying']) {
    ({ change: wChange } = await write<{ change: t.Change }>(winnerClient, 'switchboard_report_progress', {
      change_id: wChange.id, session_id: winnerWork.session_id, lease_id: winnerClaim.claim.id, lease_epoch: winnerClaim.claim.epoch,
      expected_version: wChange.version, status, summary: `Moved to ${status}`,
    }));
  }
  await write(winnerClient, 'switchboard_report_progress', {
    change_id: wChange.id, session_id: winnerWork.session_id, lease_id: winnerClaim.claim.id, lease_epoch: winnerClaim.claim.epoch,
    expected_version: wChange.version, status: 'completed', summary: 'Fixed timeout',
    verification: {
      head_sha: 'a'.repeat(40), command: 'npm test', result: 'passed',
      definition_version: wChange.definition_version, goal_definition_version: winnerWork.goal.definition_version,
      criteria: [{ index: 0, passed: true, evidence: 'Login latency < 500ms' }],
    },
  });
  await write(loserClient, 'switchboard_manage_claim', {
    operation: 'release', change_id: loserClaimed.change.id, session_id: loserWork.session_id,
    lease_id: loserClaimed.claim.id, lease_epoch: loserClaimed.claim.epoch,
  });

  // Completed work reuse returns source provenance and remaining acceptance to verify.
  const reuser = await write<BeginRes>(bob, 'switchboard_begin_work', {
    project_id: proj.id, conversation_key: randomUUID(), intent_key: randomUUID(),
    title: 'Fix login timeout on mobile', objective: 'Resolve auth login timeout under load for mobile',
    acceptance: ['Mobile login succeeds under 2s', 'Desktop login remains fast'],
    likely_scope: ['src/auth/login.ts'], error_fingerprints: ['ETIMEDOUT_LOGIN'],
  });
  const doneMatch = reuser.related_work.find(r => r.change_id === winnerWork.change.id);
  assert(doneMatch, 'Completed peer work should be surfaced');
  assert.equal(doneMatch.candidate_kind, 'completed_result');
  assert.equal(doneMatch.recommended_action, 'reuse_completed');
  assert.equal(doneMatch.reuse_guidance?.source_change_id, winnerWork.change.id);
  assert.equal(doneMatch.reuse_guidance?.head_sha, 'a'.repeat(40));
  assert.equal(doneMatch.reuse_guidance?.verification_source, 'agent_report');
  assert.deepEqual(doneMatch.reuse_guidance?.remaining_to_verify, ['Mobile login succeeds under 2s', 'Desktop login remains fast']);
  console.log('✓ Concurrent same-fix claim protection, explicit clearing relation, and completed reuse provenance verified');

  // 2. Same file, different requirements -> file overlap alone MUST NOT block claiming.
  const sameFileA = await write<BeginRes>(alice, 'switchboard_begin_work', {
    project_id: proj.id, conversation_key: randomUUID(), intent_key: randomUUID(),
    title: 'Add OAuth PKCE support', objective: 'Validate PKCE code_verifier during callback',
    acceptance: ['PKCE S256 test passes'], likely_scope: ['src/auth/callback.ts'],
  });
  const sameFileB = await write<BeginRes>(bob, 'switchboard_begin_work', {
    project_id: proj.id, conversation_key: randomUUID(), intent_key: randomUUID(),
    title: 'Set SameSite cookie attribute', objective: 'Append SameSite=Lax on session cookie header',
    acceptance: ['Cookie header sets SameSite=Lax'], likely_scope: ['src/auth/callback.ts'],
  });
  const sfClaimA = await write<ClaimRes>(alice, 'switchboard_manage_claim', {
    operation: 'claim', change_id: sameFileA.change.id, expected_version: sameFileA.change.version, session_id: sameFileA.session_id,
  });
  const sfClaimB = await write<ClaimRes>(bob, 'switchboard_manage_claim', {
    operation: 'claim', change_id: sameFileB.change.id, expected_version: sameFileB.change.version, session_id: sameFileB.session_id,
  });
  assert(sfClaimB.claim.id, 'File overlap alone must not block claiming');
  assert((sfClaimB.coordination_hints ?? []).length >= 1, 'Advisory coordination hints should mention same-file peer');
  await write(alice, 'switchboard_manage_claim', { operation: 'release', change_id: sfClaimA.change.id, session_id: sameFileA.session_id, lease_id: sfClaimA.claim.id, lease_epoch: sfClaimA.claim.epoch });
  await write(bob, 'switchboard_manage_claim', { operation: 'release', change_id: sfClaimB.change.id, session_id: sameFileB.session_id, lease_id: sfClaimB.claim.id, lease_epoch: sfClaimB.claim.epoch });
  console.log('✓ Same-file distinct requirements claim freely with advisory hints');

  // 3. Disjoint symptoms ("登录偶发 500" vs "连接池耗尽导致认证失败"): independent investigation -> later root_cause/fingerprint discovery.
  const { project: proj2 } = await write<{ project: typeof t.projects.$inferSelect }>(lead, 'switchboard_manage_project', {
    operation: 'create', title: 'B1 Late Discovery Project',
  });
  const symA = await write<BeginRes>(alice, 'switchboard_begin_work', {
    project_id: proj2.id, conversation_key: randomUUID(), intent_key: randomUUID(),
    title: '登录偶发 500', objective: '排查线上登录偶发 500 报错', acceptance: ['登录接口不再偶发 500'],
  });
  const symB = await write<BeginRes>(bob, 'switchboard_begin_work', {
    project_id: proj2.id, conversation_key: randomUUID(), intent_key: randomUUID(),
    title: '连接池耗尽导致认证失败', objective: '解决数据库连接池耗尽引发的认证异常', acceptance: ['高并发下认证正常'],
  });
  assert.equal(symA.related_work.length, 0);
  assert.equal(symB.related_work.length, 0);
  // Both claim independently without blocking.
  const symClaimA = await write<ClaimRes>(alice, 'switchboard_manage_claim', {
    operation: 'claim', change_id: symA.change.id, expected_version: symA.change.version, session_id: symA.session_id,
  });
  const symClaimB = await write<ClaimRes>(bob, 'switchboard_manage_claim', {
    operation: 'claim', change_id: symB.change.id, expected_version: symB.change.version, session_id: symB.session_id,
  });
  // Both publish matching root_cause and error_fingerprint -> context now surfaces high_confidence_duplicate without cancelling either.
  await write(alice, 'switchboard_publish_findings', {
    change_id: symA.change.id, session_id: symA.session_id,
    findings: [{ kind: 'root_cause', content: '认证登录查询耗尽数据库连接池 pg_pool_max=10', confidence: 0.9 }],
  });
  await write(bob, 'switchboard_publish_findings', {
    change_id: symB.change.id, session_id: symB.session_id,
    findings: [{ kind: 'root_cause', content: '数据库连接池耗尽导致认证登录查询失败 pg_pool_max=10', confidence: 0.9 }],
  });
  await write(alice, 'switchboard_report_progress', {
    change_id: symClaimA.change.id, session_id: symA.session_id, lease_id: symClaimA.claim.id, lease_epoch: symClaimA.claim.epoch,
    expected_version: symClaimA.change.version, status: 'implementing', summary: 'Found pool exhaustion',
    likely_scope: ['src/auth/pool.ts'], error_fingerprints: ['PG_POOL_EXHAUSTED'],
  });
  await write(bob, 'switchboard_report_progress', {
    change_id: symClaimB.change.id, session_id: symB.session_id, lease_id: symClaimB.claim.id, lease_epoch: symClaimB.claim.epoch,
    expected_version: symClaimB.change.version, status: 'implementing', summary: 'Confirmed pool exhaustion',
    likely_scope: ['src/auth/session.ts'], error_fingerprints: ['PG_POOL_EXHAUSTED'],
  });
  const lateCtx = await call<CtxRes>(bob, 'switchboard_get_context', { change_id: symB.change.id, session_id: symB.session_id });
  const lateMatch = lateCtx.related_work.find(r => r.change_id === symA.change.id);
  assert(lateMatch, 'Late discovery must surface peer after root_cause/fingerprint match');
  assert(lateMatch.high_confidence_duplicate);
  assert(lateMatch.evidence.some(e => e.kind === 'shared_root_cause'));
  assert(lateMatch.evidence.some(e => e.kind === 'same_error_fingerprint'));
  assert(lateMatch.evidence.some(e => e.kind === 'shared_module' && e.value === 'src/auth'));
  console.log('✓ Disjoint symptoms allow independent claim and surface match once root_cause/fingerprint converge');

  // 4. Stale relation invalidation & unilateral override protection.
  const { project: proj3 } = await write<{ project: typeof t.projects.$inferSelect }>(lead, 'switchboard_manage_project', {
    operation: 'create', title: 'B1 Relation Validity Project',
  });
  const relA = await write<BeginRes>(alice, 'switchboard_begin_work', {
    project_id: proj3.id, conversation_key: randomUUID(), intent_key: randomUUID(),
    title: 'Fix cache eviction', objective: 'Evict stale keys', acceptance: ['Stale keys evicted'], likely_scope: ['src/cache.ts'],
  });
  const relB = await write<BeginRes>(bob, 'switchboard_begin_work', {
    project_id: proj3.id, conversation_key: randomUUID(), intent_key: randomUUID(),
    title: 'Fix cache eviction', objective: 'Evict stale keys', acceptance: ['Stale keys evicted'], likely_scope: ['src/cache.ts'],
  });
  const aliceSame = await write<RelRes>(alice, 'switchboard_record_relation', {
    change_id: relA.change.id, session_id: relA.session_id, other_change_id: relB.change.id,
    relation: 'same_work', rationale: 'Same cache bug',
  });
  const bobSame = await write<RelRes>(bob, 'switchboard_record_relation', {
    change_id: relB.change.id, session_id: relB.session_id, other_change_id: relA.change.id,
    relation: 'same_work', rationale: 'Confirmed same cache bug',
  });
  assert.equal(bobSame.relation.status, 'confirmed');
  const relClaimA = await write<ClaimRes>(alice, 'switchboard_manage_claim', {
    operation: 'claim', change_id: relA.change.id, expected_version: relA.change.version, session_id: relA.session_id,
  });
  // Bob blocked by SAME_WORK_CLAIMED.
  await fails(bob, 'switchboard_manage_claim', {
    operation: 'claim', change_id: relB.change.id, expected_version: relB.change.version, session_id: relB.session_id,
  }, 'SAME_WORK_CLAIMED');
  // Bob cannot supersede Alice's relation record.
  await fails(bob, 'switchboard_record_relation', {
    change_id: relB.change.id, session_id: relB.session_id, other_change_id: relA.change.id,
    relation: 'not_related', rationale: 'Trying to override peer', supersedes_id: aliceSame.relation.id,
  }, 'FORBIDDEN');
  // Bob unilaterally superseding his OWN same_work without scope change still cannot bypass Alice's active lease.
  await write<RelRes>(bob, 'switchboard_record_relation', {
    change_id: relB.change.id, session_id: relB.session_id, other_change_id: relA.change.id,
    relation: 'not_related', rationale: 'Unilateral change of mind', supersedes_id: bobSame.relation.id,
  });
  await fails(bob, 'switchboard_manage_claim', {
    operation: 'claim', change_id: relB.change.id, expected_version: relB.change.version, session_id: relB.session_id,
  }, 'SAME_WORK_CLAIMED');
  // Once Bob updates his goal intent & replans work to a distinct task, old same_work becomes scope-stale and Bob can claim!
  const { goal: bobUpdatedGoal } = await write<{ goal: typeof t.goals.$inferSelect }>(bob, 'switchboard_update_intent', {
    goal_id: relB.goal.id, expected_version: relB.goal.version,
    title: 'Add cache metrics', objective: 'Expose Prometheus hit/miss counters', acceptance: ['Metrics endpoint reports hits'],
  });
  const { change: bobReplanned } = await write<{ change: t.Change }>(bob, 'switchboard_manage_work', {
    change_id: relB.change.id, expected_version: relB.change.version, session_id: relB.session_id,
    title: 'Add cache metrics', task_acceptance: ['Metrics endpoint reports hits'], goal_criteria_indices: [0],
  });
  assert.equal(bobReplanned.goal_definition_version, bobUpdatedGoal.definition_version);
  const relCtxAfterScope = await call<CtxRes>(bob, 'switchboard_get_context', { change_id: relB.change.id, session_id: relB.session_id });
  assert(relCtxAfterScope.relations.some(r => r.id === aliceSame.relation.id && r.stale && r.stale_reasons.includes('to_scope_changed')));
  assert(relCtxAfterScope.relations.some(r => r.id === bobSame.relation.id && r.stale && r.stale_reasons.includes('superseded')));
  // Also because Bob's not_related is now stale after scope change, Alice's peer re-appears in context!
  assert(relCtxAfterScope.related_work.some(r => r.change_id === relA.change.id), 'Stale not_related must stop suppressing peer after scope change');
  const bobClaimedAfterScope = await write<ClaimRes>(bob, 'switchboard_manage_claim', {
    operation: 'claim', change_id: bobReplanned.id, expected_version: bobReplanned.version, session_id: relB.session_id,
  });
  assert(bobClaimedAfterScope.claim.id);
  await write(alice, 'switchboard_manage_claim', { operation: 'release', change_id: relClaimA.change.id, session_id: relA.session_id, lease_id: relClaimA.claim.id, lease_epoch: relClaimA.claim.epoch });
  await write(bob, 'switchboard_manage_claim', { operation: 'release', change_id: bobClaimedAfterScope.change.id, session_id: relB.session_id, lease_id: bobClaimedAfterScope.claim.id, lease_epoch: bobClaimedAfterScope.claim.epoch });
  console.log('✓ Relation staleness, history preservation, stale not_related re-evaluation, and unilateral override protection verified');

  // 5. Producer / caller dependency flow.
  const producer = await write<BeginRes>(alice, 'switchboard_begin_work', {
    project_id: proj3.id, conversation_key: randomUUID(), intent_key: randomUUID(),
    title: 'Add v2 token API', objective: 'Expose /v2/token endpoint', acceptance: ['Endpoint returns v2 payload'], likely_scope: ['src/api/token.ts'],
  });
  const caller = await write<BeginRes>(bob, 'switchboard_begin_work', {
    project_id: proj3.id, conversation_key: randomUUID(), intent_key: randomUUID(),
    title: 'Migrate client to v2 token API', objective: 'Call /v2/token from client', acceptance: ['Client parses v2 payload'], likely_scope: ['src/client/token.ts'],
  });
  const depRes = await write<RelRes>(bob, 'switchboard_record_relation', {
    change_id: caller.change.id, session_id: caller.session_id, other_change_id: producer.change.id,
    relation: 'depends_on', rationale: 'Needs /v2/token contract', expected_version: caller.change.version,
  });
  assert(depRes.change);
  await fails(bob, 'switchboard_manage_claim', {
    operation: 'claim', change_id: depRes.change.id, expected_version: depRes.change.version, session_id: caller.session_id,
  }, 'DEPENDENCY_PENDING');
  const prodClaim = await write<ClaimRes>(alice, 'switchboard_manage_claim', {
    operation: 'claim', change_id: producer.change.id, expected_version: producer.change.version, session_id: producer.session_id,
  });
  let pChange = prodClaim.change;
  for (const status of ['implementing', 'verifying']) {
    ({ change: pChange } = await write<{ change: t.Change }>(alice, 'switchboard_report_progress', {
      change_id: pChange.id, session_id: producer.session_id, lease_id: prodClaim.claim.id, lease_epoch: prodClaim.claim.epoch,
      expected_version: pChange.version, status, summary: status,
    }));
  }
  await write(alice, 'switchboard_report_progress', {
    change_id: pChange.id, session_id: producer.session_id, lease_id: prodClaim.claim.id, lease_epoch: prodClaim.claim.epoch,
    expected_version: pChange.version, status: 'completed', summary: 'v2 API shipped',
    verification: {
      head_sha: 'b'.repeat(40), command: 'npm test', result: 'passed',
      definition_version: pChange.definition_version, goal_definition_version: producer.goal.definition_version,
      criteria: [{ index: 0, passed: true, evidence: 'v2 endpoint tested' }],
    },
  });
  const callerClaim = await write<ClaimRes>(bob, 'switchboard_manage_claim', {
    operation: 'claim', change_id: depRes.change.id, expected_version: depRes.change.version, session_id: caller.session_id,
  });
  assert(callerClaim.claim.id);
  console.log('✓ API producer/caller dependency blocks until producer completes then unblocks cleanly');
  const shared = {
    project_id: proj.id, title: 'Resolve renderer stalls', objective: 'Fix unstable frame timings',
    acceptance: ['Stable render time'], likely_scope: ['renderer/ui.ts'], error_fingerprints: ['GPU_TIMEOUT'],
  };
  const target = await write<BeginRes>(bob, 'switchboard_begin_work', { ...shared, conversation_key: randomUUID(), intent_key: randomUUID() });
  for (let i = 0; i <= 10; i++) {
    const peer = await write<BeginRes>(alice, 'switchboard_begin_work', {
      ...shared, conversation_key: randomUUID(), intent_key: randomUUID(),
      ...(i < 10 ? {} : { title: 'Driver hiccup', objective: 'Investigate GPU', acceptance: ['No driver reset'] }),
    });
    await write(alice, 'switchboard_manage_claim', {
      operation: 'claim', change_id: peer.change.id, expected_version: peer.change.version, session_id: peer.session_id,
    });
    if (i < 10) await write(bob, 'switchboard_record_relation', {
      change_id: target.change.id, session_id: target.session_id, other_change_id: peer.change.id,
      relation: 'related_but_distinct', rationale: 'Different backend',
    });
  }
  await fails(bob, 'switchboard_manage_claim', {
    operation: 'claim', change_id: target.change.id, expected_version: target.change.version, session_id: target.session_id,
  }, 'COORDINATION_REQUIRED');
  console.log('✓ A lower-ranked active duplicate still blocks after 10 cleared peers');
  console.log('ALL B1 DEDUP & RELATION VALIDITY CHECKS PASSED');
} finally {
  await Promise.all(clients.map(c => c.close().catch(() => undefined)));
  server?.close();
  await connection?.client.end();
  await admin.unsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => undefined);
  await admin.end();
}
