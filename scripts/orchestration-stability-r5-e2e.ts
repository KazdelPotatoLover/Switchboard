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
import { connectDatabase } from '../src/db/client.js';
import { migrate } from '../src/db/migrate.js';
import { CollaborationService } from '../src/domain/service.js';
import { createDefaultOrchestrationConfig, ORCHESTRATION_CONFIG_RELATIVE_PATH } from '../src/orchestration/config.js';
import { applyLocalRunControl, getLocalRunStatus } from '../src/orchestration/controller.js';
import { listLocalRunJournals, loadRunJournal, saveRunJournal } from '../src/orchestration/journal.js';

const MOCK_ACP = resolve('tests/helpers/mock-acp-server.mjs');
const MOCK_CODEX = resolve('tests/helpers/mock-codex-server.mjs');
const CLI_ENTRY = resolve('src/cli/orchestrate.ts');

const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL required');

const schema = `orch_r5_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
const schemaUp = `orch_r5_up_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
const instanceId = randomUUID();
const connection = connectDatabase(url, schema);

function makeTempRepo(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  mkdirSync(join(dir, 'src'), { recursive: true });
  mkdirSync(join(dir, 'docs'), { recursive: true });
  mkdirSync(join(dir, 'scripts'), { recursive: true });
  writeFileSync(join(dir, '.gitignore'), '.switchboard/\n', 'utf8');
  writeFileSync(join(dir, 'src', 'app.ts'), 'export const fixed = false;\nexport const v1Compat = true;\n', 'utf8');
  writeFileSync(
    join(dir, 'scripts', 'check-fix.mjs'),
    'import { readFileSync } from "node:fs"; if (!readFileSync("src/app.ts", "utf8").includes("fixed = true")) process.exit(1); console.log("CRIT0_OK");\n',
    'utf8',
  );
  writeFileSync(
    join(dir, 'scripts', 'check-compat.mjs'),
    'import { readFileSync } from "node:fs"; if (!readFileSync("src/app.ts", "utf8").includes("v1Compat = true")) process.exit(1); console.log("CRIT1_OK");\n',
    'utf8',
  );
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir });
  return dir;
}

