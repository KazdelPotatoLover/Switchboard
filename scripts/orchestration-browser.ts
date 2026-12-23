import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { getRequestListener } from '@hono/node-server';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { chromium } from 'playwright';
import { AntigravityACPAdapter } from '../src/adapter/antigravity.js';
import { CodexAppServerAdapter } from '../src/adapter/codex-orchestration.js';
import { createApp } from '../src/app.js';
import { AccountService } from '../src/auth/accounts.js';
import { ProjectAccessService } from '../src/auth/projects.js';
import { connectDatabase } from '../src/db/client.js';
import { migrate } from '../src/db/migrate.js';
import { CollaborationService } from '../src/domain/service.js';
import { defineAcceptance } from '../src/domain/acceptance.js';
import { createDefaultOrchestrationConfig } from '../src/orchestration/config.js';
import { OrchestrationEngine } from '../src/orchestration/engine.js';
import { McpOrchestrationReporter } from '../src/orchestration/server-reporter.js';

const MOCK_ACP = resolve('tests/helpers/mock-acp-server.mjs');
const MOCK_CODEX = resolve('tests/helpers/mock-codex-server.mjs');

const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL required');

const schema = `orch_ui_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
const instanceId = randomUUID();
const connection = connectDatabase(url, schema);

function makeTempRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'switchboard-orch-ui-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src', 'app.ts'), 'export const fixed = false;\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir });
  return dir;
}

const repo = makeTempRepo();
let server: ReturnType<typeof createServer> | null = null;
let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null;

try {
  await connection.client.unsafe(`CREATE SCHEMA "${schema}"`);
  await migrate(url, schema);

  const accounts = new AccountService(connection.db);
  await accounts.verifyInstanceMode('accounts', instanceId);
  const projectAccess = new ProjectAccessService(connection.db, instanceId);
  const service = new CollaborationService(connection.db);
  const app = createApp({
    service,
    authMode: 'accounts',
    instanceId,
    accounts,
    projectAccess,
    allowedHosts: ['127.0.0.1', 'localhost'],
    secureCookies: false,
    disableRateLimit: true,
  });

  server = createServer(getRequestListener(app.fetch));
  await new Promise<void>(r => server!.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  // Seed Alice & Bob accounts + shared project + one completed multi-model run
  const invA = await accounts.createInviteTicket({ note: 'alice-ui' });
  const invB = await accounts.createInviteTicket({ note: 'bob-ui' });
  const alice = await accounts.register({ ticket: invA.ticket, username: 'alice', displayName: 'Alice', password: 'StrongPassword#123' });
  const bob = await accounts.register({ ticket: invB.ticket, username: 'bob', displayName: 'Bob', password: 'StrongPassword#456' });
  const { project } = await projectAccess.createProject(alice.user.id, alice.user.username, { title: 'Orch Demo', repo: 'org/orch-demo' });
  const inv = await projectAccess.inviteMember(alice.user.id, project.id, { username: 'bob' });
  await projectAccess.acceptInvitation(bob.user.id, bob.user.username, inv.invitation.id);
  const cred = await projectAccess.issueAgentCredential(alice.user.id, project.id, { label: 'ui-test-agent' });

  const mcpClient = new Client({ name: 'ui-seed', version: '0.1.0' });
  await mcpClient.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${cred.token}` } },
  }));
  const begin = await mcpClient.callTool({
    name: 'switchboard_begin_work',
    arguments: {
      request_id: randomUUID(),
      project_id: project.id,
      conversation_key: randomUUID(),
      intent_key: randomUUID(),
      title: 'Fix login timeout',
      objective: 'Resolve timeout cleanly',
      acceptance: ['src/app.ts exports fixed = true'],
      agent_type: 'codex-chat',
      likely_scope: ['src/app.ts'],
    },
  });
  const work = (begin.structuredContent as { data: { goal: { id: string; definition_version: number }; change: { id: string } } }).data;
  await mcpClient.close();

  const cfg = createDefaultOrchestrationConfig();
  cfg.enabled = true;
  cfg.resilience.backoff_ms = 400;
  cfg.test_commands = [{
    id: 'unit', label: 'Unit', command: process.execPath,
    args: ['-e', 'const fs=require("fs"); if(!fs.readFileSync("src/app.ts","utf8").includes("fixed = true")) process.exit(1);'],
    timeout_seconds: 15, env_allowlist: [],
  }];
  cfg.default_test_command_ids = ['unit'];

  const acp = new AntigravityACPAdapter({
    binary: process.execPath, args: [MOCK_ACP],
    env: { MOCK_ACP_EDIT_FILE: 'src/app.ts', MOCK_ACP_EDIT_CONTENT: 'export const fixed = true;\n',
      MOCK_ACP_FAULT: 'eof', MOCK_ACP_ONCE: join(repo, '.switchboard', 'ui-once') },
  });
  const codex = new CodexAppServerAdapter({
    binary: process.execPath, args: [MOCK_CODEX],
    env: { MOCK_CODEX_SCENARIO: 'audit_pass' },
  });
  const reporter = new McpOrchestrationReporter({
    version: 1, server_url: `${baseUrl}/mcp`, project_id: project.id, repo: 'org/orch-demo', member: 'alice', token_env_var: 'SWITCHBOARD_AGENT_TOKEN',
  }, cred.token);
  const engine = new OrchestrationEngine(cfg, { antigravity: acp, codex }, reporter);
  const sync = reporter.syncRunUpdate.bind(reporter);
  let retrySource: string | undefined;
  reporter.syncRunUpdate = async (j, step, lease) => {
    await sync(j, step, lease);
    if (step?.artifact_summary.activity !== 'retry') return;
    const actor = await projectAccess.resolveWebActorForProject(alice.user.id, project.id);
    const atlas = await service.execute(actor, 'switchboard_get_project', { project_id: project.id }) as {
      changes: { id: string; orchestration?: { model_source: string } }[];
    };
    retrySource = atlas.changes.find(c => c.id === work.change.id)?.orchestration?.model_source;
  };
  await engine.run({
    repoRoot: repo,
    requirement: {
      project_id: project.id, goal_id: work.goal.id, change_id: work.change.id,
      title: 'Fix login timeout', objective: 'Resolve timeout cleanly',
      acceptance: [{ index: 0, text: 'src/app.ts exports fixed = true' }],
      prohibited_changes: [], allowed_write_paths: ['src'], requirement_version: work.goal.definition_version,
      related_work_ids: [], relevant_feedback: [],
    },
  });
  await engine.dispose();

  browser = await chromium.launch({ executablePath: process.env.SWITCHBOARD_CHROMIUM_PATH || undefined });
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  let statsRequests = 0;
  let detailRequests = 0;
  let conditionalDetails = 0;
  page.on('request', req => {
    if (req.url().endsWith('/orchestration/stats')) statsRequests++;
    if (req.url().includes('/runs/')) detailRequests++;
    if (req.url().includes('/runs/') && req.headers()['if-none-match']) conditionalDetails++;
  });

  // Replay an audit waiting for input on first load. Opening the drawer fetches the real completed run.
  await page.route('**/api/v1/projects/*/runs', async route => {
    const response = await route.fetch();
    const json = await response.json();
    const run = json.data.runs[0];
    run.state = 'waiting_input';
    run.current_step.phase = 'code_review';
    await route.fulfill({ response, json });
  }, { times: 1 });

  // 1. Alice signs in and inspects Orchestration drawer (Runs, Config, Stats)
  await page.goto(baseUrl);
  await page.fill('#login-username', 'alice');
  await page.fill('#login-password', 'StrongPassword#123');
  await page.click('#account-login-form button[type="submit"], #account-login-form button.primary');
  await page.waitForSelector('#workspace:not([hidden])');

  await page.waitForFunction(() => document.querySelector('#orch-badge')?.textContent === '1', null, { timeout: 3500 });
  assert.equal(detailRequests, 0, '画板无需预取运行详情');
  assert.equal(statsRequests, 0);
  const waiting = page.getByRole('button', { name: '1 条运行受阻 · 查看原因' });
  await waiting.click({ timeout: 3500 });
  await page.waitForSelector('.orch-run-card');
  await page.waitForSelector('.orch-step-card');
  await waiting.waitFor({ state: 'hidden', timeout: 3500 });

  const runsText = await page.locator('#drawer-body').innerText();
  assert.equal(statsRequests, 0, '运行页不应读取全项目统计');
  assert.equal(retrySource, 'last_verified', '同代重连期间旧会话不是当前模型');
  await page.locator('.orch-subtabs button', { hasText: '刷新' }).click();
  await page.waitForSelector('.orch-step-card');
  assert.ok(conditionalDetails > 0, '刷新同一运行时应复用 ETag');
  assert.ok(runsText.includes('Gemini Neon'), 'Expected Neon step in orchestration timeline');
  assert.ok(runsText.includes('Gemini Hydrogen'), 'Expected Hydrogen step in orchestration timeline');
  assert.ok(runsText.includes('gpt-5'), 'Expected GPT audit step in orchestration timeline');
  assert.ok(runsText.includes('已完成交付'), 'Expected completed state badge');
  assert.ok(runsText.includes('重试 1 次：stream_eof'), '缺少重试原因');
  assert.ok(runsText.includes('最近有效活动'), '缺少真实活动时间');
  assert.ok(runsText.includes('结论来源：执行器') && runsText.includes('补证 0 次'), '时间线须区分模型判断和执行器事实');
  assert.ok(!runsText.includes(repo), 'UI must never display local absolute worktree path');
  // Synthetic projection cases only: no model traffic or provider claim.
  const labels=await page.evaluate(async path=>{
    const {orchestrationNotice:label}=await import(path);
    return [label({state:'implementing'}), label({state:'implementing',proposal_stage:'awaiting_proposal'}),
      label({state:'implementing',proposal_stage:'proposal_validated'}),label({state:'implementing',proposal_stage:'applying_offline'}),
      label({state:'waiting_input',waiting_reason:'缺少隔离能力'}),label({state:'waiting_input',latest_audit_verdict:'missing_evidence'}),
      label({state:'finalizing'})];
  },'/graph.js');
  assert.deepEqual(labels,[null,'等待模型返回提案','提案已校验','离线应用中','能力不支持','审计待补证','等待同步']);

  // Switch to Config subtab
  await page.click('[data-orch-tab="config"]');
  const cfgText = await page.locator('#drawer-body').innerText();
  assert.ok(cfgText.includes('antigravity_acp') && cfgText.includes('codex_app_server') && cfgText.includes('默认关闭'));

  // Switch to Stats subtab
  await page.click('[data-orch-tab="stats"]');
  await page.getByText('各模型表现（真实观测）').waitFor();
  assert.equal(statsRequests, 1);
  const statsText = await page.locator('#drawer-body').innerText();
  assert.ok(statsText.includes('请求 2 次') && statsText.includes('1 次用量未知'));
  assert.ok(statsText.includes('100%'), 'Expected 100% first-pass rate');
  assert.ok(statsText.includes('首审通过 100%') && statsText.includes('补证成功 未知'));
  assert.ok(statsText.includes('API 费用：未知'), 'Unavailable API cost must render as 未知, never $0');

  // Mobile viewport check
  await page.click('#drawer-close');
  const second=await projectAccess.createProject(alice.user.id,alice.user.username,{title:'Other',repo:'org/other-ui'});
  const seed=new Client({name:'a13',version:'0.1.0'});
  await seed.connect(new StreamableHTTPClientTransport(new URL(baseUrl+'/mcp'),{requestInit:{headers:{Authorization:'Bearer '+cred.token}}}));
  const pending=await seed.callTool({name:'switchboard_begin_work',arguments:{request_id:randomUUID(),project_id:project.id,
    conversation_key:randomUUID(),intent_key:randomUUID(),title:'A13 candidate',objective:'manifest_probe',acceptance:['功能'],
    acceptance_contract:defineAcceptance(['功能'],'本地候选',undefined,['src']),likely_scope:['src/app.ts']}});
  await seed.close();
  const pendingId=(pending.structuredContent as {data:{change:{id:string}}}).data.change.id;
  cfg.providers.antigravity!.isolated_stdio_module=MOCK_ACP;
  cfg.providers.codex!.isolated_stdio_module=MOCK_CODEX;
  const live=new McpOrchestrationReporter({version:1,server_url:baseUrl+'/mcp',project_id:project.id,repo:'org/orch-demo',member:'alice',token_env_var:'SWITCHBOARD_AGENT_TOKEN'},cred.token);
  const liveEngine=new OrchestrationEngine(cfg,undefined,live);
  const publish=live.syncRunUpdate.bind(live);
  const seen:string[]=[];
  live.syncRunUpdate=async (j,step,lease)=>{
    await publish(j,step,lease);
    const label=j.state==='finalizing'?'等待同步':j.collections?.at(-1)?.result==='pending'?'正在补证':null;
    if (!label || seen.includes(label)) return;
    const actor=await projectAccess.resolveWebActorForProject(alice.user.id,project.id);
    const snapshot=await service.execute(actor,'switchboard_get_project',{project_id:project.id}) as {
      changes:{id:string;orchestration?:{notice:string;state:string}}[]};
    const projection=snapshot.changes.find(c=>c.id===pendingId)?.orchestration;
    assert.equal(projection?.notice,label,'A13: '+j.state+' → '+projection?.state+' / '+projection?.notice);
    await page.waitForFunction(s=>document.querySelector('#status-bar')?.textContent?.includes(s),label,{timeout:15000});
    assert.match(await page.locator('#status-bar').innerText(),/进行中 1 · 完成 1/);
    seen.push(label);
  };
  try {
    const {journal}=await liveEngine.run({repoRoot:repo,projectId:project.id,changeId:pendingId});
    assert.equal(journal.state,'completed',journal.waiting_reason ?? journal.failure_reason ?? 'A13');
    assert.deepEqual(seen,['正在补证','等待同步']);
  } finally { await liveEngine.dispose(); }
  await page.waitForFunction(()=>document.querySelector('#status-bar')?.textContent?.includes('进行中 0 · 完成 2'),null,{timeout:15000});
  await page.selectOption('#project-select',second.project.id);
  await page.waitForFunction(()=>document.querySelector('#orch-badge')?.textContent==='0');
  assert.ok(!(await page.locator('body').innerText()).includes('A13 candidate'));
  await page.selectOption('#project-select',project.id);
  await page.waitForFunction(()=>document.querySelector('#orch-badge')?.textContent==='2');
  await page.click('#btn-orchestration');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.click('[data-orch-tab="runs"]');
  await page.waitForSelector('.orch-run-card');

  // 2. Logout and sign in as Bob: verify privacy notice on Alice's detailed run report
  await page.click('#menu');
  await page.click('#logout');
  await page.waitForSelector('#login-screen:not([hidden])');
  await page.fill('#login-username', 'bob');
  await page.fill('#login-password', 'StrongPassword#456');
  await page.click('#account-login-form button.primary');
  await page.waitForSelector('#workspace:not([hidden])');
  await page.locator('[data-node-id="work:'+work.change.id+'"]').dispatchEvent('click');
  const publicStage = page.locator('#drawer #stage-board [data-stage-id]').first();
  await publicStage.click();
  await page.locator('#drawer-body .notice-box.warn').waitFor();
  assert.match(await page.locator('#drawer-body').innerText(), /仅对发起人可见/);
  assert.equal(await page.locator('.orch-step-card').count(), 0);
  await page.keyboard.press('Escape');
  assert.ok(await publicStage.isVisible());
  await page.click('#drawer-close');
  await page.click('#menu');
  await page.click('#btn-orchestration');
  await page.waitForSelector('.orch-run-card');
  await page.waitForSelector('.notice-box.warn');
  const bobDrawer = await page.locator('#drawer-body').innerText();
  assert.ok(bobDrawer.includes('仅对发起人可见'), 'Bob must see privacy notice for Alice detailed run report');

  console.log('✓ D3/T09 Chromium E2E: orchestration runs, multi-model step attribution, sanitized config, real stats with 未知 cost, privacy boundary, and mobile layout verified');
} finally {
  await browser?.close();
  if (server) await new Promise<void>(r => server!.close(() => r()));
  rmSync(repo, { recursive: true, force: true });
  await connection.client.unsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
  await connection.client.end();
}
