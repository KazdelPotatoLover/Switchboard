import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { serve } from '@hono/node-server';
import { chromium } from 'playwright';
import postgres from 'postgres';
import { createApp } from '../src/app.js';
import type { Credential } from '../src/config.js';
import { connectDatabase } from '../src/db/client.js';
import { migrate } from '../src/db/migrate.js';
import { CollaborationService } from '../src/domain/service.js';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error('DATABASE_URL required');

const testSchema = `canvas_scale_${randomUUID().replaceAll('-', '')}`;
const admin = postgres(databaseUrl, { max: 1, onnotice: () => {} });
await admin.unsafe(`CREATE SCHEMA "${testSchema}"`);
const connection = connectDatabase(databaseUrl, testSchema);
const service = new CollaborationService(connection.db);
const repo = `canvas/${randomUUID()}`;
const humanToken = randomBytes(32).toString('hex');
const agentToken = randomBytes(32).toString('hex');
const credentials: Credential[] = [
  { member: 'lead', role: 'human', repo, token_hash: createHash('sha256').update(humanToken).digest('hex'), expires_at: new Date(Date.now() + 3600000).toISOString() },
  { member: 'alice', role: 'agent', repo, token_hash: createHash('sha256').update(agentToken).digest('hex'), expires_at: new Date(Date.now() + 3600000).toISOString() },
];
const human = { member: 'lead', role: 'human' as const, repo };
const alice = { member: 'alice', role: 'agent' as const, repo };

const server = serve({ fetch: createApp({ service, credentials: () => credentials }).fetch, hostname: '127.0.0.1', port: 0 });
if (!server.listening) await new Promise<void>(resolve => server.once('listening', resolve));
const address = server.address();
assert(address && typeof address !== 'string');
const baseUrl = `http://127.0.0.1:${address.port}`;

const browser = await chromium.launch();
const metrics: { count: number; viewport: string; layoutMs: number; avgDragFrameMs: number; maxDragFrameMs: number }[] = [];

