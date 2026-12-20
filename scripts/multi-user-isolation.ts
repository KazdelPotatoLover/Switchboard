import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { serve } from '@hono/node-server';
import { createApp } from '../src/app.js';
import type { Credential } from '../src/config.js';
import { connectDatabase } from '../src/db/client.js';
import { migrate } from '../src/db/migrate.js';
import { CollaborationService } from '../src/domain/service.js';

/**
 * A2 baseline fixture (Section 7.1):
 * - Same repository `org/shared-repo` used across multiple projects (P, Q, S)
 * - Shared titles, request IDs, conversation keys, file paths, error fingerprints
 * - Distinct canary strings per project to prove leakage vs strict isolation
 *
 * Phase A verifies:
 * 1. In legacy local mode, two projects sharing one repo are mixed in `switchboard_get_project({})`,
 *    `switchboard_search_findings({})`, and `atlasFingerprint` (documenting why repo-scoped auth is unsafe).
 * 2. Accounts mode rejects file-token fallback completely.
 */
export const SECTION_7_1_FIXTURE = {
  repo: 'org/shared-repo',
  sharedTitle: 'Fix login pool timeout',
  sharedScope: ['src/auth/pool.ts'],
  sharedFingerprint: 'ERR_POOL_EXHAUSTED_504',
  sharedModel: 'GPT-5',
  canaries: {
    P: 'CANARY_PRIVATE_P_ALICE_ONLY',
    Q: 'CANARY_PRIVATE_Q_BOB_ONLY',
    S: 'CANARY_SHARED_S_ALICE_BOB',
  },
} as const;

if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required for isolation baseline tests');
const testSchema = `switchboard_iso_a2_${randomUUID().replaceAll('-', '')}`;
const admin = postgres(process.env.DATABASE_URL, { max: 1, onnotice: () => {} });
await admin.unsafe(`CREATE SCHEMA "${testSchema}"`);
const connection = connectDatabase(process.env.DATABASE_URL, testSchema);

