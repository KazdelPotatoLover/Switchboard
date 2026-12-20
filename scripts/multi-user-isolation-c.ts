import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { serve } from '@hono/node-server';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { AccountService } from '../src/auth/accounts.js';
import { ProjectAccessService } from '../src/auth/projects.js';
import { createApp } from '../src/app.js';
import { connectDatabase } from '../src/db/client.js';
import { migrate } from '../src/db/migrate.js';
import * as t from '../src/db/schema.js';
import { collaborationMetrics } from '../src/domain/metrics.js';
import { CollaborationService } from '../src/domain/service.js';

if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required');
const testSchema = `switchboard_iso_c_${randomUUID().replaceAll('-', '')}`;
const admin = postgres(process.env.DATABASE_URL, { max: 1, onnotice: () => {} });
await admin.unsafe(`CREATE SCHEMA "${testSchema}"`);
const connection = connectDatabase(process.env.DATABASE_URL, testSchema);

class WebUser {
  public cookie = '';
  public csrf = '';
  constructor(private baseUrl: string) {}
  async req(method: string, path: string, body?: unknown, extraHeaders: Record<string, string> = {}) {
    const headers: Record<string, string> = { Origin: this.baseUrl, ...extraHeaders };
    if (this.cookie) headers.Cookie = this.cookie;
    if (this.csrf && !['GET', 'HEAD', 'OPTIONS'].includes(method)) headers['X-CSRF-Token'] = this.csrf;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const sc = res.headers.get('set-cookie');
    if (sc) {
      const pair = sc.split(';')[0]!;
      this.cookie = pair.endsWith('=') ? '' : pair;
    }
    const text = await res.text();
    const json = text ? JSON.parse(text) : null;
    if (json?.data?.csrf_token) this.csrf = json.data.csrf_token;
    return { status: res.status, headers: res.headers, json };
  }
}

