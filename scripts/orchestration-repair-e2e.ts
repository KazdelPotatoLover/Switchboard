import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { getRequestListener } from '@hono/node-server';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp } from '../src/app.js';
import { AccountService } from '../src/auth/accounts.js';
import { ProjectAccessService } from '../src/auth/projects.js';
import { writeConnection } from '../src/client/connection.js';
import { SwitchboardStdioBridge } from '../src/client/bridge.js';
import { connectDatabase } from '../src/db/client.js';
import { migrate } from '../src/db/migrate.js';
import { CollaborationService } from '../src/domain/service.js';
import { defineAcceptance } from '../src/domain/acceptance.js';
import { createDefaultOrchestrationConfig, ORCHESTRATION_CONFIG_RELATIVE_PATH } from '../src/orchestration/config.js';
import { appendRunEvent, listLocalRunJournals, loadRunJournal, saveRunJournal } from '../src/orchestration/journal.js';
import { McpOrchestrationReporter } from '../src/orchestration/server-reporter.js';
import { applyLocalRunControl, launchLocalOrchestrationRun } from '../src/orchestration/controller.js';

const MOCK_ACP = resolve('tests/helpers/mock-acp-server.mjs');
const MOCK_CODEX = resolve('tests/helpers/mock-codex-server.mjs');
const CLI_ENTRY = resolve('src/cli/orchestrate.ts');

const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL required');

const schema = `orch_rep_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
const instanceId = randomUUID();
const connection = connectDatabase(url, schema);

function makeTempRepo(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  mkdirSync(join(dir, 'src'), { recursive: true });
  mkdirSync(join(dir, 'scripts'), { recursive: true });
  writeFileSync(join(dir, '.gitignore'), '.switchboard/\n', 'utf8');
  writeFileSync(join(dir, 'src', 'app.ts'), 'export const fixed = false;\nexport const v1Compat = true;\n', 'utf8');
  writeFileSync(join(dir, 'scripts', 'check-fix.mjs'), 'import { readFileSync } from "node:fs"; if (!readFileSync("src/app.ts", "utf8").includes("fixed = true")) process.exit(1); console.log("CRIT0_OK");\n', 'utf8');
  writeFileSync(join(dir, 'scripts', 'check-compat.mjs'), 'import { readFileSync } from "node:fs"; if (!readFileSync("src/app.ts", "utf8").includes("v1Compat = true")) process.exit(1); console.log("CRIT1_OK");\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir });
  return dir;
}

async function waitForFile(path: string, timeoutMs = 15000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) return;
    await new Promise(r => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for barrier file ${path}`);
}

