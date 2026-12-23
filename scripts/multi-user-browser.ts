import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chromium } from 'playwright';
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
const testSchema = `switchboard_ui_t07_${randomUUID().replaceAll('-', '')}`;
const admin = postgres(process.env.DATABASE_URL, { max: 1, onnotice: () => {} });
await admin.unsafe(`CREATE SCHEMA "${testSchema}"`);
const connection = connectDatabase(process.env.DATABASE_URL, testSchema);
const instanceId = randomUUID();

const service = new CollaborationService(connection.db);
const accounts = new AccountService(connection.db);
const projectAccess = new ProjectAccessService(connection.db, instanceId);

let server: ReturnType<typeof serve> | undefined;
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;

try {
  await migrate(process.env.DATABASE_URL, testSchema);
  await accounts.verifyInstanceMode('accounts', instanceId);

  const app = createApp({
    authMode: 'accounts',
    service,
    accounts,
    projectAccess,
    instanceId,
    allowedHosts: ['127.0.0.1', 'localhost'],
    secureCookies: false,
    disableRateLimit: true,
  });
  server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' });
  if (!server.listening) await new Promise<void>(r => server!.once('listening', r));
  const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  const [ticketA, ticketB] = await Promise.all([
    accounts.createInviteTicket({ reservedUsername: 'alice' }),
    accounts.createInviteTicket({ reservedUsername: 'bob' }),
  ]);

  browser = await chromium.launch({
    headless: true,
    ...(process.env.SWITCHBOARD_CHROMIUM_PATH ? { executablePath: process.env.SWITCHBOARD_CHROMIUM_PATH } : {}),
  });
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  const pageErrors: string[] = [];
  page.on('pageerror', err => pageErrors.push(err.message));

  // 1. Alice registers via UI
  await page.goto(baseUrl, { waitUntil: 'networkidle' });
  await page.click('[data-auth-tab="register"]');
  await page.fill('#reg-ticket', ticketA.ticket);
  await page.fill('#reg-username', 'alice');
  await page.fill('#reg-display-name', 'Alice Chen');
  await page.fill('#reg-password', 'Alice-Browser-Pass-2026!');
  await page.click('#account-register-form button.primary');
  await page.waitForSelector('#workspace:not([hidden])');
  await page.waitForSelector('#empty-canvas:not([hidden])');
  assert.ok((await page.textContent('#empty-canvas'))?.includes('欢迎使用 Switchboard'));

  // 2. Alice creates Private Project P and Shared Project S with same repo
  await page.click('#new-project');
  await page.fill('#manage-title', 'Private Project P');
  await page.fill('#manage-description', 'CANARY_P_DESC');
  await page.fill('#manage-repo', 'https://github.com/org/shared-repo.git');
  await page.click('#manage-form button.primary');
  await page.waitForFunction(() => document.querySelector('#project-select')?.textContent?.includes('Private Project P'));
  const projectPId = await page.locator('#project-select').inputValue();

  await page.click('#new-project');
  await page.fill('#manage-title', 'Shared Project S');
  await page.fill('#manage-description', 'CANARY_S_DESC');
  await page.fill('#manage-repo', 'git@github.com:org/shared-repo.git');
  await page.click('#manage-form button.primary');
  await page.waitForFunction(() => document.querySelector('#project-select')?.textContent?.includes('Shared Project S'));
  const projectSId = await page.locator('#project-select').inputValue();

  // 3. Alice issues Agent credential in S via「接入」drawer and sees one-time plaintext token
  await page.click('#btn-onboarding');
  await page.waitForSelector('.inline-form input[placeholder*="客户端标签"]');
  await page.fill('.inline-form input[placeholder*="客户端标签"]', 'Alice-Laptop');
  await page.click('.inline-form button.primary');
  await page.waitForSelector('.token-reveal code');
  const issuedToken = (await page.textContent('.token-reveal code'))!.trim();
  assert.ok(issuedToken.startsWith('pfk_'));
  await page.click('.token-reveal button.ghost');
  await page.waitForFunction(() => !document.querySelector('.token-reveal'));

  // Agent registers work on S and P so canvas has visible nodes
  const mcpS = new Client({ name: 'alice-s-agent', version: '0.1.0' });
  await mcpS.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${issuedToken}` } },
  }));
  await mcpS.callTool({
    name: 'switchboard_begin_work',
    arguments: {
      request_id: randomUUID(), project_id: projectSId, conversation_key: randomUUID(), intent_key: randomUUID(),
      title: 'SHARED_S_CANVAS_WORK', objective: 'Visible in Shared S', acceptance: ['Tests pass'],
      likely_scope: ['src/auth/login.ts'], model_name: 'GPT-5',
    },
  });
  await mcpS.close();

  // Also register work on P via backend credential
  const aliceUser = (await accounts.listUsers()).find(u => u.username === 'alice')!;
  const pCred = await projectAccess.issueAgentCredential(aliceUser.id, projectPId, { label: 'alice-p' });
  const mcpP = new Client({ name: 'alice-p-agent', version: '0.1.0' });
  await mcpP.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${pCred.token}` } },
  }));
  await mcpP.callTool({
    name: 'switchboard_begin_work',
    arguments: {
      request_id: randomUUID(), project_id: projectPId, conversation_key: randomUUID(), intent_key: randomUUID(),
      title: 'PRIVATE_P_SECRET_WORK', objective: 'Only Alice in P', acceptance: ['Secret'],
      likely_scope: ['src/secret/p.ts'], model_name: 'GPT-5',
    },
  });
  await mcpP.close();

  // Owners may recycle a project but old credentials must not revive on restore.
  const consoleUrl = baseUrl + '/api/v1/admin';
  const ownerHeaders = { 'X-CSRF-Token': (await (await page.request.get(baseUrl + '/api/v1/me')).json()).data.csrf_token };
  const recycle = { kind:'project', ids:[projectPId] };
  const lifecycle = async (data: Record<string,unknown>) => {
    const res = await page.request.post(consoleUrl+'/lifecycle',{headers:ownerHeaders,data:{...recycle,...data}});
    const json = await res.json();
    assert.equal(res.status(),200,JSON.stringify(json.error));
    return json.data;
  };
  const plan = await lifecycle({op:'preview'});
  assert.equal(plan.effects[0].credentials,1);
  await lifecycle({op:'delete',signature:plan.signature});
  assert.equal((await page.request.get(baseUrl+'/api/v1/projects/'+projectPId)).status(),404);
  const trash = (await (await page.request.get(consoleUrl+'?view=trash')).json()).data;
  assert.equal(trash.total,1);
  await lifecycle({op:'restore', groups:[trash.items[0].info.group]});
  assert.equal((await page.request.get(baseUrl+'/api/v1/projects/'+projectPId)).status(),200);
  assert.ok(!await projectAccess.authenticateAgentToken(pCred.token));
  const managementPage = await context.newPage();
  managementPage.setDefaultTimeout(5000);
  await managementPage.goto(baseUrl+'/admin');
  await managementPage.getByRole('button',{name:'项目管理',exact:true}).click();
  const privateRow=managementPage.locator('.row').filter({hasText:'Private Project P'});
  await privateRow.getByText('新建需求').click();
  for (const [label,value] of [['名称','管理端创建需求'],['目标','验证所有者权限'],['验收条件（每行一项）','成功创建任务']] as const) {
    await managementPage.getByLabel(label,{exact:true}).fill(value);
  }
  await managementPage.getByRole('button',{name:'保存'}).click();
  await managementPage.locator('.row').filter({hasText:'管理端创建需求'}).getByText('新建任务').click();
  await managementPage.getByLabel('名称',{exact:true}).fill('管理端创建任务');
  await managementPage.getByRole('button',{name:'保存'}).click();
  await managementPage.locator('.row').filter({hasText:'管理端创建任务'}).waitFor();
  await managementPage.close();

  // Alice refreshes S and sees SHARED_S_CANVAS_WORK and GPT-5
  await page.click('#refresh');
  await page.waitForFunction(() => document.querySelector('#canvas-a11y')?.textContent?.includes('SHARED_S_CANVAS_WORK'));
  assert.ok(!(await page.textContent('#canvas-a11y'))?.includes('PRIVATE_P_SECRET_WORK'));

  // Verify browser storage holds NO tokens
  const storageDump = await page.evaluate(() => JSON.stringify({ ls: { ...localStorage }, ss: { ...sessionStorage } }));
  assert.ok(!storageDump.includes('pfk_') && !storageDump.includes(issuedToken), 'Browser storage must never contain tokens');

  // 4. Register Bob via backend, Alice invites Bob to S via UI, then Alice logs out!
  await accounts.register({ ticket: ticketB.ticket, username: 'bob', displayName: 'Bob Lin', password: 'Bob-Browser-Pass-2026!' });
  await page.click('#btn-members');
  await page.waitForSelector('.inline-form input[placeholder*="准确用户名"]');
  await page.fill('.inline-form input[placeholder*="准确用户名"]', 'bob');
  await page.click('.inline-form button.primary');
  await page.waitForFunction(() => document.querySelector('#drawer-body')?.textContent?.includes('@bob'));

  // Alice logs out -> DOM must be completely wiped of Alice's data!
  await page.click('#logout');
  await page.waitForSelector('#login-screen:not([hidden])');
  assert.equal((await page.textContent('#drawer-body'))?.trim(), '');
  assert.ok(!(await page.textContent('body'))?.includes('PRIVATE_P_SECRET_WORK'));

  // 5. Same browser logs in as Bob with deep link pointing to Alice's private project P!
  await page.goto(`${baseUrl}/#project=${projectPId}`, { waitUntil: 'networkidle' });
  await page.fill('#login-username', 'bob');
  await page.fill('#login-password', 'Bob-Browser-Pass-2026!');
  await page.click('#account-login-form button.primary');
  await page.waitForSelector('#workspace:not([hidden])');
  // Must NEVER see P's work or P's title, and must see pending invite badge for S!
  const bodyAfterBobLogin = await page.textContent('#workspace');
  assert.ok(!bodyAfterBobLogin?.includes('Private Project P'), 'Bob must not see Alice private project P');
  assert.ok(!bodyAfterBobLogin?.includes('PRIVATE_P_SECRET_WORK'), 'Bob must not see Alice private project work');
  await page.waitForFunction(() => document.querySelector('#invites-badge')?.textContent === '1');

  // Bob accepts invitation to S via「项目」drawer -> sees SHARED_S_CANVAS_WORK!
  await page.click('#btn-projects');
  await page.waitForSelector('#drawer-body button:has-text("接受加入")');
  await page.click('#drawer-body button:has-text("接受加入")');
  await page.waitForFunction(() => document.querySelector('#canvas-a11y')?.textContent?.includes('SHARED_S_CANVAS_WORK'));
  // As member (not owner), Edit Project button must be disabled!
  assert.equal(await page.locator('#edit-project').isDisabled(), true);
  const memberHeaders = { 'X-CSRF-Token': (await (await page.request.get(baseUrl + '/api/v1/me')).json()).data.csrf_token };
  assert.equal((await (await page.request.get(consoleUrl+'?view=task')).json()).data.total,0);
  assert.equal((await page.request.post(consoleUrl+'/lifecycle',{headers:memberHeaders,
    data:{op:'preview',kind:'project',ids:[projectSId]}})).status(),404);
  assert.equal((await page.request.post(consoleUrl+'/action',{headers:memberHeaders,
    data:{op:'clean',project:projectSId}})).status(),404);

  // Bob updates display name in「账号安全」drawer
  await page.click('#btn-account');
  await page.waitForSelector('#account-display-name');
  assert.equal(await page.locator('#account-display-name').inputValue(), 'Bob Lin');
  await page.fill('#account-display-name', 'Bob L.');
  await page.click('#drawer-body button:has-text("保存展示名")');
  await page.waitForFunction(() => document.querySelector('#btn-account')?.textContent?.includes('Bob L.'));

  // 6. Mobile layout check (390x844)
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(200);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.ok(overflow <= 2, `Expected no mobile horizontal overflow, got ${overflow}px`);

  assert.deepEqual(pageErrors, [], `Unexpected browser errors: ${pageErrors.join('; ')}`);
  console.log('✓ T07: multi-user Chromium E2E verified (register, private/shared projects, credential reveal, logout wipe, cross-account deep-link block, invite accept, account profile, mobile layout, zero localStorage tokens)');
} finally {
  await browser?.close();
  if (server) await new Promise<void>(r => server!.close(() => r()));
  await connection.client.end();
  await admin.unsafe(`DROP SCHEMA "${testSchema}" CASCADE`);
  await admin.end();
}
