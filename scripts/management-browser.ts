import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import postgres from 'postgres';
import { serve } from '@hono/node-server';
import { chromium, type Browser } from 'playwright';
import { createApp } from '../src/app.js';
import { connectDatabase } from '../src/db/client.js';
import { migrate } from '../src/db/migrate.js';
import { CollaborationService } from '../src/domain/service.js';
import type { Credential } from '../src/config.js';
import type { Change, claims } from '../src/db/schema.js';

if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL required');
const schema = `canvas_ui_${randomUUID().replaceAll('-', '')}`;
const admin = postgres(process.env.DATABASE_URL, { max: 1, onnotice: () => {} });
await admin.unsafe(`CREATE SCHEMA "${schema}"`);
const connection = connectDatabase(process.env.DATABASE_URL, schema);
const service = new CollaborationService(connection.db);
const repo = `canvas-ui/${randomUUID()}`, token = randomBytes(32).toString('hex');
const human = { member: 'lead', role: 'human' as const, repo };
const alice = { member: 'antigravity', role: 'agent' as const, repo };
const bob = { member: 'codex', role: 'agent' as const, repo };
const carol = { member: 'dsh', role: 'agent' as const, repo };
const credentials: Credential[] = [{
  ...human,
  token_hash: createHash('sha256').update(token).digest('hex'),
  expires_at: new Date(Date.now() + 3600000).toISOString(),
}];
const server = serve({ fetch: createApp({ service, credentials: () => credentials }).fetch, hostname: '127.0.0.1', port: 0 });
if (!server.listening) await new Promise<void>(resolve => server.once('listening', resolve));
const address = server.address();
assert(address && typeof address !== 'string');
let browser: Browser | undefined;

type BeginRes = { goal: { id: string; version: number }; change: Change; session_id: string };

