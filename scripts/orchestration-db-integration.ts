import assert from 'node:assert/strict';
import { defineAcceptance } from '../src/domain/acceptance.js';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { getRequestListener } from '@hono/node-server';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { AntigravityACPAdapter } from '../src/adapter/antigravity.js';
import { CodexAppServerAdapter } from '../src/adapter/codex-orchestration.js';
import { createApp } from '../src/app.js';
import { AccountService } from '../src/auth/accounts.js';
import { ProjectAccessService } from '../src/auth/projects.js';
import { connectDatabase } from '../src/db/client.js';
import { migrate } from '../src/db/migrate.js';
import { CollaborationService } from '../src/domain/service.js';
import { createDefaultOrchestrationConfig } from '../src/orchestration/config.js';
import { OrchestrationEngine } from '../src/orchestration/engine.js';
import { appendRunEvent, enqueueRunControlCommand } from '../src/orchestration/journal.js';
import { McpOrchestrationReporter } from '../src/orchestration/server-reporter.js';

const MOCK_ACP = resolve('tests/helpers/mock-acp-server.mjs');
const MOCK_CODEX = resolve('tests/helpers/mock-codex-server.mjs');

const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL required');

const schema = `orch_int_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
const instanceId = randomUUID();
const connection = connectDatabase(url, schema);

function makeTempRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'switchboard-orch-db-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src', 'app.ts'), 'export const fixed = false;\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir });
  return dir;
}

class BrowserJar {
  private cookies = new Map<string, string>();
  public csrf = '';
  constructor(private baseUrl: string) {}
  private cookieHeader() { return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; '); }
  async req(path: string, init: RequestInit = {}) {
    const headers = new Headers(init.headers ?? {});
    headers.set('Origin', this.baseUrl);
    if (this.cookies.size) headers.set('Cookie', this.cookieHeader());
    if (this.csrf && !['GET', 'HEAD'].includes((init.method ?? 'GET').toUpperCase())) {
      headers.set('X-CSRF-Token', this.csrf);
    }
    const res = await fetch(`${this.baseUrl}${path}`, { ...init, headers });
    const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    for (const sc of setCookies) {
      const [pair] = sc.split(';');
      const eqIdx = pair?.indexOf('=') ?? -1;
      if (eqIdx > 0) {
        const k = pair!.slice(0, eqIdx).trim();
        const v = pair!.slice(eqIdx + 1).trim();
        if (v) this.cookies.set(k, v);
        else this.cookies.delete(k);
        if (k === 'switchboard_csrf') this.csrf = v;
      }
    }
    const body = res.status === 304 ? null : await res.json().catch(() => null);
    const csrfFromBody = (body as { data?: { csrf_token?: string } } | null)?.data?.csrf_token;
    if (typeof csrfFromBody === 'string' && csrfFromBody) this.csrf = csrfFromBody;
    return { status: res.status, headers: res.headers, body };
  }
}

async function mcpCall<T>(client: Client, name: string, args: Record<string, unknown>): Promise<T> {
  const res = await client.callTool({ name, arguments: args });
  if (res.isError) {
    const text = (res.content as { text?: string }[])[0]?.text ?? '{}';
    const code = (JSON.parse(text) as { error?: { code?: string } }).error?.code ?? 'MCP_ERROR';
    throw new Error(code);
  }
  return (res.structuredContent as { data: T }).data;
}

const repo = makeTempRepo();
let server: ReturnType<typeof createServer> | null = null;

try {
  await connection.client.unsafe(`CREATE SCHEMA "${schema}"`);
  // B15: upgrade an actual pre-017 schema with an existing row, then replay migrations.
  await connection.client.begin(async tx=>{
    await tx.unsafe('CREATE TABLE schema_migrations (version INT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())');
    for (const file of readdirSync('migrations').filter(f=>/^\d+_.+\.sql$/.test(f)).sort()) {
      const version=Number(file.split('_')[0]);
      if (version>=17) continue;
      await tx.unsafe(readFileSync(join('migrations',file),'utf8'));
      await tx.unsafe('INSERT INTO schema_migrations(version) VALUES ($1)',[version]);
    }
    await tx.unsafe("INSERT INTO projects(id,repo,title) VALUES (gen_random_uuid(),'legacy/probe','fixture')");
    await tx.unsafe("INSERT INTO goals(id,project_id,repo,title,objective,acceptance,created_by) SELECT gen_random_uuid(),id,repo,'pre017','unchanged','[]','fixture' FROM projects WHERE repo='legacy/probe'");
  });
  await migrate(url, schema);
  await migrate(url, schema);
  const old=await connection.client.unsafe("SELECT objective,acceptance_contract FROM goals WHERE title='pre017'");
  assert.equal(old[0]?.objective,'unchanged');
  assert.equal(old[0]?.acceptance_contract,null);
  assert.equal((await connection.client.unsafe('SELECT version FROM schema_migrations WHERE version=17')).length,1);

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

  // Register Alice & Bob
  const invA = await accounts.createInviteTicket({ note: 'alice' });
  const invB = await accounts.createInviteTicket({ note: 'bob' });
  const aliceJar = new BrowserJar(baseUrl);
  const bobJar = new BrowserJar(baseUrl);

  assert.equal((await aliceJar.req('/auth/register', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ticket: invA.ticket, username: 'alice', display_name: 'Alice', password: 'StrongPassword#123' }),
  })).status, 201);
  assert.equal((await bobJar.req('/auth/register', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ticket: invB.ticket, username: 'bob', display_name: 'Bob', password: 'StrongPassword#456' }),
  })).status, 201);

  // Alice creates shared project S & invites Bob
  const projRes = await aliceJar.req('/api/v1/projects', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Shared S', repo: 'org/shared-repo' }),
  });
  assert.equal(projRes.status, 201);
  const projectId = (projRes.body as { data: { project: { id: string } } }).data.project.id;

  const invProj = await aliceJar.req(`/api/v1/projects/${projectId}/invitations`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'bob' }),
  });
  const invitationId = (invProj.body as { data: { invitation: { id: string } } }).data.invitation.id;
  assert.equal((await bobJar.req(`/api/v1/me/invitations/${invitationId}/accept`, { method: 'POST' })).status, 200);

  // Alice issues Agent credential
  const credRes = await aliceJar.req(`/api/v1/projects/${projectId}/credentials`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ label: 'alice-orch', expires_in_days: 30 }),
  });
  assert.equal(credRes.status, 201);
  const aliceToken = (credRes.body as { data: { token: string } }).data.token;

  // Alice's entry agent registers work + records a historical negative feedback (T08)
  const entryClient = new Client({ name: 'entry-client', version: '0.1.0' });
  await entryClient.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${aliceToken}` } },
  }));

  const priorWork = await mcpCall<{ session_id: string; change: { id: string } }>(entryClient, 'switchboard_begin_work', {
    request_id: randomUUID(),
    project_id: projectId,
    conversation_key: randomUUID(),
    intent_key: randomUUID(),
    title: 'Prior auth timeout research',
    objective: 'Investigate legacy token compatibility',
    acceptance: ['Keep v1 protocol compatible'],
    agent_type: 'codex-chat',
    likely_scope: ['src/app.ts'],
  });
  const fbRes = await mcpCall<{ finding: { id: string } }>(entryClient, 'switchboard_record_feedback', {
    request_id: randomUUID(),
    change_id: priorWork.change.id,
    session_id: priorWork.session_id,
    content: 'Legacy clients require keeping fixed export shape compatible',
    reason: 'User stated old v1 clients cannot upgrade immediately',
    conditions: 'Applies only to v1 API surface in this project',
    basis: 'user_feedback',
    disposition: 'rejected',
  });
  const priorFindingId = fbRes.finding.id;

  const work = await mcpCall<{ session_id: string; goal: { id: string; definition_version: number }; change: { id: string; version: number } }>(
    entryClient,
    'switchboard_begin_work',
    {
      request_id: randomUUID(),
      project_id: projectId,
      conversation_key: randomUUID(),
      intent_key: randomUUID(),
      title: 'Fix login timeout via orchestration',
      objective: 'Fix timeout while keeping existing v1 API compatible',
      acceptance: ['src/app.ts exports fixed = true and unit test passes'],
      agent_type: 'codex-chat',
      likely_scope: ['src/app.ts'],
    },
  );

  // Run full OrchestrationEngine connected via real McpOrchestrationReporter
  const cfg = createDefaultOrchestrationConfig();
  cfg.enabled = true;
  cfg.test_commands = [{
    id: 'unit',
    label: 'Unit check',
    command: process.execPath,
    args: ['-e', 'const fs=require("fs"); if(!fs.readFileSync("src/app.ts","utf8").includes("fixed = true")) process.exit(1);'],
    timeout_seconds: 15,
    env_allowlist: [],
  }];
  cfg.default_test_command_ids = ['unit'];

  const acpScriptFile = join(repo, '.switchboard', 'mock-acp-script.json');
  mkdirSync(join(repo, '.switchboard'), { recursive: true, mode: 0o700 });
  writeFileSync(acpScriptFile, JSON.stringify({
    responses: [
      {
        summary: 'Neon plan referencing prior v1 constraint',
        steps: [{ id: 's1', title: 'Update app.ts', description: 'Set fixed = true', expected_files: ['src/app.ts'], depends_on: [] }],
        expected_files: ['src/app.ts'],
        risks: ['Keep v1 export'],
        verification_plan: [{ criterion_index: 0, method: 'Run unit check', test_command_id: 'unit' }],
        referenced_feedback_ids: [priorFindingId],
        open_questions: [],
      },
      {
        summary: 'Hydrogen applied fix while preserving v1 export',
        changed_files_claimed: ['src/app.ts'],
        unresolved_items: [],
        used_feedback: [{ finding_id: priorFindingId, outcome: 'adopted', reason: 'Preserved v1 export signature per user constraint' }],
        recommended_test_ids: ['unit'],
        addressed_issue_ids: [],
      },
    ],
  }), 'utf8');

  const acp = new AntigravityACPAdapter({
    binary: process.execPath,
    args: [MOCK_ACP],
    env: {
      MOCK_ACP_SCRIPT_FILE: acpScriptFile,
      MOCK_ACP_EDIT_FILE: 'src/app.ts',
      MOCK_ACP_EDIT_CONTENT: 'export const fixed = true;\n',
    },
  });
  const codex = new CodexAppServerAdapter({
    binary: process.execPath,
    args: [MOCK_CODEX],
    env: { MOCK_CODEX_SCENARIO: 'audit_pass' },
  });
  const reporter = new McpOrchestrationReporter({
    version: 1,
    server_url: `${baseUrl}/mcp`,
    project_id: projectId,
    repo: 'org/shared-repo',
    member: 'alice',
    token_env_var: 'SWITCHBOARD_AGENT_TOKEN',
  }, aliceToken);

  const engine = new OrchestrationEngine(cfg, { antigravity: acp, codex }, reporter);
  let checkedFencing = false;

  const { journal, delivery } = await engine.run({
    repoRoot: repo,
    requirement: {
      project_id: projectId,
      goal_id: work.goal.id,
      change_id: work.change.id,
      title: 'Fix login timeout via orchestration',
      objective: 'Fix timeout while keeping existing v1 API compatible',
      acceptance: [{ index: 0, text: 'src/app.ts exports fixed = true and unit test passes' }],
      prohibited_changes: ['Do not break v1 export'],
      allowed_write_paths: ['src'],
      requirement_version: work.goal.definition_version,
      related_work_ids: [],
      relevant_feedback: [],
    },
    afterStepHook: async (phase, j) => {
      if (phase === 'planning' && !checkedFencing) {
        checkedFencing = true;
        const view = await aliceJar.req('/api/v1/atlas?project_id=' + projectId);
        const atlas = (view.body as { data: { changes: { id: string; model_name?: string; orchestration?: { state: string } }[] } }).data;
        const card = atlas.changes.find(c => c.id === work.change.id);
        assert.equal(card?.model_name, 'Gemini Neon', '规划阶段的已确认模型必须进入画板');
        assert.equal(card?.orchestration?.state, 'planning');
        assert.equal(atlas.changes.find(c => c.id === priorWork.change.id)?.orchestration, undefined);
        // 1. Duplicate run registration on same change must fail with RUN_ALREADY_ACTIVE
        await assert.rejects(
          mcpCall(entryClient, 'switchboard_report_run', {
            request_id: randomUUID(),
            operation: 'register',
            run_id: randomUUID(),
            change_id: work.change.id,
            template: 'standard',
            base_sha: j.base_sha,
          }),
          /RUN_ALREADY_ACTIVE/,
        );
        // 2. Event sequence gap must fail with EVENT_SEQ_GAP (passing active owning session & runtime fence per Section 7.2)
        const [rtRow] = await connection.client`SELECT instance_id, epoch FROM session_runtimes WHERE session_id = ${j.executor_session_id}`;
        await assert.rejects(
          mcpCall(entryClient, 'switchboard_report_run', {
            request_id: randomUUID(),
            operation: 'update',
            run_id: j.run_id,
            change_id: work.change.id,
            session_id: j.executor_session_id,
            runtime_id: rtRow!.instance_id,
            runtime_epoch: Number(rtRow!.epoch),
            run_epoch: j.run_epoch,
            control_version: j.control_version,
            events: [{ seq: j.last_event_seq + 50, event_type: 'bad.gap', source: 'test', payload: {} }],
          }),
          /EVENT_SEQ_GAP/,
        );
      }
    },
  });
  await engine.dispose();

  assert.equal(checkedFencing, true);
  assert.equal(journal.state, 'completed');
  assert.equal(delivery.audit_verdict, 'pass');

  // Verify REST endpoints: list, detail + ETag 304, stats, and Bob privacy boundary (T06)
  const listRes = await aliceJar.req(`/api/v1/projects/${projectId}/runs`);
  assert.equal(listRes.status, 200);
  const runs = (listRes.body as { data: { runs: { id: string; state: string }[] } }).data.runs;
  assert.equal(runs.length, 1);
  assert.equal(runs[0]?.id, journal.run_id);
  assert.equal(runs[0]?.state, 'completed');

  const detailRes = await aliceJar.req(`/api/v1/projects/${projectId}/runs/${journal.run_id}`);
  assert.equal(detailRes.status, 200);
  const etag = detailRes.headers.get('etag');
  assert.ok(etag);
  const detailText = JSON.stringify(detailRes.body);
  assert.ok(!detailText.includes(repo), 'Web response must never leak local absolute repo path');

  const cachedRes = await aliceJar.req(`/api/v1/projects/${projectId}/runs/${journal.run_id}`, {
    headers: { 'If-None-Match': etag! },
  });
  assert.equal(cachedRes.status, 304);

  // Bob (member of shared project S, NOT initiator of Alice's personal run) cannot view detailed run report
  const bobDetailRes = await bobJar.req(`/api/v1/projects/${projectId}/runs/${journal.run_id}`);
  assert.equal(bobDetailRes.status, 403);

  // Stats endpoint reports real numbers and null API cost (never fabricated 0)
  const statsRes = await aliceJar.req(`/api/v1/projects/${projectId}/orchestration/stats`);
  assert.equal(statsRes.status, 200);
  const stats = (statsRes.body as { data: { total_runs: number; completed_runs: number; first_pass_rate: number; models: { model_label: string; api_cost_usd: number | null }[] } }).data;
  assert.equal(stats.total_runs, 1);
  assert.equal(stats.completed_runs, 1);
  assert.equal(stats.first_pass_rate, 1);
  assert.ok(stats.models.some(m => m.model_label === 'Gemini Neon' && m.api_cost_usd === null));
  assert.ok(stats.models.some(m => m.model_label === 'Gemini Hydrogen'));
  assert.ok(stats.models.some(m => m.model_label === 'gpt-5'));
  assert.equal(stats.models.length, 3, '本地测试不得计入模型统计');

  // Verify T08 long-term memory feedback adoption was persisted to findings!
  const findingsRes = await aliceJar.req(`/api/v1/findings?scope=project&project_id=${projectId}`);
  const findings = (findingsRes.body as { data: { findings: { id: string; uses: { outcome: string }[] }[] } }).data.findings;
  const priorFinding = findings.find(f => f.id === priorFindingId);
  assert.ok(priorFinding?.uses.some(u => u.outcome === 'adopted'), 'Expected adopted feedback use record');

  // Reproduce a verified planner followed by a failed session/new in the next epoch.
  const interrupted = await mcpCall<{ change: { id: string } }>(entryClient, 'switchboard_begin_work', {
    request_id: randomUUID(), project_id: projectId, conversation_key: randomUUID(), intent_key: randomUUID(),
    title: 'Planner attribution', objective: 'Check planner attribution after reconnect', acceptance: ['Keep verified identity'],
  });
  const probe = (env: Record<string, string>, limit: number) => new OrchestrationEngine({ ...cfg,
    budgets: { ...cfg.budgets, max_model_tasks: limit },
    resilience: { ...cfg.resilience, max_retries: 0, session_ms: 200 } }, {
    antigravity: new AntigravityACPAdapter({ binary: process.execPath, args: [MOCK_ACP], env }),
  }, reporter);
  const firstProbe = probe({ MOCK_ACP_FAULT: 'eof', MOCK_ACP_ONCE: join(repo, '.switchboard', 'planner-eof') }, 1);
  const slowProbe = probe({ MOCK_ACP_SESSION_DELAY: '600' }, 5);
  try {
    const first = await firstProbe.run({ repoRoot: repo, projectId, changeId: interrupted.change.id });
    assert.equal(first.journal.steps[0]?.failure_code, 'stream_eof');
    const resumed = await slowProbe.resume({ repoRoot: repo, runId: first.journal.run_id });
    assert.equal(resumed.journal.steps.at(-1)?.failure_code, 'session_timeout');
    const detail = await aliceJar.req('/api/v1/projects/' + projectId + '/runs/' + first.journal.run_id);
    const updated = (detail.body as { data: { run: { budget: { max_model_tasks: number }; budget_usage: { model_tasks: number } } } }).data.run;
    assert.equal(updated.budget.max_model_tasks, 5, '服务端显示恢复时的新上限');
    assert.equal(updated.budget_usage.model_tasks, 1, '修改上限不重置已用次数');
    const view = await aliceJar.req('/api/v1/atlas?project_id=' + projectId);
    const atlas = (view.body as { data: { changes: { id: string; model_name?: string; orchestration?: { state: string; model_source: string } }[] } }).data;
    const card = atlas.changes.find(c => c.id === interrupted.change.id);
    assert.equal(card?.model_name, 'Gemini Neon');
    assert.equal(card?.orchestration?.state, 'waiting_input');
    assert.equal(card?.orchestration?.model_source, 'last_verified');
    const current = await aliceJar.req('/api/v1/projects/' + projectId + '/orchestration/stats');
    const neon = (current.body as { data: { models: { model_label: string; invocations: number }[] } }).data.models.find(m => m.model_label === 'Gemini Neon');
    assert.equal(neon?.invocations, 2, '只计规划与 EOF 两次实际派发，握手失败不算调用');
  } finally { await Promise.all([firstProbe.dispose(), slowProbe.dispose()]); }

  const intake = {
    acceptance_contract: defineAcceptance(['新增 clamp','补充测试','不合并、不推送'],'本地候选',undefined,['src'])!,
    request_id: randomUUID(), project_id: projectId, conversation_key: randomUUID(), intent_key: randomUUID(),
    title: '本地候选', objective: '新增 clamp 并补充测试，只交付本地候选', acceptance: ['新增 clamp','补充测试','不合并、不推送'],
    likely_scope: ['src/app.ts'],
  };
  const register = () => mcpCall<{ change: { id: string }; goal: { id: string; version: number } }>(entryClient,'switchboard_begin_work', intake);
  const gap = await register();
  assert.equal((await register()).change.id, gap.change.id);
  // B12: a generic snapshot must not smuggle an online run through the v2 endpoint.
  for (const config_snapshot of [{restricted_transport:'online_proposal'}, {evidence_version:3}]) {
    await assert.rejects(mcpCall(entryClient,'switchboard_report_run',{operation:'register',request_id:randomUUID(),
      run_id:randomUUID(),change_id:gap.change.id,acceptance_protocol:2,template:'standard',base_sha:journal.base_sha,
      config_snapshot}),/VERIFICATION_REQUIRED/);
  }
  await assert.rejects(mcpCall(entryClient,'switchboard_update_intent', { request_id: randomUUID(), goal_id: gap.goal.id,
    expected_version: gap.goal.version, conversation_key: randomUUID(), correction_reason: '模拟纠正', objective: '改写' }), /FORBIDDEN/);
  cfg.test_commands[0]!.covers_all_criteria = true;
  cfg.providers.antigravity!.isolated_stdio_module = MOCK_ACP;
  cfg.providers.codex!.isolated_stdio_module = MOCK_CODEX;
  const replay = new OrchestrationEngine(cfg, {
    antigravity: new AntigravityACPAdapter({ binary: process.execPath, args: [MOCK_ACP], env: {
      MOCK_ACP_EDIT_FILE: 'src/app.ts', MOCK_ACP_EDIT_CONTENT: 'export const fixed = true;',
    } }),
    codex: new CodexAppServerAdapter({ binary: process.execPath, args: [MOCK_CODEX], env: { MOCK_CODEX_SCENARIO: 'legacy_gap' } }),
  }, reporter);
  try {
    const { journal: first } = await replay.run({ repoRoot: repo, projectId, changeId: gap.change.id });
    assert.equal(first.state, 'waiting_input', first.waiting_reason ?? '');
    assert.equal(first.evidence?.length,4,first.waiting_reason ?? '');
    const { journal: next } = await replay.resume({ repoRoot: repo, runId: first.run_id });
    const inspected = await reporter.inspectRun({ runId: next.run_id, changeId: gap.change.id });
    assert.deepEqual([inspected.run?.state, inspected.change.status], ['waiting_input','verifying']);
    assert.deepEqual([first.budget_usage.model_tasks,next.budget_usage.model_tasks], [4,4]);
    assert.deepEqual(next.steps.map(s => s.phase), ['planning','plan_review','implementing','testing','code_review']);
    const rows = next.steps.find(s => s.phase === 'testing')!.artifact_summary.criteria_evidence as { command_id: string }[];
    assert.deepEqual(rows.map(r => r.command_id), ['unit','unit']);
    assert.equal(next.acceptance_contract?.rules.length,4);
    const notes=await connection.client`SELECT kind,content FROM findings WHERE change_id=${gap.change.id} AND conditions LIKE 'workflow:v2:%'`;
    assert.equal(notes.length,1,'T25: 相同判断重放不应重复写入');
    assert.equal(notes[0]!.kind,'hypothesis');
    assert.ok(!JSON.stringify(notes).includes('提供执行期间记录'));
    await assert.rejects(connection.client`INSERT INTO workflow_evidence(project_id,run_id,rule_id,evidence_id,record)
      VALUES (${randomUUID()},${next.run_id},'guard',${randomUUID()},'{}')`, { code: '23503' });
  } finally { await replay.dispose(); }
  const decision={...intake,request_id:randomUUID(),conversation_key:randomUUID(),intent_key:randomUUID(),title:'反向区间',objective:'decision_probe'};
  const original=await mcpCall<{change:{id:string};goal:{id:string}}>(entryClient,'switchboard_begin_work',decision);
  const deciding=new OrchestrationEngine(cfg,undefined,reporter);
  try {
    const {journal}=await deciding.run({repoRoot:repo,projectId,changeId:original.change.id});
    assert.equal(journal.state,'waiting_input');
    assert.match(journal.waiting_reason ?? '',/反向区间应报错还是交换上下界/);
    enqueueRunControlCommand(repo,journal.run_id,{action:'correct',id:randomUUID(),expected_control_version:journal.control_version,
      reason:'用户选择反向区间报错',applied:false,created_at:new Date().toISOString(),
      correction:{conversation_key:decision.conversation_key,objective:'反向区间报错',replan:true}});
    const {journal:after}=await deciding.resume({repoRoot:repo,runId:journal.run_id});
    assert.equal(after.state,'completed',after.waiting_reason ?? after.failure_reason ?? 'A14');
    assert.equal(after.run_id,journal.run_id);
    assert.equal(after.goal_id,original.goal.id);
    assert.equal(after.change_id,original.change.id);
    assert.equal(after.requirement_version,journal.requirement_version+1);
    assert.equal(after.task_definition_version,journal.task_definition_version+1);
    assert.equal(after.steps.filter(s=>s.phase==='code_review').length,2);
    const [history]=await connection.client`SELECT policy_history FROM workflow_runs WHERE id=${after.run_id}`;
    assert.equal(history?.policy_history.length,2);
  } finally { await deciding.dispose(); }
  for (const fault of ['before_audit','before_import']) {
    const work=await mcpCall<{change:{id:string}}>(entryClient,'switchboard_begin_work',{
      ...intake,request_id:randomUUID(),conversation_key:randomUUID(),intent_key:randomUUID(),title:'断连测试',objective:'验证本地候选',
    });
    const inspect=reporter.inspectRun.bind(reporter),sync=reporter.syncRunUpdate.bind(reporter);
    const engine=new OrchestrationEngine(cfg,undefined,reporter);
    let disconnected=false,trigger=false;
    try {
      reporter.inspectRun=async args=>{
        if (trigger) { disconnected=true; throw new Error('ECONNRESET: A09 before audit'); }
        return inspect(args);
      };
      reporter.syncRunUpdate=async (journal,step,lease)=>{
        if (fault==='before_import' && journal.state==='implementing' && journal.steps.some(s=>s.phase==='implementing' &&
          journal.events.some(e=>e.event_type==='policy.tool' && e.payload.step_id===s.id))) {
          disconnected=true;
          throw new Error('ECONNRESET: A09 before import');
        }
        await sync(journal,step,lease);
      };
      const {journal}=await engine.run({repoRoot:repo,projectId,changeId:work.change.id,afterStepHook(phase){
        if (fault==='before_audit' && phase==='testing') trigger=true;
      }});
      assert.ok(disconnected,fault);
      assert.notEqual(journal.state,'completed',fault);
      assert.ok(!journal.steps.some(s=>s.phase==='code_review'),fault);
      if (fault==='before_import') assert.equal(execFileSync('git',['status','--porcelain'],{cwd:journal.worktree_path!,encoding:'utf8'}),'');
    } finally { reporter.inspectRun=inspect; reporter.syncRunUpdate=sync; await engine.dispose(); }
  }
  for (const fault of ['pause','cancel','late_edit','violation'] as const) {
    const work=await mcpCall<{change:{id:string}}>(entryClient,'switchboard_begin_work',{
      ...intake,request_id:randomUUID(),conversation_key:randomUUID(),intent_key:randomUUID(),title:'事件屏障',objective:'manifest_probe',
    });
    const sync=reporter.syncRunUpdate.bind(reporter),complete=reporter.completeRunAtomically.bind(reporter);
    const engine=new OrchestrationEngine(cfg,undefined,reporter);
    let fired=false;
    try {
      reporter.syncRunUpdate=async (journal,step,lease)=>{
        await sync(journal,step,lease);
        if (fired) return;
        if ((fault==='pause' || fault==='cancel') && journal.collections?.[0]?.result==='pending') {
          fired=true;
          enqueueRunControlCommand(repo,journal.run_id,{action:fault,id:randomUUID(),expected_control_version:journal.control_version,
            reason:'A09 checkpoint',applied:false,created_at:new Date().toISOString()});
        }
        if (fault==='late_edit' && journal.state==='finalizing') {
          fired=true;
          writeFileSync(join(journal.worktree_path!,'src/app.ts'),'export const fixed = false; // stale');
        }
      };
      reporter.completeRunAtomically=async p=>{
        if (fault==='violation') {
          fired=true;
          appendRunEvent(p.journal,'policy.violated','local_executor',{result:'no_push',candidate_sha:p.journal.candidate_sha});
          await sync(p.journal);
        }
        return complete(p);
      };
      const {journal}=await engine.run({repoRoot:repo,projectId,changeId:work.change.id});
      assert.ok(fired,journal.waiting_reason ?? journal.failure_reason ?? fault);
      assert.notEqual(journal.state,'completed',fault);
      assert.ok(!journal.events.some(e => e.event_type === 'run.completed'), fault);
      const early = await connection.client`SELECT seq FROM workflow_events WHERE run_id=${journal.run_id} AND event_type='run.completed'`;
      assert.equal(early.length, 0, fault);
      const inspection=await reporter.inspectRun({runId:journal.run_id,changeId:work.change.id});
      assert.notEqual(inspection.change.status,'completed',fault);
      if (fault==='pause' || fault==='cancel') {
        assert.equal(journal.collections?.[0]?.result,'pending');
        assert.equal(journal.budget_usage.model_tasks,4);
        if (fault==='cancel') assert.equal(journal.state,'cancelled');
        else {
          await engine.dispose();
          const restarted=new OrchestrationEngine(cfg,undefined,reporter);
          try {
            const {journal:next}=await restarted.resume({repoRoot:repo,runId:journal.run_id});
            assert.equal(next.state,'completed',next.waiting_reason ?? next.failure_reason ?? fault);
            assert.equal(next.collections?.length,1);
            assert.equal(next.budget_usage.model_tasks,5);
            assert.equal(next.steps.filter(s=>s.phase==='implementing').length,1);
            assert.equal(next.steps.filter(s=>s.phase==='testing').length,1);
          } finally { await restarted.dispose(); }
        }
      }
    } finally { reporter.syncRunUpdate=sync; reporter.completeRunAtomically=complete; await engine.dispose(); }
  }
  const okWork=await mcpCall<{change:{id:string}}>(entryClient,'switchboard_begin_work',{
    ...intake,request_id:randomUUID(),conversation_key:randomUUID(),intent_key:randomUUID(),title:'受控验证',objective:'验证本地候选',
  });
  const complete=reporter.completeRunAtomically.bind(reporter);
  let rejected=0;
  reporter.completeRunAtomically=async p=>{
    const j=p.journal;
    const [rt]=await connection.client`SELECT instance_id, epoch FROM session_runtimes WHERE session_id = ${j.executor_session_id}`;
    const criteria=[0,1,2].map(index=>({index,passed:true,evidence:'unit'}));
    const verification={head_sha:j.candidate_sha,command:'unit',result:'passed',definition_version:j.task_definition_version,goal_definition_version:j.requirement_version,criteria};
    for (const v of [verification,{...verification,criteria:[criteria[0],criteria[0],criteria[1]]},
      {...verification,rule_refs:j.evidence!.map(e=>({rule_id:e.rule_id,evidence_id:randomUUID()}))}]) {
      await assert.rejects(mcpCall(entryClient,'switchboard_report_run',{
        operation:'complete',request_id:randomUUID(),run_id:j.run_id,change_id:j.change_id,session_id:j.executor_session_id,
        runtime_id:rt!.instance_id,runtime_epoch:Number(rt!.epoch),lease_id:p.lease.lease_id,lease_epoch:p.lease.lease_epoch,
        run_epoch:j.run_epoch,control_version:j.control_version,candidate_sha:j.candidate_sha,candidate_branch:j.candidate_branch,
        requirement_version:j.requirement_version,task_definition_version:j.task_definition_version,expected_change_version:p.lease.change_version,
        verification:v,completion_summary:'无效证据',state:'completed',
      }),/VERIFICATION_REQUIRED/);
      const info=await reporter.inspectRun({runId:j.run_id,changeId:j.change_id});
      assert.deepEqual([info.run?.state,info.change.status],['finalizing','verifying']);
      rejected++;
    }
    // 积压恰好一批时，完成事件也只能随完成事务发送。
    for (let i = 0; i < 50; i++) appendRunEvent(j, 'step.activity', 'local_executor', { round: i });
    await complete(p);
    assert.equal(j.state,'finalizing');
    throw new Error('ECONNRESET: A12 模拟已提交但响应丢失');
  };
  const good=new OrchestrationEngine(cfg,undefined,reporter);
  try {
    const {journal:j}=await good.run({repoRoot:repo,projectId,changeId:okWork.change.id});
    assert.equal(j.state,'completed',j.waiting_reason ?? j.failure_reason ?? 'A05');
    assert.equal(rejected,3);
    assert.equal(j.events.filter(e => e.event_type === 'run.completed').length, 1);
    assert.ok(j.events.every(e => e.synced));
    const finished = await connection.client`SELECT seq FROM workflow_events WHERE run_id=${j.run_id} AND event_type='run.completed'`;
    assert.equal(finished.length, 1);
    assert.equal(finished[0]?.seq, j.last_event_seq);
    const records=await connection.client`SELECT record FROM workflow_evidence WHERE run_id=${j.run_id}`;
    assert.equal(records.length,4);
    assert.ok(records.every(r=>r.record.candidate_sha===j.candidate_sha));
  } finally { await good.dispose(); }
  const oldConversation=randomUUID();
  const legacy=await mcpCall<{goal:{id:string;version:number;definition_version:number};change:{id:string;version:number}}>(entryClient,'switchboard_begin_work',{
    request_id:randomUUID(),conversation_key:oldConversation,intent_key:randomUUID(),project_id:projectId,title:'旧任务',objective:'维护旧功能',acceptance:['功能'],likely_scope:['src'],
  });
  const correction={goal_id:legacy.goal.id,expected_version:legacy.goal.version,conversation_key:oldConversation,correction_reason:'明确新交付边界',
    objective:'仅交付本地候选',acceptance_contract:defineAcceptance(['功能'],'本地候选',undefined,['src'])};
  await assert.rejects(mcpCall(entryClient,'switchboard_update_intent',{...correction,request_id:randomUUID()}),/FORBIDDEN/);
  const corrected=await mcpCall<{goal:{id:string;definition_version:number}}>(entryClient,'switchboard_update_intent',{
    ...correction,request_id:randomUUID(),confirm_upgrade:true,
  });
  assert.equal(corrected.goal.id,legacy.goal.id);
  assert.equal(corrected.goal.definition_version,legacy.goal.definition_version+1);
  const updated=await mcpCall<{change:{id:string;acceptance_contract:{rules:unknown[]}}}>(entryClient,'switchboard_manage_work',{
    request_id:randomUUID(),change_id:legacy.change.id,expected_version:legacy.change.version,task_acceptance:['功能'],goal_criteria_indices:[0],
  });
  assert.equal(updated.change.id,legacy.change.id);
  assert.equal(updated.change.acceptance_contract.rules.length,3);
  await assert.rejects(mcpCall(entryClient,'switchboard_report_run',{operation:'register',request_id:randomUUID(),run_id:randomUUID(),change_id:legacy.change.id,
    template:'standard',base_sha:journal.base_sha}),/VERIFICATION_REQUIRED/);
  await entryClient.close();
  console.log('✓ C1/C3/T06/T07/T08: DB migration 011, single-active-run fencing, seq gap guard, atomic completion, ETag 304, privacy isolation, stats, and memory adoption verified');
} finally {
  if (server) await new Promise<void>(r => server!.close(() => r()));
  rmSync(repo, { recursive: true, force: true });
  await connection.client.unsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
  await connection.client.end();
}