async function waitForFile(path: string, timeoutMs = 20000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) return;
    await new Promise(r => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for barrier file ${path}`);
}

async function waitForCondition(fn: () => boolean | Promise<boolean>, label: string, timeoutMs = 20000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise(r => setTimeout(r, 40));
  }
  throw new Error(`Timed out waiting for condition: ${label}`);
}

const activeChildren = new Set<{ child: ReturnType<typeof spawn>; done: Promise<{ code: number | null; stdout: string; stderr: string }> }>();

function spawnCli(args: string[], env: Record<string, string>) {
  const child = spawn(process.execPath, ['--import', 'tsx', CLI_ENTRY, ...args], {
    cwd: resolve('.'),
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', d => { stdout += String(d); });
  child.stderr.on('data', d => { stderr += String(d); });
  const done = new Promise<{ code: number | null; stdout: string; stderr: string }>((res) => {
    child.on('exit', code => {
      activeChildren.delete(entry);
      res({ code, stdout, stderr });
    });
  });
  const entry = { child, done };
  activeChildren.add(entry);
  return entry;
}

async function cleanupActiveChildren() {
  const pending = [...activeChildren];
  activeChildren.clear();
  for (const { child } of pending) {
    try {
      if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGKILL');
      else child.kill('SIGKILL');
    } catch { /* ignore */ }
  }
  await Promise.all(pending.map(({ done }) => Promise.race([done, new Promise(r => setTimeout(r, 2000))])));
}

async function mcpCall<T>(client: Client, name: string, args: Record<string, unknown>): Promise<T> {
  const res = await client.callTool({ name, arguments: args });
  if (res.isError) {
    const text = (res.content as { text?: string }[])[0]?.text ?? '{}';
    const code = (JSON.parse(text) as { error?: { code?: string } }).error?.code ?? 'MCP_ERROR';
    throw new Error(`${code}: ${text}`);
  }
  return (res.structuredContent as { data: T }).data;
}

let server: ReturnType<typeof createServer> | null = null;
const tempDirs: string[] = [];

try {
  // ============================================================================
  // 1. Migration 016 Verification (Standards #2): empty install, 015->016 upgrade,
  //    idempotent repeat, multi-schema, and DB-level cross-project composite FK rejection!
  // ============================================================================
  {
    await connection.client.unsafe(`CREATE SCHEMA "${schema}"`);
    await migrate(url, schema);
    await migrate(url, schema);

    const fkRows = await connection.client`
      SELECT conname FROM pg_constraint
      WHERE connamespace = ${schema}::regnamespace
        AND conname IN ('changes_project_parent_run_fk', 'workflow_run_subtasks_project_worker_session_fk')
      ORDER BY conname
    `;
    assert.deepEqual(
      fkRows.map(r => r.conname),
      ['changes_project_parent_run_fk', 'workflow_run_subtasks_project_worker_session_fk'],
      'Migration 016 must create both same-project composite FKs',
    );

    // Incremental 015 -> 016 upgrade + cross-project FK enforcement check on separate schema
    const upConn = connectDatabase(url, schemaUp);
    try {
      await upConn.client.unsafe(`CREATE SCHEMA "${schemaUp}"`);
      await upConn.client.unsafe(`SET search_path TO "${schemaUp}"`);
      await upConn.client.unsafe('CREATE TABLE IF NOT EXISTS schema_migrations (version INT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())');
      const migFiles = readdirSync(resolve('migrations'))
        .filter(f => /^\d+_.+\.sql$/.test(f))
        .map(file => ({ file, version: Number(file.split('_')[0]) }))
        .sort((a, b) => a.version - b.version);
      for (const { file, version } of migFiles) {
        if (version >= 16) continue;
        await upConn.client.unsafe(readFileSync(resolve('migrations', file), 'utf8'));
        await upConn.client`INSERT INTO schema_migrations (version) VALUES (${version}) ON CONFLICT DO NOTHING`;
      }

      // Upgrade 015 -> 016 idempotently
      await migrate(url, schemaUp);
      await migrate(url, schemaUp);

      // Seed two distinct projects to verify DB-layer composite FK rejects cross-project parent_run_id & worker_session_id!
      const pA = randomUUID();
      const pB = randomUUID();
      const gA = randomUUID();
      const gB = randomUUID();
      const cA = randomUUID();
      const cB = randomUUID();
      const rA = randomUUID();
      const sA = randomUUID();
      const sB = randomUUID();
      await upConn.client`INSERT INTO projects (id, repo, title) VALUES (${pA}, 'org/pA', 'PA'), (${pB}, 'org/pB', 'PB')`;
      await upConn.client`INSERT INTO goals (id, repo, project_id, title, objective, acceptance, created_by) VALUES (${gA}, 'org/pA', ${pA}, 'GA', 'OA', '["A"]'::jsonb, 'alice'), (${gB}, 'org/pB', ${pB}, 'GB', 'OB', '["B"]'::jsonb, 'alice')`;
      await upConn.client`INSERT INTO changes (id, repo, project_id, goal_id, title, status, lifecycle, created_by, likely_scope, error_fingerprints, summary) VALUES (${cA}, 'org/pA', ${pA}, ${gA}, 'CA', 'probable', 'managed', 'alice', '[]'::jsonb, '[]'::jsonb, 's'), (${cB}, 'org/pB', ${pB}, ${gB}, 'CB', 'probable', 'managed', 'alice', '[]'::jsonb, '[]'::jsonb, 's')`;
      await upConn.client`INSERT INTO workflow_runs (id, repo, project_id, change_id, goal_id, initiator_member, template, base_sha, state) VALUES (${rA}, 'org/pA', ${pA}, ${cA}, ${gA}, 'alice', 'parallel_split', '1111111', 'implementing')`;
      await upConn.client`INSERT INTO sessions (id, repo, project_id, member, agent_type) VALUES (${sA}, 'org/pA', ${pA}, 'alice', 'worker'), (${sB}, 'org/pB', ${pB}, 'alice', 'worker')`;

      // Cross-project parent_run_id MUST fail composite FK!
      await assert.rejects(
        () => upConn.client`UPDATE changes SET parent_run_id = ${rA} WHERE id = ${cB}`,
        /changes_project_parent_run_fk/i,
        '016 FAIL: cross-project parent_run_id was not blocked by composite FK',
      );
      // Cross-project worker_session_id MUST fail composite FK!
      const subA = randomUUID();
      await upConn.client`INSERT INTO changes (id, repo, project_id, goal_id, title, status, lifecycle, created_by, likely_scope, error_fingerprints, summary, parent_run_id) VALUES (${subA}, 'org/pA', ${pA}, ${gA}, 'SubA', 'probable', 'managed', 'alice', '[]'::jsonb, '[]'::jsonb, 's', ${rA})`;
      await assert.rejects(
        () => upConn.client`INSERT INTO workflow_run_subtasks (id, project_id, run_id, change_id, subtask_id, worker_session_id, status) VALUES (${randomUUID()}, ${pA}, ${rA}, ${subA}, 'sub-a', ${sB}, 'bound')`,
        /workflow_run_subtasks_project_worker_session_fk/i,
        '016 FAIL: cross-project worker_session_id was not blocked by composite FK',
      );
      // Same-project worker_session_id succeeds cleanly!
      await upConn.client`INSERT INTO workflow_run_subtasks (id, project_id, run_id, change_id, subtask_id, worker_session_id, status) VALUES (${randomUUID()}, ${pA}, ${rA}, ${subA}, 'sub-a', ${sA}, 'bound')`;
    } finally {
      await upConn.client.unsafe(`DROP SCHEMA IF EXISTS "${schemaUp}" CASCADE`).catch(() => {});
      await upConn.client.end();
    }
    console.log('✓ Migration 016 passed (empty, 015->016 upgrade, idempotent, multi-schema, cross-project composite FKs verified)');
  }

  const clock = () => new Date();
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

  let offline = false;
  let droppedRequests = 0;
  const listener = getRequestListener(app.fetch);
  server = createServer((req, res) => {
    if (offline) {
      droppedRequests++;
      req.socket.destroy();
      return;
    }
    return listener(req, res);
  });
  await new Promise<void>(r => server!.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  const inv = await accounts.createInviteTicket({ note: 'r5-e2e' });
  const alice = await accounts.register({
    ticket: inv.ticket,
    username: 'alice',
    displayName: 'Alice',
    password: 'StrongPassword#123',
  });
  const { project } = await projectAccess.createProject(alice.user.id, alice.user.username, {
    title: 'Stability R5',
    repo: 'org/stability-r5',
  });
  const cred = await projectAccess.issueAgentCredential(alice.user.id, project.id, { label: 'cli-r5' });

  const mcpClient = new Client({ name: 'r5-e2e-setup', version: '0.1.0' });
  await mcpClient.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${cred.token}` } },
  }));

  const beginWork = (title: string, acceptance: string[] = ['src/app.ts exports fixed = true'], scope = ['src']) =>
    mcpCall<{ goal: { id: string; version: number; definition_version: number }; change: { id: string; version: number; definition_version: number }; session_id: string }>(
      mcpClient,
      'switchboard_begin_work',
      {
        request_id: randomUUID(),
        project_id: project.id,
        conversation_key: randomUUID(),
        intent_key: randomUUID(),
        title,
        objective: title,
        acceptance,
        agent_type: 'codex-chat',
        likely_scope: scope,
      },
    );

  const setupRepoWorkspace = (
    prefix: string,
    opts: {
      testCommands?: { id: string; label: string; command: string; args: string[]; timeout_seconds: number; env_allowlist: string[]; covers_criteria?: number[]; covers_all_criteria?: boolean }[];
      allowedWritePaths?: string[];
      maxRepairs?: number;
      maxModelTasks?: number;
    } = {},
  ) => {
    const repo = makeTempRepo(prefix);
    tempDirs.push(repo);
    mkdirSync(join(repo, '.switchboard'), { recursive: true, mode: 0o700 });
    writeConnection(repo, {
      version: 1,
      server_url: `${baseUrl}/mcp`,
      instance_id: instanceId,
      user_id: alice.user.id,
      membership_id: undefined,
      credential_id: cred.credential.id,
      repo_binding_version: 1,
      project_id: project.id,
      repo: 'org/stability-r5',
      member: 'alice',
      token_env_var: 'SWITCHBOARD_AGENT_TOKEN',
    });
    const cfg = createDefaultOrchestrationConfig();
    cfg.enabled = true;
    cfg.providers.antigravity = { ...cfg.providers.antigravity!, enabled: true, binary: process.execPath, args: [MOCK_ACP] };
    cfg.providers.codex = { ...cfg.providers.codex!, enabled: true, binary: process.execPath, args: [MOCK_CODEX] };
    if (opts.allowedWritePaths) cfg.workspace.allowed_write_paths = opts.allowedWritePaths;
    if (opts.maxRepairs !== undefined) cfg.budgets.max_repairs = opts.maxRepairs;
    if (opts.maxModelTasks !== undefined) cfg.budgets.max_model_tasks = opts.maxModelTasks;
    const cmds = opts.testCommands ?? [
      { id: 'unit', label: 'Unit', command: process.execPath, args: ['scripts/check-fix.mjs'], timeout_seconds: 15, env_allowlist: [], covers_all_criteria: true },
    ];
    cfg.test_commands = cmds as typeof cfg.test_commands;
    cfg.default_test_command_ids = cmds.map(c => c.id);
    const cfgPath = join(repo, ORCHESTRATION_CONFIG_RELATIVE_PATH);
    writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), 'utf8');
    return { repo, cfgPath };
  };

  const readPrompts = (path: string) =>
    existsSync(path)
      ? readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map(l => (JSON.parse(l) as { prompt: string }).prompt)
      : [];

  // ============================================================================
  // 2. R25 (P0): Lost completion request -> workspace scope narrowed before retry
  //    -> completion retry MUST re-verify latest scope and block delivery!
  // ============================================================================
  {
    const work = await beginWork('R25 completion retry scope recheck', ['Crit 0', 'Crit 1'], ['src']);
    const { repo, cfgPath } = setupRepoWorkspace('sb-r5-r25-', {
      testCommands: [{ id: 'c0', label: 'Fix', command: process.execPath, args: ['scripts/check-fix.mjs'], timeout_seconds: 15, env_allowlist: [], covers_criteria: [0] }],
    });
    const env = {
      SWITCHBOARD_AGENT_TOKEN: cred.token,
      MOCK_ACP_EDIT_FILE: 'src/app.ts',
      MOCK_ACP_EDIT_CONTENT: 'export const fixed = true;\nexport const v1Compat = true;\n',
      MOCK_CODEX_SCENARIO: 'audit_pass',
    };
    await spawnCli(['exec', '--cwd', repo, '--change-id', work.change.id], env).done;
    const runId = listLocalRunJournals(repo)[0]!.run_id;

    // Add 2nd criterion command
    const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
    cfg.test_commands.push({ id: 'c1', label: 'Compat', command: process.execPath, args: ['scripts/check-compat.mjs'], timeout_seconds: 15, env_allowlist: [], covers_criteria: [1] });
    cfg.default_test_command_ids = ['c0', 'c1'];
    writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), 'utf8');

    let completeAttempts = 0;
    const proxy = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', c => chunks.push(Buffer.from(c)));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        const text = body.toString('utf8');
        if (text.includes('"operation":"complete"')) {
          completeAttempts++;
          if (completeAttempts === 1) {
            cfg.workspace.allowed_write_paths = ['docs'];
            writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), 'utf8');
            res.socket?.destroy();
            return;
          }
        }
        void fetch(`${baseUrl}${req.url ?? '/mcp'}`, {
          method: req.method,
          headers: req.headers as Record<string, string>,
          body: req.method === 'GET' || req.method === 'HEAD' ? undefined : body,
        }).then(async up => {
          const buf = Buffer.from(await up.arrayBuffer());
          res.writeHead(up.status, Object.fromEntries(up.headers.entries()));
          res.end(buf);
        }).catch(() => { res.statusCode = 502; res.end(); });
      });
    });
    await new Promise<void>(r => proxy.listen(0, '127.0.0.1', r));
    const proxyPort = (proxy.address() as { port: number }).port;
    writeConnection(repo, {
      version: 1, server_url: `http://127.0.0.1:${proxyPort}/mcp`, instance_id: instanceId, user_id: alice.user.id,
      membership_id: undefined, credential_id: cred.credential.id, repo_binding_version: 1, project_id: project.id,
      repo: 'org/stability-r5', member: 'alice', token_env_var: 'SWITCHBOARD_AGENT_TOKEN',
    }, { overwrite: true });

    try {
      const res = await spawnCli(['resume', '--cwd', repo, '--run-id', runId], env).done;
      assert.equal(res.code, 0, `R25 resume crashed: ${res.stderr}`);
      assert.equal(completeAttempts, 1, 'R25 FAIL: retry should have been blocked BEFORE sending 2nd completion request!');
      const after = loadRunJournal(repo, runId)!;
      assert.equal(after.state, 'waiting_input');
      const [dbRun] = await connection.client`SELECT state FROM workflow_runs WHERE id = ${runId}`;
      const [dbCh] = await connection.client`SELECT status FROM changes WHERE id = ${work.change.id}`;
      assert.equal(dbRun?.state, 'waiting_input', 'R25: server run must reconcile cleanly to waiting_input');
      assert.notEqual(dbCh?.status, 'completed', 'R25 FAIL: out-of-scope candidate was delivered after lost completion request');
      assert.ok(readFileSync(join(after.worktree_path!, 'src', 'app.ts'), 'utf8').includes('fixed = true'), 'Candidate file preserved');
    } finally {
      await new Promise<void>(r => proxy.close(() => r()));
    }
    console.log('✓ R25 passed (completion retry re-checked latest scope & blocked out-of-scope delivery; local & server aligned to waiting_input)');
  }

  // ============================================================================
  // 3. R26 (P0): Parallel run paused -> parent acceptance updated -> resume MUST
  //    abandon stale v1 subtasks, re-split with v2 acceptance, and complete v2!
  // ============================================================================
  {
    const work = await beginWork('R26 Parallel Acceptance Update', ['Both modules exist'], ['src']);
    const { repo } = setupRepoWorkspace('sb-r5-r26-', {
      maxModelTasks: 20,
      testCommands: [{ id: 'unit', label: 'Unit', command: 'git', args: ['ls-files', '--error-unmatch', 'src/server.ts', 'src/view.ts'], timeout_seconds: 15, env_allowlist: [], covers_all_criteria: true }],
    });
    const ready = join(repo, '.switchboard', 'r26-ready');
    const rel = join(repo, '.switchboard', 'r26-release');
    const promptLog = join(repo, '.switchboard', 'r26-prompts.jsonl');

    const p1 = spawnCli(['exec', '--cwd', repo, '--change-id', work.change.id, '--template', 'parallel_split'], {
      SWITCHBOARD_AGENT_TOKEN: cred.token,
      MOCK_ACP_PROMPT_LOG: promptLog,
      MOCK_ACP_PARALLEL_MODE: '1',
      MOCK_ACP_READY_FILE: ready,
      MOCK_ACP_RELEASE_FILE: rel,
      MOCK_ACP_WAIT_ON: 'Implement assigned parallel subtask',
      MOCK_CODEX_SCENARIO: 'audit_pass',
    });
    await waitForFile(ready);
    await waitForCondition(() => Boolean(listLocalRunJournals(repo)[0]?.parallel_subtasks.some(s => s.status === 'verifying')), 'R26 one subtask verifying');
    const jBefore = listLocalRunJournals(repo)[0]!;
    const actor = await projectAccess.resolveWebActorForProject(alice.user.id, project.id);
    const snapshot = await service.execute(actor, 'switchboard_get_project', { project_id: project.id }) as {
      changes: { id: string; model_name?: string; orchestration?: { state: string; model_source: string } }[];
    };
    const verified = jBefore.parallel_subtasks.find(s => s.status === 'verifying')!;
    const worker = jBefore.steps.find(s => s.subtask_id === verified.subtask_id && s.model_verified);
    const child = snapshot.changes.find(c => c.id === verified.change_id);
    applyLocalRunControl({ cwd: repo, run_id: jBefore.run_id, action: 'pause', expected_control_version: jBefore.control_version, request_id: randomUUID(), spawnWorker: false });
    const r1 = await p1.done;
    assert.equal(r1.code, 0, `R26 pause failed: ${r1.stderr}`);
    assert.equal(loadRunJournal(repo, jBefore.run_id)?.state, 'paused');
    assert.ok(worker?.actual_model);
    assert.equal(child?.model_name, worker.actual_model, '子卡应展示实际执行模型');
    assert.equal(child?.orchestration?.model_source, 'last_verified');
    assert.equal(child?.orchestration?.state, 'verifying');
    assert.notEqual(snapshot.changes.find(c => c.id === work.change.id)?.orchestration?.model_source, 'current_verified');
    const callsBeforeResume = readPrompts(promptLog).length;

    // Update parent task acceptance via switchboard_manage_work while paused!
    const [taskRow] = await connection.client`SELECT version FROM changes WHERE id = ${work.change.id}`;
    await mcpCall(mcpClient, 'switchboard_manage_work', {
      request_id: randomUUID(),
      change_id: work.change.id,
      expected_version: taskRow!.version,
      session_id: work.session_id,
      task_acceptance: ['UPDATED CRITERION: Both modules must include offline support'],
    });

    const r2 = await spawnCli(['resume', '--cwd', repo, '--run-id', jBefore.run_id], {
      SWITCHBOARD_AGENT_TOKEN: cred.token,
      MOCK_ACP_PROMPT_LOG: promptLog,
      MOCK_ACP_PARALLEL_MODE: '1',
      MOCK_CODEX_SCENARIO: 'audit_pass',
    }).done;
    assert.equal(r2.code, 0, `R26 resume failed: ${r2.stderr}`);
    const jDone = loadRunJournal(repo, jBefore.run_id)!;
    assert.equal(jDone.state, 'completed');
    const resumedPrompts = readPrompts(promptLog).slice(callsBeforeResume);
    assert.ok(
      resumedPrompts.some(p => p.includes('PARALLEL_SPLIT_ARTIFACT') && p.includes('UPDATED CRITERION')),
      'R26 FAIL: resumed parallel run did not re-split with updated v2 acceptance!',
    );
    const goalChanges = await connection.client`SELECT title, status, task_acceptance, definition_version FROM changes WHERE goal_id = ${work.goal.id}`;
    const staleCompleted = goalChanges.filter(c => c.status === 'completed' && JSON.stringify(c.task_acceptance).includes('Both modules exist'));
    assert.equal(staleCompleted.length, 0, 'R26 FAIL: stale v1 subtasks were completed alongside v2 parent!');
    const abandonedStale = goalChanges.filter(c => c.status === 'abandoned' && JSON.stringify(c.task_acceptance).includes('Both modules exist'));
    assert.ok(abandonedStale.length >= 1, 'R26: stale v1 subtasks should be marked abandoned');
    console.log('✓ R26 passed (paused parallel run with updated parent acceptance abandoned stale v1 subtasks, re-split with v2, and completed cleanly)');
  }

  // ============================================================================
  // 4. R27 (P0): Repeated `cancel` MUST NOT overwrite `writer_stop_confirmed=false`
  //    or downgrade `recovery_required` when previous writer stop was unconfirmed!
  // ============================================================================
  {
    const work = await beginWork('R27 unconfirmed stop cancel protection');
    const { repo } = setupRepoWorkspace('sb-r5-r27-', { allowedWritePaths: ['src'] });
    const ready = join(repo, '.switchboard', 'r27-ready');
    const rel = join(repo, '.switchboard', 'r27-release');
    const env = {
      SWITCHBOARD_AGENT_TOKEN: cred.token,
      MOCK_ACP_EDIT_FILE: 'src/app.ts',
      MOCK_ACP_EDIT_CONTENT: 'export const fixed = true;\nexport const v1Compat = true;\n',
      MOCK_CODEX_SCENARIO: 'audit_pass',
    };
    const p = spawnCli(['exec', '--cwd', repo, '--change-id', work.change.id], {
      ...env,
      MOCK_ACP_READY_FILE: ready,
      MOCK_ACP_RELEASE_FILE: rel,
      MOCK_ACP_WAIT_ON: 'Implement the approved plan',
    });
    await waitForFile(ready);
    const j0 = listLocalRunJournals(repo)[0]!;
    droppedRequests = 0;
    offline = true;
    applyLocalRunControl({ cwd: repo, run_id: j0.run_id, action: 'cancel', expected_control_version: j0.control_version, request_id: randomUUID(), spawnWorker: false });
    await waitForCondition(() => droppedRequests > 0, 'R27 network drop during cancel');
    await p.done;
    offline = false;

    // Seed unconfirmed writer stop in journal (as if executor crashed before confirming writer exited)
    const seeded = loadRunJournal(repo, j0.run_id)!;
    const origCancelReqId = seeded.pending_server_cancel!.request_id;
    seeded.state = 'recovery_required';
    seeded.pending_server_cancel!.writer_stop_confirmed = false;
    seeded.waiting_reason = 'Cancel requested, but write process stop could not be confirmed; inspect worktree before resuming.';
    saveRunJournal(repo, seeded);

    // 1. sync-cancel refuses
    const syncRes = await spawnCli(['sync-cancel', '--cwd', repo, '--run-id', j0.run_id], env).done;
    assert.equal(syncRes.code, 0);
    assert.equal(loadRunJournal(repo, j0.run_id)?.pending_server_cancel?.writer_stop_confirmed, false);
    assert.equal((await connection.client`SELECT state FROM workflow_runs WHERE id = ${j0.run_id}`)[0]?.state, 'implementing');

    // 2. Repeated CLI cancel with current control_version MUST ALSO stay blocked in recovery_required & preserve original request_id!
    const repRes = await spawnCli(['cancel', '--cwd', repo, '--run-id', j0.run_id, '--control-version', String(seeded.control_version)], env).done;
    assert.equal(repRes.code, 0);
    const afterRep = loadRunJournal(repo, j0.run_id)!;
    assert.equal(afterRep.state, 'recovery_required', 'R27 FAIL: repeated cancel downgraded recovery_required');
    assert.equal(afterRep.pending_server_cancel?.writer_stop_confirmed, false, 'R27 FAIL: repeated cancel overwrote writer_stop_confirmed');
    assert.equal(afterRep.pending_server_cancel?.request_id, origCancelReqId, 'R27 FAIL: repeated cancel replaced original cancel request_id');
    assert.equal((await connection.client`SELECT state FROM workflow_runs WHERE id = ${j0.run_id}`)[0]?.state, 'implementing', 'R27 FAIL: server cancelled despite unconfirmed stop');
    const latestCtrl = getLocalRunStatus(repo, j0.run_id).controls?.at(-1);
    assert.equal(latestCtrl?.status, 'rejected');
    console.log('✓ R27 passed (repeated cancel preserved recovery_required, writer_stop_confirmed=false, original request_id, and blocked server cancellation)');
  }

  // ============================================================================
  // 5. R28 (P1): Lost resume response + subsequent inspect also dropped -> next
  //    resume adopts server epoch 2 with epoch-2 seq=1 (NOT epoch-1 seq=9!) & completes!
  // ============================================================================
  {
    const work = await beginWork('R28 lost resume response & follow-up drop', ['Crit 0', 'Crit 1'], ['src']);
    const { repo, cfgPath } = setupRepoWorkspace('sb-r5-r28-', {
      testCommands: [{ id: 'c0', label: 'Fix', command: process.execPath, args: ['scripts/check-fix.mjs'], timeout_seconds: 15, env_allowlist: [], covers_criteria: [0] }],
    });
    const env = {
      SWITCHBOARD_AGENT_TOKEN: cred.token,
      MOCK_ACP_EDIT_FILE: 'src/app.ts',
      MOCK_ACP_EDIT_CONTENT: 'export const fixed = true;\nexport const v1Compat = true;\n',
      MOCK_CODEX_SCENARIO: 'audit_pass',
    };
    await spawnCli(['exec', '--cwd', repo, '--change-id', work.change.id], env).done;
    const runId = listLocalRunJournals(repo)[0]!.run_id;
    const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
    cfg.test_commands.push({ id: 'c1', label: 'Compat', command: process.execPath, args: ['scripts/check-compat.mjs'], timeout_seconds: 15, env_allowlist: [], covers_criteria: [1] });
    cfg.default_test_command_ids = ['c0', 'c1'];
    writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), 'utf8');

    let discard = true;
    let droppedResumeResp = 0;
    let resumeCount = 0;
    const proxy = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', c => chunks.push(Buffer.from(c)));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        const text = body.toString('utf8');
        if (text.includes('"operation":"resume"')) resumeCount++;
        if (discard && droppedResumeResp > 0) {
          res.socket?.destroy();
          return;
        }
        void fetch(`${baseUrl}${req.url ?? '/mcp'}`, {
          method: req.method,
          headers: req.headers as Record<string, string>,
          body: req.method === 'GET' || req.method === 'HEAD' ? undefined : body,
        }).then(async up => {
          const buf = Buffer.from(await up.arrayBuffer());
          if (discard && text.includes('"operation":"resume"')) {
            droppedResumeResp++;
            res.socket?.destroy();
            return;
          }
          res.writeHead(up.status, Object.fromEntries(up.headers.entries()));
          res.end(buf);
        }).catch(() => { res.statusCode = 502; res.end(); });
      });
    });
    await new Promise<void>(r => proxy.listen(0, '127.0.0.1', r));
    const proxyPort = (proxy.address() as { port: number }).port;
    writeConnection(repo, {
      version: 1, server_url: `http://127.0.0.1:${proxyPort}/mcp`, instance_id: instanceId, user_id: alice.user.id,
      membership_id: undefined, credential_id: cred.credential.id, repo_binding_version: 1, project_id: project.id,
      repo: 'org/stability-r5', member: 'alice', token_env_var: 'SWITCHBOARD_AGENT_TOKEN',
    }, { overwrite: true });

    try {
      const r1 = await spawnCli(['resume', '--cwd', repo, '--run-id', runId], env).done;
      assert.notEqual(r1.code, 0);
      assert.equal(droppedResumeResp, 1);
      assert.ok(loadRunJournal(repo, runId)?.pending_resume);

      // Restore network -> next resume MUST adopt server epoch 2 with seq=1 -> 2, 3, 4 (NO EVENT_SEQ_GAP!) & complete!
      discard = false;
      const r2 = await spawnCli(['resume', '--cwd', repo, '--run-id', runId], env).done;
      assert.equal(r2.code, 0, `R28 recovery failed: ${r2.stderr}`);
      const after = loadRunJournal(repo, runId)!;
      assert.equal(after.state, 'completed');
      assert.equal(after.run_epoch, 2);
      assert.equal(resumeCount, 1, 'R28: adopted resume must NOT resend a 2nd resume request');
      const epoch2Seqs = after.events.filter(e => e.run_epoch === 2).map(e => e.seq);
      assert.deepEqual(epoch2Seqs, epoch2Seqs.map((_, i) => i + 1), `R28 FAIL: epoch 2 event seqs not contiguous from 1: ${JSON.stringify(epoch2Seqs)}`);
    } finally {
      await new Promise<void>(r => proxy.close(() => r()));
    }
    console.log('✓ R28 passed (lost resume response + follow-up drop adopted epoch 2 with contiguous seq 1..N and completed cleanly)');
  }

  // ============================================================================
  // 6. R29 (P1): Parallel split -> integrated -> test fail -> approved repair 1
  //    paused -> resume MUST dispatch epoch-2 repairing with failure context & complete!
  // ============================================================================
  {
    const work = await beginWork('R29 parallel post-integration repair resume', ['Both modules exist and src/app.ts fixed=true'], ['src']);
    const { repo } = setupRepoWorkspace('sb-r5-r29-', {
      maxRepairs: 1,
      maxModelTasks: 20,
      testCommands: [{ id: 'unit', label: 'Unit', command: process.execPath, args: ['scripts/check-fix.mjs'], timeout_seconds: 15, env_allowlist: [], covers_all_criteria: true }],
    });
    const ready = join(repo, '.switchboard', 'r29-ready');
    const rel = join(repo, '.switchboard', 'r29-release');
    const promptLog = join(repo, '.switchboard', 'r29-prompts.jsonl');
    const env = {
      SWITCHBOARD_AGENT_TOKEN: cred.token,
      MOCK_ACP_PARALLEL_MODE: '1',
      MOCK_ACP_PROMPT_LOG: promptLog,
      MOCK_ACP_EDIT_FILE: 'src/app.ts',
      MOCK_ACP_EDIT_CONTENT: 'export const fixed = false;\nexport const v1Compat = true;\n',
      MOCK_ACP_REPAIR_EDIT_CONTENT: 'export const fixed = true;\nexport const v1Compat = true;\n',
      MOCK_CODEX_SCENARIO: 'audit_pass',
    };
    const p1 = spawnCli(['exec', '--cwd', repo, '--change-id', work.change.id, '--template', 'parallel_split'], {
      ...env,
      MOCK_ACP_READY_FILE: ready,
      MOCK_ACP_RELEASE_FILE: rel,
      MOCK_ACP_WAIT_ON: 'Repair the verified issues',
    });
    await waitForFile(ready);
    const jMid = listLocalRunJournals(repo)[0]!;
    assert.equal(jMid.budget_usage.repairs, 1);
    assert.ok(jMid.active_repair_round);
    applyLocalRunControl({ cwd: repo, run_id: jMid.run_id, action: 'pause', expected_control_version: jMid.control_version, request_id: randomUUID(), spawnWorker: false });
    const r1 = await p1.done;
    assert.equal(r1.code, 0, `R29 pause failed: ${r1.stderr}`);
    assert.equal(loadRunJournal(repo, jMid.run_id)?.state, 'paused');

    const r2 = await spawnCli(['resume', '--cwd', repo, '--run-id', jMid.run_id], env).done;
    assert.equal(r2.code, 0, `R29 resume failed: ${r2.stderr}`);
    const jDone = loadRunJournal(repo, jMid.run_id)!;
    assert.equal(jDone.state, 'completed', `R29 FAIL: expected completed, got ${jDone.state} (${jDone.waiting_reason})`);
    assert.equal(jDone.budget_usage.repairs, 1, 'R29: must not double-charge repair budget');
    assert.ok(jDone.steps.some(s => s.run_epoch === 2 && s.phase === 'repairing' && s.status === 'completed'), 'R29: epoch 2 repairing step must execute & complete');
    const repairPrompts = readPrompts(promptLog).filter(p => p.includes('Repair the verified issues'));
    assert.equal(repairPrompts.length, 2);
    assert.ok(repairPrompts[1]!.includes('Failing Test Report'), 'R29: resumed parallel repair must preserve Failing Test Report');
    console.log('✓ R29 passed (parallel post-integration approved repair resumed with failure context, 1 repair budget, and completed)');
  }

  // ============================================================================
  // 7. R30 (P1): Completed run with unsynced pending_memory_writes ->
  //    BOTH `sync-memory` CLI (idempotent, 1 DB row, 0 model calls) AND `resume` work cleanly!
  // ============================================================================
  {
    const runCompletedMemoryDrop = async (label: string, recoveryMode: 'sync-memory' | 'resume') => {
      const work = await beginWork(`R30 ${label}`, ['Crit 0', 'Crit 1'], ['src']);
      const { repo, cfgPath } = setupRepoWorkspace(`sb-r5-r30-${recoveryMode}-`, {
        testCommands: [{ id: 'c0', label: 'Fix', command: process.execPath, args: ['scripts/check-fix.mjs'], timeout_seconds: 15, env_allowlist: [], covers_criteria: [0] }],
      });
      const env = {
        SWITCHBOARD_AGENT_TOKEN: cred.token,
        MOCK_ACP_EDIT_FILE: 'src/app.ts',
        MOCK_ACP_EDIT_CONTENT: 'export const fixed = true;\nexport const v1Compat = true;\n',
        MOCK_CODEX_SCENARIO: 'audit_pass',
      };
      await spawnCli(['exec', '--cwd', repo, '--change-id', work.change.id], env).done;
      const runId = listLocalRunJournals(repo)[0]!.run_id;
      const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
      cfg.test_commands.push({ id: 'c1', label: 'Compat', command: process.execPath, args: ['scripts/check-compat.mjs'], timeout_seconds: 15, env_allowlist: [], covers_criteria: [1] });
      cfg.default_test_command_ids = ['c0', 'c1'];
      writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), 'utf8');

      let dropMemory = true;
      let droppedMemCount = 0;
      const proxy = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', c => chunks.push(Buffer.from(c)));
        req.on('end', () => {
          const body = Buffer.concat(chunks);
          const text = body.toString('utf8');
          if (dropMemory && text.includes('switchboard_publish_findings')) {
            droppedMemCount++;
            res.socket?.destroy();
            return;
          }
          void fetch(`${baseUrl}${req.url ?? '/mcp'}`, {
            method: req.method,
            headers: req.headers as Record<string, string>,
            body: req.method === 'GET' || req.method === 'HEAD' ? undefined : body,
          }).then(async up => {
            const buf = Buffer.from(await up.arrayBuffer());
            res.writeHead(up.status, Object.fromEntries(up.headers.entries()));
            res.end(buf);
          }).catch(() => { res.statusCode = 502; res.end(); });
        });
      });
      await new Promise<void>(r => proxy.listen(0, '127.0.0.1', r));
      const proxyPort = (proxy.address() as { port: number }).port;
      writeConnection(repo, {
        version: 1, server_url: `http://127.0.0.1:${proxyPort}/mcp`, instance_id: instanceId, user_id: alice.user.id,
        membership_id: undefined, credential_id: cred.credential.id, repo_binding_version: 1, project_id: project.id,
        repo: 'org/stability-r5', member: 'alice', token_env_var: 'SWITCHBOARD_AGENT_TOKEN',
      }, { overwrite: true });

      try {
        const r1 = await spawnCli(['resume', '--cwd', repo, '--run-id', runId], env).done;
        assert.equal(r1.code, 0, `R30 initial completion failed: ${r1.stderr}`);
        assert.ok(droppedMemCount > 0);
        const jAfterComp = loadRunJournal(repo, runId)!;
        assert.equal(jAfterComp.state, 'completed');
        assert.ok(jAfterComp.pending_memory_writes.some(m => !m.synced), 'Expected unsynced finding after dropped publish');
        const epochBefore = jAfterComp.run_epoch;

        dropMemory = false;
        const acpLog = join(repo, '.switchboard', 'r30-acp.jsonl');
        const codexLog = join(repo, '.switchboard', 'r30-codex.jsonl');
        const recEnv = { ...env, MOCK_ACP_PROMPT_LOG: acpLog, MOCK_CODEX_PROMPT_LOG: codexLog };

        if (recoveryMode === 'sync-memory') {
          const s1 = await spawnCli(['sync-memory', '--cwd', repo, '--run-id', runId], recEnv).done;
          assert.equal(s1.code, 0, `sync-memory #1 failed: ${s1.stderr}`);
          const s2 = await spawnCli(['sync-memory', '--cwd', repo, '--run-id', runId], recEnv).done;
          assert.equal(s2.code, 0, `sync-memory #2 (idempotent repeat) failed: ${s2.stderr}`);
        } else {
          const s1 = await spawnCli(['resume', '--cwd', repo, '--run-id', runId], recEnv).done;
          assert.equal(s1.code, 0, `resume memory flush failed: ${s1.stderr}`);
          // Once all memory is synced, a subsequent resume on terminal `completed` MUST still be rejected!
          const s2 = await spawnCli(['resume', '--cwd', repo, '--run-id', runId], recEnv).done;
          assert.notEqual(s2.code, 0, 'Resume on completed run with 0 unsynced writes must stay rejected');
        }

        assert.equal(existsSync(acpLog), false, 'R30: memory flush must make 0 ACP model calls');
        assert.equal(existsSync(codexLog), false, 'R30: memory flush must make 0 Codex model calls');
        const jFinal = loadRunJournal(repo, runId)!;
        assert.equal(jFinal.state, 'completed');
        assert.equal(jFinal.run_epoch, epochBefore, 'R30: memory flush must not bump run_epoch');
        assert.ok(jFinal.pending_memory_writes.every(m => m.synced), 'R30 FAIL: memory writes still unsynced');
        const dbFindings = await connection.client`SELECT id FROM findings WHERE change_id = ${work.change.id}`;
        assert.equal(dbFindings.length, jFinal.pending_memory_writes.filter(m => m.kind === 'finding').length, 'R30: finding must be persisted exactly once');
      } finally {
        await new Promise<void>(r => proxy.close(() => r()));
      }
    };

    await runCompletedMemoryDrop('via dedicated sync-memory CLI', 'sync-memory');
    await runCompletedMemoryDrop('via resume compatibility path', 'resume');
    console.log('✓ R30 passed (both `sync-memory` CLI and `resume` idempotently flushed completed-run findings with 0 model calls and exactly-once DB persistence)');
  }

  // ============================================================================
  // 8. Standards #1: Non-transient server rejection of `finalizing` transition
  //    MUST NOT be silently swallowed — blocks completion & enters recovery_required!
  // ============================================================================
  {
    const work = await beginWork('Standards #1 finalizing rejection', ['Crit 0', 'Crit 1'], ['src']);
    const { repo, cfgPath } = setupRepoWorkspace('sb-r5-s1-', {
      testCommands: [{ id: 'c0', label: 'Fix', command: process.execPath, args: ['scripts/check-fix.mjs'], timeout_seconds: 15, env_allowlist: [], covers_criteria: [0] }],
    });
    const env = {
      SWITCHBOARD_AGENT_TOKEN: cred.token,
      MOCK_ACP_EDIT_FILE: 'src/app.ts',
      MOCK_ACP_EDIT_CONTENT: 'export const fixed = true;\nexport const v1Compat = true;\n',
      MOCK_CODEX_SCENARIO: 'audit_pass',
    };
    await spawnCli(['exec', '--cwd', repo, '--change-id', work.change.id], env).done;
    const runId = listLocalRunJournals(repo)[0]!.run_id;
    const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
    cfg.test_commands.push({ id: 'c1', label: 'Compat', command: process.execPath, args: ['scripts/check-compat.mjs'], timeout_seconds: 15, env_allowlist: [], covers_criteria: [1] });
    cfg.default_test_command_ids = ['c0', 'c1'];
    writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), 'utf8');

    let rejectedFinalizing = false;
    let completeSawCall = false;
    const proxy = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', c => chunks.push(Buffer.from(c)));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        const text = body.toString('utf8');
        if (text.includes('"operation":"complete"')) completeSawCall = true;
        if (text.includes('"operation":"update"') && text.includes('"state":"finalizing"')) {
          rejectedFinalizing = true;
          const reqObj = JSON.parse(text) as { id?: unknown };
          const rpcErr = {
            jsonrpc: '2.0',
            id: reqObj.id ?? 1,
            result: {
              isError: true,
              content: [{ type: 'text', text: JSON.stringify({ error: { code: 'RUN_STALE_EPOCH', message: 'Injected finalizing epoch rejection' } }) }],
            },
          };
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(rpcErr));
          return;
        }
        void fetch(`${baseUrl}${req.url ?? '/mcp'}`, {
          method: req.method,
          headers: req.headers as Record<string, string>,
          body: req.method === 'GET' || req.method === 'HEAD' ? undefined : body,
        }).then(async up => {
          const buf = Buffer.from(await up.arrayBuffer());
          res.writeHead(up.status, Object.fromEntries(up.headers.entries()));
          res.end(buf);
        }).catch(() => { res.statusCode = 502; res.end(); });
      });
    });
    await new Promise<void>(r => proxy.listen(0, '127.0.0.1', r));
    const proxyPort = (proxy.address() as { port: number }).port;
    writeConnection(repo, {
      version: 1, server_url: `http://127.0.0.1:${proxyPort}/mcp`, instance_id: instanceId, user_id: alice.user.id,
      membership_id: undefined, credential_id: cred.credential.id, repo_binding_version: 1, project_id: project.id,
      repo: 'org/stability-r5', member: 'alice', token_env_var: 'SWITCHBOARD_AGENT_TOKEN',
    }, { overwrite: true });

    try {
      const r = await spawnCli(['resume', '--cwd', repo, '--run-id', runId], env).done;
      assert.equal(r.code, 0);
      assert.equal(rejectedFinalizing, true, 'Proxy must intercept finalizing update');
      assert.equal(completeSawCall, false, 'Standards #1 FAIL: executor proceeded to completeRunAtomically after server rejected finalizing!');
      const after = loadRunJournal(repo, runId)!;
      assert.equal(after.state, 'recovery_required');
      assert.equal(after.pending_completion, null);
    } finally {
      await new Promise<void>(r => proxy.close(() => r()));
    }
    console.log('✓ Standards #1 passed (explicit server rejection on finalizing halted before completion and entered recovery_required)');
  }

  await mcpClient.close();
  console.log('\nALL ROUND 5 STABILITY E2E SCENARIOS PASSED (Migration 016 + R25–R30 + Standards #1–#2 + sync-memory)');
} finally {
  await cleanupActiveChildren();
  if (server) await new Promise<void>(r => server!.close(() => r()));
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
  await connection.client.unsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
  await connection.client.end();
}
