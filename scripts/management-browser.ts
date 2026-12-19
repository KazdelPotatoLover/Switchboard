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
const schema = `observe_ui_${randomUUID().replaceAll('-', '')}`;
const admin = postgres(process.env.DATABASE_URL, { max: 1, onnotice: () => {} });
await admin.unsafe(`CREATE SCHEMA "${schema}"`);
const connection = connectDatabase(process.env.DATABASE_URL, schema);
const service = new CollaborationService(connection.db);
const repo = `observe-ui/${randomUUID()}`, token = randomBytes(32).toString('hex');
const human = { member: 'lead', role: 'human' as const, repo };
const alice = { member: 'alice', role: 'agent' as const, repo };
const bob = { member: 'bob', role: 'agent' as const, repo };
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
  browser = await chromium.launch({ headless: true, executablePath: process.env.PREFLIGHT_CHROMIUM_PATH });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  // Reproduce LAN HTTP: getRandomValues exists, randomUUID is unavailable.
  await page.addInitScript(() => Object.defineProperty(crypto, 'randomUUID', { value: undefined, configurable: true }));
  const errors: string[] = [];
  page.on('pageerror', e => errors.push(e.message));

  await page.goto(`http://127.0.0.1:${address.port}`);
  await page.locator('#login-panel').waitFor({ state: 'visible' });
  await page.locator('#token').fill(token);
  await page.getByRole('button', { name: '进入观察台' }).click();
  await page.locator('#board').waitFor({ state: 'visible' });

  // Observation board has NO manual goal/task/milestone write controls.
  assert.equal(await page.locator('#new-goal, #goal-dialog, #new-milestone').count(), 0);
  assert.match(await page.locator('#goals').innerText(), /新建项目/);

  // Create project (with XSS payload and without planning_agents field).
  await page.locator('#new-project').click();
  const unsafeTitle = '"/><img src=x onerror=alert(1)> Core';
  await page.locator('#manage-heading').waitFor();
  assert.equal(await page.locator('#manage-planning_agents').count(), 0, 'Project dialog should not require planning_agents');
  await page.locator('#manage-form input[name=title]').fill(unsafeTitle);
  await page.locator('#manage-description').fill('Observation workspace');
  await page.locator('#manage-form .primary').click();
  await page.locator('#manage-dialog').waitFor({ state: 'hidden' });

  const p = (await service.project(human)).projects[0];
  assert(p);
  assert.equal(await page.locator('#project-select').inputValue(), p.id);
  assert.match(await page.locator('#goals').innerText(), /Antigravity/);

  // Quoted XSS attribute check & optimistic version conflict preserves input.
  await page.locator('#edit-project').click();
  assert.equal(await page.locator('#manage-form input[name=title]').inputValue(), unsafeTitle);
  assert.equal(await page.locator('#manage-dialog img').count(), 0);
  await service.execute(human, 'preflight_manage_project', {
    request_id: randomUUID(), operation: 'update', project_id: p.id, expected_version: p.version, description: 'Concurrent edit',
  });
  await page.locator('#manage-form input[name=title]').fill('Typed stale project name');
  await page.locator('#manage-form .primary').click();
  await page.locator('#manage-dialog .dialog-error').waitFor();
  assert.match(await page.locator('#manage-dialog .dialog-error').innerText(), /version/);
  assert.equal(await page.locator('#manage-form input[name=title]').inputValue(), 'Typed stale project name');
  await page.locator('#close-manage').click();

  // Two conversation-origin Agent works with overlapping scope trigger collision banner.
  const aliceWork = await service.execute(alice, 'preflight_begin_work', {
    request_id: randomUUID(), project_id: p.id, conversation_key: randomUUID(), intent_key: randomUUID(),
    title: 'Fix login timeout', objective: 'Prevent auth timeout', acceptance: ['Login under 2s'],
    likely_scope: ['src/auth/login.ts'],
  }) as BeginRes;
  const bobWork = await service.execute(bob, 'preflight_begin_work', {
    request_id: randomUUID(), project_id: p.id, conversation_key: randomUUID(), intent_key: randomUUID(),
    title: 'Add login telemetry', objective: 'Track login latency', acceptance: ['Metrics logged'],
    likely_scope: ['src/auth/login.ts', 'src/metrics.ts'],
  }) as BeginRes;

  const aliceClaim = await service.execute(alice, 'preflight_manage_claim', {
    request_id: randomUUID(), operation: 'claim', change_id: aliceWork.change.id, expected_version: aliceWork.change.version, session_id: aliceWork.session_id,
  }) as { change: Change; session_id: string; claim: typeof claims.$inferSelect };

  // Record user rejection feedback (reason=null) + adoption + proposed/confirmed collaboration.
  const { finding: rejection } = await service.execute(alice, 'preflight_record_feedback', {
    request_id: randomUUID(), change_id: aliceWork.change.id, session_id: aliceWork.session_id,
    content: 'Do not store session tokens in localStorage', reason: null,
    conditions: 'Browser login flow', basis: 'user_feedback', disposition: 'rejected',
  }) as { finding: { id: string } };
  await service.execute(bob, 'preflight_record_feedback_use', {
    request_id: randomUUID(), change_id: bobWork.change.id, session_id: bobWork.session_id,
    finding_id: rejection.id, outcome: 'adopted', rationale: 'Kept tokens in HttpOnly cookie',
  });
  await service.execute(alice, 'preflight_record_relation', {
    request_id: randomUUID(), change_id: aliceWork.change.id, session_id: aliceWork.session_id,
    other_change_id: bobWork.change.id, relation: 'collaborates', rationale: 'Split timeout fix and metrics',
  });

  await page.locator('#refresh').click();
  await page.locator('#collisions').waitFor({ state: 'visible' });
  assert.match(await page.locator('#collisions').innerText(), /src\/auth\/login\.ts/);
  assert.match(await page.locator('#goals').innerText(), /执行责任：alice/);
  assert.match(await page.locator('#relations-panel').innerText(), /待对方确认/);

  // Confirm collaboration from bob and verify status upgrades to confirmed.
  await service.execute(bob, 'preflight_record_relation', {
    request_id: randomUUID(), change_id: bobWork.change.id, session_id: bobWork.session_id,
    other_change_id: aliceWork.change.id, relation: 'collaborates', rationale: 'Agreed on split',
  });
  await page.locator('#refresh').click();
  await page.locator('#relations-panel').getByText('双方已确认').first().waitFor();

  // Verify negative findings card & filter.
  await page.locator('[data-finding-filter="negative"]').click();
  const findingsText = await page.locator('#findings').innerText();
  assert.match(findingsText, /用户反馈/);
  assert.match(findingsText, /已否定/);
  assert.match(findingsText, /未提供原因/);
  assert.match(findingsText, /Browser login flow/);
  assert.match(findingsText, /bob：已采用/);

  // Board view works cleanly.
  await page.locator('#work-view').selectOption('board');
  assert(await page.locator('#goals').isHidden());
  assert.match(await page.locator('#task-board').innerText(), /Fix login timeout/);
  await page.locator('#work-view').selectOption('list');

  // Runtime reliability projection auto-opens runtime details on unacked stop / heartbeat failure.
  const opened = await service.execute(alice, 'preflight_manage_session', {
    request_id: randomUUID(), operation: 'open', project_id: p.id, instance_id: randomUUID(),
  }) as { session: { id: string }; runtime: { instance_id: string; epoch: number } };
  const rtId = { session_id: opened.session.id, runtime_id: opened.runtime.instance_id, runtime_epoch: opened.runtime.epoch };
  await service.execute(alice, 'preflight_update_intent', {
    runtime_id: rtId.runtime_id, runtime_epoch: rtId.runtime_epoch, request_id: randomUUID(), goal_id: aliceWork.goal.id, expected_version: aliceWork.goal.version, plan_state: 'paused',
  });
  await page.locator('#refresh').click();
  await page.locator('#stop-controls').getByText(/执行停止尚未确认/).waitFor();
  const updates = await service.execute(alice, 'preflight_get_updates', rtId) as { updates: { delivery_id: string; action: string; entity_version: number }[] };
  const stop = updates.updates.find(u => u.action === 'goal.updated')!;
  await service.execute(alice, 'preflight_ack_updates', {
    ...rtId, request_id: randomUUID(), updates: [{ delivery_id: stop.delivery_id, outcome: 'stopped', observed_version: stop.entity_version }],
  });
  await page.locator('#refresh').click();
  await page.locator('#stop-controls').getByText(/适配器报告已停止/).waitFor();
  await connection.client`UPDATE session_runtimes SET expires_at=now()-interval '1 second' WHERE session_id=${opened.session.id}`;
  await service.maintain();
  await page.locator('#refresh').click();
  await page.locator('#runtimes').getByText(/心跳中断，执行状态未知/).waitFor();

  // Decision timeout projection.
  const proposal = await service.execute(alice, 'preflight_propose_decision', {
    request_id: randomUUID(), change_id: aliceWork.change.id, session_id: aliceClaim.session_id,
    question: 'Timeout projection', context: 'UI timeout fixture', category: 'unknown', urgency: 'blocking',
    options: [{ label: 'A', description: 'A' }, { label: 'B', description: 'B' }],
  }) as { decision: { id: string } };
  await connection.client`UPDATE decisions SET round_deadline_at=now()-interval '1 second' WHERE id=${proposal.decision.id}`;
  await service.maintain();
  await page.locator('#refresh').click();
  await page.getByText(/本轮等待答复已超时/).waitFor();

  // Desktop & mobile screenshots and overflow check.
  await mkdir('.preflight/screenshots', { recursive: true });
  await page.screenshot({ path: '.preflight/screenshots/observe-desktop.png', fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('#work-view').selectOption('board');
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'Mobile observation board overflows');
  await page.screenshot({ path: '.preflight/screenshots/observe-mobile.png', fullPage: true });

  assert.equal(await page.locator('#board img, #board svg, #board script').count(), 0);
  assert.deepEqual(errors, []);
  await page.locator('#logout').click();
  await page.locator('#login-panel').waitFor({ state: 'visible' });
  console.log('✓ Real Chromium: clean observation board, LAN UUID fallback, project create/conflict, collision banner, proposed->confirmed relations, negative feedback with null reason & adoption, runtime alerts, mobile layout and XSS escaping');
} finally {
  await browser?.close();
  await new Promise<void>(resolve => server.close(() => resolve()));
  await connection.client.end();
  await admin.unsafe(`DROP SCHEMA "${schema}" CASCADE`);
  await admin.end();
}
