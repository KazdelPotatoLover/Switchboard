import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serve } from '@hono/node-server';
import { eq } from 'drizzle-orm';
import { chromium, type Browser } from 'playwright';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp } from '../src/app.js';
import { writeConnection } from '../src/client/connection.js';
import type { Credential } from '../src/config.js';
import { connectDatabase } from '../src/db/client.js';
import { migrate } from '../src/db/migrate.js';
import * as t from '../src/db/schema.js';
import { CollaborationService } from '../src/domain/service.js';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL required');
const schema = 'solo_' + randomUUID().replaceAll('-', '');
const connection = connectDatabase(url, schema);
const repo = 'fixture/' + randomUUID();
const token = randomBytes(32).toString('hex');
const actor = { member: 'fixture', role: 'agent' as const, repo };
const service = new CollaborationService(connection.db);
const soloRoot = await mkdtemp(join(tmpdir(), 'solo-board-'));
const soloState = await mkdtemp(join(tmpdir(), 'solo-state-'));
const admin: Credential = {
  member: 'viewer', role: 'human', local_admin: true, repo, token_hash: createHash('sha256').update(token).digest('hex'),
  expires_at: new Date(Date.now() + 600000).toISOString(),
};
const agentToken = randomBytes(32).toString('hex');
const otherRepo = 'example.invalid/team/other';
const agent: Credential = { role: 'agent', member: 'fixture', repo: otherRepo,
  token_hash: createHash('sha256').update(agentToken).digest('hex'), expires_at: admin.expires_at };
const app = createApp({ service, soloRoot, soloState, credentials: () => [admin, agent],
  localToken: key => key === 'SWITCHBOARD_TEST_TOKEN' ? agentToken : undefined });
const server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' });
let browser: Browser | undefined;
const neon = 'gemini-4-neon', gpt = 'gpt-6.2-sol', hydrogen = 'gemini-4-hydrogen';
const attempts: [string, string | null, string][] = [
  ['planning', null, 'timeout'], ['planning', null, 'timeout'],
  ['planning', neon, 'completed'], ['plan_review', gpt, 'revise'],
  ['planning', neon, 'completed'], ['plan_review', gpt, 'approve'],
  ['implementing', hydrogen, 'completed'], ['testing', null, 'passed'],
  ['code_review', gpt, 'missing_evidence'], ['code_review', gpt, 'needs_input'],
];