try {
  await migrate(process.env.DATABASE_URL, schema);
  browser = await chromium.launch({ headless: true, executablePath: process.env.SWITCHBOARD_CHROMIUM_PATH });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  // Reproduce LAN HTTP: getRandomValues exists, randomUUID is unavailable.
  await page.addInitScript(() => Object.defineProperty(crypto, 'randomUUID', { value: undefined, configurable: true }));
  const errors: string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', msg => { if (msg.type() === 'error' && !/status of (401|409)/.test(msg.text())) errors.push(msg.text()); });

  await page.goto(`http://127.0.0.1:${address.port}`);
  await page.locator('#login-screen').waitFor({ state: 'visible' });
  // Only the static controls rendered before authentication may contain icons.
  const graphics = () => page.locator('#workspace img, #workspace script, #workspace svg').evaluateAll(nodes => nodes.map(n => n.outerHTML));
  const icons = await graphics();
  assert(icons.length && icons.every(s => s.startsWith('<svg ') && s.includes('class="glyph"')));
  await page.locator('#token').fill(token);
  await page.getByRole('button', { name: '进入画板' }).click();
  await page.locator('#workspace').waitFor({ state: 'visible' });

  // No manual planning controls; fresh workspace prompts to create a project.
  assert.equal(await page.locator('#new-goal, #goal-dialog, #new-milestone').count(), 0);
  assert.match(await page.locator('#empty-canvas').innerText(), /先建一个协作项目/);

  // Create project with XSS payload (and no planning_agents field).
  await page.locator('#new-project').click();
  const unsafeTitle = '"/><img src=x onerror=alert(1)> Core';
  await page.locator('#manage-heading').waitFor();
  assert.equal(await page.locator('#manage-planning_agents').count(), 0);
  await page.locator('#manage-form input[name=title]').fill(unsafeTitle);
  await page.locator('#manage-description').fill('Multi-agent collaboration canvas');
  await page.locator('#manage-form .primary').click();
  await page.locator('#manage-dialog').waitFor({ state: 'hidden' });

  const p = (await service.project(human)).projects[0];
  assert(p);
  // Saving closes the dialog before the new project's atlas has rendered.
  await page.locator(`#project-select option[value="${p.id}"]`).waitFor({ state: 'attached' });
  assert.equal(await page.locator('#project-select').inputValue(), p.id);
  assert.match(await page.locator('#empty-canvas').innerText(), /编程对话/);

  // Quoted XSS attribute escaping + version conflict preserves typed input.
  await page.locator('#edit-project').click();
  assert.equal(await page.locator('#manage-form input[name=title]').inputValue(), unsafeTitle);
  assert.equal(await page.locator('#manage-dialog img').count(), 0);
  await service.execute(human, 'switchboard_manage_project', {
    request_id: randomUUID(), operation: 'update', project_id: p.id, expected_version: p.version, description: 'Concurrent edit',
  });
  await page.locator('#manage-form input[name=title]').fill('Typed stale project name');
  await page.locator('#manage-form .primary').click();
  await page.locator('#manage-dialog .dialog-error').waitFor();
  assert.match(await page.locator('#manage-dialog .dialog-error').innerText(), /version/);
  assert.equal(await page.locator('#manage-form input[name=title]').inputValue(), 'Typed stale project name');
  await page.locator('#close-manage').click();

  // Three Agents collaborating via conversation entry!
  const agyWork = await service.execute(alice, 'switchboard_begin_work', {
    request_id: randomUUID(), project_id: p.id, conversation_key: randomUUID(), intent_key: randomUUID(),
    model_name: 'Gemini 2.5 Pro', title: '重构登录连接池与超时', objective: '避免高并发登录超时', acceptance: ['压测 < 2s'],
    likely_scope: ['src/auth/login.ts', 'src/db/pool.ts'],
  }) as BeginRes;
  const codexWork = await service.execute(bob, 'switchboard_begin_work', {
    request_id: randomUUID(), project_id: p.id, conversation_key: randomUUID(), intent_key: randomUUID(),
    model_name: 'GPT-5', title: '接入 SSO 刷新与埋点', objective: '记录登录延迟并支持无感续期', acceptance: ['埋点上报准确'],
    likely_scope: ['src/auth/login.ts', 'src/metrics.ts'],
  }) as BeginRes;
  const dshWork = await service.execute(carol, 'switchboard_begin_work', {
    request_id: randomUUID(), project_id: p.id, conversation_key: randomUUID(), intent_key: randomUUID(),
    model_name: 'Claude Sonnet 4', title: '补充登录回归测试夹具', objective: '覆盖超时与续期场景', acceptance: ['单测全绿'],
    likely_scope: ['tests/auth.test.ts'],
  }) as BeginRes;

  const agyClaim = await service.execute(alice, 'switchboard_manage_claim', {
    request_id: randomUUID(), operation: 'claim', change_id: agyWork.change.id, expected_version: agyWork.change.version, session_id: agyWork.session_id,
  }) as { change: Change; session_id: string; claim: typeof claims.$inferSelect };
  await service.execute(alice, 'switchboard_report_progress', {
    request_id: randomUUID(), change_id: agyClaim.change.id, session_id: agyClaim.session_id,
    lease_id: agyClaim.claim.id, lease_epoch: agyClaim.claim.epoch,
    expected_version: agyClaim.change.version, status: 'implementing', summary: '已定位连接泄漏点并重构 pool 释放逻辑',
  });

  // Relations: dsh depends_on antigravity; antigravity <-> codex confirmed collaboration.
  await service.execute(carol, 'switchboard_record_relation', {
    request_id: randomUUID(), change_id: dshWork.change.id, session_id: dshWork.session_id,
    other_change_id: agyWork.change.id, relation: 'depends_on', rationale: '等连接池接口稳定后补测试',
  });
  await service.execute(alice, 'switchboard_record_relation', {
    request_id: randomUUID(), change_id: agyWork.change.id, session_id: agyWork.session_id,
    other_change_id: codexWork.change.id, relation: 'collaborates', rationale: '我改连接池，Codex 负责埋点',
  });
  await service.execute(bob, 'switchboard_record_relation', {
    request_id: randomUUID(), change_id: codexWork.change.id, session_id: codexWork.session_id,
    other_change_id: agyWork.change.id, relation: 'collaborates', rationale: '确认分工',
  });

  // Negative user feedback (pitfall node) discovered by antigravity & adopted by codex!
  const { finding: rejection } = await service.execute(alice, 'switchboard_record_feedback', {
    request_id: randomUUID(), change_id: agyWork.change.id, session_id: agyWork.session_id,
    content: '不要把 Session Token 存进 localStorage', reason: null,
    conditions: '浏览器端登录态持久化', basis: 'user_feedback', disposition: 'rejected',
  }) as { finding: { id: string } };
  await service.execute(bob, 'switchboard_record_feedback_use', {
    request_id: randomUUID(), change_id: codexWork.change.id, session_id: codexWork.session_id,
    finding_id: rejection.id, outcome: 'adopted', rationale: '已改为 HttpOnly Cookie',
  });

  await page.locator('#refresh').click();
  await page.locator('#flow-canvas').waitFor({ state: 'visible' });
  await page.locator(`[data-node-id="work:${agyWork.change.id}"]`).waitFor({ state: 'attached' });
  await page.locator(`[data-node-id="pitfall:${rejection.id}"]`).waitFor({ state: 'attached' });

  const workLabel = await page.locator(`[data-node-id="work:${agyWork.change.id}"]`).textContent();
  assert.match(workLabel ?? '', /Gemini 2.5 Pro 负责/);
  assert(!workLabel?.includes('antigravity'));
  assert.match(await page.locator(`[data-node-id="pitfall:${rejection.id}"]`).textContent() ?? '', /Gemini 2.5 Pro/);
  await page.locator('#filter-member').selectOption('model:GPT-5');
  assert.equal(await page.locator('#canvas-a11y button[data-node-id^="work:"]').count(), 1);
  await page.locator('#clear-filters').click();
  await page.locator(`[data-node-id="work:${agyWork.change.id}"]`).waitFor({ state: 'attached' });

  // Verify floating collision chip + real pointer drag pan + wheel zoom on 2D Canvas.
  assert.match(await page.locator('#status-bar').innerText(), /范围重叠/);
  const canvasBox = await page.locator('#flow-canvas').boundingBox();
  assert(canvasBox && canvasBox.width > 400 && canvasBox.height > 300);
  await page.mouse.move(canvasBox.x + 120, canvasBox.y + 120);
  await page.mouse.down();
  await page.mouse.move(canvasBox.x + 260, canvasBox.y + 200, { steps: 8 });
  await page.mouse.up();
  await page.mouse.wheel(0, -120);
  await page.locator('#zoom-in').click();
  await page.locator('#zoom-out').click();
  await page.locator('#zoom-fit').click();
  for (const [width, height] of [[1440, 900], [390, 844]] as const) {
    await page.setViewportSize({ width, height });
    await page.locator('#zoom-full').click();
    await page.locator('#zoom-in').click({ timeout: 1500 });
    await page.locator('#zoom-full').click({ timeout: 1500 });
    assert.equal(await page.locator('#zoom-full').textContent(), '全屏');
  }
  await page.setViewportSize({ width: 1440, height: 900 });

  // Inspect pitfall node -> drawer shows null reason as 未提供原因 & adoption record.
  await page.locator(`[data-node-id="pitfall:${rejection.id}"]`).dispatchEvent('click');
  await page.locator('#drawer').waitFor({ state: 'visible' });
  const pitfallText = await page.locator('#drawer').innerText();
  assert.match(pitfallText, /用户反馈/);
  assert.match(pitfallText, /已否定/);
  assert.match(pitfallText, /未提供原因/);
  assert.match(pitfallText, /GPT-5：已采用/);

  // Inspect work node -> drawer shows confirmed collaboration + overlapping file highlight.
  await page.locator(`[data-node-id="work:${agyWork.change.id}"]`).dispatchEvent('click');
  const workText = await page.locator('#drawer').innerText();
  assert.match(workText, /Gemini 2.5 Pro/);
  assert.match(workText, /负责成员：antigravity/);
  assert.match(workText, /双方已确认/);
  assert.equal(await page.locator('#drawer .overlap-file').count(), 1);

  // Verify Onboarding / Findings / Activity drawers align cleanly with .topbar-right edges.
  for (const btnId of ['#btn-onboarding', '#btn-findings', '#btn-activity']) {
    await page.locator(btnId).click();
    await page.locator('#drawer').waitFor({ state: 'visible' });
    const [topBox, drawerBox] = await Promise.all([
      page.locator('.topbar-right').boundingBox(),
      page.locator('#drawer').boundingBox(),
    ]);
    assert(topBox && drawerBox);
    assert(Math.abs(topBox.x - drawerBox.x) <= 1, `${btnId} drawer left edge misaligned: ${topBox.x} vs ${drawerBox.x}`);
    assert(Math.abs((topBox.x + topBox.width) - (drawerBox.x + drawerBox.width)) <= 1, `${btnId} drawer right edge misaligned`);
  }
  await page.locator('#drawer-close').click();
  await mkdir('.switchboard/screenshots', { recursive: true });
  await page.screenshot({ path: '.switchboard/screenshots/canvas-desktop.png' });

  await page.locator('#btn-findings').click();
  await page.screenshot({ path: '.switchboard/screenshots/canvas-findings-aligned.png' });
  await page.locator('#findings .finding-summary').click();
  const { project: other } = await service.execute(human, 'switchboard_manage_project', {
    request_id: randomUUID(), operation: 'create', title: 'Other project',
  }) as { project: { id: string } };
  await page.locator('#refresh').click();
  await page.locator(`#project-select option[value="${other.id}"]`).waitFor({ state: 'attached' });
  assert.equal(await page.locator('#findings details[open]').count(), 1);
  await page.locator('#findings-change').selectOption(dshWork.change.id);
  await page.locator('#findings').getByText(/这项工作尚未共享发现/).waitFor();
  assert.equal(await page.locator(`[data-node-id="pitfall:${rejection.id}"]`).count(), 1);
  assert.equal(await page.locator('#findings-badge').textContent(), '1');
  await page.locator('#findings-change').selectOption('all');
  await page.locator('#findings .finding-summary').waitFor();

  await page.locator(`[data-node-id="work:${agyWork.change.id}"]`).dispatchEvent('click');
  await page.screenshot({ path: '.switchboard/screenshots/canvas-inspector.png' });

  // Runtime reliability alerts light up alert dot and render inside Activity drawer.
  const opened = await service.execute(alice, 'switchboard_manage_session', {
    request_id: randomUUID(), operation: 'open', project_id: p.id, instance_id: randomUUID(),
  }) as { session: { id: string }; runtime: { instance_id: string; epoch: number } };
  await connection.client`UPDATE session_runtimes SET expires_at=now()-interval '1 second' WHERE session_id=${opened.session.id}`;
  await service.maintain();
  await page.locator('#refresh').click();
  await page.locator('#runtime-alert-dot').waitFor({ state: 'visible' });
  await page.locator('#btn-activity').click();
  await page.locator('#runtimes').getByText(/心跳中断，执行状态未知/).waitFor();

  // Mobile layout check (no horizontal overflow).
  await page.locator('#drawer-close').click();
  await page.setViewportSize({ width: 390, height: 844 });
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'Mobile canvas overflows horizontally');
  await page.screenshot({ path: '.switchboard/screenshots/canvas-mobile.png' });

  assert.deepEqual(await graphics(), icons);
  assert.deepEqual(errors, []);

  // A successful project switch must not carry over the previous project's knowledge on error.
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.locator('#btn-findings').click();
  assert.equal(await page.locator('#findings .finding-card').count(), 1);
  await page.route(`**/api/v1/findings?*project_id=${other.id}`, route =>
    route.fulfill({ status: 503, json: { error: { message: 'Findings unavailable' } } }));
  await page.locator('#project-select').selectOption(other.id);
  await page.locator('#findings[data-state=error]').waitFor({ timeout: 3000 });
  assert.equal(await page.locator('#findings .finding-card').count(), 0);
  assert.match(await page.locator('#findings').innerText(), /Findings unavailable/);
  assert.equal(await page.locator('#connection').innerText(), '知识读取失败');
  await page.unroute(`**/api/v1/findings?*project_id=${other.id}`);
  await page.locator('#project-select').selectOption(p.id);
  await page.locator('#findings .finding-card').waitFor();

  // Hold a successful snapshot until logout has completed, then deliver it to the browser.
  await page.route('**/api/v1/atlas**', async route => {
    const response = await route.fetch();
    assert.equal(response.status(), 200);
    await page.locator('#logout').click();
    await page.locator('#login-screen').waitFor({ state: 'visible' });
    await route.fulfill({ response });
  }, { times: 1 });
  const delayed = page.waitForResponse(r => r.url().includes('/api/v1/atlas'));
  await page.locator('#refresh').click();
  await (await delayed).finished();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert(await page.locator('#workspace').isHidden());
  assert(await page.locator('#login-screen').isVisible());
  console.log('✓ Real Chromium flow canvas: 3-agent DAG, overlap/depends/collab/pitfall/adoption edges, zoom/fit, node inspector, runtime alert dot, LAN UUID fallback, XSS & mobile');
} finally {
  await browser?.close();
  await new Promise<void>(resolve => server.close(() => resolve()));
  await connection.client.end();
  await admin.unsafe(`DROP SCHEMA "${schema}" CASCADE`);
  await admin.end();
}
