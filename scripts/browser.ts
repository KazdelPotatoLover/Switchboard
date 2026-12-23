import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { serve } from '@hono/node-server';
import { chromium, type Browser } from 'playwright';
import postgres from 'postgres';
import { createApp } from '../src/app.js';
import { connectDatabase } from '../src/db/client.js';
import { migrate } from '../src/db/migrate.js';
import * as t from '../src/db/schema.js';
import { CollaborationService } from '../src/domain/service.js';
import type { Credential } from '../src/config.js';

if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required');
const testSchema = `browser_${randomUUID().replaceAll('-', '')}`;
const admin = postgres(process.env.DATABASE_URL, { max: 1, onnotice: () => {} });
await admin.unsafe(`CREATE SCHEMA "${testSchema}"`);
const connection = connectDatabase(process.env.DATABASE_URL, testSchema);
const repo = `browser/${randomUUID()}`;
const token = randomBytes(32).toString('hex');
const actor = { member: 'browser-agent', role: 'agent' as const, repo };
const peerActor = { member: 'browser-peer', role: 'agent' as const, repo };
type ReviewDecision = { id: string; version: number; status: string; options: { id: string; label: string }[] };
const reviewAction = 'switchboard_review_decision' as Parameters<CollaborationService['execute']>[1];
const credentials: Credential[] = [{
  member: 'team-lead', role: 'human', repo,
  token_hash: createHash('sha256').update(token).digest('hex'),
  expires_at: new Date(Date.now() + 600000).toISOString(),
}];
const service = new CollaborationService(connection.db);
const server = serve({ fetch: createApp({ service, credentials: () => credentials }).fetch, port: 0, hostname: '127.0.0.1' });
if (!server.listening) await new Promise<void>(resolve => server.once('listening', resolve));
const address = server.address();
assert(address && typeof address !== 'string');
let browser: Browser | undefined;