try {
  await connection.client.unsafe('CREATE SCHEMA ' + schema);
  await migrate(url, schema);
  const address = server.address();
  assert(address && typeof address !== 'string');
  const { goal } = await service.execute(actor, 'switchboard_register_goal', {
    request_id: randomUUID(), title: '数值范围限制', objective: '限制输入范围', acceptance: ['边界测试通过'],
  }) as { goal: typeof t.goals.$inferSelect };
  const { change } = await service.execute(actor, 'switchboard_start_work', {
    request_id: randomUUID(), goal_id: goal.id, title: '新增 clamp 和单元测试', agent_type: 'fixture',
  }) as { change: t.Change };
  const run = {
    id: randomUUID(), repo, project_id: goal.project_id, change_id: change.id, goal_id: goal.id,
    initiator_member: actor.member, template: 'standard', base_sha: 'b'.repeat(40), candidate_sha: 'c'.repeat(40),
    state: 'waiting_input', waiting_reason: '缺少历史证据', run_epoch: 2, started_at: '2026-01-01T00:00:00Z',
  };
  await connection.db.insert(t.workflowRuns).values(run);
  const steps = attempts.map(([phase, model, outcome], i) => ({
    id: randomUUID(), project_id: goal.project_id, run_id: run.id, phase, run_epoch: i < 2 ? 1 : 2,
    attempt: i + 1, role: phase, provider_id: phase === 'testing' ? 'local' : model === gpt ? 'codex' : 'antigravity',
    runtime_kind: phase === 'testing' ? 'deterministic_process' : model === gpt ? 'codex_app_server' : 'antigravity_acp',
    requested_model: 'request-only', actual_model: model, model_verified: !!model,
    candidate_sha: i >= 6 ? run.candidate_sha : null, duration_ms: 200,
    started_at: new Date(Date.parse(run.started_at) + 1000 * i).toISOString(),
    status: outcome === 'timeout' ? 'failed' : 'completed', failure_code: outcome === 'timeout' ? 'session_timeout' : null,
    artifact_summary: phase === 'testing' ? { overall_passed: true, candidate_sha: run.candidate_sha,
      missing_criteria_indices: [], commands: [{ command_id: 'unit', passed: true, exit_code: 0, timed_out: false }] }
      : { verdict: outcome, summary: '仅供详情查看', ...(outcome === 'needs_input' ? { decision_kinds: ['evidence', 'defer'] } : {}) },
  }));
  await connection.db.insert(t.workflowSteps).values([...steps].reverse());
  await connection.db.insert(t.workflowEvents).values([1, 2].map(epoch => ({
    id: randomUUID(), project_id: goal.project_id, run_id: run.id, run_epoch: epoch, seq: 1,
    event_type: 'step.retry', source: 'local_executor', payload: { step_id: steps[epoch === 1 ? 0 : 4]!.id, reason: 'stream_eof' },
  })));
  browser = await chromium.launch({ executablePath: process.env.SWITCHBOARD_CHROMIUM_PATH });
  const page = await (await browser.newContext()).newPage();
  page.setDefaultTimeout(6000);
  const errors: string[] = [];
  const details: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => { if (request.url().includes('/runs/')) details.push(request.url()); });
  await page.goto('http://127.0.0.1:' + address.port);
  await page.locator('#login-form').waitFor();
  await page.emulateMedia({colorScheme:'dark',reducedMotion:'reduce'});
  await page.locator('html[data-theme=dark]').waitFor();
  await page.getByRole('button',{name:'亮色',exact:true}).focus();
  await page.keyboard.press('Enter');
  assert.equal(await page.locator('html').getAttribute('data-theme'),'light');
  await page.getByRole('button',{name:'跟随系统',exact:true}).click();
  assert.equal(await page.locator('html').getAttribute('data-theme'),'dark');
  await page.emulateMedia({colorScheme:'light'});
  await page.locator('html[data-theme=light]').waitFor();
  await page.fill('#token', token);
  await page.getByRole('button', { name: '进入画板' }).click();
  await page.locator('[data-node-id="work:' + change.id + '"]').waitFor({ state: 'attached' });
  // Chromium sends Fetch Metadata but normally no Origin on same-origin GETs.
  await mkdir(join(soloRoot, 'example'));
  const preview = await page.evaluate(async () => {
    const session = await (await fetch('/api/v1/local/session')).json();
    const headers = { 'X-CSRF-Token': session.data.csrf_token };
    const list = await (await fetch('/api/v1/local/folders', { headers })).json();
    const folder = list.data.folders[0];
    const res = await fetch('/api/v1/local/projects/inspect', {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ folder_id: folder.folder_id }),
    });
    return (await res.json()).data;
  });
  assert.equal(preview.name, 'example');
  assert.equal(preview.kind, 'not_git');
  assert.deepEqual(await readdir(join(soloRoot, 'example')), []);
  const panel = page.locator('#drawer #stage-board');
  const stages = panel.locator('[data-stage-id]');
  const openWork = async (id=change.id) => {
    await page.locator('[data-node-id="work:' + id + '"]').dispatchEvent('click');
    await panel.waitFor();
  };
  assert.equal(await page.locator('#stage-board').count(),0,'未选择卡片时不应渲染阶段');
  assert(await page.locator('#connection').isHidden());
  assert.equal(await page.locator('.workspace-rail #admin-link, .theme-picker #admin-link').count(),0);
  await openWork();
  assert.equal(await stages.count(), 5, '工作卡片详情展示该任务的五个阶段');
  assert.equal(details.length, 0);
  assert.match(await panel.innerText(), /3 个模型 · 5 个阶段 · 10 次尝试/);
  assert.match(await panel.innerText(), /命令通过/);
  assert.match(await panel.innerText(), /缺少历史证据/);
  assert.equal(await stages.filter({ hasText: gpt }).count(), 2);
  assert.match(await stages.first().innerText(), /重试 2 次/);
  assert.match(await stages.first().innerText(), /已修订/);
  assert.doesNotMatch(await panel.innerText(), /1\/1|已完成交付|request-only/);
  await page.click('#drawer-close');
  await mkdir('.switchboard/screenshots', { recursive: true });
  const paint = () => page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  const pixel = () => page.locator('#flow-canvas').evaluate(node => (node as HTMLCanvasElement).getContext('2d')!.getImageData(5,5,1,1).data[0]!);
  const positions = () => page.evaluate(() => {
    const selectors = ['.topbar .crumbs','#refresh','#admin-link','.topbar .theme-picker',
      ...(innerWidth > 980 ? ['.workspace-rail .brand','.workspace-rail .side-label','.workspace-rail .side-item'] : ['#menu'])];
    return selectors.map(s=>{
      const {x,y,width,height}=document.querySelector(s)!.getBoundingClientRect();
      return [s,x,y,width,height];
    });
  });
  for (const width of [1440, 1024, 981, 980, 768, 721, 720, 561, 560, 320, 390]) {
    await page.setViewportSize({ width, height: width <= 390 ? 844 : 900 });
    await paint();
    assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth && document.getElementById('workspace')!.scrollWidth<=innerWidth));
    const canvas=await page.locator('#flow-canvas').boundingBox();
    assert(canvas && canvas.height >= (width<=390 ? 675 : width<=720 ? 730 : 790),width+'px 画布高度不足');
    assert(await page.locator('.topbar').evaluate(n=>n.scrollWidth<=n.clientWidth),width+'px 顶栏溢出');
    assert(await page.locator('#drawer').isHidden());
    assert(await page.locator('#admin-link').evaluate(a=>a.getBoundingClientRect().right+12<=a.nextElementSibling!.getBoundingClientRect().left));
    const beforeNav=await positions();
    await page.locator('#admin-link').click();
    await page.locator('#overview').waitFor();
    assert.deepEqual(await positions(),beforeNav,width+'px 看板和管理总览的导航错位');
    assert.equal(await page.locator('nav [data-view=overview]').count(),0);
    if(width<=980) await page.click('#menu');
    await page.locator('#admin-side a.side-item').click();
    await page.locator('[data-node-id="work:'+change.id+'"]').waitFor({state:'attached'});
    await page.locator('#orch-badge',{hasText:'1'}).waitFor({state:'attached'});
    await paint();
    assert.deepEqual(await positions(),beforeNav);
    console.log(width+'px：导航往返对齐，画布高度 '+canvas.height+'px');
    assert(await page.locator('#status-bar').evaluate(n=>n.scrollWidth<=n.clientWidth),'同一次阻塞不应重复挤占状态栏');
    await page.mouse.move(0,0);
    await page.screenshot({path:'.switchboard/screenshots/compact-'+width+'.png'});
    const zoom=await page.locator('#zoom-level').innerText();
    if (width===1440) {
      // Click the actual right-hand card, not just its keyboard mirror.
      await page.mouse.move(canvas.x+canvas.width/2+204,canvas.y+canvas.height/2-44);
      await page.locator('#hover-tip').filter({hasText:change.title}).waitFor();
      await page.mouse.down();
      await page.mouse.up();
      await panel.waitFor();
      await page.mouse.move(0,0);
    } else await openWork();
    await paint();
    assert.deepEqual(await page.locator('#flow-canvas').boundingBox(),canvas);
    if (width===1440) {
      const drawer=await page.locator('#drawer').boundingBox();
      assert(drawer);
      await page.mouse.move(drawer.x-50,canvas.y+canvas.height/2-44);
      await page.locator('#hover-tip').filter({hasText:change.title}).waitFor();
      await page.mouse.move(0,0);
    }
    assert.ok(await panel.evaluate(e => e.scrollWidth <= e.clientWidth));
    const boxes = await stages.evaluateAll(nodes => nodes.map(n => n.getBoundingClientRect().toJSON()));
    for (let i = 1; i < boxes.length; i++) {
      assert.ok(boxes[i].top >= boxes[i - 1].bottom);
    }
    await page.screenshot({ path: '.switchboard/screenshots/card-' + width + '.png' });
    const model=stages.locator('.stage-model[data-provider]').first();
    const light=await model.evaluate(e=>getComputedStyle(e).color);
    assert(await pixel()>180);
    await page.getByRole('button',{name:'暗色',exact:true}).click();
    await page.mouse.move(0,0);
    await paint();
    assert(await pixel()<85);
    assert.notEqual(await model.evaluate(e=>getComputedStyle(e).color),light);
    assert.equal(await page.locator('#zoom-level').innerText(),zoom);
    await page.screenshot({ path: '.switchboard/screenshots/card-' + width + '-dark.png' });
    await page.click('#drawer-close');
    await page.mouse.move(0,0);
    await paint();
    assert.deepEqual(await page.locator('#flow-canvas').boundingBox(),canvas);
    await page.screenshot({path:'.switchboard/screenshots/compact-'+width+'-dark.png'});
    await page.getByRole('button',{name:'亮色',exact:true}).click();
    await page.mouse.move(0,0);
    await paint();
  }
  assert.equal(details.length,0,'打开卡片不应预取受限报告');
  // The installed service may not expose the optional decision-card module yet.
  const legacy = await page.context().newPage();
  const optionalModules: string[] = [];
  legacy.on('request', r => { if (new URL(r.url()).pathname === '/decision-card.js') optionalModules.push(r.url()); });
  legacy.on('pageerror', error => errors.push(error.message));
  await legacy.route('**/auth/mode', async route => {
    const response = await route.fetch();
    const json = await response.json();
    delete json.data.decision_cards;
    await route.fulfill({ response, json });
  });
  await legacy.setViewportSize({width:320,height:844});
  await legacy.goto(page.url());
  await legacy.locator('#status-bar button.warn').waitFor();
  assert(await legacy.locator('#status-bar').evaluate(n=>n.scrollWidth<=n.clientWidth));
  await legacy.locator('[data-node-id="work:'+change.id+'"]').dispatchEvent('click');
  await legacy.locator('#drawer #stage-board').getByText(/缺少历史证据/).waitFor();
  await legacy.getByRole('button',{name:'查看执行历史'}).click();
  await legacy.locator('.orch-step-card').first().waitFor();
  await legacy.locator('#admin-link').click();
  await legacy.locator('#overview').waitFor();
  assert.deepEqual(optionalModules, [], '旧服务不应加载可选决策模块');
  await legacy.close();
  await openWork();
  for (const model of [neon, hydrogen]) {
    await page.selectOption('#filter-member', 'model:' + model);
    assert.equal(await stages.count(), 5);
  }
  await stages.first().focus();
  await page.keyboard.press('Enter');
  await page.locator('.orch-step-card').first().waitFor();
  assert.equal(await page.locator('.orch-step-card').count(), 4);
  assert.match(await page.locator('#drawer-body').innerText(), /session_timeout/);
  assert.equal(details.length, 1);
  await page.getByRole('button',{name:'返回工作详情'}).click();
  assert(await stages.first().evaluate(b=>b===document.activeElement));
  await panel.getByRole('button', { name: '查看执行历史' }).click();
  await page.locator('.orch-step-card').first().waitFor();
  assert.equal(await page.locator('.orch-step-card').count(), 10);
  for (const mode of ['dark','light']) {
    await page.locator('.topbar [data-theme-choice="'+mode+'"]').click();
    await page.mouse.move(0,0);
    await paint();
    await page.screenshot({path:'.switchboard/screenshots/history-390'+(mode==='dark'?'-dark':'')+'.png'});
  }
  const reply = page.getByRole('button', { name: '查看处理方式' });
  await reply.click();
  const dialog = page.locator('dialog.run-decision');
  await dialog.getByText('查看重做范围与预算').click({timeout:4000});
  assert.equal(await dialog.locator('textarea').count(),0);
  assert.equal(await dialog.getByText('确认并继续').count(),0);
  await page.screenshot({path:'.switchboard/screenshots/decision-history.png'});
  const second=await page.context().newPage();
  await second.goto(new URL('/admin',page.url()).href);
  await second.getByRole('button',{name:'暗色',exact:true}).click();
  await page.locator('html[data-theme=dark]').waitFor();
  await page.screenshot({path:'.switchboard/screenshots/decision-history-dark.png'});
  await second.close();
  await dialog.getByText('保留结果，暂不验收',{exact:true}).click();
  await dialog.getByText(/已保留当前结果/).waitFor({timeout:4000});
  await dialog.getByText('关闭').click();
  const inboxPage=await page.context().newPage();
  await inboxPage.goto(new URL('/admin',page.url()).href);
  assert.equal(await inboxPage.locator('html').getAttribute('data-theme'),'dark');
  await inboxPage.getByRole('button',{name:'待我处理',exact:true}).click();
  await inboxPage.getByRole('button',{name:'已记录 1'}).click();
  await inboxPage.getByRole('button',{name:'查看处理方式'}).click();
  await inboxPage.getByText(/已保留当前结果/).waitFor({timeout:4000});
  await inboxPage.close();
  await reply.click();
  await dialog.getByText(/已保留当前结果/).waitFor({timeout:4000});
  const old=await connection.client`select xmin::text version from workflow_runs where id=${run.id}`;
  await connection.db.update(t.workflowRuns).set({ waiting_reason: run.waiting_reason }).where(eq(t.workflowRuns.id, run.id));
  const result=await page.evaluate(async ({run,version})=>{
    const session=await (await fetch('/api/v1/local/session')).json();
    return (await fetch('/api/v1/local/admin/decision',{method:'POST',headers:{'X-CSRF-Token':session.data.csrf_token,'Content-Type':'application/json'},
      body:JSON.stringify({project:run.project_id,run:run.id,op:'hold',revision:version,turn:'1'})})).status;
  },{run,version:old[0]!.version});
  assert.equal(result,409);
  await dialog.getByText('关闭').click();
  assert.equal((await connection.client`select * from admin_commands`).length,0);
  assert.equal((await connection.client`select kind from run_decision_events`)[0]!.kind,'hold');
  assert(!(await readdir(soloState)).includes('run-replies'));
  await page.click('#drawer-close');
  assert.deepEqual(errors, []);
  const response = await page.request.get(new URL('/api/v1/atlas?project_id=' + goal.project_id, page.url()).href);
  const { data } = await response.json();
  assert.equal(data.changes.length, 1);
  assert.equal(data.changes[0].model_name, gpt);
  const board = data.changes[0].orchestration;
  assert.deepEqual(board.participants?.map((p: { model: string }) => p.model), [neon, gpt, hydrogen]);
  assert.equal(board.verified_model_count, 3);
  assert.deepEqual(board.stages.map((s: { attempts: number }) => s.attempts), [4, 2, 1, 1, 2]);
  assert.equal(board.stages[0].failures, 2);
  assert.equal(board.stages[3].result, 'passed');
  assert.equal(board.stages[4].result, 'needs_input');
  assert.doesNotMatch(JSON.stringify(board), /request-only|仅供详情查看/);
  const other = await service.execute(actor, 'switchboard_start_work', {
    request_id: randomUUID(), goal_id: goal.id, title: '其他工作', agent_type: 'fixture',
  }) as { change: t.Change };
  await connection.db.insert(t.workflowRuns).values(Array.from({ length: 51 }, () => ({
    ...run, id: randomUUID(), change_id: other.change.id, state: 'cancelled', waiting_reason: null,
    started_at: '2026-02-01T00:00:00Z',
  })));
  const list = new URL('/api/v1/projects/' + goal.project_id + '/runs', page.url());
  const first = (await (await page.request.get(list.href)).json()).data;
  assert.equal(first.runs.length, 50);
  assert.equal(first.next_cursor, first.runs.at(-1).id);
  const older = (await (await page.request.get(list.href + '?before=' + first.next_cursor)).json()).data;
  assert.equal(older.runs.length, 2);
  assert.equal(older.runs.at(-1).id, run.id);
  assert.equal(older.next_cursor, null);
  assert.equal(new Set([...first.runs, ...older.runs].map(r => r.id)).size, 52);
  const scoped = (await (await page.request.get(list.href + '?change_id=' + change.id)).json()).data;
  assert.deepEqual(scoped.runs.map((r: { id: string }) => r.id), [run.id]);
  assert.equal((await page.request.get(list.href + '?before=invalid')).status(), 400);
  const refreshed = await page.request.get(response.url());
  assert.equal((await refreshed.json()).data.changes.find((c: t.Change) => c.id === change.id).orchestration.id, run.id);
  await page.click('#refresh');
  await page.locator('#orch-badge', { hasText: '50+' }).waitFor({state:'attached'});
  await openWork();
  await stages.last().click();
  await page.locator('.orch-step-card').first().waitFor();
  assert.equal(details.at(-1), list.href + '/' + run.id);
  assert.equal(await page.locator('.orch-step-card').count(), 2);
  await page.click('#drawer-close');
  await page.click('#menu');
  await page.click('#btn-orchestration');
  await page.getByRole('button', { name: '加载更早的运行' }).click();
  await page.locator('[data-run-id="' + run.id + '"]').click();
  await page.locator('.orch-step-card').first().waitFor();
  assert.equal(await page.locator('.orch-step-card').count(), 10);
  await page.click('#drawer-close');

  // A report changes steps and the run in one transaction, without changing the work version.
  const before = details.length;
  const updated = 'new-' + 'model-'.repeat(18);
  const updateModel = async (model: string, verified: boolean) => {
    await connection.db.transaction(async db => {
      await db.update(t.workflowSteps).set({ actual_model: model, model_verified: verified }).where(eq(t.workflowSteps.id, steps[6]!.id));
      await db.update(t.workflowRuns).set({ waiting_reason: verified ? '需要业务决定' : '等待本地核查' }).where(eq(t.workflowRuns.id, run.id));
    });
    const check = page.waitForResponse(r => r.url().includes('/atlas') && r.status() === 200);
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await check;
  };
  await page.selectOption('#filter-member', '');
  await openWork();
  await updateModel(updated, false);
  await stages.filter({ hasText: '模型待确认' }).waitFor();
  assert.ok(!(await panel.innerText()).includes(updated));
  await updateModel(updated, true);
  await stages.filter({ hasText: updated }).waitFor();
  assert.match(await panel.innerText(), /需要业务决定/);
  assert.ok(await panel.evaluate(e => e.scrollWidth <= e.clientWidth));
  assert.equal(details.length, before);

  // A stale report must not acquire the new candidate's passing status.
  await connection.db.transaction(async db => {
    await db.update(t.workflowSteps).set({ artifact_summary: {
      ...steps[7]!.artifact_summary, candidate_sha: 'd'.repeat(40),
    } }).where(eq(t.workflowSteps.id, steps[7]!.id));
    await db.update(t.workflowRuns).set({ waiting_reason: '补证未解决' }).where(eq(t.workflowRuns.id, run.id));
  });
  await page.click('#refresh');
  await panel.getByText(/补证未解决/).waitFor();
  assert.doesNotMatch(await panel.innerText(), /命令通过/);
  await stages.nth(3).click();
  await page.locator('.orch-step-card').first().waitFor();
  assert.doesNotMatch(await page.locator('#drawer-body').innerText(), /本地测试通过/);
  await page.click('#drawer-close');

  const { project: empty } = await service.execute({ ...actor, role: 'human' }, 'switchboard_manage_project', {
    request_id: randomUUID(), operation: 'create', title: '空项目',
  }) as { project: { id: string } };
  await page.click('#refresh');
  await page.locator('#project-select option[value="' + empty.id + '"]').waitFor({ state: 'attached' });
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let intercepted!: () => void;
  const pending = new Promise<void>(resolve => { intercepted = resolve; });
  let finished!: () => void;
  const delivered = new Promise<void>(resolve => { finished = resolve; });
  await page.route(list.href + '/' + run.id, async route => {
    const result = await route.fetch();
    intercepted();
    await held;
    try { await route.fulfill({ response: result }); } finally { finished(); }
  }, { times: 1 });
  await openWork();
  await stages.first().click();
  await pending;
  await page.selectOption('#project-select', empty.id);
  await page.locator('#empty-canvas').waitFor();
  release();
  await delivered;
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())));
  assert.ok(await panel.isHidden());
  assert.ok(await page.locator('#drawer').isHidden());
  assert.doesNotMatch(await page.locator('body').innerText(), /clamp|仅供详情查看/);
  // 100 concurrent cards have real database rows, including an empty lane.
  const { goal: group } = await service.execute({ ...actor, role: 'human' }, 'switchboard_register_goal', {
    project_id: empty.id, request_id: randomUUID(), title: '批量回放', objective: '批量读取阶段', acceptance: ['任务不重叠'],
  }) as { goal: typeof t.goals.$inferSelect };
  const batch = Array.from({ length: 100 }, (_, i) => ({
    id: randomUUID(), repo, project_id: empty.id, goal_id: group.id, title: '独立任务 ' + i, status: 'implementing',
    created_by: actor.member, summary: '', error_fingerprints: [], likely_scope: [],
  }));
  await connection.db.insert(t.changes).values(batch);
  const runs = batch.map(c => ({ ...run, id: randomUUID(), project_id: empty.id, goal_id: group.id,
    change_id: c.id, state: 'paused', waiting_reason: null }));
  await connection.db.insert(t.workflowRuns).values(runs);
  await connection.db.insert(t.workflowSteps).values(runs.slice(1).map(r => ({
    ...steps[6]!, id: randomUUID(), project_id: empty.id, run_id: r.id, actual_model: updated,
  })));
  const atScale = details.length;
  await page.click('#refresh');
  await page.locator('[data-node-id^="work:"]').nth(99).waitFor({ state: 'attached' });
  assert.equal(details.length, atScale);
  assert.equal(await page.locator('#stage-board').count(),0);
  await paint();
  const fittedZoom = await page.locator('#zoom-level').innerText();
  await page.click('#zoom-in');
  // The zoom label is committed by the canvas paint, not by the click handler.
  await paint();
  const zoom = await page.locator('#zoom-level').innerText();
  assert(parseInt(zoom, 10) > parseInt(fittedZoom, 10), '手动放大后应更新缩放比例');
  await openWork(batch[0]!.id);
  await panel.getByText('尚无执行步骤').waitFor();
  await paint();
  assert.equal(await page.locator('#zoom-level').innerText(), zoom);
  assert.ok(await panel.evaluate(e=>e.scrollWidth<=e.clientWidth));
  assert.equal(await panel.locator('.stage-branch').count(),0,'工作卡片不展示无关运行');
  await page.click('#drawer-close');
  await paint();
  assert.equal(await page.locator('#zoom-level').innerText(), zoom);

  const parent = runs[1]!;
  await connection.db.update(t.workflowRuns).set({ template: 'parallel_split' }).where(eq(t.workflowRuns.id, parent.id));
  for (const part of ['api', 'ui']) {
    const child = { ...batch[1]!, id: randomUUID(), title: '并行分支 ' + part, parent_run_id: parent.id };
    await connection.db.insert(t.changes).values(child);
    await connection.db.insert(t.workflowRunSubtasks).values({ id: randomUUID(), project_id: empty.id,
      run_id: parent.id, change_id: child.id, subtask_id: part, status: 'integrated',
      integrated_sha: parent.candidate_sha, subtask_sha: 'a'.repeat(40) });
    await connection.db.insert(t.workflowSteps).values({ ...steps[6]!, id: randomUUID(), project_id: empty.id,
      run_id: parent.id, subtask_id: part, actual_model: part + '-model' });
  }
  await page.click('#refresh');
  await page.locator('#filter-member option[value="model:api-model"]').waitFor({ state: 'attached' });
  await page.selectOption('#filter-member', 'model:api-model');
  assert.equal(await page.locator('[data-node-id^="work:"]').count(), 3, '筛选并行步骤时保留主任务和同次运行上下文');
  await openWork(batch[1]!.id);
  assert.equal(await panel.locator('.stage-branch').count(),2);
  await panel.getByRole('button', { name: /并行分支 api/ }).click();
  assert.match(await panel.innerText(), /已集成/);
  await stages.first().click();
  await page.locator('.orch-step-card').first().waitFor();
  assert.equal(await page.locator('.orch-step-card').count(), 1);
  assert.match(await page.locator('#drawer-body').innerText(), /api-model/);
  assert.doesNotMatch(await page.locator('#drawer-body').innerText(), /ui-model/);
  assert.deepEqual(errors, []);
  console.log('✓ 单人画板：1 项工作、3 个模型、5 个阶段、10 次尝试');

  const folder = join(soloRoot, 'example', 'other');
  await mkdir(folder);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: folder });
  execFileSync('git', ['remote', 'add', 'origin', 'git@example.invalid:team/other.git'], { cwd: folder });
  const id = randomUUID();
  await connection.db.insert(t.projects).values({ id, title: '另外一个项目', repo: otherRepo });
  admin.local_workspace = { instance_id: randomUUID(), manage_clients: true, projects: [{ project_id: id, remote: otherRepo,
    repo: otherRepo, agent_member: agent.member, token_env_var: 'SWITCHBOARD_TEST_TOKEN' }] };
  writeConnection(folder, { version: 1, repo: otherRepo, member: agent.member, token_env_var: 'SWITCHBOARD_TEST_TOKEN',
    project_id: id, server_url: 'http://127.0.0.1:' + address.port + '/mcp' });
  await page.reload();
  const picker = page.locator('#folder-dialog');
  const open = page.getByRole('button', { name: '打开文件夹', exact: true }).first();
  await open.click();
  await picker.getByRole('button', { name: '进入 example' }).click();
  await picker.getByRole('button', { name: '预览 other' }).click();
  await picker.getByRole('button', { name: /确认关联并打开|打开已有项目|继续接入/ }).waitFor();
  assert.match(await picker.innerText(), /另外一个项目/);
  assert.ok((await picker.locator('#folder-preview').innerText()).includes('example/other'));
  assert.match(await picker.innerText(), /首次提交/);
  assert(!(await picker.innerText()).includes('SWITCHBOARD_TEST_TOKEN'));
  for (const width of [1440, 1024, 390]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    assert.ok(await page.evaluate(() => {
      const bar = document.querySelector('.topbar')!.getBoundingClientRect();
      const stage = document.querySelector('.stage-layout')!.getBoundingClientRect();
      return bar.bottom <= stage.top + 1 && !document.querySelector('#connection')!.textContent &&
        [...document.querySelectorAll('.topbar button:not([hidden]), .topbar a:not([hidden])')].every(node => {
          const rect = node.getBoundingClientRect();
          return rect.bottom <= bar.bottom + 1 && rect.right <= innerWidth;
        });
    }), width + 'px：顶栏不能盖住画板或常驻显示在线状态');
    assert(await picker.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth));
    await page.screenshot({ path: '.switchboard/screenshots/folders-' + width + '.png' });
  }
  await page.keyboard.press('Escape');
  await picker.waitFor({ state: 'hidden' });
  assert.deepEqual(await readdir(soloState), []);
  await open.click();
  await picker.getByLabel('WSL 路径').fill(folder);
  await picker.getByRole('button', { name: '检查路径' }).click();
  await picker.getByRole('button', { name: '确认关联并打开' }).click();
  await page.locator('#project-select option[value="' + id + '"]').waitFor({ state: 'attached' });
  assert.equal(await page.inputValue('#project-select'), id);
  assert.equal(await page.locator('#project-select option').count(), 2);
  assert.match(await page.locator('#empty-canvas').innerText(), /客户端.*未核验/);
  await page.reload();
  await open.click();
  await picker.getByRole('button', { name: '查看最近项目 example/other' }).click();
  await picker.getByRole('button', { name: '打开已有项目' }).click();
  await page.locator('#project-select option[value="' + id + '"]').waitFor({ state: 'attached' });
  if (await page.locator('#menu').isVisible()) await page.click('#menu');
  await page.click('#btn-onboarding');
  await page.getByLabel('客户端名称').fill('baizhi');
  await page.getByRole('button', { name: '添加客户端' }).click();
  const authorization = await page.locator('.local-issued code').innerText();
  assert(authorization.startsWith('Bearer sbl_'));
  await page.getByRole('button', { name: '已保存，关闭' }).click();
  const endpoint = new URL('/mcp', page.url());
  const headers = { Authorization: authorization };
  const client = new Client({ name: 'test-local', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(endpoint, { requestInit: { headers } }));
  try {
    const tools = (await client.listTools()).tools.map(t => t.name);
    assert(tools.includes('switchboard_begin_work') && !tools.includes('switchboard_manage_project'));
    const result = await client.callTool({ name: 'switchboard_get_project', arguments: {} });
    assert(!result.isError && JSON.stringify(result.structuredContent).includes(id));
    assert((await client.callTool({ name: 'switchboard_get_project', arguments: { project_id: goal.project_id } })).isError);
    assert.equal((await fetch(new URL('/api/v1/atlas', endpoint), { headers })).status, 401);
    const route = new URL('/api/v1/local/projects/' + id + '/clients', endpoint);
    assert.equal((await page.request.post(route.href, { data: { name: 'other' }, headers: { Origin: endpoint.origin } })).status(), 403);
    page.once('dialog', d => void d.accept());
    await page.locator('.local-clients').getByRole('button', { name: '撤销' }).click();
    await page.locator('.local-clients .list-card').waitFor({ state: 'detached' });
    await assert.rejects(client.listTools());
  } finally { await client.close(); }
  await page.click('#drawer-close');
  console.log('✓ 客户端签发、HTTP 工具、项目约束、网页拒绝与撤销');
  const localOrigin = { origin: endpoint.origin };
  const localSession = async (request: typeof page.request) => {
    const session = await (await request.get(endpoint.origin+'/api/v1/local/session',{headers:localOrigin})).json();
    return { ...localOrigin,'X-CSRF-Token':session.data.csrf_token };
  };
  const rootHeaders = await localSession(page.request);
  const adminUrl = endpoint.origin+'/api/v1/local/admin';
  const issued = await page.request.post(endpoint.origin+'/api/v1/local/projects/'+id+'/clients',{
    data:{name:'restoretest'},headers:rootHeaders,
  });
  assert(issued.ok());
  const beforeDelete = (await issued.json()).data;
  assert(beforeDelete.token);
  const target = { kind:'project',ids:[id] };
  const dirHeaders = { ...rootHeaders,'X-Admin-Folder':id };
  const lifecycle = adminUrl+'/lifecycle';
  const plan = (await (await page.request.post(lifecycle,{headers:dirHeaders,data:{...target,op:'preview'}})).json()).data;
  assert(!plan.blocked);
  assert((await page.request.post(lifecycle,{headers:dirHeaders,data:{...target,op:'delete',signature:plan.signature}})).ok());
  const otherSession = await browser.newContext();
  await otherSession.request.post(endpoint.origin+'/auth/login',{data:{token}});
  const freshHeaders = await localSession(otherSession.request);
  const removed = (await (await otherSession.request.get(adminUrl+'?view=trash',{headers:freshHeaders})).json()).data.items;
  assert.equal(removed[0].id,id);
  assert((await otherSession.request.post(lifecycle,{headers:freshHeaders,data:{...target,op:'restore',groups:[removed[0].info.group]}})).ok());
  assert.equal((await otherSession.request.get(adminUrl+'?view=project&project='+id,{headers:freshHeaders})).status(),200);
  assert.equal((await (await otherSession.request.get(adminUrl+'?view=project&project='+id,{headers:freshHeaders})).json()).data.total,0);
  assert.equal((await page.request.post(endpoint.href,{headers:{Authorization:'Bearer '+beforeDelete.token},data:{}})).status(),401);
  await otherSession.close();
  console.log('✓ 授权目录跨会话恢复，不复活旧凭据，不向新会话开放活动项目');
  await open.click();
  await picker.getByRole('button', { name: '从最近列表移除 example/other' }).click();
  await picker.getByText('暂无最近项目').waitFor();
  await page.keyboard.press('Escape');
  assert.equal(await page.inputValue('#project-select'), id);
  await page.selectOption('#project-select', '');
  await page.locator('#project-select option[value="' + goal.project_id + '"]').waitFor({ state: 'attached' });
  await open.click();
  await picker.getByLabel('WSL 路径').fill(folder);
  await picker.getByRole('button', { name: '检查路径' }).click();
  await picker.getByRole('button', { name: '打开已有项目' }).click();
  await page.locator('#project-select option[value="' + id + '"]').waitFor({ state: 'attached' });
  admin.local_workspace.projects = [];
  await page.click('#refresh');
  await page.locator('#project-select option[value="' + goal.project_id + '"]').waitFor({ state: 'attached' });
  assert.equal(await page.locator('#project-select option[value="' + id + '"]').count(), 0);
  await open.click();
  await picker.getByText('暂无最近项目').waitFor();
  await page.keyboard.press('Escape');
  assert.deepEqual(errors, []);
  console.log('✓ 浏览、预览、取消、手动路径、打开旧项目、移除最近项和撤权后刷新均在 Chromium 验证');
  const fresh = join(soloRoot, 'example', 'my-app');
  await mkdir(fresh);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: fresh });
  admin.local_workspace.new_projects = [{ repo: otherRepo, remote: null, agent_member: agent.member, token_env_var: 'SWITCHBOARD_TEST_TOKEN' }];
  await page.reload();
  const previewNew = async () => {
    await open.click();
    await picker.getByLabel('WSL 路径').fill(fresh);
    await picker.getByRole('button', { name: '检查路径' }).click();
    await picker.getByText(/尚未接入/).waitFor();
  };
  await previewNew();
  const projectName = picker.getByRole('textbox', { name: '项目名称' });
  assert.equal(await projectName.inputValue({ timeout: 3000 }), 'my-app');
  assert.match(await picker.innerText(), /本地 Git 仓库/);
  assert.match(await picker.innerText(), /connection.json/);
  assert(!(await picker.innerText()).includes('SWITCHBOARD_TEST_TOKEN'));
  for (const width of [1440, 1024, 390]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await picker.getByRole('button', { name: '接入此文件夹' }).scrollIntoViewIfNeeded();
    assert(await picker.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth));
    await page.screenshot({ path: '.switchboard/screenshots/enroll-' + width + '.png' });
  }
  await page.keyboard.press('Escape');
  assert.deepEqual(await readdir(fresh), ['.git']);
  await previewNew();
  await projectName.fill('我的新项目');
  const execute = service.execute.bind(service);
  service.execute = async (...args) => {
    if (args[1] === 'switchboard_get_project') throw new Error('simulated service interruption');
    return execute(...args);
  };
  try {
    await picker.getByRole('button', { name: '接入此文件夹' }).click();
    await picker.getByText(/服务端工具尚未核验/).waitFor();
  } finally { service.execute = execute; }
  await picker.getByRole('button', { name: '重新预览' }).click();
  await picker.getByText(/配置文件已写入/).waitFor();
  assert.equal(await projectName.count(), 0);
  await picker.getByRole('button', { name: '继续接入' }).click();
  await page.locator('#project-select option').filter({ hasText: '我的新项目' }).waitFor({ state: 'attached' });
  const projectId = await page.inputValue('#project-select');
  assert(projectId && projectId !== id);
  assert.match(await page.locator('#empty-canvas').innerText(), /客户端.*未核验/);
  await page.reload();
  await open.click();
  await picker.getByRole('button', { name: '查看最近项目 example/my-app' }).click();
  await picker.getByRole('button', { name: '打开已有项目' }).click();
  await page.locator('#project-select option[value="' + projectId + '"]').waitFor({ state: 'attached' });
  assert.deepEqual(errors, []);
  console.log('✓ 新目录预览、取消不写入、修改名称、工具检查中断后继续接入及刷新重开均在 Chromium 验证');
} finally {
  await browser?.close();
  server.close();
  await rm(soloRoot, { recursive: true, force: true });
  await rm(soloState, { recursive: true, force: true });
  await connection.client.unsafe('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
  await connection.client.end();
}