try {
  await migrate(databaseUrl, testSchema);

  const projectsByCount = new Map<number, string>();
  for (const count of [5, 30, 100]) {
    const { project } = (await service.execute(human, 'switchboard_manage_project', {
      request_id: randomUUID(), operation: 'create', title: `Scale ${count}`,
    })) as { project: { id: string } };
    projectsByCount.set(count, project.id);
    const created: { id: string; session_id: string }[] = [];
    for (let i = 0; i < count; i++) {
      const mod = i < 3 || i % 3 === 0 ? 'src/auth/shared.ts' : i % 3 === 1 ? 'src/api/routes.ts' : 'src/ui/board.js';
      const began = (await service.execute(alice, 'switchboard_begin_work', {
        request_id: randomUUID(),
        project_id: project.id,
        conversation_key: randomUUID(),
        intent_key: randomUUID(),
        title: `Work #${i} (${mod.split('/')[1]})`,
        objective: `Handle task ${i}`,
        acceptance: [`Task ${i} done`],
        likely_scope: [mod],
      })) as { change: { id: string }; session_id: string };
      created.push({ id: began.change.id, session_id: began.session_id });
    }
    if (created.length >= 2) {
      await service.execute(alice, 'switchboard_record_relation', {
        request_id: randomUUID(),
        change_id: created[0]!.id,
        session_id: created[0]!.session_id,
        other_change_id: created[1]!.id,
        relation: 'intentional_parallel',
        rationale: 'Distinct endpoints in shared file',
        evidence: [{ description: 'Verified non-overlapping lines', command: 'npm test', result: 'passed' }],
      });
    }
  }

  for (const vp of [{ name: '1440px', width: 1440, height: 900 }, { name: '390px', width: 390, height: 844 }]) {
    const context = await browser.newContext({ viewport: { width: vp.width, height: vp.height } });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.goto(baseUrl);
    await page.locator('#token').fill(humanToken);
    await page.locator('#login-form button').click();
    await page.locator('#workspace').waitFor({ state: 'visible' });

    for (const count of [5, 30, 100]) {
      const pid = projectsByCount.get(count)!;
      const t0 = performance.now();
      await page.locator('#project-select').selectOption(pid);
      await page.locator('#status-bar').getByText(`进行中 ${count} ·`, { exact: false }).waitFor({ state: 'visible' });
      await page.locator(`[data-node-id="hub:src/auth/shared.ts"]`).waitFor({ state: 'attached' });
      const layoutMs = Number((performance.now() - t0).toFixed(1));

      if (count === 100) {
        await page.locator('#zoom-fit').click();
        const pct = parseInt(await page.locator('#zoom-level').innerText(), 10);
        assert(pct > 0 && pct < 25, 'Fit should zoom below 25% for 100 works');
      }
      // Verify hub click opens inspector with overlapping works
      await page.locator(`[data-node-id="hub:src/auth/shared.ts"]`).dispatchEvent('click');
      await page.locator('#drawer').waitFor({ state: 'visible' });
      assert.match(await page.locator('#drawer-title').innerText(), /src\/auth\/shared\.ts/);
      await page.locator('#drawer-close').click();

      // Measure real mouse drag frame timing on canvas concurrently while dragging
      const box = await page.locator('#graph-wrap').boundingBox();
      assert(box);
      const framePromise = page.evaluate(`new Promise(resolve => {
        const times = [];
        let last = performance.now();
        let n = 0;
        const step = () => {
          const now = performance.now();
          times.push(now - last);
          last = now;
          if (++n < 12) requestAnimationFrame(step);
          else resolve(times);
        };
        requestAnimationFrame(step);
      })`) as Promise<number[]>;
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      for (let step = 1; step <= 8; step++) {
        await page.mouse.move(box.x + box.width / 2 + step * 14, box.y + box.height / 2 + step * 8);
      }
      await page.mouse.up();
      const frameTimes = await framePromise;

      // Test module filter and search locate on 100-work graph
      if (count === 100) {
        await page.locator('#filter-module').selectOption('src/api');
        const filteredNodes = await page.locator('#canvas-a11y button[data-node-id^="work:"]').count();
        assert(filteredNodes > 0 && filteredNodes < 50, `Expected filtered module count < 50, got ${filteredNodes}`);
        await page.locator('#clear-filters').click();

        await page.locator('#canvas-search').fill('Work #42');
        await page.locator('#canvas-search').press('Enter');
        await page.locator('#drawer').waitFor({ state: 'visible' });
        assert.match(await page.locator('#drawer-title').innerText(), /Work #42/);
        await page.locator('#drawer-close').click();
        await page.locator('#clear-filters').click();
      }

      // Test fullscreen toggle on 390px mobile
      if (vp.name === '390px' && count === 30) {
        await page.locator('#zoom-full').click();
        assert(await page.locator('.stage-layout.full').isVisible());
        await page.locator('#zoom-full').click();
      }

      const avg = Number((frameTimes.reduce((a, b) => a + b, 0) / frameTimes.length).toFixed(1));
      const max = Number(Math.max(...frameTimes).toFixed(1));
      metrics.push({ count, viewport: vp.name, layoutMs, avgDragFrameMs: avg, maxDragFrameMs: max });
    }
    assert.deepEqual(errors, []);
    await context.close();
  }

  for (const m of metrics) {
    console.log(`✓ [${m.viewport}] ${m.count} works: switch+layout=${m.layoutMs}ms, avgFrame=${m.avgDragFrameMs}ms, maxFrame=${m.maxDragFrameMs}ms`);
  }
  console.log('ALL C CANVAS SCALE & NAVIGATION BROWSER CHECKS PASSED');
} finally {
  await browser.close();
  server.close();
  await connection.client.end();
  await admin.unsafe(`DROP SCHEMA IF EXISTS "${testSchema}" CASCADE`).catch(() => undefined);
  await admin.end();
}