try {
  await migrate(process.env.DATABASE_URL, testSchema);
  const service = new CollaborationService(connection.db);

  // 1. Reproduce legacy same-repo multi-project mixing in an isolated schema.
  const humanToken = randomBytes(32).toString('hex');
  const aliceToken = randomBytes(32).toString('hex');
  const bobToken = randomBytes(32).toString('hex');
  const credentials: Credential[] = [
    { member: 'lead', role: 'human', repo: SECTION_7_1_FIXTURE.repo, token_hash: createHash('sha256').update(humanToken).digest('hex'), expires_at: new Date(Date.now() + 3600_000).toISOString() },
    { member: 'alice', role: 'agent', repo: SECTION_7_1_FIXTURE.repo, token_hash: createHash('sha256').update(aliceToken).digest('hex'), expires_at: new Date(Date.now() + 3600_000).toISOString() },
    { member: 'bob', role: 'agent', repo: SECTION_7_1_FIXTURE.repo, token_hash: createHash('sha256').update(bobToken).digest('hex'), expires_at: new Date(Date.now() + 3600_000).toISOString() },
  ];

  const leadActor = { member: 'lead', role: 'human' as const, repo: SECTION_7_1_FIXTURE.repo };
  const aliceActor = { member: 'alice', role: 'agent' as const, repo: SECTION_7_1_FIXTURE.repo };
  const bobActor = { member: 'bob', role: 'agent' as const, repo: SECTION_7_1_FIXTURE.repo };

  const pRes = await service.execute(leadActor, 'switchboard_manage_project', {
    request_id: randomUUID(), operation: 'create', title: 'Project P', description: SECTION_7_1_FIXTURE.canaries.P,
  }) as { project: { id: string } };
  const qRes = await service.execute(leadActor, 'switchboard_manage_project', {
    request_id: randomUUID(), operation: 'create', title: 'Project Q', description: SECTION_7_1_FIXTURE.canaries.Q,
  }) as { project: { id: string } };

  const sharedConvKey = randomUUID();
  const sharedIntentKey = randomUUID();
  const pWork = await service.execute(aliceActor, 'switchboard_begin_work', {
    request_id: randomUUID(), project_id: pRes.project.id, conversation_key: sharedConvKey, intent_key: sharedIntentKey,
    title: SECTION_7_1_FIXTURE.sharedTitle, objective: SECTION_7_1_FIXTURE.canaries.P,
    acceptance: ['No timeout'], likely_scope: [...SECTION_7_1_FIXTURE.sharedScope],
    error_fingerprints: [SECTION_7_1_FIXTURE.sharedFingerprint], model_name: SECTION_7_1_FIXTURE.sharedModel,
  }) as { change: { id: string }; session_id: string };

  const etagPBefore = await service.atlasFingerprint(aliceActor, pRes.project.id);

  const qWork = await service.execute(bobActor, 'switchboard_begin_work', {
    request_id: randomUUID(), project_id: qRes.project.id, conversation_key: sharedConvKey, intent_key: sharedIntentKey,
    title: SECTION_7_1_FIXTURE.sharedTitle, objective: SECTION_7_1_FIXTURE.canaries.Q,
    acceptance: ['No timeout'], likely_scope: [...SECTION_7_1_FIXTURE.sharedScope],
    error_fingerprints: [SECTION_7_1_FIXTURE.sharedFingerprint], model_name: SECTION_7_1_FIXTURE.sharedModel,
  }) as { change: { id: string }; session_id: string };

  await service.execute(bobActor, 'switchboard_publish_findings', {
    request_id: randomUUID(), change_id: qWork.change.id, session_id: qWork.session_id,
    findings: [{ kind: 'root_cause', content: SECTION_7_1_FIXTURE.canaries.Q, confidence: 0.9 }],
  });

  // Legacy baseline facts (expected leaks in legacy repo-scoped mode):
  const etagPAfter = await service.atlasFingerprint(aliceActor, pRes.project.id);
  assert.notEqual(etagPBefore, etagPAfter, 'Baseline: legacy atlasFingerprint mixes events across same-repo projects');

  const legacyAll = await service.execute(aliceActor, 'switchboard_get_project', {}) as { projects: { id: string }[]; goals: { objective: string }[] };
  assert.ok(legacyAll.projects.some(p => p.id === qRes.project.id), 'Baseline: legacy get_project({}) lists other projects in same repo');
  assert.ok(legacyAll.goals.some(g => g.objective.includes(SECTION_7_1_FIXTURE.canaries.Q)), 'Baseline: legacy get_project({}) exposes other project goals');

  const legacyFindings = await service.execute(aliceActor, 'switchboard_search_findings', {}) as { findings: { content: string }[] };
  assert.ok(legacyFindings.findings.some(f => f.content.includes(SECTION_7_1_FIXTURE.canaries.Q)), 'Baseline: legacy search_findings({}) exposes other project findings');

  // Legacy mode still serves P's work cleanly.
  assert.ok(pWork.change.id !== qWork.change.id);
  console.log('✓ A2 baseline: reproduced legacy same-repo cross-project mixing in get_project, search_findings, and atlasFingerprint');

  // 2. Verify A3: accounts mode refuses file credentials and never falls back to local auth.
  assert.throws(() => createApp({
    authMode: 'accounts',
    service,
    credentials: () => credentials,
    publicOrigin: 'http://127.0.0.1:3000',
    instanceId: randomUUID(),
  }), /must not accept a file credentials provider/);

  const accountsApp = createApp({
    authMode: 'accounts',
    service,
    publicOrigin: 'http://127.0.0.1:3000',
    instanceId: randomUUID(),
    allowedHosts: ['127.0.0.1', 'localhost'],
  });
  const server = serve({ fetch: accountsApp.fetch, port: 0, hostname: '127.0.0.1' });
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', resolve));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 3000}`;
  try {
    const modeRes = await fetch(`${baseUrl}/auth/mode`);
    assert.equal(modeRes.status, 200);
    const modeBody = await modeRes.json() as { data: { auth_mode: string; instance_id: string } };
    assert.equal(modeBody.data.auth_mode, 'accounts');
    assert.ok(modeBody.data.instance_id);

    const fileTokenAttempt = await fetch(`${baseUrl}/api/v1/atlas`, {
      headers: { Authorization: `Bearer ${aliceToken}` },
    });
    assert.equal(fileTokenAttempt.status, 401, 'Accounts mode must reject legacy file tokens');
    console.log('✓ A3 baseline: accounts mode rejects file-token credentials and exposes auth_mode=accounts');
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
} finally {
  await connection.client.end();
  await admin.unsafe(`DROP SCHEMA "${testSchema}" CASCADE`);
  await admin.end();
}
