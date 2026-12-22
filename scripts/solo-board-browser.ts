import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { serve } from '@hono/node-server';
import { chromium, type Browser } from 'playwright';
import { createApp } from '../src/app.js';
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
const app = createApp({ service, credentials: () => [{
  member: 'viewer', role: 'human', repo, token_hash: createHash('sha256').update(token).digest('hex'),
  expires_at: new Date(Date.now() + 600000).toISOString(),
}] });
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
    artifact_summary: phase === 'testing' ? { overall_passed: true, commands: [{ command_id: 'unit', passed: true, exit_code: 0 }] }
      : { verdict: outcome, summary: '仅供详情查看' },
  }));
  await connection.db.insert(t.workflowSteps).values([...steps].reverse());
  browser = await chromium.launch({ executablePath: process.env.SWITCHBOARD_CHROMIUM_PATH });
  const page = await browser.newPage();
  await page.goto('http://127.0.0.1:' + address.port);
  await page.fill('#token', token);
  await page.getByRole('button', { name: '进入画板' }).click();
  await page.locator('[data-node-id="work:' + change.id + '"]').waitFor({ state: 'attached' });
  await mkdir('.switchboard/screenshots', { recursive: true });
  for (const width of [1440, 1024, 390]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await page.screenshot({ path: '.switchboard/screenshots/solo-' + width + '.png' });
  }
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
  console.log('✓ 单人画板：1 项工作、3 个模型、5 个阶段、10 次尝试');
} finally {
  await browser?.close();
  server.close();
  await connection.client.unsafe('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
  await connection.client.end();
}