function spawnCli(args: string[], env: Record<string, string>) {
  const child = spawn(process.execPath, ['--import', 'tsx', CLI_ENTRY, ...args], {
    cwd: resolve('.'),
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', d => { stdout += String(d); });
  child.stderr.on('data', d => { stderr += String(d); });
  const done = new Promise<{ code: number | null; stdout: string; stderr: string }>((res) => {
    child.on('exit', code => res({ code, stdout, stderr }));
  });
  return { child, done };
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

let server: ReturnType<typeof createServer> | null = null;
const tempDirs: string[] = [];
const onlyCase = process.env.ONLY_CASE ?? '';

try {
  await connection.client.unsafe(`CREATE SCHEMA "${schema}"`);
  await migrate(url, schema);

  let fakeNowMs = Date.now();
  const clock = () => new Date(fakeNowMs);

  const accounts = new AccountService(connection.db, clock);
  await accounts.verifyInstanceMode('accounts', instanceId);
  const projectAccess = new ProjectAccessService(connection.db, instanceId, clock);
  const service = new CollaborationService(connection.db, clock);

  const app = createApp({
    service,
    authMode: 'accounts',
    instanceId,
    accounts,
    projectAccess,
    clock,
    allowedHosts: ['127.0.0.1', 'localhost'],
    secureCookies: false,
    disableRateLimit: true,
  });

  server = createServer(getRequestListener(app.fetch));
  await new Promise<void>(r => server!.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  const inv = await accounts.createInviteTicket({ note: 'repair-e2e' });
  const alice = await accounts.register({ ticket: inv.ticket, username: 'alice', displayName: 'Alice', password: 'StrongPassword#123' });
  const { project } = await projectAccess.createProject(alice.user.id, alice.user.username, { title: 'Repair E2E', repo: 'org/repair-e2e' });
  const cred = await projectAccess.issueAgentCredential(alice.user.id, project.id, { label: 'cli-e2e' });

  const mcpClient = new Client({ name: 'repair-e2e-setup', version: '0.1.0' });
  await mcpClient.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${cred.token}` } },
  }));

  const setupRepoWorkspace = (
    prefix: string,
    testCommands: { id: string; label: string; command: string; args: string[]; timeout_seconds: number; env_allowlist: string[]; criteria_indices?: number[] }[],
  ) => {
    const repo = makeTempRepo(prefix);
    tempDirs.push(repo);
    mkdirSync(join(repo, '.switchboard'), { recursive: true, mode: 0o700 });
    writeConnection(repo, {
      version: 1,
      server_url: `${baseUrl}/mcp`,
      instance_id: instanceId,
      user_id: alice.user.id,
      membership_id: project.membership_id,
      credential_id: cred.credential.id,
      repo_binding_version: 1,
      project_id: project.id,
      repo: 'org/repair-e2e',
      member: 'alice',
      token_env_var: 'SWITCHBOARD_AGENT_TOKEN',
    });
    const cfg = createDefaultOrchestrationConfig();
    cfg.enabled = true;
    cfg.providers.antigravity = {
      ...cfg.providers.antigravity!,
      enabled: true,
      binary: process.execPath,
      args: [MOCK_ACP],
    };
    cfg.providers.codex = {
      ...cfg.providers.codex!,
      enabled: true,
      binary: process.execPath,
      args: [MOCK_CODEX],
    };
    cfg.test_commands = testCommands as typeof cfg.test_commands;
    cfg.default_test_command_ids = testCommands.map(c => c.id);
    writeFileSync(join(repo, ORCHESTRATION_CONFIG_RELATIVE_PATH), JSON.stringify(cfg, null, 2), 'utf8');
    return repo;
  };

  // ==========================================================================
  if (!onlyCase || onlyCase==='A05') {
    const repo=setupRepoWorkspace('switchboard-clamp-',[{id:'unit',label:'clamp',command:process.execPath,args:['--test','src/clamp.test.mjs'],timeout_seconds:15,env_allowlist:[]}]);
    const path=join(repo,ORCHESTRATION_CONFIG_RELATIVE_PATH);
    const cfg=JSON.parse(readFileSync(path,'utf8'));
    cfg.providers.antigravity.isolated_stdio_module=MOCK_ACP;
    cfg.providers.codex.isolated_stdio_module=MOCK_CODEX;
    cfg.test_commands[0].covers_all_criteria=true;
    writeFileSync(path,JSON.stringify(cfg));
    const bridge=new SwitchboardStdioBridge({cwd:repo,token:cred.token,clientId:randomUUID(),log:()=>{}});
    try {
      const acceptance=['实现 clamp','新增八项边界测试','不合并、不推送'];
      const begin=await bridge.handleCallTool('switchboard_begin_work',{request_id:randomUUID(),project_id:project.id,conversation_key:randomUUID(),intent_key:randomUUID(),
        title:'bridge_clamp',objective:'bridge_clamp 本地候选',acceptance,likely_scope:['src'],acceptance_contract:defineAcceptance(acceptance,'本地候选',undefined,['src'])});
      assert.ok(!begin.isError,begin.content[0]?.text);
      const changeId=(begin.structuredContent as {data:{change:{id:string}}}).data.change.id;
      const start=await bridge.handleCallTool('switchboard_run_start',{request_id:randomUUID(),change_id:changeId,template:'standard'});
      assert.ok(!start.isError,start.content[0]?.text);
      const id=(start.structuredContent as {data:{run_id:string}}).data.run_id;
      let j=loadRunJournal(repo,id)!;
      for (const until=Date.now()+25000;Date.now()<until && !['completed','failed','waiting_input','cancelled'].includes(j.state);) {
        await new Promise(r=>setTimeout(r,100));
        j=loadRunJournal(repo,id)!;
      }
      assert.equal(j.state,'completed',j.waiting_reason ?? j.failure_reason ?? j.state);
      assert.deepEqual(j.steps.map(s=>s.phase),['planning','plan_review','implementing','testing','code_review']);
      assert.equal(j.evidence?.length,4);
      assert.equal(j.collections?.length ?? 0,0);
      assert.equal(j.steps.at(-1)?.candidate_sha,j.candidate_sha);
      const status = await bridge.handleCallTool('switchboard_run_status', { run_id: id });
      assert.equal((status.structuredContent as { data: { sync_pending: boolean } }).data.sync_pending, false);
      const completed = j.events.filter(e => e.event_type === 'run.completed');
      assert.equal(completed.length, 1);
      assert.equal(completed[0]?.synced, true);
      assert.equal(completed[0]?.seq, j.last_event_seq);
      const events = await connection.client`SELECT run_epoch,seq,payload FROM workflow_events WHERE run_id=${id} AND event_type='run.completed'`;
      assert.equal(events.length, 1);
      assert.equal(events[0]?.run_epoch, j.run_epoch);
      assert.equal(events[0]?.seq, j.last_event_seq);
      assert.deepEqual(events[0]?.payload, { candidate_sha: j.candidate_sha });
      console.log('✓ A01/A05 bridge → detached CLI → isolated clamp tests → atomic completion');
    } finally { await bridge.shutdown(); }
  }
  // R01: Real requirement propagation + per-criterion evidence enforcement
  // ==========================================================================
  if (!onlyCase || onlyCase === 'R01') {
    const work = await mcpCall<{ goal: { id: string }; change: { id: string } }>(mcpClient, 'switchboard_begin_work', {
      request_id: randomUUID(),
      project_id: project.id,
      conversation_key: randomUUID(),
      intent_key: randomUUID(),
      title: '修复超时并保持 v1 兼容',
      objective: '修复登录超时故障，同时保证现有 v1 接口行为完全兼容',
      acceptance: [
        '修复超时逻辑且 src/app.ts 导出 fixed = true',
        '保留 v1 兼容开关且 src/app.ts 导出 v1Compat = true',
      ],
      agent_type: 'codex-chat',
      likely_scope: ['src/app.ts'],
    });

    const repo1 = setupRepoWorkspace('switchboard-r01-', [
      {
        id: 'test_timeout_only',
        label: 'Timeout Fix Check (covers criterion 0 only)',
        command: process.execPath,
        args: ['scripts/check-fix.mjs'],
        timeout_seconds: 15,
        env_allowlist: [],
      },
    ]);
    const acpLog = join(repo1, '.switchboard', 'acp-prompts.jsonl');
    const codexLog = join(repo1, '.switchboard', 'codex-prompts.jsonl');

    const r1 = await spawnCli(['exec', '--cwd', repo1, '--change-id', work.change.id], {
      SWITCHBOARD_AGENT_TOKEN: cred.token,
      MOCK_ACP_PROMPT_LOG: acpLog,
      MOCK_CODEX_PROMPT_LOG: codexLog,
      MOCK_ACP_EDIT_FILE: 'src/app.ts',
      MOCK_ACP_EDIT_CONTENT: 'export const fixed = true;\nexport const v1Compat = true;\n',
      MOCK_CODEX_SCENARIO: 'audit_pass',
    }).done;

    const acpPrompts = existsSync(acpLog)
      ? readFileSync(acpLog, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l) as { model: string; prompt: string })
      : [];
    const codexPrompts = existsSync(codexLog)
      ? readFileSync(codexLog, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l) as { model: string; prompt: string })
      : [];

    assert.ok(acpPrompts.length >= 1, `R01: expected ACP prompts, stderr=${r1.stderr}`);
    const planPrompt = acpPrompts[0]!.prompt;
    assert.ok(!planPrompt.includes('Loaded from Switchboard server'), 'R01 FAIL: planner received placeholder "Loaded from Switchboard server"!');
    assert.ok(planPrompt.includes('修复登录超时故障'), 'R01 FAIL: planner did not receive real objective');
    assert.ok(planPrompt.includes('保留 v1 兼容开关'), 'R01 FAIL: planner did not receive acceptance criterion #2');
    assert.ok(codexPrompts.some(p => p.prompt.includes('保留 v1 兼容开关')), 'R01 FAIL: auditor/reviewer did not receive acceptance criterion #2');

    // Because test_timeout_only does NOT map/prove criterion 1, the change MUST NOT be completed!
    const [dbChange] = await connection.client`SELECT status, verification FROM changes WHERE id = ${work.change.id}`;
    assert.notEqual(dbChange?.status, 'completed', 'R01 FAIL: 2-criterion change was falsely marked completed with insufficient evidence!');
    console.log('✓ R01 part 1 passed (real requirement propagated & insufficient evidence blocked completion)');

    // R01 Part 2: Add second approved test command covering criterion 1, re-run via CLI resume -> BOTH criteria verified -> completed!
    const r01RunId = listLocalRunJournals(repo1)[0]!.run_id;
    const cfg1 = JSON.parse(readFileSync(join(repo1, ORCHESTRATION_CONFIG_RELATIVE_PATH), 'utf8')) as ReturnType<typeof createDefaultOrchestrationConfig>;
    cfg1.test_commands = [
      {
        id: 'test_timeout_only',
        label: 'Timeout Fix Check (criterion 0)',
        command: process.execPath,
        args: ['scripts/check-fix.mjs'],
        timeout_seconds: 15,
        env_allowlist: [],
        covers_criteria: [0],
      },
      {
        id: 'test_compat_only',
        label: 'V1 Compat Check (criterion 1)',
        command: process.execPath,
        args: ['scripts/check-compat.mjs'],
        timeout_seconds: 15,
        env_allowlist: [],
        covers_criteria: [1],
      },
    ];
    cfg1.default_test_command_ids = ['test_timeout_only', 'test_compat_only'];
    writeFileSync(join(repo1, ORCHESTRATION_CONFIG_RELATIVE_PATH), JSON.stringify(cfg1, null, 2), 'utf8');

    const r1Part2 = await spawnCli(['resume', '--cwd', repo1, '--run-id', r01RunId], {
      SWITCHBOARD_AGENT_TOKEN: cred.token,
      MOCK_ACP_EDIT_FILE: 'src/app.ts',
      MOCK_ACP_EDIT_CONTENT: 'export const fixed = true;\nexport const v1Compat = true;\n',
      MOCK_CODEX_SCENARIO: 'audit_pass',
    }).done;
    assert.equal(r1Part2.code, 0, `R01 part 2 resume failed: ${r1Part2.stderr}`);
    const [dbChange2] = await connection.client`SELECT status, verification FROM changes WHERE id = ${work.change.id}`;
    assert.equal(dbChange2?.status, 'completed', 'R01 part 2: expected completed once both criteria have distinct passing evidence');
    const ver2 = dbChange2?.verification as { criteria?: { index: number; passed: boolean; evidence: string }[] };
    assert.equal(ver2?.criteria?.length, 2, 'R01 part 2: expected 2 criteria evidence entries');
    assert.ok(ver2.criteria![0]!.evidence.includes('test_timeout_only'));
    assert.ok(ver2.criteria![1]!.evidence.includes('test_compat_only'));
    console.log('✓ R01 part 2 passed (resumed with criterion 1 evidence -> both criteria verified & completed atomically)');
  }

  // ==========================================================================
  // R02: Runtime expiry & healthy heartbeat/lease renewal across >600s clock
  // ==========================================================================
  if (!onlyCase || onlyCase === 'R02') {
    const work = await mcpCall<{ goal: { id: string }; change: { id: string } }>(mcpClient, 'switchboard_begin_work', {
      request_id: randomUUID(),
      project_id: project.id,
      conversation_key: randomUUID(),
      intent_key: randomUUID(),
      title: 'R02 runtime expiry test',
      objective: 'Verify heartbeat renewal and expiry safety',
      acceptance: ['src/app.ts exports fixed = true'],
      agent_type: 'codex-chat',
      likely_scope: ['src/app.ts'],
    });

    const repo2 = setupRepoWorkspace('switchboard-r02-', [
      {
        id: 'unit',
        label: 'Unit check',
        command: process.execPath,
        args: ['scripts/check-fix.mjs'],
        timeout_seconds: 15,
        env_allowlist: [],
      },
    ]);
    const readyFile = join(repo2, '.switchboard', 'codex-ready.json');
    const releaseFile = join(repo2, '.switchboard', 'codex-release');

    const proc = spawnCli(['exec', '--cwd', repo2, '--change-id', work.change.id], {
      SWITCHBOARD_AGENT_TOKEN: cred.token,
      MOCK_ACP_EDIT_FILE: 'src/app.ts',
      MOCK_ACP_EDIT_CONTENT: 'export const fixed = true;\nexport const v1Compat = true;\n',
      MOCK_CODEX_SCENARIO: 'audit_pass',
      MOCK_CODEX_WAIT_ON: 'CODE AUDIT',
      MOCK_CODEX_READY_FILE: readyFile,
      MOCK_CODEX_RELEASE_FILE: releaseFile,
      SWITCHBOARD_ORCH_DISABLE_HEARTBEAT: '1', // Explicitly simulate missed heartbeats -> true server expiry!
    });

    await waitForFile(readyFile, 15000);
    // Advance server clock by 121s so the runtime genuinely expires on the server
    fakeNowMs += 121_000;
    await service.maintain();
    writeFileSync(releaseFile, 'go\n', 'utf8');
    const res = await proc.done;

    const journals = listLocalRunJournals(repo2);
    assert.equal(journals.length, 1);
    const localState = journals[0]!.state;
    assert.ok(!journals[0]!.events.some(e => e.event_type === 'run.completed'));
    const [dbRun] = await connection.client`SELECT state FROM workflow_runs WHERE id = ${journals[0]!.run_id}`;
    const [dbChange] = await connection.client`SELECT status FROM changes WHERE id = ${work.change.id}`;

    assert.notEqual(
      localState,
      'completed',
      `R02 FAIL: CLI exited (${res.code}) with stderr="${res.stderr.trim()}", server run=${dbRun?.state}, db change=${dbChange?.status}, yet local journal claimed completed!`,
    );
    console.log('✓ R02 part 1 passed (expired runtime never leaves false local completed state)');

    // R02 Part 2: Healthy heartbeat & lease renewal across 700s (> 600s lease TTL!)
    const workLong = await mcpCall<{ goal: { id: string }; change: { id: string } }>(mcpClient, 'switchboard_begin_work', {
      request_id: randomUUID(),
      project_id: project.id,
      conversation_key: randomUUID(),
      intent_key: randomUUID(),
      title: 'R02 healthy 700s heartbeat & lease renewal',
      objective: 'Keep runtime and lease alive past 600s',
      acceptance: ['src/app.ts exports fixed = true'],
      agent_type: 'codex-chat',
      likely_scope: ['src/app.ts'],
    });
    const repo2b = setupRepoWorkspace('switchboard-r02b-', [
      {
        id: 'unit',
        label: 'Unit check',
        command: process.execPath,
        args: ['scripts/check-fix.mjs'],
        timeout_seconds: 15,
        env_allowlist: [],
      },
    ]);
    const readyLong = join(repo2b, '.switchboard', 'codex-long-ready.json');
    const releaseLong = join(repo2b, '.switchboard', 'codex-long-release');

    const procLong = spawnCli(['exec', '--cwd', repo2b, '--change-id', workLong.change.id], {
      SWITCHBOARD_AGENT_TOKEN: cred.token,
      SWITCHBOARD_ORCH_HEARTBEAT_MS: '60',
      MOCK_ACP_EDIT_FILE: 'src/app.ts',
      MOCK_ACP_EDIT_CONTENT: 'export const fixed = true;\nexport const v1Compat = true;\n',
      MOCK_CODEX_SCENARIO: 'audit_pass',
      MOCK_CODEX_WAIT_ON: 'CODE AUDIT',
      MOCK_CODEX_READY_FILE: readyLong,
      MOCK_CODEX_RELEASE_FILE: releaseLong,
    });
    await waitForFile(readyLong, 15000);
    // Step clock 7 × 100s = +700s (>120s runtime TTL and >600s lease TTL) while allowing heartbeats & renewals between steps!
    for (let step = 0; step < 7; step++) {
      fakeNowMs += 100_000;
      await new Promise(r => setTimeout(r, 150));
      await service.maintain();
    }
    writeFileSync(releaseLong, 'go\n', 'utf8');
    const longDone = await procLong.done;
    assert.equal(longDone.code, 0, `R02 part 2 failed: ${longDone.stderr}`);

    const longJournal = listLocalRunJournals(repo2b)[0]!;
    const [dbLongRun] = await connection.client`SELECT state FROM workflow_runs WHERE id = ${longJournal.run_id}`;
    const [dbLongChange] = await connection.client`SELECT status FROM changes WHERE id = ${workLong.change.id}`;
    const completedEvs = await connection.client`SELECT id FROM domain_events WHERE aggregate_id = ${longJournal.run_id} AND action = 'workflow.run_completed'`;
    assert.equal(longJournal.state, 'completed');
    assert.equal(dbLongRun?.state, 'completed');
    assert.equal(dbLongChange?.status, 'completed');
    assert.equal(completedEvs.length, 1, 'Expected exactly one terminal completion event');
    console.log('✓ R02 part 2 passed (healthy heartbeat & lease renewal sustained across +700s clock and completed once)');
  }

  // ==========================================================================
  // R03 + F1/F2/F4/F5: Cancel mid-planning, bridge launch with role_overrides, pause + real resume, F2 server guards
  // ==========================================================================
  if (!onlyCase || onlyCase === 'R03') {
    const work = await mcpCall<{ goal: { id: string }; change: { id: string } }>(mcpClient, 'switchboard_begin_work', {
      request_id: randomUUID(),
      project_id: project.id,
      conversation_key: randomUUID(),
      intent_key: randomUUID(),
      title: 'R03 mid-planning cancel test',
      objective: 'Verify cancel during planning stops everything',
      acceptance: ['src/app.ts exports fixed = true'],
      agent_type: 'codex-chat',
      likely_scope: ['src/app.ts'],
    });

    const repo3 = setupRepoWorkspace('switchboard-r03-', [
      {
        id: 'unit',
        label: 'Unit check',
        command: process.execPath,
        args: ['scripts/check-fix.mjs'],
        timeout_seconds: 15,
        env_allowlist: [],
      },
    ]);
    const acpLog = join(repo3, '.switchboard', 'acp-prompts.jsonl');
    const codexLog = join(repo3, '.switchboard', 'codex-prompts.jsonl');
    const readyFile = join(repo3, '.switchboard', 'acp-ready.json');
    const releaseFile = join(repo3, '.switchboard', 'acp-release');

    const proc = spawnCli(['exec', '--cwd', repo3, '--change-id', work.change.id], {
      SWITCHBOARD_AGENT_TOKEN: cred.token,
      MOCK_ACP_PROMPT_LOG: acpLog,
      MOCK_CODEX_PROMPT_LOG: codexLog,
      MOCK_ACP_WAIT_ON: 'PLAN_ARTIFACT',
      MOCK_ACP_READY_FILE: readyFile,
      MOCK_ACP_RELEASE_FILE: releaseFile,
      MOCK_ACP_EDIT_FILE: 'src/app.ts',
      MOCK_ACP_EDIT_CONTENT: 'export const fixed = true;\n',
    });

    await waitForFile(readyFile, 15000);
    const activeJournals = listLocalRunJournals(repo3);
    assert.equal(activeJournals.length, 1);
    const runId = activeJournals[0]!.run_id;

    // F2 guard: server MUST reject `update` with state='completed' while run is active
    await assert.rejects(
      mcpCall(mcpClient, 'switchboard_report_run', {
        request_id: randomUUID(),
        operation: 'update',
        run_id: runId,
        change_id: work.change.id,
        run_epoch: 1,
        state: 'completed',
      }),
      /VALIDATION_ERROR/,
    );

    // Issue cancel via real SwitchboardStdioBridge local tool `switchboard_run_control`!
    const bridge = new SwitchboardStdioBridge({ cwd: repo3, token: cred.token, clientId: randomUUID(), log: () => {} });
    const cancelReqId = randomUUID();
    const cancelRes = await bridge.handleCallTool('switchboard_run_control', {
      run_id: runId,
      action: 'cancel',
      expected_control_version: 1,
      request_id: cancelReqId,
      reason: 'User cancelled mid-planning',
    });
    assert.ok(!cancelRes.isError, `Expected cancel to be accepted: ${cancelRes.content[0]?.text}`);
    // Duplicate cancel request_id is idempotent
    const dupCancel = await bridge.handleCallTool('switchboard_run_control', {
      run_id: runId,
      action: 'cancel',
      expected_control_version: 1,
      request_id: cancelReqId,
      reason: 'User cancelled mid-planning',
    });
    assert.ok(!dupCancel.isError);
    await bridge.shutdown();

    await new Promise(r => setTimeout(r, 200));
    writeFileSync(releaseFile, 'late-release\n', 'utf8');
    await proc.done;

    const finalJournal = listLocalRunJournals(repo3)[0]!;
    const [dbRun] = await connection.client`SELECT state FROM workflow_runs WHERE id = ${runId}`;
    const [dbChange] = await connection.client`SELECT status FROM changes WHERE id = ${work.change.id}`;
    const codexCalls = existsSync(codexLog) ? readFileSync(codexLog, 'utf8').trim().split('\n').filter(Boolean).length : 0;

    assert.equal(finalJournal.state, 'cancelled', `R03 FAIL: local journal ended in "${finalJournal.state}" instead of cancelled!`);
    assert.equal(dbRun?.state, 'cancelled', `R03 FAIL: server run ended in "${dbRun?.state}" instead of cancelled!`);
    assert.notEqual(dbChange?.status, 'completed', 'R03 FAIL: cancelled work was falsely marked completed!');
    assert.equal(codexCalls, 0, `R03 FAIL: expected 0 downstream Codex steps after cancel, got ${codexCalls}`);
    console.log('✓ R03 passed (mid-planning cancel interrupted turn, blocked downstream steps, synced cancelled state)');

    // F1 + F2 + F5: Bridge `switchboard_run_start` with role_overrides + audit_only cannot complete + pause & real detached resume
    const work4 = await mcpCall<{ goal: { id: string; definition_version: number }; change: { id: string } }>(mcpClient, 'switchboard_begin_work', {
      request_id: randomUUID(),
      project_id: project.id,
      conversation_key: randomUUID(),
      intent_key: randomUUID(),
      title: 'F1/F5 bridge launch with Helium override',
      objective: 'Verify bridge role_overrides and real resume worker',
      acceptance: ['src/app.ts exports fixed = true'],
      agent_type: 'codex-chat',
      likely_scope: ['src/app.ts'],
    });
    const repo4 = setupRepoWorkspace('switchboard-f5-', [
      {
        id: 'unit',
        label: 'Unit check',
        command: process.execPath,
        args: ['scripts/check-fix.mjs'],
        timeout_seconds: 15,
        env_allowlist: [],
      },
    ]);
    // Configure mock ACP to edit file during implementation
    const prevEditFile = process.env.MOCK_ACP_EDIT_FILE;
    const prevEditContent = process.env.MOCK_ACP_EDIT_CONTENT;
    process.env.MOCK_ACP_EDIT_FILE = 'src/app.ts';
    process.env.MOCK_ACP_EDIT_CONTENT = 'export const fixed = true;\nexport const v1Compat = true;\n';

    const bridge4 = new SwitchboardStdioBridge({ cwd: repo4, token: cred.token, clientId: randomUUID(), log: () => {} });
    try {
      const startReqId = randomUUID();
      const started = await bridge4.handleCallTool('switchboard_run_start', {
        change_id: work4.change.id,
        template: 'quick_fix',
        role_overrides: { implementer_backend: 'helium' },
        expected_requirement_version: work4.goal.definition_version,
        request_id: startReqId,
      });
      assert.ok(!started.isError, `Bridge start failed: ${started.content[0]?.text}`);
      const run4Id = (started.structuredContent as { data: { run_id: string } }).data.run_id;

      // Conflicting params on same start request_id rejected with IDEMPOTENCY_CONFLICT
      const conflict = await bridge4.handleCallTool('switchboard_run_start', {
        change_id: work4.change.id,
        template: 'standard',
        request_id: startReqId,
      });
      assert.equal(conflict.isError, true);
      assert.ok(conflict.content[0]?.text.includes('IDEMPOTENCY_CONFLICT'));

      // Wait for detached worker to complete
      const deadline = Date.now() + 20000;
      let final4 = listLocalRunJournals(repo4).find(j => j.run_id === run4Id);
      while (Date.now() < deadline && final4 && !['completed', 'failed', 'waiting_input', 'cancelled'].includes(final4.state)) {
        await new Promise(r => setTimeout(r, 100));
        final4 = listLocalRunJournals(repo4).find(j => j.run_id === run4Id);
      }
      assert.equal(final4?.state, 'completed', `Expected detached bridge worker to complete, got ${final4?.state} (${final4?.waiting_reason ?? final4?.failure_reason ?? ''})`);
      assert.ok(final4?.steps.some(s => s.phase === 'implementing' && s.actual_model === 'Gemini Helium'), 'Expected role_overrides to route implementing to Gemini Helium!');
      console.log('✓ F1/F4/F5 bridge detached launch with role_overrides & idempotency conflict check passed');
    } finally {
      if (prevEditFile === undefined) delete process.env.MOCK_ACP_EDIT_FILE;
      else process.env.MOCK_ACP_EDIT_FILE = prevEditFile;
      if (prevEditContent === undefined) delete process.env.MOCK_ACP_EDIT_CONTENT;
      else process.env.MOCK_ACP_EDIT_CONTENT = prevEditContent;
      await bridge4.shutdown();
    }
  }

  // ==========================================================================
  // EDGE: F1 (task_acceptance, stale version + slot recycle, pre-start cancel),
  //       F2 (ORCHESTRATION_ACTIVE, audit_only, missing lease, terminal race),
  //       F3 (lost-response reconciliation & >50 event batching),
  //       F4/F5 (mid-test cancel, pause -> real detached resume + RUN_STALE_EPOCH),
  //       F8 (migration 011 -> 012 incremental upgrade)
  // ==========================================================================
  if (!onlyCase || onlyCase === 'EDGE') {
    const mcpExpectError = async (name: string, args: Record<string, unknown>, expectedCode: string) => {
      const res = await mcpClient.callTool({ name, arguments: args });
      assert.equal(res.isError, true, `Expected ${name} to fail with ${expectedCode}, but it succeeded`);
      const text = (res.content as { type: string; text: string }[])[0]?.text ?? '';
      assert.ok(text.includes(expectedCode), `Expected ${expectedCode} in error "${text}"`);
    };

    // --- F1: distinct task_acceptance vs parent goal + stale expected_requirement_version + slot recycle ---
    const parentWork = await mcpCall<{ goal: { id: string; definition_version: number }; change: { id: string } }>(mcpClient, 'switchboard_begin_work', {
      request_id: randomUUID(),
      project_id: project.id,
      conversation_key: randomUUID(),
      intent_key: randomUUID(),
      title: 'Parent goal with broad acceptance',
      objective: 'Parent goal objective for managed subtask verification',
      acceptance: ['Parent criterion A', 'Parent criterion B'],
      agent_type: 'codex-chat',
      likely_scope: ['src/app.ts'],
    });
    // Add a managed subtask with distinct task_acceptance
    const managedSub = await mcpCall<{ change: { id: string } }>(mcpClient, 'switchboard_start_work', {
      request_id: randomUUID(),
      goal_id: parentWork.goal.id,
      title: 'Scoped managed subtask',
      agent_type: 'codex-chat',
      mode: 'propose',
      likely_scope: ['src/app.ts'],
      task_acceptance: ['Subtask-only criterion: src/app.ts exports fixed = true'],
      goal_criteria_indices: [0],
    });
    const repoEdge1 = setupRepoWorkspace('switchboard-edge-f1-', [
      {
        id: 'unit',
        label: 'Unit check',
        command: process.execPath,
        args: ['scripts/check-fix.mjs'],
        timeout_seconds: 15,
        env_allowlist: [],
      },
    ]);
    // 1a. Stale expected_requirement_version must fail AND recycle the run slot so immediate retry succeeds!
    const staleAttempt = await spawnCli([
      'exec', '--cwd', repoEdge1, '--change-id', managedSub.change.id, '--expected-requirement-version', '99',
    ], { SWITCHBOARD_AGENT_TOKEN: cred.token }).done;
    assert.notEqual(staleAttempt.code, 0, 'Expected stale expected_requirement_version to be rejected');
    assert.ok(staleAttempt.stderr.includes('STALE_VERSION'), `Expected STALE_VERSION, got: ${staleAttempt.stderr}`);

    // 1b. Immediate retry with matching version must succeed (proving slot was recycled!) AND planner receives task_acceptance!
    const acpEdge1Log = join(repoEdge1, '.switchboard', 'acp-edge1.jsonl');
    const retryAttempt = await spawnCli([
      'exec', '--cwd', repoEdge1, '--change-id', managedSub.change.id,
      '--expected-requirement-version', String(parentWork.goal.definition_version),
    ], {
      SWITCHBOARD_AGENT_TOKEN: cred.token,
      MOCK_ACP_PROMPT_LOG: acpEdge1Log,
      MOCK_ACP_EDIT_FILE: 'src/app.ts',
      MOCK_ACP_EDIT_CONTENT: 'export const fixed = true;\nexport const v1Compat = true;\n',
      MOCK_CODEX_SCENARIO: 'audit_pass',
    }).done;
    assert.equal(retryAttempt.code, 0, `Expected retry after recycled slot to succeed: ${retryAttempt.stderr}`);
    const edge1Prompts = readFileSync(acpEdge1Log, 'utf8').trim().split('\n').map(l => JSON.parse(l) as { prompt: string });
    assert.ok(edge1Prompts.some(p => p.prompt.includes('Subtask-only criterion: src/app.ts exports fixed = true')), 'Planner must receive managed change.task_acceptance');
    assert.ok(edge1Prompts.some(p => p.prompt.includes('Parent goal with broad acceptance')), 'Planner must preserve parent_goal_title context');
    assert.ok(!edge1Prompts.some(p => p.prompt.includes('Parent criterion B')), 'Managed subtask must NOT leak unrelated parent acceptance criteria');

    // 1c. Pre-start queued cancel: pre-seed queued run, cancel before executor starts -> 0 model calls!
    const preSeeded = launchLocalOrchestrationRun({
      cwd: repoEdge1,
      change_id: managedSub.change.id,
      request_id: randomUUID(),
    }, { spawnWorker: false });
    applyLocalRunControl({
      cwd: repoEdge1,
      run_id: preSeeded.run_id,
      action: 'cancel',
      expected_control_version: 1,
      request_id: randomUUID(),
    });
    const preCancelAcpLog = join(repoEdge1, '.switchboard', 'acp-precancel.jsonl');
    const preCancelAttempt = await spawnCli([
      'exec', '--cwd', repoEdge1, '--change-id', managedSub.change.id, '--run-id', preSeeded.run_id,
    ], {
      SWITCHBOARD_AGENT_TOKEN: cred.token,
      MOCK_ACP_PROMPT_LOG: preCancelAcpLog,
    }).done;
    assert.equal(preCancelAttempt.code, 0, `Pre-start cancel failed: ${preCancelAttempt.stderr}`);
    assert.equal(loadRunJournal(repoEdge1, preSeeded.run_id)?.state, 'cancelled');
    assert.equal(existsSync(preCancelAcpLog), false, 'Pre-start cancelled run must make 0 model calls');
    console.log('✓ F1 edge passed (managed task_acceptance, stale version rejected, switchboard slot recycled, pre-start cancel respected)');

    // --- F2: Server completion guards & terminal state protection ---
    const workF2 = await mcpCall<{ goal: { id: string; definition_version: number }; change: { id: string; version: number; definition_version: number } }>(mcpClient, 'switchboard_begin_work', {
      request_id: randomUUID(),
      project_id: project.id,
      conversation_key: randomUUID(),
      intent_key: randomUUID(),
      title: 'F2 server guard test',
      objective: 'Verify all completion invariants on server',
      acceptance: ['Criterion 0'],
      agent_type: 'codex-chat',
      likely_scope: ['src/app.ts'],
    });
    const f2Sess = await mcpCall<{ session: { id: string }; runtime: { instance_id: string; epoch: number } }>(mcpClient, 'switchboard_manage_session', {
      request_id: randomUUID(),
      operation: 'open',
      project_id: project.id,
      instance_id: randomUUID(),
      agent_type: 'codex-chat',
    });
    const f2Claim = await mcpCall<{ change: { version: number }; claim: { id: string; epoch: number } }>(mcpClient, 'switchboard_manage_claim', {
      request_id: randomUUID(),
      operation: 'claim',
      change_id: workF2.change.id,
      expected_version: workF2.change.version,
      session_id: f2Sess.session.id,
      runtime_id: f2Sess.runtime.instance_id,
      runtime_epoch: f2Sess.runtime.epoch,
      agent_type: 'codex-chat',
    });
    const auditRunId = randomUUID();
    await mcpCall(mcpClient, 'switchboard_report_run', {
      request_id: randomUUID(),
      operation: 'register',
      run_id: auditRunId,
      change_id: workF2.change.id,
      session_id: f2Sess.session.id,
      runtime_id: f2Sess.runtime.instance_id,
      runtime_epoch: f2Sess.runtime.epoch,
      template: 'audit_only',
      base_sha: 'a'.repeat(40),
      run_epoch: 1,
      control_version: 1,
      requirement_version: workF2.goal.definition_version,
      state: 'queued',
    });
    // Advance change to verifying so the ONLY thing blocking completion is ORCHESTRATION_ACTIVE
    const implStep = await mcpCall<{ change: { version: number } }>(mcpClient, 'switchboard_report_progress', {
      request_id: randomUUID(),
      change_id: workF2.change.id,
      session_id: f2Sess.session.id,
      runtime_id: f2Sess.runtime.instance_id,
      runtime_epoch: f2Sess.runtime.epoch,
      lease_id: f2Claim.claim.id,
      lease_epoch: f2Claim.claim.epoch,
      expected_version: f2Claim.change.version,
      status: 'implementing',
      summary: 'Implementing before bypass check',
    });
    const verStep = await mcpCall<{ change: { version: number } }>(mcpClient, 'switchboard_report_progress', {
      request_id: randomUUID(),
      change_id: workF2.change.id,
      session_id: f2Sess.session.id,
      runtime_id: f2Sess.runtime.instance_id,
      runtime_epoch: f2Sess.runtime.epoch,
      lease_id: f2Claim.claim.id,
      lease_epoch: f2Claim.claim.epoch,
      expected_version: implStep.change.version,
      status: 'verifying',
      summary: 'Verifying before bypass check',
    });
    const f2ChangeVersion = verStep.change.version;

    // 2a. switchboard_report_progress(completed) MUST be blocked while an active run exists!
    await mcpExpectError('switchboard_report_progress', {
      request_id: randomUUID(),
      change_id: workF2.change.id,
      session_id: f2Sess.session.id,
      runtime_id: f2Sess.runtime.instance_id,
      runtime_epoch: f2Sess.runtime.epoch,
      lease_id: f2Claim.claim.id,
      lease_epoch: f2Claim.claim.epoch,
      expected_version: f2ChangeVersion,
      status: 'completed',
      summary: 'Attempt bypass',
      verification: {
        head_sha: 'a'.repeat(40),
        command: 'echo ok',
        result: 'passed',
        definition_version: workF2.change.definition_version,
        goal_definition_version: workF2.goal.definition_version,
        criteria: [{ index: 0, passed: true, evidence: 'fake' }],
      },
    }, 'ORCHESTRATION_ACTIVE');
    // 2b. update(state='completed') MUST be rejected!
    await mcpExpectError('switchboard_report_run', {
      request_id: randomUUID(),
      operation: 'update',
      run_id: auditRunId,
      change_id: workF2.change.id,
      run_epoch: 1,
      state: 'completed',
    }, 'VALIDATION_ERROR');
    // 2c. audit_only MUST NOT complete an open change!
    await mcpExpectError('switchboard_report_run', {
      request_id: randomUUID(),
      operation: 'complete',
      run_id: auditRunId,
      change_id: workF2.change.id,
      session_id: f2Sess.session.id,
      runtime_id: f2Sess.runtime.instance_id,
      runtime_epoch: f2Sess.runtime.epoch,
      lease_id: f2Claim.claim.id,
      lease_epoch: f2Claim.claim.epoch,
      run_epoch: 1,
      control_version: 1,
      candidate_sha: 'a'.repeat(40),
      expected_change_version: f2ChangeVersion,
      verification: {
        head_sha: 'a'.repeat(40),
        command: 'echo ok',
        result: 'passed',
        definition_version: workF2.change.definition_version,
        goal_definition_version: workF2.goal.definition_version,
        criteria: [{ index: 0, passed: true, evidence: 'ok' }],
      },
    }, 'AUDIT_ONLY_CANNOT_COMPLETE');
    // Cancel the audit_only run, then verify terminal state cannot be overwritten AND standard run rejects missing lease!
    await mcpCall(mcpClient, 'switchboard_report_run', {
      request_id: randomUUID(),
      operation: 'update',
      run_id: auditRunId,
      change_id: workF2.change.id,
      run_epoch: 1,
      state: 'cancelled',
    });
    await mcpExpectError('switchboard_report_run', {
      request_id: randomUUID(),
      operation: 'update',
      run_id: auditRunId,
      change_id: workF2.change.id,
      run_epoch: 1,
      state: 'implementing',
    }, 'RUN_TERMINAL');
    const stdRunId = randomUUID();
    await mcpCall(mcpClient, 'switchboard_report_run', {
      request_id: randomUUID(),
      operation: 'register',
      run_id: stdRunId,
      change_id: workF2.change.id,
      session_id: f2Sess.session.id,
      runtime_id: f2Sess.runtime.instance_id,
      runtime_epoch: f2Sess.runtime.epoch,
      template: 'standard',
      base_sha: 'a'.repeat(40),
      run_epoch: 1,
      control_version: 1,
      requirement_version: workF2.goal.definition_version,
      state: 'queued',
    });
    // Missing lease_id/lease_epoch on complete MUST fail with LEASE_REQUIRED
    await mcpExpectError('switchboard_report_run', {
      request_id: randomUUID(),
      operation: 'complete',
      run_id: stdRunId,
      change_id: workF2.change.id,
      session_id: f2Sess.session.id,
      runtime_id: f2Sess.runtime.instance_id,
      runtime_epoch: f2Sess.runtime.epoch,
      run_epoch: 1,
      control_version: 1,
      candidate_sha: 'a'.repeat(40),
      expected_change_version: f2ChangeVersion,
      verification: {
        head_sha: 'a'.repeat(40),
        command: 'echo ok',
        result: 'passed',
        definition_version: workF2.change.definition_version,
        goal_definition_version: workF2.goal.definition_version,
        criteria: [{ index: 0, passed: true, evidence: 'ok' }],
      },
    }, 'LEASE_REQUIRED');

    // Re-claim workF2 for stdRunId (cancelling auditRunId cleanly released the previous lease per R07!)
    const f2Claim2 = await mcpCall<{ change: { version: number }; claim: { id: string; epoch: number } }>(mcpClient, 'switchboard_manage_claim', {
      request_id: randomUUID(),
      operation: 'claim',
      change_id: workF2.change.id,
      expected_version: f2ChangeVersion,
      session_id: f2Sess.session.id,
      runtime_id: f2Sess.runtime.instance_id,
      runtime_epoch: f2Sess.runtime.epoch,
      agent_type: 'codex-chat',
    });

    // --- F3 multi-batch (>50) event sync test on stdRunId ---
    const reporterBatch = new McpOrchestrationReporter({
      version: 1,
      server_url: `http://127.0.0.1:${port}/mcp`,
      project_id: project.id,
      repo: 'org/repair-e2e',
      member: 'alice',
      token_env_var: 'SWITCHBOARD_AGENT_TOKEN',
      instance_id: instanceId,
      user_id: alice.user.id,
      credential_id: cred.credential.id,
      repo_binding_version: 1,
    }, cred.token);
    const batchJournal = loadRunJournal(repoEdge1, listLocalRunJournals(repoEdge1)[0]!.run_id)!;
    const syntheticJournal = {
      ...batchJournal,
      run_id: stdRunId,
      change_id: workF2.change.id,
      state: 'planning' as const,
      run_epoch: 1,
      executor_session_id: f2Sess.session.id,
      lease_id: f2Claim2.claim.id,
      lease_epoch: f2Claim2.claim.epoch,
      last_event_seq: 0,
      events: [] as typeof batchJournal.events,
    };
    for (let i = 0; i < 65; i++) {
      appendRunEvent(syntheticJournal, `batch.ev.${i}`, 'local_executor', { i });
    }
    await reporterBatch.syncRunUpdate(syntheticJournal, undefined, {
      runtime_id: f2Sess.runtime.instance_id,
      runtime_epoch: f2Sess.runtime.epoch,
    });
    await reporterBatch.closeSession();
    assert.ok(syntheticJournal.events.every(e => e.synced), 'All 65 events across 2 batches should be marked synced');
    const [batchRunRow] = await connection.client`SELECT last_event_seq FROM workflow_runs WHERE id = ${stdRunId}`;
    assert.equal(batchRunRow?.last_event_seq, 65, 'Server must record all 65 sequential events');
    console.log('✓ F2 & F3 batching passed (ORCHESTRATION_ACTIVE, audit_only, LEASE_REQUIRED, RUN_TERMINAL, 65-event multi-batch)');

    // --- F3 lost completion response reconciliation (server=completed, local=finalizing -> resume reconciles with 0 model calls) ---
    const completedRun = listLocalRunJournals(repoEdge1).find(j => j.state === 'completed')!;
    const simulatedLost = {
      ...completedRun,
      events: completedRun.events.slice(0, -1),
      last_event_seq: completedRun.last_event_seq - 1,
      state: 'finalizing' as const,
      completed_at: null,
      pending_completion: {
        request_id: completedRun.finalize_request_id ?? randomUUID(),
        candidate_sha: completedRun.candidate_sha ?? 'a'.repeat(40),
        candidate_branch: completedRun.candidate_branch ?? null,
        summary: 'Simulated lost response before local completed write',
        completed_subtasks: [],
      },
    };
    saveRunJournal(repoEdge1, simulatedLost);
    const reconAcpLog = join(repoEdge1, '.switchboard', 'acp-recon.jsonl');
    const reconCodexLog = join(repoEdge1, '.switchboard', 'codex-recon.jsonl');
    const reconRes = await spawnCli(['resume', '--cwd', repoEdge1, '--run-id', completedRun.run_id], {
      SWITCHBOARD_AGENT_TOKEN: cred.token,
      MOCK_ACP_PROMPT_LOG: reconAcpLog,
      MOCK_CODEX_PROMPT_LOG: reconCodexLog,
    }).done;
    assert.equal(reconRes.code, 0, `Expected lost-response reconciliation resume to succeed: ${reconRes.stderr}`);
    const reconciled = loadRunJournal(repoEdge1, completedRun.run_id)!;
    assert.equal(reconciled.state, 'completed');
    assert.equal(reconciled.pending_completion, null);
    assert.equal(reconciled.last_event_seq, completedRun.last_event_seq);
    assert.equal(reconciled.events.at(-1)?.event_type, 'run.completed');
    assert.ok(reconciled.events.every(e => e.synced));
    assert.equal(existsSync(reconAcpLog), false, 'Reconciling an already-completed run must make 0 ACP model calls');
    assert.equal(existsSync(reconCodexLog), false, 'Reconciling an already-completed run must make 0 Codex model calls');
    const reconEvents = await connection.client`SELECT id FROM domain_events WHERE aggregate_id = ${completedRun.run_id} AND action = 'workflow.run_completed'`;
    assert.equal(reconEvents.length, 1, 'Reconciliation must keep exactly 1 workflow.run_completed event');
    console.log('✓ F3 lost-response reconciliation passed (finalizing -> completed via resume with 0 duplicate model calls)');

    // --- F4 mid-test cancellation aborts slow test child process promptly & blocks audit ---
    const workSlowTest = await mcpCall<{ goal: { id: string }; change: { id: string } }>(mcpClient, 'switchboard_begin_work', {
      request_id: randomUUID(),
      project_id: project.id,
      conversation_key: randomUUID(),
      intent_key: randomUUID(),
      title: 'F4 mid-test cancel',
      objective: 'Abort slow running test process on cancel',
      acceptance: ['src/app.ts exports fixed = true'],
      agent_type: 'codex-chat',
      likely_scope: ['src/app.ts'],
    });
    const repoSlow = setupRepoWorkspace('switchboard-edge-f4test-', [
      {
        id: 'slow',
        label: 'Slow test',
        command: process.execPath,
        args: ['scripts/slow-test.mjs'],
        timeout_seconds: 30,
        env_allowlist: ['SLOW_TEST_READY_FILE'],
      },
    ]);
    writeFileSync(join(repoSlow, 'scripts', 'slow-test.mjs'), `
import { writeFileSync } from 'node:fs';
if (process.env.SLOW_TEST_READY_FILE) writeFileSync(process.env.SLOW_TEST_READY_FILE, String(process.pid), 'utf8');
setTimeout(() => process.exit(0), 25000);
`, 'utf8');
    execFileSync('git', ['add', '.'], { cwd: repoSlow });
    execFileSync('git', ['commit', '-m', 'add slow test script'], { cwd: repoSlow });

    const slowReady = join(repoSlow, '.switchboard', 'slow-test-ready');
    const slowCodexLog = join(repoSlow, '.switchboard', 'slow-codex.jsonl');
    const slowProc = spawnCli(['exec', '--cwd', repoSlow, '--change-id', workSlowTest.change.id, '--template', 'quick_fix'], {
      SWITCHBOARD_AGENT_TOKEN: cred.token,
      SLOW_TEST_READY_FILE: slowReady,
      MOCK_ACP_EDIT_FILE: 'src/app.ts',
      MOCK_ACP_EDIT_CONTENT: 'export const fixed = true;\nexport const v1Compat = true;\n',
      MOCK_CODEX_PROMPT_LOG: slowCodexLog,
    });
    await waitForFile(slowReady, 15000);
    const cancelStart = Date.now();
    const slowJournalRunning = listLocalRunJournals(repoSlow)[0]!;
    applyLocalRunControl({
      cwd: repoSlow,
      run_id: slowJournalRunning.run_id,
      action: 'cancel',
      expected_control_version: slowJournalRunning.control_version,
      request_id: randomUUID(),
    });
    const slowDone = await slowProc.done;
    const abortMs = Date.now() - cancelStart;
    assert.equal(slowDone.code, 0, `Mid-test cancel exited unexpectedly: ${slowDone.stderr}`);
    assert.ok(abortMs < 6000, `Expected slow 25s test to abort promptly on cancel, took ${abortMs}ms`);
    const slowFinal = loadRunJournal(repoSlow, slowJournalRunning.run_id)!;
    assert.equal(slowFinal.state, 'cancelled');
    assert.equal(existsSync(slowCodexLog), false, 'Audit must NOT run after mid-test cancel');
    console.log(`✓ F4 mid-test cancel passed (aborted 25s test child in ${abortMs}ms, 0 audit calls)`);

    // --- F4/F5 real pause -> worker exit -> detached resume via controller -> run_epoch=2 & RUN_STALE_EPOCH ---
    const workPause = await mcpCall<{ goal: { id: string }; change: { id: string } }>(mcpClient, 'switchboard_begin_work', {
      request_id: randomUUID(),
      project_id: project.id,
      conversation_key: randomUUID(),
      intent_key: randomUUID(),
      title: 'F5 real pause and detached resume',
      objective: 'Pause mid-planning, let process exit, resume in detached worker',
      acceptance: ['src/app.ts exports fixed = true'],
      agent_type: 'codex-chat',
      likely_scope: ['src/app.ts'],
    });
    const repoPause = setupRepoWorkspace('switchboard-edge-f5resume-', [
      {
        id: 'unit',
        label: 'Unit check',
        command: process.execPath,
        args: ['scripts/check-fix.mjs'],
        timeout_seconds: 15,
        env_allowlist: [],
      },
    ]);
    const pauseReady = join(repoPause, '.switchboard', 'pause-ready.json');
    const pauseRelease = join(repoPause, '.switchboard', 'pause-release');
    const pauseProc = spawnCli(['exec', '--cwd', repoPause, '--change-id', workPause.change.id], {
      SWITCHBOARD_AGENT_TOKEN: cred.token,
      MOCK_ACP_WAIT_ON: 'PLAN_ARTIFACT',
      MOCK_ACP_READY_FILE: pauseReady,
      MOCK_ACP_RELEASE_FILE: pauseRelease,
    });
    await waitForFile(pauseReady, 15000);
    const pausedRunning = listLocalRunJournals(repoPause)[0]!;
    applyLocalRunControl({
      cwd: repoPause,
      run_id: pausedRunning.run_id,
      action: 'pause',
      expected_control_version: pausedRunning.control_version,
      request_id: randomUUID(),
    });
    writeFileSync(pauseRelease, 'go\n', 'utf8');
    const pauseExit = await pauseProc.done;
    assert.equal(pauseExit.code, 0, `Paused worker exit error: ${pauseExit.stderr}`);
    const afterPause = loadRunJournal(repoPause, pausedRunning.run_id)!;
    assert.equal(afterPause.state, 'paused');
    assert.equal(afterPause.run_epoch, 1);

    // Spawn REAL detached recovery worker via applyLocalRunControl(action='resume')!
    const prevEditF = process.env.MOCK_ACP_EDIT_FILE;
    const prevEditC = process.env.MOCK_ACP_EDIT_CONTENT;
    process.env.MOCK_ACP_EDIT_FILE = 'src/app.ts';
    process.env.MOCK_ACP_EDIT_CONTENT = 'export const fixed = true;\nexport const v1Compat = true;\n';
    try {
      const resumeRes = applyLocalRunControl({
        cwd: repoPause,
        run_id: afterPause.run_id,
        action: 'resume',
        expected_control_version: afterPause.control_version,
        request_id: randomUUID(),
        token: cred.token,
      });
      assert.equal(resumeRes.resumed_worker_spawned, true, 'Resume must spawn real detached worker');

      const resumeDeadline = Date.now() + 20000;
      let resumedFinal = loadRunJournal(repoPause, afterPause.run_id)!;
      while (Date.now() < resumeDeadline && !['completed', 'failed', 'waiting_input', 'cancelled'].includes(resumedFinal.state)) {
        await new Promise(r => setTimeout(r, 100));
        resumedFinal = loadRunJournal(repoPause, afterPause.run_id)!;
      }
      assert.equal(resumedFinal.state, 'completed', `Expected detached resume to complete, got ${resumedFinal.state} (${resumedFinal.waiting_reason ?? ''})`);
      assert.equal(resumedFinal.run_epoch, 2, 'Resume must bump run_epoch to 2');
      // Verify old epoch 1 write is rejected with RUN_STALE_EPOCH!
      await mcpExpectError('switchboard_report_run', {
        request_id: randomUUID(),
        operation: 'update',
        run_id: afterPause.run_id,
        change_id: workPause.change.id,
        run_epoch: 1,
        state: 'planning',
      }, 'RUN_STALE_EPOCH');
      console.log('✓ F5 real pause -> detached resume passed (run_epoch bumped 1->2, old epoch 1 rejected with RUN_STALE_EPOCH)');
    } finally {
      if (prevEditF === undefined) delete process.env.MOCK_ACP_EDIT_FILE;
      else process.env.MOCK_ACP_EDIT_FILE = prevEditF;
      if (prevEditC === undefined) delete process.env.MOCK_ACP_EDIT_CONTENT;
      else process.env.MOCK_ACP_EDIT_CONTENT = prevEditC;
    }

    // --- F8: Migration 011 -> 012 incremental upgrade verification ---
    const upgradeSchema = `orch_upg_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const upgConn = connectDatabase(url, upgradeSchema);
    try {
      await upgConn.client.unsafe(`CREATE SCHEMA "${upgradeSchema}"`);
      const migDir = resolve('migrations');
      const migFiles = readdirSync(migDir).filter(f => f.endsWith('.sql')).sort();
      const upTo011 = migFiles.filter(f => Number(f.split('_')[0]) <= 11);
      const mig012 = migFiles.find(f => f.startsWith('012_'));
      const mig013 = migFiles.find(f => f.startsWith('013_'));
      assert.ok(mig012, 'Expected 012_orchestration_step_epoch.sql migration');
      assert.ok(mig013, 'Expected 013_orchestration_step_history_and_versions.sql migration');

      // Apply 001..011 manually matching src/db/migrate.ts schema_migrations table
      await upgConn.client.unsafe(`CREATE TABLE IF NOT EXISTS schema_migrations (version INT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
      for (const f of upTo011) {
        const sql = readFileSync(join(migDir, f), 'utf8');
        await upgConn.client.unsafe(sql);
        const ver = Number(f.split('_')[0]);
        await upgConn.client`INSERT INTO schema_migrations (version) VALUES (${ver})`;
      }
      // Verify 012 & 013 apply cleanly on top of an existing 011 database via real migrate()!
      await migrate(url, upgradeSchema);
      const cols = await upgConn.client`
        SELECT column_name
        FROM information_schema.columns
        WHERE table_schema = ${upgradeSchema} AND table_name = 'workflow_steps' AND column_name IN ('run_epoch', 'task_definition_version')
      `;
      assert.equal(cols.length, 2, 'Expected workflow_steps.run_epoch and task_definition_version columns after incremental upgrade');
      console.log('✓ F8 incremental migration 011 -> 012 -> 013 verified cleanly');
    } finally {
      await upgConn.client.unsafe(`DROP SCHEMA IF EXISTS "${upgradeSchema}" CASCADE`).catch(() => {});
      await upgConn.client.end();
    }
  }

  await mcpClient.close();
} finally {
  if (server) await new Promise<void>(r => server!.close(() => r()));
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
  await connection.client.unsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
  await connection.client.end();
}