try {
  await migrate(process.env.DATABASE_URL, testSchema);
  browser = await chromium.launch({ headless: true, executablePath: process.env.SWITCHBOARD_CHROMIUM_PATH });
  const { goal } = await service.execute(actor, 'switchboard_register_goal', {
    request_id: randomUUID(), title: '修复登录超时', objective: '保持公共接口兼容', acceptance: ['相关测试通过'],
  }) as { goal: typeof t.goals.$inferSelect };
  const unsafeAgentType = '<svg onload=alert(1)> browser-test';
  const work = await service.execute(actor, 'switchboard_start_work', {
    request_id: randomUUID(), goal_id: goal.id, title: '调查登录异常', agent_type: unsafeAgentType, likely_scope: ['src/auth.ts'],
  }) as { change: t.Change; session_id: string };
  const unsafeFinding = '<img src=x onerror=alert(1)>\n保留换行与发现内容';
  await service.execute(actor, 'switchboard_publish_findings', {
    request_id: randomUUID(), change_id: work.change.id, session_id: work.session_id,
    findings: [{ kind: 'hypothesis', content: unsafeFinding, confidence: 0.42 }],
  });
  const peer = await service.execute(peerActor, 'switchboard_start_work', {
    request_id: randomUUID(), goal_id: goal.id, title: '验证兼容边界', agent_type: 'browser-test',
  }) as { change: t.Change; session_id: string };
  const { decision } = await service.execute(actor, 'switchboard_propose_decision', {
    request_id: randomUUID(), change_id: work.change.id, session_id: work.session_id,
    question: '是否调整公共错误格式？', context: '需要团队共同确认兼容边界', category: 'public_api_behavior',
    urgency: 'blocking', options: [{ label: 'A', description: '修改错误格式' }, { label: 'B', description: '保持兼容' }],
    recommendation: 'B', affected_change_ids: [peer.change.id],
  }) as { decision: ReviewDecision };

  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors: string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', msg => { if (msg.type() === 'error' && !msg.text().includes('401')) errors.push(msg.text()); });

  await page.goto(`http://127.0.0.1:${address.port}`);
  await page.locator('#login-screen').waitFor({ state: 'visible' });
  const graphics = () => page.locator('#workspace img, #workspace script, #workspace svg').evaluateAll(nodes => nodes.map(n => n.outerHTML));
  const icons = await graphics();
  assert(icons.length && icons.every(s => s.startsWith('<svg ') && s.includes('class="glyph"')));
  await page.locator('#token').fill(token);
  await page.getByRole('button', { name: '进入画板' }).click();
  await page.locator('#workspace').waitFor({ state: 'visible' });
  await page.locator('#flow-canvas').waitFor({ state: 'visible' });
  await page.locator(`[data-node-id="work:${work.change.id}"]`).waitFor({ state: 'attached' });

  // Observation canvas has no manual planning write controls & starts with drawer closed.
  assert.equal(await page.locator('#new-goal, #goal-dialog, #new-milestone').count(), 0);
  assert(await page.locator('#drawer').isHidden());

  // Open Knowledge drawer and verify XSS escaping, confidence, source IDs and scope switching.
  await page.locator('#btn-findings').click();
  await page.locator('#findings[data-state=ready]').waitFor();
  assert.equal(await page.locator('#findings-change').inputValue(), 'all');
  assert.equal(await page.locator('.finding-card').count(), 1);
  await page.locator('#findings-change').selectOption(work.change.id);
  await page.locator('#findings[data-state=ready]').waitFor();
  assert.equal(await page.locator('.finding-card').getAttribute('open'), null, 'Findings list cards start compact/collapsed');
  await page.locator('.finding-summary').click();
  assert.equal(await page.locator('.finding-content').textContent(), unsafeFinding);
  assert.match(await page.locator('.finding-card').innerText(), /置信度 42%/);
  const source = await page.locator('.finding-source').innerText();
  assert(source.includes('模型未上报 · 成员 browser-agent'));
  assert(source.includes(unsafeAgentType));
  assert((await page.locator('.finding-source dd').allTextContents()).includes(work.change.id));
  assert((await page.locator('.finding-source dd').allTextContents()).includes(work.session_id));
  assert.equal(await page.locator('#drawer img, #drawer script, #drawer svg').count(), 0);

  // Two-Agent negotiation lifecycle visible in Activity drawer & Work node inspector.
  const unsafeEvidence = '<svg onload=alert(1)> 协商验证证据';
  async function review(by: typeof actor, participating: { change: t.Change; session_id: string }, decisionId: string, stance: 'accept' | 'object', optionId?: string) {
    const snapshot = await service.project(by);
    const current = snapshot.decisions.find(d => d.id === decisionId);
    assert(current);
    return service.execute(by, reviewAction, {
      request_id: randomUUID(), change_id: participating.change.id, session_id: participating.session_id,
      decision_id: decisionId, expected_version: current.version, stance, ...(optionId ? { option_id: optionId } : {}),
      rationale: unsafeEvidence,
      evidence: { goal_alignment: '保持目标兼容', constraints_check: '<img src=x onerror=alert(1)> 核查边界', verification: unsafeEvidence },
    });
  }
  const chosen = decision.options.find(o => o.label === 'B');
  assert(chosen);
  await review(actor, work, decision.id, 'accept', chosen.id);
  await page.locator('#btn-activity').click();
  await page.locator('#refresh').click();
  const coordination = page.locator(`[data-decision="${decision.id}"]`);
  await page.getByText('已答复：模型未上报（同意）', { exact: true }).waitFor();
  assert.match(await coordination.innerText(), /待答复：验证兼容边界/);
  await coordination.locator('summary').first().click();
  assert((await coordination.innerText()).includes(unsafeEvidence));
  assert.equal(await coordination.locator('img, svg, script').count(), 0);

  await review(peerActor, peer, decision.id, 'accept', chosen.id);
  await page.locator('#refresh').click();
  await page.locator(`[data-decision="${decision.id}"][data-status=agent_resolved]`).waitFor();
  assert.match(await coordination.innerText(), /Agent 已达成一致：B/);

  // 3-round disagreement -> deferred isolation + input gap.
  const { decision: disagreement } = await service.execute(actor, 'switchboard_propose_decision', {
    request_id: randomUUID(), change_id: work.change.id, session_id: work.session_id,
    question: '普通实现分歧', context: '三轮后隔离推进', category: 'architecture_boundary', urgency: 'blocking',
    options: [{ label: 'A', description: '实现 A' }, { label: 'B', description: '实现 B' }], affected_change_ids: [peer.change.id],
  }) as { decision: ReviewDecision };
  for (let round = 1; round <= 3; round++) {
    await review(actor, work, disagreement.id, 'object');
    await review(peerActor, peer, disagreement.id, 'object');
  }
  const { decision: gap } = await service.execute(actor, 'switchboard_propose_decision', {
    request_id: randomUUID(), change_id: work.change.id, session_id: work.session_id,
    question: '缺少目标边界', context: '需要补充允许变更的目标范围', category: 'product_behavior', urgency: 'normal',
    authority: 'missing_information', options: [{ label: 'A', description: '范围 A' }, { label: 'B', description: '范围 B' }],
  }) as { decision: ReviewDecision };

  for (const status of ['implementing', 'verifying', 'completed']) {
    const current = (await service.project(peerActor)).changes.find(c => c.id === peer.change.id);
    assert(current);
    await service.execute(peerActor, 'switchboard_report_progress', {
      request_id: randomUUID(), change_id: peer.change.id, session_id: peer.session_id,
      expected_version: current.version, status, summary: '浏览器测试隔离证据记录',
      ...(status === 'completed' ? {
        verification: {
          head_sha: 'a'.repeat(40), command: 'browser isolation fixture', result: 'passed',
          criteria: [{ index: 0, passed: true, evidence: '测试隔离记录已验证' }],
          isolated_decisions: [{ decision_id: disagreement.id, mitigation: '保持独立边界', evidence: unsafeEvidence }],
        },
      } : {}),
    });
  }
  await page.locator('#refresh').click();
  await page.locator(`[data-decision="${disagreement.id}"][data-status=deferred]`).waitFor();
  assert.match(await page.locator(`[data-decision="${disagreement.id}"]`).innerText(), /建议隔离受影响工作/);
  await page.locator(`#input-gaps [data-decision="${gap.id}"][data-status=needs_input]`).waitFor();
  assert.equal(await page.locator('#drawer form').count(), 0);

  // Select peer work node -> verify isolated verification evidence in Node Inspector.
  await page.locator(`[data-node-id="work:${peer.change.id}"]`).dispatchEvent('click');
  await page.locator('.verification-box').waitFor({ state: 'visible' });
  assert.match(await page.locator('#drawer').innerText(), /已报告的隔离证据/);
  assert.equal(await page.locator('#drawer img, #drawer script, #drawer svg').count(), 0);

  // Escape closes drawer; XSS goal title renders safely with zero DOM injection.
  await page.keyboard.press('Escape');
  assert(await page.locator('#drawer').isHidden());
  await service.execute(actor, 'switchboard_register_goal', {
    request_id: randomUUID(), title: '<img src=x onerror=alert(1)> 新的计划目标', objective: '保留历史观察', acceptance: ['通过'],
  });
  await page.locator('#refresh').click();
  await page.locator('#canvas-a11y').getByText('<img src=x onerror=alert(1)>', { exact: false }).waitFor({ state: 'attached' });
  assert.deepEqual(await graphics(), icons);
  assert.equal(await page.evaluate(() => localStorage.length + sessionStorage.length), 0);

  await mkdir('.switchboard/screenshots', { recursive: true });
  await page.screenshot({ path: '.switchboard/screenshots/board-desktop.png' });
  await page.setViewportSize({ width: 390, height: 844 });
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'Mobile canvas overflows horizontally');
  await page.screenshot({ path: '.switchboard/screenshots/board-mobile.png' });

  await page.locator('#menu').click();
  await page.locator('#logout').click();
  await page.locator('#login-screen').waitFor({ state: 'visible' });
  assert.deepEqual(errors, []);
  console.log('✓ Real Chromium canvas: two-Agent consensus, deferred isolation, goal gaps, Findings drawer XSS/source/scopes, node inspector, mobile layout & logout');
} finally {
  await browser?.close();
  await new Promise<void>(resolve => server.close(() => resolve()));
  await connection.client.end();
  await admin.unsafe(`DROP SCHEMA "${testSchema}" CASCADE`);
  await admin.end();
}
