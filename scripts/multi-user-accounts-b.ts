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
import { CollaborationService } from '../src/domain/service.js';

if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required');
const testSchema = `switchboard_acct_b_${randomUUID().replaceAll('-', '')}`;
const admin = postgres(process.env.DATABASE_URL, { max: 1, onnotice: () => {} });
await admin.unsafe(`CREATE SCHEMA "${testSchema}"`);
const connection = connectDatabase(process.env.DATABASE_URL, testSchema);

class CookieClient {
  public cookie = '';
  public csrf = '';
  constructor(private baseUrl: string) {}

  async req(method: string, path: string, body?: unknown, extraHeaders: Record<string, string> = {}) {
    const headers: Record<string, string> = {
      Origin: this.baseUrl,
      ...extraHeaders,
    };
    if (this.cookie) headers.Cookie = this.cookie;
    if (this.csrf && !['GET', 'HEAD', 'OPTIONS'].includes(method)) {
      headers['X-CSRF-Token'] = this.csrf;
    }
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const setCookieHeader = res.headers.get('set-cookie');
    if (setCookieHeader) {
      const pair = setCookieHeader.split(';')[0]!;
      if (pair.endsWith('=')) this.cookie = '';
      else this.cookie = pair;
    }
    const text = await res.text();
    const json = text ? JSON.parse(text) : null;
    if (json?.data?.csrf_token) this.csrf = json.data.csrf_token;
    return { status: res.status, headers: res.headers, json };
  }
}

let nowMs = Date.now();
const clock = () => new Date(nowMs);
const instanceId = randomUUID();

const startServer = (urlOrigin?: string) => {
  const service = new CollaborationService(connection.db, clock);
  const accounts = new AccountService(connection.db, clock);
  const projectAccess = new ProjectAccessService(connection.db, instanceId, clock);
  const app = createApp({
    authMode: 'accounts',
    service,
    accounts,
    projectAccess,
    instanceId,
    publicOrigin: urlOrigin,
    allowedHosts: ['127.0.0.1', 'localhost'],
    secureCookies: false,
    clock,
    disableRateLimit: true,
  });
  const server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' });
  return { server, accounts, projectAccess, service };
};

