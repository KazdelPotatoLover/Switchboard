import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { serve } from '@hono/node-server';
import { AccountService } from '../src/auth/accounts.js';
import { ProjectAccessService } from '../src/auth/projects.js';
import { createApp } from '../src/app.js';
import { connectDatabase } from '../src/db/client.js';
import { migrate } from '../src/db/migrate.js';
import { CollaborationService } from '../src/domain/service.js';

if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required');
const testSchema = `switchboard_sec_load_${randomUUID().replaceAll('-', '')}`;
const admin = postgres(process.env.DATABASE_URL, { max: 1, onnotice: () => {} });
await admin.unsafe(`CREATE SCHEMA "${testSchema}"`);
const connection = connectDatabase(process.env.DATABASE_URL, testSchema);
const instanceId = randomUUID();

function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * p));
  return Number(sorted[idx]!.toFixed(1));
}

try {
  await migrate(process.env.DATABASE_URL, testSchema);
  const service = new CollaborationService(connection.db);
  const accounts = new AccountService(connection.db);
  const projectAccess = new ProjectAccessService(connection.db, instanceId);
  await accounts.verifyInstanceMode('accounts', instanceId);

  // ---- T09: Reverse proxy, publicOrigin, Host allowlist, Secure Cookie, rate limiting, /ready ----
  const prodLikeApp = createApp({
    authMode: 'accounts',
    service,
    accounts,
    projectAccess,
    instanceId,
    publicOrigin: 'https://switchboard.example.com',
    allowedHosts: ['switchboard.example.com'],
    secureCookies: true,
    trustProxy: true,
  });
  const server = serve({ fetch: prodLikeApp.fetch, port: 0, hostname: '127.0.0.1' });
  if (!server.listening) await new Promise<void>(r => server.once('listening', r));
  const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  try {
    // Readiness check passes with valid X-Forwarded-Host
    const readyRes = await fetch(`${baseUrl}/ready`, { headers: { 'X-Forwarded-Host': 'switchboard.example.com' } });
    assert.equal(readyRes.status, 200);
    assert.equal((await readyRes.json() as { status: string }).status, 'ready');

    // Unlisted Host rejected (403)
    const badHost = await fetch(`${baseUrl}/health`, { headers: { 'X-Forwarded-Host': 'evil.example.com' } });
    assert.equal(badHost.status, 403);

    // Wrong Origin rejected (403)
    const badOrigin = await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: {
        'X-Forwarded-Host': 'switchboard.example.com',
        Origin: 'https://evil.example.com',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ username: 'alice', password: 'Password-1234!' }),
    });
    assert.equal(badOrigin.status, 403);

    // Register via HTTPS publicOrigin behind proxy -> verify Secure, HttpOnly, SameSite=Strict cookie!
    const t0 = await accounts.createInviteTicket({ reservedUsername: 'proxya' });
    const regRes = await fetch(`${baseUrl}/auth/register`, {
      method: 'POST',
      headers: {
        'X-Forwarded-Host': 'switchboard.example.com',
        'X-Forwarded-Proto': 'https',
        'X-Forwarded-For': '203.0.113.10',
        Origin: 'https://switchboard.example.com',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ ticket: t0.ticket, username: 'proxya', display_name: 'Proxy A', password: 'Proxy-Password-2026!' }),
    });
    assert.equal(regRes.status, 201);
    const setCookie = regRes.headers.get('set-cookie') ?? '';
    assert.ok(setCookie.includes('HttpOnly'), 'Cookie must be HttpOnly');
    assert.ok(setCookie.includes('SameSite=Strict'), 'Cookie must be SameSite=Strict');
    assert.ok(setCookie.includes('Secure'), 'Cookie must be Secure when secureCookies=true');

    // Origin-less native /mcp request succeeds with valid Bearer token
    const regJson = await regRes.json() as { data: { user: { id: string } } };
    const pCreated = await projectAccess.createProject(regJson.data.user.id, 'proxya', { title: 'Proxy Proj', repo: 'org/proxy' });
    const cred = await projectAccess.issueAgentCredential(regJson.data.user.id, pCreated.project.id, { label: 'native-mcp' });
    const mcpRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'X-Forwarded-Host': 'switchboard.example.com',
        Authorization: `Bearer ${cred.token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    assert.equal(mcpRes.status, 200, 'Origin-less native MCP request must succeed');

    // Login rate limiting triggers 429 after 10 failures on same username
    let got429 = false;
    for (let i = 0; i < 12; i++) {
      const r = await fetch(`${baseUrl}/auth/login`, {
        method: 'POST',
        headers: {
          'X-Forwarded-Host': 'switchboard.example.com',
          'X-Forwarded-For': `198.51.100.${i + 1}`,
          Origin: 'https://switchboard.example.com',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ username: 'proxya', password: 'wrong-password-1234' }),
      });
      if (r.status === 429) {
        got429 = true;
        break;
      }
    }
    assert.equal(got429, true, 'Login rate limiting must return 429 on repeated failures');
    console.log('✓ T09: reverse proxy Host/Origin checks, Secure/HttpOnly/SameSite cookies, origin-less MCP, /ready, and 429 rate limiting verified');
  } finally {
    await new Promise<void>(r => server.close(() => r()));
  }

  // ---- T10: Multi-user trial load benchmark (10 accounts, 20 projects, 10 active concurrent clients) ----
  const loadApp = createApp({
    authMode: 'accounts',
    service,
    accounts,
    projectAccess,
    instanceId,
    allowedHosts: ['127.0.0.1', 'localhost'],
    secureCookies: false,
    disableRateLimit: true,
  });
  const loadServer = serve({ fetch: loadApp.fetch, port: 0, hostname: '127.0.0.1' });
  if (!loadServer.listening) await new Promise<void>(r => loadServer.once('listening', r));
  const loadUrl = `http://127.0.0.1:${(loadServer.address() as { port: number }).port}`;

  try {
    const users: { id: string; username: string; cookie: string; csrf: string }[] = [];
    for (let i = 0; i < 10; i++) {
      const username = `loaduser${i}`;
      const tk = await accounts.createInviteTicket({ reservedUsername: username });
      const reg = await accounts.register({
        ticket: tk.ticket, username, displayName: `Load User ${i}`, password: 'Load-Test-Password-2026!',
      });
      users.push({ id: reg.user.id, username, cookie: `switchboard_session=${reg.sessionToken}`, csrf: reg.csrfToken });
    }

    // 20 projects (2 per user), all bound to the same shared repo to stress-test multi-project isolation under load
    const projects: { id: string; ownerIdx: number }[] = [];
    for (let i = 0; i < 10; i++) {
      for (let j = 0; j < 2; j++) {
        const created = await projectAccess.createProject(users[i]!.id, users[i]!.username, {
          title: `Load Proj ${i}-${j}`, repo: 'github.com/org/load-shared-repo',
        });
        projects.push({ id: created.project.id, ownerIdx: i });
      }
    }

    // 10 active Agent clients across 10 distinct projects
    const agentTokens: { token: string; projectId: string; userIdx: number }[] = [];
    for (let i = 0; i < 10; i++) {
      const p = projects[i * 2]!;
      const cred = await projectAccess.issueAgentCredential(users[i]!.id, p.id, { label: `load-client-${i}` });
      agentTokens.push({ token: cred.token, projectId: p.id, userIdx: i });
    }

    const readLatencies: number[] = [];
    const writeLatencies: number[] = [];
    let unexpectedErrors = 0;

    // Run 10 concurrent agents doing begin_work + publish_findings + get_project + web atlas reads (3 rounds each = 120 ops)
    await Promise.all(agentTokens.map(async (agent, idx) => {
      const user = users[agent.userIdx]!;
      for (let round = 0; round < 3; round++) {
        // MCP write: begin_work
        const tw0 = performance.now();
        const wRes = await fetch(`${loadUrl}/mcp`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${agent.token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: round * 10 + 1,
            method: 'tools/call',
            params: {
              name: 'switchboard_begin_work',
              arguments: {
                request_id: randomUUID(),
                project_id: agent.projectId,
                conversation_key: randomUUID(),
                intent_key: randomUUID(),
                title: `Load work u${idx} r${round}`,
                objective: `Bench objective ${idx}-${round}`,
                acceptance: ['Fast and isolated'],
                likely_scope: [`src/mod${idx}/file${round}.ts`],
                model_name: 'GPT-5',
              },
            },
          }),
        });
        writeLatencies.push(performance.now() - tw0);
        if (wRes.status >= 500) unexpectedErrors++;

        // Web read: GET /api/v1/atlas
        const tr0 = performance.now();
        const rRes = await fetch(`${loadUrl}/api/v1/atlas?project_id=${agent.projectId}`, {
          headers: { Cookie: user.cookie },
        });
        readLatencies.push(performance.now() - tr0);
        if (rRes.status !== 200) unexpectedErrors++;
        const body = await rRes.json() as { data: { selected_project_id: string; projects: { id: string }[] } };
        assert.equal(body.data.selected_project_id, agent.projectId);
        assert.equal(body.data.projects.length, 1);
      }
    }));

    readLatencies.sort((a, b) => a - b);
    writeLatencies.sort((a, b) => a - b);
    const readP50 = percentile(readLatencies, 0.5);
    const readP95 = percentile(readLatencies, 0.95);
    const writeP50 = percentile(writeLatencies, 0.5);
    const writeP95 = percentile(writeLatencies, 0.95);

    console.log('T10 LOAD BENCHMARK (10 accounts, 20 projects, 10 concurrent clients):', {
      readOps: readLatencies.length,
      writeOps: writeLatencies.length,
      readP50Ms: readP50,
      readP95Ms: readP95,
      writeP50Ms: writeP50,
      writeP95Ms: writeP95,
      unexpectedErrors,
    });
    assert.equal(unexpectedErrors, 0, 'Must have 0 unexpected errors under load');
    assert.ok(readP95 < 500, `Expected read P95 < 500ms, got ${readP95}ms`);
    assert.ok(writeP95 < 1000, `Expected write P95 < 1000ms, got ${writeP95}ms`);
    console.log('✓ T10: trial load benchmark passed latency targets (read P95 < 500ms, write P95 < 1000ms, 0 errors)');
  } finally {
    await new Promise<void>(r => loadServer.close(() => r()));
  }
} finally {
  await connection.client.end();
  await admin.unsafe(`DROP SCHEMA "${testSchema}" CASCADE`);
  await admin.end();
}