async function connectMcp(baseUrl: string, token: string): Promise<Client> {
  const client = new Client({ name: 'test-agent', version: '0.1.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  }));
  return client;
}

async function callOk<T>(client: Client, name: string, args: Record<string, unknown>): Promise<T> {
  const res = await client.callTool({ name, arguments: args });
  if (res.isError) {
    const text = (res.content as { type: string; text?: string }[])[0]?.text ?? 'unknown error';
    throw new Error(`Expected ${name} to succeed, got error: ${text}`);
  }
  return (res.structuredContent as { data: T }).data;
}

async function callErr(client: Client, name: string, args: Record<string, unknown>): Promise<string> {
  const res = await client.callTool({ name, arguments: args });
  assert.equal(res.isError, true, `Expected ${name} to fail`);
  const parsed = JSON.parse((res.content as { type: string; text?: string }[])[0]?.text ?? '{}') as { error?: { code?: string } };
  return parsed.error?.code ?? 'UNKNOWN';
}

let nowMs = Date.now();
const clock = () => new Date(nowMs);
const instanceId = randomUUID();
const mcpClients: Client[] = [];

try {
  await migrate(process.env.DATABASE_URL, testSchema);
  const service = new CollaborationService(connection.db, clock);
  const accounts = new AccountService(connection.db, clock);
  const projectAccess = new ProjectAccessService(connection.db, instanceId, clock);
  const app = createApp({
    authMode: 'accounts',
    service,
    accounts,
    projectAccess,
    instanceId,
    allowedHosts: ['127.0.0.1', 'localhost'],
    secureCookies: false,
    clock,
    disableRateLimit: true,
  });
  const server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' });
  if (!server.listening) await new Promise<void>(r => server.once('listening', r));
  const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  try {
    // Setup Section 7.1 fixture: Alice (P, S), Bob (Q, S), Charlie (none); all bind github.com/org/shared-repo
    const [tA, tB, tC] = await Promise.all([
      accounts.createInviteTicket({ reservedUsername: 'alice' }),
      accounts.createInviteTicket({ reservedUsername: 'bob' }),
      accounts.createInviteTicket({ reservedUsername: 'charlie' }),
    ]);
    const aliceWeb = new WebUser(baseUrl);
    const bobWeb = new WebUser(baseUrl);
    const charlieWeb = new WebUser(baseUrl);
    assert.equal((await aliceWeb.req('POST', '/auth/register', { ticket: tA.ticket, username: 'alice', display_name: 'Alice', password: 'Alice-Secret-2026!' })).status, 201);
    assert.equal((await bobWeb.req('POST', '/auth/register', { ticket: tB.ticket, username: 'bob', display_name: 'Bob', password: 'Bob-Secret-2026!' })).status, 201);
    assert.equal((await charlieWeb.req('POST', '/auth/register', { ticket: tC.ticket, username: 'charlie', display_name: 'Charlie', password: 'Charlie-Secret-2026!' })).status, 201);

    const repo = 'https://github.com/org/shared-repo.git';
    const projP = (await aliceWeb.req('POST', '/api/v1/projects', { title: 'Private P', description: 'CANARY_P', repo })).json.data.project;
    const projS = (await aliceWeb.req('POST', '/api/v1/projects', { title: 'Shared S', description: 'CANARY_S', repo })).json.data.project;
    const projQ = (await bobWeb.req('POST', '/api/v1/projects', { title: 'Private Q', description: 'CANARY_Q', repo })).json.data.project;

    // Invite Bob to S
    const inv = (await aliceWeb.req('POST', `/api/v1/projects/${projS.id}/invitations`, { username: 'bob' })).json.data.invitation;
    assert.equal((await bobWeb.req('POST', `/api/v1/me/invitations/${inv.id}/accept`, {})).status, 200);

    // Issue credentials: Alice has P, S-client1, S-client2; Bob has Q, S-bob
    const tokAliceP = (await aliceWeb.req('POST', `/api/v1/projects/${projP.id}/credentials`, { label: 'alice-p' })).json.data.token as string;
    const tokAliceS1 = (await aliceWeb.req('POST', `/api/v1/projects/${projS.id}/credentials`, { label: 'alice-s-1' })).json.data.token as string;
    const tokAliceS2 = (await aliceWeb.req('POST', `/api/v1/projects/${projS.id}/credentials`, { label: 'alice-s-2' })).json.data.token as string;
    const tokBobQ = (await bobWeb.req('POST', `/api/v1/projects/${projQ.id}/credentials`, { label: 'bob-q' })).json.data.token as string;
    const tokBobS = (await bobWeb.req('POST', `/api/v1/projects/${projS.id}/credentials`, { label: 'bob-s' })).json.data.token as string;

    const aliceP = await connectMcp(baseUrl, tokAliceP);
    const aliceS1 = await connectMcp(baseUrl, tokAliceS1);
    const aliceS2 = await connectMcp(baseUrl, tokAliceS2);
    const bobQ = await connectMcp(baseUrl, tokBobQ);
    const bobS = await connectMcp(baseUrl, tokBobS);
    mcpClients.push(aliceP, aliceS1, aliceS2, bobQ, bobS);

    // Shared identifiers intentionally reused across P, Q, S!
    const sharedReqId = randomUUID();
    const sharedConvKey = randomUUID();
    const sharedIntentKey = randomUUID();
    const sharedScope = ['src/auth/pool.ts'];
    const sharedFp = ['ERR_PG_POOL_504'];

    // Create work in P, Q, and S with IDENTICAL request_id, conversation_key, intent_key, title, scope, fingerprint, and model!
    const workP = await callOk<{ goal: { id: string }; change: { id: string; version: number }; session_id: string }>(aliceP, 'switchboard_begin_work', {
      request_id: sharedReqId, project_id: projP.id, conversation_key: sharedConvKey, intent_key: sharedIntentKey,
      title: 'Fix login pool timeout', objective: 'CANARY_P_OBJECTIVE', acceptance: ['Pool never exhausts'],
      likely_scope: sharedScope, error_fingerprints: sharedFp, model_name: 'GPT-5',
    });

    const etagSBeforeP = (await aliceWeb.req('GET', `/api/v1/atlas?project_id=${projS.id}`)).headers.get('etag');
    assert.ok(etagSBeforeP);

    const workQ = await callOk<{ goal: { id: string }; change: { id: string; version: number }; session_id: string; related_work: unknown[] }>(bobQ, 'switchboard_begin_work', {
      request_id: sharedReqId, project_id: projQ.id, conversation_key: sharedConvKey, intent_key: sharedIntentKey,
      title: 'Fix login pool timeout', objective: 'CANARY_Q_OBJECTIVE', acceptance: ['Pool never exhausts'],
      likely_scope: sharedScope, error_fingerprints: sharedFp, model_name: 'GPT-5',
    });
    assert.equal(workQ.related_work.length, 0, 'Private Q must NEVER see Private P related work');

    // ETag of S must be UNCHANGED by writes in P and Q!
    const etagSAfterPQ = (await aliceWeb.req('GET', `/api/v1/atlas?project_id=${projS.id}`)).headers.get('etag');
    assert.equal(etagSBeforeP, etagSAfterPQ, 'Same-repo writes in P/Q must not alter ETag of S');

    // C1 DB-level composite FK enforcement: direct cross-project SQL insert MUST fail!
    await assert.rejects(
      () => connection.db.insert(t.dependencies).values({ project_id: projP.id, change_id: workP.change.id, depends_on_id: workQ.change.id }),
      (err: unknown) => (err as { cause?: { code?: string } })?.cause?.code === '23503',
      'DB composite FK must reject cross-project change_dependencies',
    );
    await assert.rejects(
      () => connection.db.insert(t.workRelations).values({
        id: randomUUID(), repo: 'github.com/org/shared-repo', project_id: projP.id,
        from_change_id: workP.change.id, to_change_id: workQ.change.id,
        member: 'alice', relation: 'related_but_distinct', rationale: 'cross', status: 'declared',
      }),
      (err: unknown) => (err as { cause?: { code?: string } })?.cause?.code === '23503',
      'DB composite FK must reject cross-project work_relations',
    );
    console.log('✓ C1: DB composite foreign keys block direct cross-project writes, and identical request_id/intent keys isolate cleanly across P/Q/S');

    // ---- T04: Multi-client same user (Alice S1 + Alice S2) + Bob S with same model_name ----
    const rtS1 = await callOk<{ session: { id: string }; runtime: { instance_id: string; epoch: number; version: number } }>(aliceS1, 'switchboard_manage_session', {
      request_id: randomUUID(), operation: 'open', project_id: projS.id, instance_id: randomUUID(), agent_type: 'codex-1', model_name: 'GPT-5',
    });
    const rtS2 = await callOk<{ session: { id: string }; runtime: { instance_id: string; epoch: number; version: number } }>(aliceS2, 'switchboard_manage_session', {
      request_id: randomUUID(), operation: 'open', project_id: projS.id, instance_id: randomUUID(), agent_type: 'codex-2', model_name: 'GPT-5',
    });
    const rtBobS = await callOk<{ session: { id: string }; runtime: { instance_id: string; epoch: number; version: number } }>(bobS, 'switchboard_manage_session', {
      request_id: randomUUID(), operation: 'open', project_id: projS.id, instance_id: randomUUID(), agent_type: 'claude-code', model_name: 'GPT-5',
    });

    // Alice's Client 2 CANNOT heartbeat or ack on behalf of Alice's Client 1!
    assert.equal(await callErr(aliceS2, 'switchboard_manage_session', {
      request_id: randomUUID(), operation: 'heartbeat', session_id: rtS1.session.id,
      runtime_id: rtS1.runtime.instance_id, runtime_epoch: rtS1.runtime.epoch, state: 'running',
    }), 'SESSION_NOT_FOUND');

    // Alice Client 1 registers work in S
    const workSA = await callOk<{ goal: { id: string; version: number }; change: { id: string; version: number }; session_id: string }>(aliceS1, 'switchboard_begin_work', {
      request_id: sharedReqId, project_id: projS.id, conversation_key: sharedConvKey, intent_key: sharedIntentKey,
      session_id: rtS1.session.id, runtime_id: rtS1.runtime.instance_id, runtime_epoch: rtS1.runtime.epoch,
      title: 'Fix login pool timeout', objective: 'CANARY_S_ALICE', acceptance: ['Pool recovered'],
      likely_scope: sharedScope, error_fingerprints: sharedFp, model_name: 'GPT-5',
    });

    // BOTH Alice Client 2 (same user!) AND Bob S receive notifications about Alice Client 1's work!
    const updatesS2 = await callOk<{ updates: { delivery_id: string; action: string }[] }>(aliceS2, 'switchboard_get_updates', {
      session_id: rtS2.session.id, runtime_id: rtS2.runtime.instance_id, runtime_epoch: rtS2.runtime.epoch,
    });
    assert.ok(updatesS2.updates.some(u => u.action === 'change.created'), 'Same-user second client must receive updates from first client');
    const updatesBob = await callOk<{ updates: { delivery_id: string; action: string }[] }>(bobS, 'switchboard_get_updates', {
      session_id: rtBobS.session.id, runtime_id: rtBobS.runtime.instance_id, runtime_epoch: rtBobS.runtime.epoch,
    });
    assert.ok(updatesBob.updates.some(u => u.action === 'change.created'), 'Bob must receive updates from Alice in S');
    // Alice Client 1 cannot ack Alice Client 2's delivery!
    assert.equal(await callErr(aliceS1, 'switchboard_ack_updates', {
      request_id: randomUUID(), session_id: rtS2.session.id, runtime_id: rtS2.runtime.instance_id, runtime_epoch: rtS2.runtime.epoch,
      updates: [{ delivery_id: updatesS2.updates[0]!.delivery_id, outcome: 'handled' }],
    }), 'SESSION_NOT_FOUND');

    // Bob registers similar work in S with the SAME conversation_key + intent_key (distinct user -> succeeds!)
    const workSB = await callOk<{ goal: { id: string; version: number }; change: { id: string; version: number }; session_id: string; related_work: { change_id: string; high_confidence_duplicate: boolean }[] }>(bobS, 'switchboard_begin_work', {
      request_id: sharedReqId, project_id: projS.id, conversation_key: sharedConvKey, intent_key: sharedIntentKey,
      session_id: rtBobS.session.id, runtime_id: rtBobS.runtime.instance_id, runtime_epoch: rtBobS.runtime.epoch,
      title: 'Fix login pool timeout retry', objective: 'CANARY_S_BOB', acceptance: ['Retry handles pool timeout'],
      likely_scope: sharedScope, error_fingerprints: sharedFp, model_name: 'GPT-5',
    });
    assert.ok(workSB.related_work.some(r => r.change_id === workSA.change.id && r.high_confidence_duplicate), 'Bob must discover Alice work in S');
    assert.ok(!workSB.related_work.some(r => r.change_id === workP.change.id || r.change_id === workQ.change.id), 'S must not leak P or Q work');

    // Bob CANNOT modify Alice's conversation goal via switchboard_update_intent!
    assert.equal(await callErr(bobS, 'switchboard_update_intent', {
      request_id: randomUUID(), goal_id: workSA.goal.id, expected_version: workSA.goal.version, title: 'Hijacked',
      runtime_id: rtBobS.runtime.instance_id, runtime_epoch: rtBobS.runtime.epoch,
    }), 'FORBIDDEN');

    // Alice claims her work in S; Alice Client 2 cannot renew Client 1's lease!
    const claimSA = await callOk<{ change: { version: number }; claim: { id: string; epoch: number } }>(aliceS1, 'switchboard_manage_claim', {
      request_id: randomUUID(), operation: 'claim', change_id: workSA.change.id, expected_version: workSA.change.version,
      session_id: rtS1.session.id, runtime_id: rtS1.runtime.instance_id, runtime_epoch: rtS1.runtime.epoch, model_name: 'GPT-5',
    });
    assert.equal(await callErr(aliceS2, 'switchboard_manage_claim', {
      request_id: randomUUID(), operation: 'renew', change_id: workSA.change.id,
      session_id: rtS1.session.id, lease_id: claimSA.claim.id, lease_epoch: claimSA.claim.epoch,
      runtime_id: rtS2.runtime.instance_id, runtime_epoch: rtS2.runtime.epoch,
    }), 'SESSION_NOT_FOUND');
    assert.equal(await callErr(aliceS2, 'switchboard_manage_claim', {
      request_id: randomUUID(), operation: 'renew', change_id: workSA.change.id,
      session_id: rtS2.session.id, lease_id: claimSA.claim.id, lease_epoch: claimSA.claim.epoch,
      runtime_id: rtS2.runtime.instance_id, runtime_epoch: rtS2.runtime.epoch,
    }), 'LEASE_REQUIRED');

    // Bob records explicit collaborates relation, then claims his work in S (with switched model_name)
    await callOk(bobS, 'switchboard_record_relation', {
      request_id: randomUUID(), change_id: workSB.change.id, session_id: rtBobS.session.id,
      other_change_id: workSA.change.id, relation: 'collaborates', rationale: 'Splitting pool vs retry',
      runtime_id: rtBobS.runtime.instance_id, runtime_epoch: rtBobS.runtime.epoch,
    });
    const claimSB = await callOk<{ change: { version: number; model_name: string }; claim: { id: string; epoch: number } }>(bobS, 'switchboard_manage_claim', {
      request_id: randomUUID(), operation: 'claim', change_id: workSB.change.id, expected_version: workSB.change.version,
      session_id: rtBobS.session.id, runtime_id: rtBobS.runtime.instance_id, runtime_epoch: rtBobS.runtime.epoch, model_name: 'Claude-Sonnet-4.5',
    });
    assert.equal(claimSB.change.model_name, 'Claude-Sonnet-4.5', 'Model switch must update active task snapshot');
    console.log('✓ T04: multi-client same-user notifications, session/lease fencing, cross-user intent guard, and model switch verified');

    // ---- T05: Negative feedback, adoption, decision negotiation, owner-only human resolution, and Q isolation ----
    const fbS = await callOk<{ finding: { id: string } }>(aliceS1, 'switchboard_record_feedback', {
      request_id: randomUUID(), change_id: workSA.change.id, session_id: rtS1.session.id,
      content: 'CANARY_S_FEEDBACK: Increasing pool max to 100 exhausted PG memory',
      reason: 'User rejected raising pool cap beyond 20', conditions: 'PG max_connections=50',
      basis: 'user_feedback', disposition: 'rejected',
      runtime_id: rtS1.runtime.instance_id, runtime_epoch: rtS1.runtime.epoch,
    });

    // Bob S sees Alice's feedback in context and records adoption
    const ctxBobS = await callOk<{ knowledge: { findings: { id: string; content: string }[] } }>(bobS, 'switchboard_get_context', {
      change_id: workSB.change.id, session_id: rtBobS.session.id,
    });
    assert.ok(ctxBobS.knowledge.findings.some(f => f.id === fbS.finding.id && f.content.includes('CANARY_S_FEEDBACK')));
    await callOk(bobS, 'switchboard_record_feedback_use', {
      request_id: randomUUID(), change_id: workSB.change.id, session_id: rtBobS.session.id,
      finding_id: fbS.finding.id, outcome: 'adopted', rationale: 'Will keep pool cap <= 20 and add backoff',
      runtime_id: rtBobS.runtime.instance_id, runtime_epoch: rtBobS.runtime.epoch,
    });

    // Bob's private project Q sees ZERO S knowledge!
    const ctxBobQ = await callOk<{ knowledge: { findings: { content: string }[] } }>(bobQ, 'switchboard_get_context', {
      change_id: workQ.change.id, session_id: workQ.session_id,
    });
    assert.equal(ctxBobQ.knowledge.findings.some(f => f.content.includes('CANARY_S')), false, 'Private Q must never read Shared S knowledge');

    // Decision negotiation in S -> agent_resolved; plus needs_input decision -> member cannot resolve, owner can!
    const decWg = await callOk<{ decision: { id: string; version: number; options: { id: string; label: string }[] } }>(aliceS1, 'switchboard_propose_decision', {
      request_id: randomUUID(), change_id: workSA.change.id, session_id: rtS1.session.id,
      question: 'Retry backoff strategy?', context: 'Both touch auth pool', category: 'product_behavior', urgency: 'blocking',
      options: [
        { label: 'Exponential', description: 'Jittered exponential backoff' },
        { label: 'Fixed', description: 'Constant 200ms retry' },
      ],
      affected_change_ids: [workSB.change.id],
      runtime_id: rtS1.runtime.instance_id, runtime_epoch: rtS1.runtime.epoch,
    });
    const expOptId = decWg.decision.options.find(o => o.label === 'Exponential')!.id;
    const rev1 = await callOk<{ decision: { version: number; status: string } }>(aliceS1, 'switchboard_review_decision', {
      request_id: randomUUID(), change_id: workSA.change.id, session_id: rtS1.session.id,
      decision_id: decWg.decision.id, expected_version: decWg.decision.version,
      lease_id: claimSA.claim.id, lease_epoch: claimSA.claim.epoch,
      stance: 'accept', option_id: expOptId, rationale: 'Avoids thundering herd',
      evidence: { goal_alignment: 'Matches goal', constraints_check: 'Safe under 20 conns', verification: 'Unit test backoff' },
      runtime_id: rtS1.runtime.instance_id, runtime_epoch: rtS1.runtime.epoch,
    });
    const rev2 = await callOk<{ decision: { version: number; status: string } }>(bobS, 'switchboard_review_decision', {
      request_id: randomUUID(), change_id: workSB.change.id, session_id: rtBobS.session.id,
      decision_id: decWg.decision.id, expected_version: rev1.decision.version,
      lease_id: claimSB.claim.id, lease_epoch: claimSB.claim.epoch,
      stance: 'accept', option_id: expOptId, rationale: 'Agreed',
      evidence: { goal_alignment: 'Matches retry goal', constraints_check: 'Safe', verification: 'Integration test' },
      runtime_id: rtBobS.runtime.instance_id, runtime_epoch: rtBobS.runtime.epoch,
    });
    assert.equal(rev2.decision.status, 'agent_resolved');

    // Exception needs_input decision: Bob (member) gets 403; Alice (owner) gets 200
    const decNeed = await callOk<{ decision: { id: string; version: number; options: { id: string }[] } }>(aliceS1, 'switchboard_propose_decision', {
      request_id: randomUUID(), change_id: workSA.change.id, session_id: rtS1.session.id,
      question: 'Drop legacy TLS 1.1 clients?', context: 'Goal boundary', category: 'auth_security',
      authority: 'goal_boundary', urgency: 'normal',
      options: [{ label: 'Keep', description: 'Keep' }, { label: 'Drop', description: 'Drop' }],
      runtime_id: rtS1.runtime.instance_id, runtime_epoch: rtS1.runtime.epoch,
    });
    assert.equal((await bobWeb.req('POST', `/api/v1/decisions/${decNeed.decision.id}/resolve`, {
      request_id: randomUUID(), expected_version: decNeed.decision.version, option_id: decNeed.decision.options[0]!.id, resolution: 'Member attempt',
    })).status, 403);
    assert.equal((await aliceWeb.req('POST', `/api/v1/decisions/${decNeed.decision.id}/resolve`, {
      request_id: randomUUID(), expected_version: decNeed.decision.version, option_id: decNeed.decision.options[0]!.id, resolution: 'Owner approved keeping compatibility',
    })).status, 200);
    console.log('✓ T05: negative knowledge adoption, Q/S knowledge isolation, agent consensus, and owner-only exception resolution verified');

    // ---- T03: Cross-project indirect ID probing across MCP & REST ----
    // Bob Q tries to reference S's change, finding, goal, decision across tools
    assert.equal(await callErr(bobQ, 'switchboard_propose_decision', {
      request_id: randomUUID(), change_id: workQ.change.id, session_id: workQ.session_id,
      question: 'Cross project?', context: 'Probe', category: 'unknown', urgency: 'low',
      options: [{ label: 'A', description: 'A' }, { label: 'B', description: 'B' }],
      affected_change_ids: [workSA.change.id],
    }), 'CHANGE_NOT_FOUND');
    assert.equal(await callErr(bobQ, 'switchboard_record_relation', {
      request_id: randomUUID(), change_id: workQ.change.id, session_id: workQ.session_id,
      other_change_id: workSA.change.id, relation: 'related_but_distinct', rationale: 'Cross probe',
    }), 'CHANGE_NOT_FOUND');
    assert.equal(await callErr(bobQ, 'switchboard_record_feedback_use', {
      request_id: randomUUID(), change_id: workQ.change.id, session_id: workQ.session_id,
      finding_id: fbS.finding.id, outcome: 'adopted', rationale: 'Cross probe',
    }), 'FINDING_NOT_FOUND');
    assert.equal(await callErr(bobQ, 'switchboard_search_findings', { project_id: projS.id }), 'PROJECT_NOT_FOUND');
    const searchQ = await callOk<{ findings: { content: string }[] }>(bobQ, 'switchboard_search_findings', { query: 'CANARY_S' });
    assert.equal(searchQ.findings.length, 0);

    // Web REST checks: scope=repo rejected, foreign change findings 404, generic switchboard_manage_project blocked
    assert.equal((await bobWeb.req('GET', '/api/v1/findings?scope=repo')).status, 400);
    assert.equal((await bobWeb.req('GET', `/api/v1/findings?scope=change&change_id=${workP.change.id}`)).status, 404);
    assert.equal((await charlieWeb.req('GET', `/api/v1/findings?scope=project&project_id=${projS.id}`)).status, 404);
    assert.equal((await aliceWeb.req('POST', '/api/v1/tools/switchboard_manage_project', {
      request_id: randomUUID(), operation: 'create', title: 'Bypass',
    })).status, 403);
    console.log('✓ T03: cross-project direct/indirect ID probes, search_findings, REST scope=repo, and generic tool bypass all blocked');

    // ---- T06: Member removal releases lease, invalidates ETag 304, blocks old token even after rejoin ----
    const bobEtagS = (await bobWeb.req('GET', `/api/v1/atlas?project_id=${projS.id}`)).headers.get('etag')!;
    assert.ok(bobEtagS);
    // Confirm 304 works while member
    assert.equal((await bobWeb.req('GET', `/api/v1/atlas?project_id=${projS.id}`, undefined, { 'If-None-Match': bobEtagS })).status, 304);

    // Alice removes Bob from S!
    const membersS = (await aliceWeb.req('GET', `/api/v1/projects/${projS.id}/members`)).json.data.members as { membership_id: string; username: string }[];
    const bobMembershipId = membersS.find(m => m.username === 'bob')!.membership_id;
    assert.equal((await aliceWeb.req('DELETE', `/api/v1/projects/${projS.id}/members/${bobMembershipId}`)).status, 200);

    // Bob's old ETag must NOT return 304 -> returns 404!
    assert.equal((await bobWeb.req('GET', `/api/v1/atlas?project_id=${projS.id}`, undefined, { 'If-None-Match': bobEtagS })).status, 404);

    // Bob's old MCP token immediately fails with 401!
    const bobRevokedHttp = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokBobS}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    assert.equal(bobRevokedHttp.status, 401, 'Removed member token must immediately fail with 401');

    // Bob's lease on workSB was released on removal, so Alice's Client 2 can immediately claim & take it over!
    const atlasAfterRemoval = (await aliceWeb.req('GET', `/api/v1/atlas?project_id=${projS.id}`)).json.data;
    const workSBView = atlasAfterRemoval.changes.find((c: { id: string }) => c.id === workSB.change.id);
    assert.equal(workSBView.claim, null, 'Removed member active lease must be released');
    // Alice Client 2 takes over workSB!
    const takeover = await callOk<{ claim: { epoch: number } }>(aliceS2, 'switchboard_manage_claim', {
      request_id: randomUUID(), operation: 'claim', change_id: workSB.change.id, expected_version: workSBView.version,
      session_id: rtS2.session.id, runtime_id: rtS2.runtime.instance_id, runtime_epoch: rtS2.runtime.epoch,
    });
    assert.equal(takeover.claim.epoch, 2, 'Takeover claim must increment epoch');

    // Re-invite Bob -> Bob rejoins with a NEW membership_id -> OLD token MUST STAY REVOKED!
    const inv2 = (await aliceWeb.req('POST', `/api/v1/projects/${projS.id}/invitations`, { username: 'bob' })).json.data.invitation;
    const rejoin = await bobWeb.req('POST', `/api/v1/me/invitations/${inv2.id}/accept`, {});
    assert.equal(rejoin.status, 200);
    assert.notEqual(rejoin.json.data.membership.id, bobMembershipId, 'Rejoining must create a fresh membership_id');
    const oldTokAfterRejoin = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokBobS}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    });
    assert.equal(oldTokAfterRejoin.status, 401, 'Rejoining must NEVER resurrect an old credential');
    console.log('✓ T06: member removal releases leases/runtimes, blocks 304 ETag reuse, enables legal takeover, and rejoin never resurrects old tokens');

    // ---- C4: Maintenance & Metrics project isolation ----
    nowMs += 700_000;
    await service.maintain();
    const metricsS = await collaborationMetrics(connection.db, undefined, projS.id);
    assert.equal(metricsS.totals.requirements, 2, 'Metrics for S must include only S goals');
    assert.equal(metricsS.totals.feedback_adopted, 1);
    const metricsQ = await collaborationMetrics(connection.db, undefined, projQ.id);
    assert.equal(metricsQ.totals.requirements, 1, 'Metrics for Q must include only Q goals');
    assert.equal(metricsQ.totals.feedback_adopted, 0);
    console.log('✓ C4: per-project maintenance and project-scoped collaboration metrics verified');
  } finally {
    for (const c of mcpClients) await c.close().catch(() => {});
    await new Promise<void>(r => server.close(() => r()));
  }
} finally {
  await connection.client.end();
  await admin.unsafe(`DROP SCHEMA "${testSchema}" CASCADE`);
  await admin.end();
}