try {
  await migrate(process.env.DATABASE_URL, testSchema);
  let instance = startServer();
  if (!instance.server.listening) await new Promise<void>(r => instance.server.once('listening', r));
  let port = (instance.server.address() as { port: number }).port;
  let baseUrl = `http://127.0.0.1:${port}`;

  await instance.accounts.verifyInstanceMode('accounts', instanceId);
  await assert.rejects(() => instance.accounts.verifyInstanceMode('local'), /auth_mode mismatch/);
  await assert.rejects(() => instance.accounts.verifyInstanceMode('accounts', randomUUID()), /instance_id mismatch/);

  // ---- T01: Tickets (single-use, concurrent race, expiry, revoke), register, login, logout, password change, reset, disable, restart ----
  const ticketA = await instance.accounts.createInviteTicket({ reservedUsername: 'alice', expiresInHours: 24 });
  const ticketB = await instance.accounts.createInviteTicket({ expiresInHours: 24 });
  const ticketC = await instance.accounts.createInviteTicket({ expiresInHours: 24 });
  const ticketRevoked = await instance.accounts.createInviteTicket({ expiresInHours: 24 });
  await instance.accounts.revokeTicket(ticketRevoked.id);

  // Revoked ticket fails
  const revokedAttempt = await new CookieClient(baseUrl).req('POST', '/auth/register', {
    ticket: ticketRevoked.ticket, username: 'revokeduser', display_name: 'Revoked', password: 'Password-Long-123!',
  });
  assert.equal(revokedAttempt.status, 401);

  // Reserved username mismatch fails
  const wrongUser = await new CookieClient(baseUrl).req('POST', '/auth/register', {
    ticket: ticketA.ticket, username: 'impostor', display_name: 'Impostor', password: 'Password-Long-123!',
  });
  assert.equal(wrongUser.status, 403);

  // Concurrent double registration with same ticket: exactly ONE succeeds!
  const aliceClient = new CookieClient(baseUrl);
  const raceClient = new CookieClient(baseUrl);
  const [r1, r2] = await Promise.all([
    aliceClient.req('POST', '/auth/register', { ticket: ticketA.ticket, username: 'alice', display_name: 'Alice Chen', password: 'Alice-Password-2026!' }),
    raceClient.req('POST', '/auth/register', { ticket: ticketA.ticket, username: 'alice', display_name: 'Alice Race', password: 'Alice-Password-2026!' }),
  ]);
  assert.deepEqual([r1.status, r2.status].sort((a, b) => a - b), [201, 401], 'Exactly one concurrent ticket use must succeed');
  const activeAlice = r1.status === 201 ? aliceClient : raceClient;

  // Register Bob and Charlie
  const bobClient = new CookieClient(baseUrl);
  assert.equal((await bobClient.req('POST', '/auth/register', { ticket: ticketB.ticket, username: 'bob', display_name: 'Bob Lin', password: 'Bob-Password-2026!' })).status, 201);
  const charlieClient = new CookieClient(baseUrl);
  assert.equal((await charlieClient.req('POST', '/auth/register', { ticket: ticketC.ticket, username: 'charlie', display_name: 'Charlie Wu', password: 'Charlie-Password-2026!' })).status, 201);

  // CSRF check: state-changing request without CSRF fails with 403
  const savedCsrf = activeAlice.csrf;
  activeAlice.csrf = '';
  const noCsrf = await activeAlice.req('PATCH', '/api/v1/me', { display_name: 'Hacked' });
  assert.equal(noCsrf.status, 403);
  activeAlice.csrf = savedCsrf;

  // Session survives server restart!
  await new Promise<void>(r => instance.server.close(() => r()));
  instance = startServer();
  if (!instance.server.listening) await new Promise<void>(r => instance.server.once('listening', r));
  port = (instance.server.address() as { port: number }).port;
  baseUrl = `http://127.0.0.1:${port}`;
  const aliceAfterRestart = new CookieClient(baseUrl);
  aliceAfterRestart.cookie = activeAlice.cookie;
  const meAfterRestart = await aliceAfterRestart.req('GET', '/api/v1/me');
  assert.equal(meAfterRestart.status, 200);
  assert.equal(meAfterRestart.json.data.user.username, 'alice');
  aliceAfterRestart.csrf = meAfterRestart.json.data.csrf_token;

  // Password change revokes other sessions
  const aliceSecondDevice = new CookieClient(baseUrl);
  assert.equal((await aliceSecondDevice.req('POST', '/auth/login', { username: 'alice', password: 'Alice-Password-2026!' })).status, 200);
  assert.equal((await aliceAfterRestart.req('POST', '/api/v1/me/password', {
    current_password: 'Alice-Password-2026!', new_password: 'Alice-Password-New-2026!',
  })).status, 200);
  assert.equal((await aliceSecondDevice.req('GET', '/api/v1/me')).status, 401, 'Other session must be revoked on password change');
  assert.equal((await aliceAfterRestart.req('GET', '/api/v1/me')).status, 200, 'Current session remains valid after password change');

  // Password recovery ticket revokes ALL sessions
  const resetTicket = await instance.accounts.createResetTicket({ username: 'charlie', expiresInMinutes: 15 });
  const charlieAfterRestart = new CookieClient(baseUrl);
  charlieAfterRestart.cookie = charlieClient.cookie;
  assert.equal((await charlieAfterRestart.req('GET', '/api/v1/me')).status, 200);
  assert.equal((await new CookieClient(baseUrl).req('POST', '/auth/reset', {
    ticket: resetTicket.ticket, new_password: 'Charlie-Recovered-2026!',
  })).status, 200);
  assert.equal((await charlieAfterRestart.req('GET', '/api/v1/me')).status, 401, 'Reset must revoke all existing web sessions');
  // Re-login Charlie with new password, then test disableUser + expired ticket
  assert.equal((await charlieAfterRestart.req('POST', '/auth/login', { username: 'charlie', password: 'Charlie-Recovered-2026!' })).status, 200);
  const expiringTicket = await instance.accounts.createInviteTicket({ expiresInHours: 1 });
  nowMs += 2 * 3600 * 1000;
  const expiredAttempt = await new CookieClient(baseUrl).req('POST', '/auth/register', {
    ticket: expiringTicket.ticket, username: 'lateuser', display_name: 'Late', password: 'Password-Long-123!',
  });
  assert.equal(expiredAttempt.status, 401, 'Expired registration ticket must fail');
  // Slide active sessions so they remain alive for subsequent T02/B4 tests
  assert.equal((await aliceAfterRestart.req('GET', '/api/v1/me')).status, 200);
  console.log('✓ T01: tickets, expiry, concurrent single-use, CSRF, restart persistence, password change, and recovery verified');

  // ---- T02: Projects P, S (Alice), Q (Bob), all bound to org/shared-repo; invite, accept race, decline, transfer, leave, archive ----
  const bobAfterRestart = new CookieClient(baseUrl);
  bobAfterRestart.cookie = bobClient.cookie;
  bobAfterRestart.csrf = (await bobAfterRestart.req('GET', '/api/v1/me')).json.data.csrf_token;

  const pCreate = await aliceAfterRestart.req('POST', '/api/v1/projects', { title: 'Private P', description: 'CANARY_P', repo: 'https://github.com/org/shared-repo.git' });
  assert.equal(pCreate.status, 201);
  const projectP = pCreate.json.data.project;

  const sCreate = await aliceAfterRestart.req('POST', '/api/v1/projects', { title: 'Shared S', description: 'CANARY_S' });
  assert.equal(sCreate.status, 201);
  const projectS = sCreate.json.data.project;
  // Cannot issue credential before binding repo
  assert.equal((await aliceAfterRestart.req('POST', `/api/v1/projects/${projectS.id}/credentials`, { label: 'laptop' })).status, 409);
  // Bind repo on S
  const sBind = await aliceAfterRestart.req('POST', `/api/v1/projects/${projectS.id}/repository`, { repo: 'git@github.com:Org/Shared-Repo.git', expected_version: projectS.version });
  assert.equal(sBind.status, 200);
  assert.equal(sBind.json.data.project.repo_normalized, 'github.com/org/shared-repo');

  const qCreate = await bobAfterRestart.req('POST', '/api/v1/projects', { title: 'Private Q', description: 'CANARY_Q', repo: 'github.com/org/shared-repo' });
  assert.equal(qCreate.status, 201);
  const projectQ = qCreate.json.data.project;

  // Same-repo visibility check BEFORE invite: Alice sees P & S, Bob sees Q, Charlie sees none
  assert.deepEqual((await aliceAfterRestart.req('GET', '/api/v1/projects')).json.data.projects.map((p: { id: string }) => p.id).sort(), [projectP.id, projectS.id].sort());
  assert.deepEqual((await bobAfterRestart.req('GET', '/api/v1/projects')).json.data.projects.map((p: { id: string }) => p.id), [projectQ.id]);
  assert.deepEqual((await charlieAfterRestart.req('GET', '/api/v1/projects')).json.data.projects, []);
  // Cross-project direct access returns uniform 404
  assert.equal((await bobAfterRestart.req('GET', `/api/v1/projects/${projectP.id}`)).status, 404);
  assert.equal((await bobAfterRestart.req('GET', `/api/v1/atlas?project_id=${projectP.id}`)).status, 404);

  // Alice invites Bob to S; duplicate invite rejected; concurrent accept creates exactly ONE membership
  const invRes = await aliceAfterRestart.req('POST', `/api/v1/projects/${projectS.id}/invitations`, { username: 'bob' });
  assert.equal(invRes.status, 201);
  const invId = invRes.json.data.invitation.id;
  assert.equal((await aliceAfterRestart.req('POST', `/api/v1/projects/${projectS.id}/invitations`, { username: 'bob' })).status, 409);
  // Charlie cannot accept Bob's invitation
  assert.equal((await charlieAfterRestart.req('POST', `/api/v1/me/invitations/${invId}/accept`, {})).status, 404);
  // Concurrent accept by Bob
  const [acc1, acc2] = await Promise.all([
    bobAfterRestart.req('POST', `/api/v1/me/invitations/${invId}/accept`, {}),
    bobAfterRestart.req('POST', `/api/v1/me/invitations/${invId}/accept`, {}),
  ]);
  assert.deepEqual([acc1.status, acc2.status].sort((a, b) => a - b), [200, 409]);

  // Sole owner cannot leave without transfer
  assert.equal((await aliceAfterRestart.req('POST', `/api/v1/projects/${projectS.id}/leave`, {})).status, 409);

  // Ownership transfer to Bob and back to Alice
  const bobUserId = (await bobAfterRestart.req('GET', '/api/v1/me')).json.data.user.id;
  const aliceUserId = (await aliceAfterRestart.req('GET', '/api/v1/me')).json.data.user.id;
  assert.equal((await aliceAfterRestart.req('POST', `/api/v1/projects/${projectS.id}/transfer`, { target_user_id: bobUserId, password: 'Alice-Password-New-2026!' })).status, 200);
  const [tr1, tr2] = await Promise.all([
    bobAfterRestart.req('POST', `/api/v1/projects/${projectS.id}/transfer/accept`, {}),
    bobAfterRestart.req('POST', `/api/v1/projects/${projectS.id}/transfer/accept`, {}),
  ]);
  assert.deepEqual([tr1.status, tr2.status].sort((a, b) => a - b), [200, 409]);
  // Transfer back to Alice
  assert.equal((await bobAfterRestart.req('POST', `/api/v1/projects/${projectS.id}/transfer`, { target_user_id: aliceUserId, password: 'Bob-Password-2026!' })).status, 200);
  assert.equal((await aliceAfterRestart.req('POST', `/api/v1/projects/${projectS.id}/transfer/accept`, {})).status, 200);
  console.log('✓ T02: private same-repo isolation, invitations, concurrent accept, sole-owner guard, and ownership transfer verified');

  // ---- B4: First end-to-end dual-account MCP + Board flow ----
  const bobCredRes = await bobAfterRestart.req('POST', `/api/v1/projects/${projectS.id}/credentials`, { label: 'bob-codex' });
  assert.equal(bobCredRes.status, 201);
  const bobToken: string = bobCredRes.json.data.token;
  assert.ok(bobToken.startsWith('pfk_'));

  // Web API must reject Agent Bearer token
  const bearerOnWeb = await fetch(`${baseUrl}/api/v1/atlas?project_id=${projectS.id}`, {
    headers: { Authorization: `Bearer ${bobToken}` },
  });
  assert.equal(bearerOnWeb.status, 401);

  // /mcp must reject web cookie without Bearer
  const cookieOnMcp = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: { Cookie: aliceAfterRestart.cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  });
  assert.equal(cookieOnMcp.status, 401);

  // Bob connects via real MCP SDK with his S credential
  const bobMcp = new Client({ name: 'bob-test-agent', version: '0.1.0' });
  await bobMcp.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${bobToken}` } },
  }));
  const listedTools = (await bobMcp.listTools()).tools.map(t => t.name);
  assert.ok(listedTools.includes('switchboard_begin_work'));
  assert.ok(!listedTools.includes('switchboard_manage_project'), 'Agent must not see switchboard_manage_project in accounts mode');
  assert.ok(!listedTools.includes('switchboard_manage_goal'), 'Non-planning agent must not see switchboard_manage_goal');

  // Discovery returns ONLY S (not P or Q!)
  const disc = await bobMcp.callTool({ name: 'switchboard_get_project', arguments: {} });
  assert.ok(!disc.isError);
  const discData = (disc.structuredContent as { data: { projects: { id: string }[] } }).data;
  assert.deepEqual(discData.projects.map(p => p.id), [projectS.id]);

  // Forged project_id (P or Q) is rejected!
  const forgedGet = await bobMcp.callTool({ name: 'switchboard_get_project', arguments: { project_id: projectP.id } });
  assert.equal(forgedGet.isError, true);
  const forgedBegin = await bobMcp.callTool({
    name: 'switchboard_begin_work',
    arguments: {
      request_id: randomUUID(), project_id: projectP.id, conversation_key: randomUUID(), intent_key: randomUUID(),
      title: 'Intrusion', objective: 'Try to write into P', acceptance: ['Denied'],
    },
  });
  assert.equal(forgedBegin.isError, true);

  // Bob registers work in S with model_name
  const beginRes = await bobMcp.callTool({
    name: 'switchboard_begin_work',
    arguments: {
      request_id: randomUUID(), project_id: projectS.id, conversation_key: randomUUID(), intent_key: randomUUID(),
      title: 'Fix login timeout in S', objective: 'Reduce login latency', acceptance: ['Tests pass'],
      likely_scope: ['src/auth/login.ts'], model_name: 'GPT-5',
    },
  });
  assert.ok(!beginRes.isError);

  // Alice views S board via web session cookie and sees Bob's work + model_name!
  const aliceAtlasS = await aliceAfterRestart.req('GET', `/api/v1/atlas?project_id=${projectS.id}`);
  assert.equal(aliceAtlasS.status, 200);
  assert.equal(aliceAtlasS.json.data.changes.length, 1);
  assert.equal(aliceAtlasS.json.data.changes[0].title, 'Fix login timeout in S');
  assert.equal(aliceAtlasS.json.data.changes[0].model_name, 'GPT-5');
  assert.equal(aliceAtlasS.json.data.projects.length, 1);

  // Alice's P board does NOT see S's work!
  const aliceAtlasP = await aliceAfterRestart.req('GET', `/api/v1/atlas?project_id=${projectP.id}`);
  assert.equal(aliceAtlasP.status, 200);
  assert.equal(aliceAtlasP.json.data.changes.length, 0);

  // Revoking Bob's credential immediately invalidates /mcp
  assert.equal((await aliceAfterRestart.req('DELETE', `/api/v1/projects/${projectS.id}/credentials/${bobCredRes.json.data.credential.id}`)).status, 200);
  const afterRevoke = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${bobToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
  });
  assert.equal(afterRevoke.status, 401, 'Revoked credential must fail immediately');
  await bobMcp.close();

  console.log('✓ B4: end-to-end dual-account MCP + Board flow, tool filtering, forged project rejection, and instant credential revocation verified');
  await new Promise<void>(r => instance.server.close(() => r()));
} finally {
  await connection.client.end();
  await admin.unsafe(`DROP SCHEMA "${testSchema}" CASCADE`);
  await admin.end();
}
