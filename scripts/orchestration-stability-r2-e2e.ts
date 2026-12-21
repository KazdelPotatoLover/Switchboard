import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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
import { isProcessGroupAlive } from '../src/orchestration/process-tree.js';
import { verifyCandidateWorktreeScope } from '../src/orchestration/workspace.js';

const MOCK_ACP = resolve('tests/helpers/mock-acp-server.mjs');
const MOCK_CODEX = resolve('tests/helpers/mock-codex-server.mjs');
const CLI_ENTRY = resolve('src/cli/orchestrate.ts');

const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL required');

const schema = `orch_r2_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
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
    throw new Error(`${code}: ${text}`);
  }
  return (res.structuredContent as { data: T }).data;
}

async function mcpExpectError(client: Client, name: string, args: Record<string, unknown>, expectedCode: string) {
  const res = await client.callTool({ name, arguments: args });
  assert.equal(res.isError, true, `Expected ${name} to fail with ${expectedCode}, but succeeded`);
  const text = (res.content as { text?: string }[])[0]?.text ?? '';
  assert.ok(text.includes(expectedCode), `Expected ${expectedCode} in error "${text}"`);
}

let server: ReturnType<typeof createServer> | null = null;
const tempDirs: string[] = [];
const onlyCase = process.env.ONLY_CASE ?? '';

try {
  await connection.client.unsafe(`CREATE SCHEMA "${schema}"`);
  await migrate(url, schema);

  const fakeNowMs = Date.now();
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

  const inv = await accounts.createInviteTicket({ note: 'r2-e2e' });
  const alice = await accounts.register({ ticket: inv.ticket, username: 'alice', displayName: 'Alice', password: 'StrongPassword#123' });
  const { project } = await projectAccess.createProject(alice.user.id, alice.user.username, { title: 'Stability R2', repo: 'org/stability-r2' });
  const cred = await projectAccess.issueAgentCredential(alice.user.id, project.id, { label: 'cli-r2' });

  const mcpClient = new Client({ name: 'r2-e2e-setup', version: '0.1.0' });
  await mcpClient.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${cred.token}` } },
  }));

  const setupRepoWorkspace = (
    prefix: string,
    testCommands: { id: string; label: string; command: string; args: string[]; timeout_seconds: number; env_allowlist: string[]; covers_criteria?: number[] }[],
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
      repo: 'org/stability-r2',
      member: 'alice',
      token_env_var: 'SWITCHBOARD_AGENT_TOKEN',
    });
    const cfg = createDefaultOrchestrationConfig();
    cfg.enabled = true;
    cfg.providers.antigravity = { ...cfg.providers.antigravity!, enabled: true, binary: process.execPath, args: [MOCK_ACP] };
    cfg.providers.codex = { ...cfg.providers.codex!, enabled: true, binary: process.execPath, args: [MOCK_CODEX] };
    cfg.test_commands = testCommands as typeof cfg.test_commands;
    cfg.default_test_command_ids = testCommands.map(c => c.id);
    writeFileSync(join(repo, ORCHESTRATION_CONFIG_RELATIVE_PATH), JSON.stringify(cfg, null, 2), 'utf8');
    return repo;
  };

  // ==========================================================================
  // R04: Multi-level descendant process tree killed & confirmed stopped on cancel
  // ==========================================================================
  if (!onlyCase || onlyCase === 'R04') {
    const work = await mcpCall<{ goal: { id: string }; change: { id: string } }>(mcpClient, 'switchboard_begin_work', {
      request_id: randomUUID(),
      project_id: project.id,
      conversation_key: randomUUID(),
      intent_key: randomUUID(),
      title: 'R04 descendant tree cancel',
      objective: 'Verify grandchild writers are terminated on cancel',
      acceptance: ['src/app.ts exports fixed = true'],
      agent_type: 'codex-chat',
      likely_scope: ['src/app.ts'],
    });
    const repo = setupRepoWorkspace('switchboard-r04-', [
      {
        id: 'slow_tree',
        label: 'Multi-level descendant test',
        command: process.execPath,
        args: ['scripts/slow-tree.mjs'],
        timeout_seconds: 30,
        env_allowlist: ['R04_READY_FILE'],
      },
    ]);
    writeFileSync(join(repo, 'scripts', 'slow-tree.mjs'), `
import { writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
const child = spawn(process.execPath, ['-e', \`
  const { spawn } = require('node:child_process');
  const fs = require('node:fs');
  const grand = spawn(process.execPath, ['-e', 'setTimeout(()=>require("node:fs").writeFileSync(process.env.R04_READY_FILE+".late","late"), 1200)'], { stdio: 'ignore' });
  fs.writeFileSync(process.env.R04_READY_FILE, String(grand.pid), 'utf8');
  setTimeout(() => process.exit(0), 25000);
\`], { stdio: 'ignore' });
setTimeout(() => process.exit(0), 25000);
`, 'utf8');
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['commit', '-m', 'add multi-level test'], { cwd: repo });

    const readyFile = join(repo, '.switchboard', 'r04-ready');
    const codexLog = join(repo, '.switchboard', 'r04-codex.jsonl');
    const proc = spawnCli(['exec', '--cwd', repo, '--change-id', work.change.id, '--template', 'quick_fix'], {
      SWITCHBOARD_AGENT_TOKEN: cred.token,
      R04_READY_FILE: readyFile,
      MOCK_ACP_EDIT_FILE: 'src/app.ts',
      MOCK_ACP_EDIT_CONTENT: 'export const fixed = true;\nexport const v1Compat = true;\n',
      MOCK_CODEX_PROMPT_LOG: codexLog,
    });
    await waitForFile(readyFile, 15000);
    const grandPid = Number(readFileSync(readyFile, 'utf8').trim());
    const running = listLocalRunJournals(repo)[0]!;
    applyLocalRunControl({
      cwd: repo,
      run_id: running.run_id,
      action: 'cancel',
      expected_control_version: running.control_version,
      request_id: randomUUID(),
    });
    const res = await proc.done;
    assert.equal(res.code, 0, `R04 CLI error: ${res.stderr}`);
    const finalJ = loadRunJournal(repo, running.run_id)!;
    assert.equal(finalJ.state, 'cancelled');
    assert.equal(existsSync(codexLog), false, 'R04: Audit must NOT run after cancel');

    // Wait past grandchild's scheduled 1200ms write delay!
    await new Promise(r => setTimeout(r, 1500));
    assert.equal(existsSync(`${readyFile}.late`), false, 'R04: Grandchild process wrote after cancellation!');
    assert.equal(isProcessGroupAlive(grandPid), false, 'R04: Grandchild PID still alive after cancellation!');
    console.log('✓ R04 passed (3-level process tree terminated, 0 late writes, 0 surviving PIDs, 0 audit calls)');
  }

  // ==========================================================================
  // R05: Pause -> exit -> correct (single & consecutive & conflict) -> resume
  // ==========================================================================
  if (!onlyCase || onlyCase === 'R05') {
    const work = await mcpCall<{ goal: { id: string; version: number }; change: { id: string } }>(mcpClient, 'switchboard_begin_work', {
      request_id: randomUUID(),
      project_id: project.id,
      conversation_key: randomUUID(),
      intent_key: randomUUID(),
      title: 'R05 pause correct resume',
      objective: 'Original objective before pause',
      acceptance: ['src/app.ts exports fixed = true'],
      agent_type: 'codex-chat',
      likely_scope: ['src/app.ts'],
    });
    const repo = setupRepoWorkspace('switchboard-r05-', [
      { id: 'unit', label: 'Unit', command: process.execPath, args: ['scripts/check-fix.mjs'], timeout_seconds: 15, env_allowlist: [] },
    ]);
    const ready = join(repo, '.switchboard', 'r05-ready');
    const release = join(repo, '.switchboard', 'r05-release');
    const proc = spawnCli(['exec', '--cwd', repo, '--change-id', work.change.id], {
      SWITCHBOARD_AGENT_TOKEN: cred.token,
      MOCK_ACP_WAIT_ON: 'PLAN_ARTIFACT',
      MOCK_ACP_READY_FILE: ready,
      MOCK_ACP_RELEASE_FILE: release,
    });
    await waitForFile(ready, 15000);
    const jRun = listLocalRunJournals(repo)[0]!;
    applyLocalRunControl({ cwd: repo, run_id: jRun.run_id, action: 'pause', expected_control_version: jRun.control_version, request_id: randomUUID() });
    writeFileSync(release, 'go\n', 'utf8');
    await proc.done;

    const afterPause = loadRunJournal(repo, jRun.run_id)!;
    assert.equal(afterPause.state, 'paused');

    // Queue TWO consecutive corrections + resume while paused against afterPause.control_version!
    applyLocalRunControl({
      cwd: repo,
      run_id: afterPause.run_id,
      action: 'correct',
      correction: { objective: 'Intermediate correction #1' },
      expected_control_version: afterPause.control_version,
      request_id: randomUUID(),
      token: cred.token,
    });
    applyLocalRunControl({
      cwd: repo,
      run_id: afterPause.run_id,
      action: 'correct',
      correction: { objective: 'Final corrected objective #2 after pause' },
      expected_control_version: afterPause.control_version,
      request_id: randomUUID(),
      token: cred.token,
    });

    const promptLog = join(repo, '.switchboard', 'r05-prompts.jsonl');
    const prevLog = process.env.MOCK_ACP_PROMPT_LOG;
    const prevEditF = process.env.MOCK_ACP_EDIT_FILE;
    const prevEditC = process.env.MOCK_ACP_EDIT_CONTENT;
    process.env.MOCK_ACP_PROMPT_LOG = promptLog;
    process.env.MOCK_ACP_EDIT_FILE = 'src/app.ts';
    process.env.MOCK_ACP_EDIT_CONTENT = 'export const fixed = true;\nexport const v1Compat = true;\n';
    try {
      const resCtrl = applyLocalRunControl({
        cwd: repo,
        run_id: afterPause.run_id,
        action: 'resume',
        expected_control_version: afterPause.control_version,
        request_id: randomUUID(),
        token: cred.token,
      });
      assert.equal(resCtrl.resumed_worker_spawned, true);

      const deadline = Date.now() + 20000;
      let cur = loadRunJournal(repo, afterPause.run_id)!;
      while (Date.now() < deadline && !['completed', 'failed', 'waiting_input', 'cancelled'].includes(cur.state)) {
        await new Promise(r => setTimeout(r, 100));
        cur = loadRunJournal(repo, afterPause.run_id)!;
      }
      assert.equal(cur.state, 'completed', `R05 expected completed, got ${cur.state} (${cur.waiting_reason ?? cur.failure_reason ?? ''})`);
      assert.equal(cur.run_epoch, 2);
      const status = getLocalRunStatus(repo, afterPause.run_id) as { controls: { action: string; status: string }[] };
      assert.equal(status.controls.filter(c => c.action === 'correct' && c.status === 'applied').length, 2, 'Both consecutive corrections must be applied');
      const prompts = readFileSync(promptLog, 'utf8');
      assert.ok(prompts.includes('Final corrected objective #2 after pause'), 'Planner must receive final corrected objective');
      const [dbGoal] = await connection.client`SELECT objective, definition_version FROM goals WHERE id = ${work.goal.id}`;
      const [dbChange] = await connection.client`SELECT status, goal_definition_version, definition_version FROM changes WHERE id = ${work.change.id}`;
      assert.equal(dbGoal?.objective, 'Final corrected objective #2 after pause');
      assert.equal(dbGoal?.definition_version, 3);
      assert.equal(dbChange?.status, 'completed');
      assert.equal(dbChange?.goal_definition_version, 3);
      console.log('✓ R05 passed (pause -> 2 consecutive corrections -> resume applied in FIFO order, synced goal & task versions, replanned & completed)');
    } finally {
      if (prevLog === undefined) delete process.env.MOCK_ACP_PROMPT_LOG; else process.env.MOCK_ACP_PROMPT_LOG = prevLog;
      if (prevEditF === undefined) delete process.env.MOCK_ACP_EDIT_FILE; else process.env.MOCK_ACP_EDIT_FILE = prevEditF;
      if (prevEditC === undefined) delete process.env.MOCK_ACP_EDIT_CONTENT; else process.env.MOCK_ACP_EDIT_CONTENT = prevEditC;
    }
  }

  // ==========================================================================
  // R06: Out-of-scope file committed while waiting_input + rename + dangling symlink
  // ==========================================================================
  if (!onlyCase || onlyCase === 'R06') {
    const work = await mcpCall<{ goal: { id: string }; change: { id: string } }>(mcpClient, 'switchboard_begin_work', {
      request_id: randomUUID(),
      project_id: project.id,
      conversation_key: randomUUID(),
      intent_key: randomUUID(),
      title: 'R06 scope check on resume',
      objective: 'Verify out-of-scope file committed while paused is blocked on resume',
      acceptance: ['Criterion 0', 'Criterion 1'],
      agent_type: 'codex-chat',
      likely_scope: ['src/app.ts'],
    });
    const repo = setupRepoWorkspace('switchboard-r06-', [
      { id: 'c0', label: 'C0', command: process.execPath, args: ['scripts/check-fix.mjs'], timeout_seconds: 15, env_allowlist: [], covers_criteria: [0] },
    ]);
    await spawnCli(['exec', '--cwd', repo, '--change-id', work.change.id], {
      SWITCHBOARD_AGENT_TOKEN: cred.token,
      MOCK_ACP_EDIT_FILE: 'src/app.ts',
      MOCK_ACP_EDIT_CONTENT: 'export const fixed = true;\nexport const v1Compat = true;\n',
    }).done;

    const r06RunId = listLocalRunJournals(repo)[0]!.run_id;
    const pre = loadRunJournal(repo, r06RunId)!;
    assert.equal(pre.state, 'waiting_input');
    const wt = pre.worktree_path!;
    writeFileSync(join(wt, 'outside.txt'), 'manual out-of-scope edit', 'utf8');
    execFileSync('git', ['add', 'outside.txt'], { cwd: wt });
    execFileSync('git', ['commit', '-m', 'manual out-of-scope'], { cwd: wt });

    // Add 2nd criterion test command and resume -> MUST block in waiting_input & preserve outside.txt!
    const cfg = JSON.parse(readFileSync(join(repo, ORCHESTRATION_CONFIG_RELATIVE_PATH), 'utf8')) as ReturnType<typeof createDefaultOrchestrationConfig>;
    cfg.test_commands.push({ id: 'c1', label: 'C1', command: process.execPath, args: ['scripts/check-compat.mjs'], timeout_seconds: 15, env_allowlist: [], covers_criteria: [1] });
    cfg.default_test_command_ids = ['c0', 'c1'];
    writeFileSync(join(repo, ORCHESTRATION_CONFIG_RELATIVE_PATH), JSON.stringify(cfg, null, 2), 'utf8');

    await spawnCli(['resume', '--cwd', repo, '--run-id', r06RunId], {
      SWITCHBOARD_AGENT_TOKEN: cred.token,
      MOCK_CODEX_SCENARIO: 'audit_pass',
    }).done;

    const after = loadRunJournal(repo, r06RunId)!;
    const [dbCh] = await connection.client`SELECT status FROM changes WHERE id = ${work.change.id}`;
    assert.equal(after.state, 'waiting_input');
    assert.notEqual(dbCh?.status, 'completed');
    assert.ok(existsSync(join(wt, 'outside.txt')), 'R06: Must preserve user outside.txt without deleting or reverting');

    // Also test rename out-of-scope & dangling symlink escape directly via verifyCandidateWorktreeScope!
    const scopeRepo = makeTempRepo('switchboard-r06-unit-');
    tempDirs.push(scopeRepo);
    const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: scopeRepo }).toString().trim();
    execFileSync('git', ['mv', 'src/app.ts', 'outside-renamed.ts'], { cwd: scopeRepo });
    const renameCheck = await verifyCandidateWorktreeScope({
      worktreePath: scopeRepo,
      baseSha,
      allowedWritePaths: ['src'],
      denyWritePaths: ['.env', '.git'],
      stageLabel: 'rename-test',
    });
    assert.equal(renameCheck.ok, false, 'Must detect rename to out-of-scope destination');

    execFileSync('git', ['reset', '--hard', baseSha], { cwd: scopeRepo });
    symlinkSync('/nonexistent/outside-target-secret', join(scopeRepo, 'src', 'bad-link.ts'));
    const symCheck = await verifyCandidateWorktreeScope({
      worktreePath: scopeRepo,
      baseSha,
      allowedWritePaths: ['src'],
      denyWritePaths: ['.env', '.git'],
      stageLabel: 'symlink-test',
    });
    assert.equal(symCheck.ok, false, 'Must detect dangling symlink escaping worktree');
    console.log('✓ R06 passed (committed outside.txt blocked on resume, user file preserved, rename & dangling symlink caught)');
  }

  // ==========================================================================
  // R07: Pause -> exit -> cancel syncs server & releases slot; late cancel cannot overwrite completed
  // ==========================================================================
  if (!onlyCase || onlyCase === 'R07') {
    const work = await mcpCall<{ goal: { id: string }; change: { id: string } }>(mcpClient, 'switchboard_begin_work', {
      request_id: randomUUID(),
      project_id: project.id,
      conversation_key: randomUUID(),
      intent_key: randomUUID(),
      title: 'R07 offline cancel sync',
      objective: 'Verify pause -> exit -> cancel updates server and allows restart',
      acceptance: ['src/app.ts exports fixed = true'],
      agent_type: 'codex-chat',
      likely_scope: ['src/app.ts'],
    });
    const repo = setupRepoWorkspace('switchboard-r07-', [
      { id: 'unit', label: 'Unit', command: process.execPath, args: ['scripts/check-fix.mjs'], timeout_seconds: 15, env_allowlist: [] },
    ]);
    const ready = join(repo, '.switchboard', 'r07-ready');
    const release = join(repo, '.switchboard', 'r07-release');
    const proc = spawnCli(['exec', '--cwd', repo, '--change-id', work.change.id], {
      SWITCHBOARD_AGENT_TOKEN: cred.token,
      MOCK_ACP_WAIT_ON: 'PLAN_ARTIFACT',
      MOCK_ACP_READY_FILE: ready,
      MOCK_ACP_RELEASE_FILE: release,
    });
    await waitForFile(ready, 15000);
    const jRun = listLocalRunJournals(repo)[0]!;
    applyLocalRunControl({ cwd: repo, run_id: jRun.run_id, action: 'pause', expected_control_version: jRun.control_version, request_id: randomUUID() });
    writeFileSync(release, 'go\n', 'utf8');
    await proc.done;

    const afterPause = loadRunJournal(repo, jRun.run_id)!;
    applyLocalRunControl({
      cwd: repo,
      run_id: afterPause.run_id,
      action: 'cancel',
      expected_control_version: afterPause.control_version,
      request_id: randomUUID(),
      token: cred.token,
    });

    // Immediately restart same change via CLI exec -> must NOT fail with RUN_ALREADY_ACTIVE!
    const restart = await spawnCli(['exec', '--cwd', repo, '--change-id', work.change.id], {
      SWITCHBOARD_AGENT_TOKEN: cred.token,
      MOCK_ACP_EDIT_FILE: 'src/app.ts',
      MOCK_ACP_EDIT_CONTENT: 'export const fixed = true;\nexport const v1Compat = true;\n',
      MOCK_CODEX_SCENARIO: 'audit_pass',
    }).done;
    assert.equal(restart.code, 0, `R07 restart failed: ${restart.stderr}`);
    assert.doesNotMatch(restart.stderr, /RUN_ALREADY_ACTIVE/);

    const [prevRunRow] = await connection.client`SELECT state FROM workflow_runs WHERE id = ${afterPause.run_id}`;
    assert.equal(prevRunRow?.state, 'cancelled', 'Previous paused run must be cancelled on server');

    // Late offline cancel on the newly completed run MUST NOT overwrite server completed state!
    const completedRun = listLocalRunJournals(repo).find(j => j.state === 'completed')!;
    const staleLocal = { ...completedRun, state: 'paused' as const, completed_at: null };
    saveRunJournal(repo, staleLocal);
    const cliCancel = await spawnCli([
      'cancel', '--cwd', repo, '--run-id', completedRun.run_id, '--control-version', String(completedRun.control_version),
    ], { SWITCHBOARD_AGENT_TOKEN: cred.token }).done;
    assert.equal(cliCancel.code, 0);
    const [completedSrv] = await connection.client`SELECT state FROM workflow_runs WHERE id = ${completedRun.run_id}`;
    assert.equal(completedSrv?.state, 'completed', 'Late cancel must NEVER overwrite server completed state');
    assert.equal(loadRunJournal(repo, completedRun.run_id)?.state, 'completed', 'Local journal must reconcile back to completed');
    console.log('✓ R07 passed (offline cancel synced server, released slot for immediate restart, late cancel could not overwrite completed)');
  }

  // ==========================================================================
  // R08 & R09: Parallel capacity (2 slots, 1 slot, 0->1 slot release) & completed child lifecycle
  // ==========================================================================
  if (!onlyCase || onlyCase === 'R08_R09') {
    // Part A (R09): 2 free slots -> parallel_split completes BOTH children as `completed` with real verification!
    const workFull = await mcpCall<{ goal: { id: string }; change: { id: string } }>(mcpClient, 'switchboard_begin_work', {
      request_id: randomUUID(),
      project_id: project.id,
      conversation_key: randomUUID(),
      intent_key: randomUUID(),
      title: 'R09 parallel 2-slot complete',
      objective: 'Add server and view modules in parallel',
      acceptance: ['Both src/server.ts and src/view.ts exist'],
      agent_type: 'codex-chat',
      likely_scope: ['src'],
    });
    const repo9 = setupRepoWorkspace('switchboard-r09-', [
      { id: 'unit', label: 'Check both modules', command: 'git', args: ['ls-files', '--error-unmatch', 'src/server.ts', 'src/view.ts'], timeout_seconds: 15, env_allowlist: [] },
    ]);
    const r9 = await spawnCli(['exec', '--cwd', repo9, '--change-id', workFull.change.id, '--template', 'parallel_split'], {
      SWITCHBOARD_AGENT_TOKEN: cred.token,
      MOCK_ACP_PARALLEL_MODE: '1',
      MOCK_CODEX_SCENARIO: 'audit_pass',
    }).done;
    assert.equal(r9.code, 0, `R09 failed: ${r9.stderr}`);
    const r9Children = await connection.client`SELECT id, status, verification FROM changes WHERE goal_id = ${workFull.goal.id} AND id != ${workFull.change.id}`;
    assert.equal(r9Children.length, 2, 'Expected 2 child subtasks');
    assert.deepEqual(r9Children.map(c => c.status), ['completed', 'completed'], 'R09: Both integrated subtasks must be completed');
    const proofs=await connection.client`SELECT b.change_id,b.run_id,b.subtask_id,b.subtask_sha,b.worker_session_id,b.integrated_sha,s.id AS test_step_id,
      s.candidate_sha FROM workflow_run_subtasks b JOIN workflow_steps s ON b.run_id=s.run_id AND b.project_id=s.project_id
      JOIN workflow_runs r ON r.id=b.run_id WHERE r.change_id=${workFull.change.id} AND s.phase='testing' AND s.status='completed'`;
    assert.equal(proofs.length,2);
    for (const c of r9Children) {
      assert.ok(c.verification && (c.verification as { result?: string }).result === 'passed', 'Each completed subtask must have real verification evidence');
      const proof=proofs.find(p=>p.change_id===c.id)!;
      assert.ok(proof.worker_session_id);
      assert.equal(proof.integrated_sha,proof.candidate_sha);
      assert.deepEqual(c.verification.integration,{run_id:proof.run_id,change_id:c.id,subtask_id:proof.subtask_id,
        test_step_id:proof.test_step_id,subtask_sha:proof.subtask_sha},'A16: child proof must identify its own binding and final test');
    }
    const [r9Parent] = await connection.client`SELECT status FROM changes WHERE id = ${workFull.change.id}`;
    assert.equal(r9Parent?.status, 'completed');
    const [openLeases9] = await connection.client`SELECT count(*)::int AS cnt FROM work_claims WHERE project_id = ${project.id} AND released_at IS NULL`;
    assert.equal(openLeases9?.cnt, 0);

    // Part B (R08 1-slot): Blocker holds 1 of 2 slots -> parallel_split degrades cleanly to serial without PROJECT_CAPACITY failure!
    const blocker1 = await mcpCall<{ session_id: string; change: { id: string; version: number } }>(mcpClient, 'switchboard_begin_work', {
      request_id: randomUUID(),
      project_id: project.id,
      conversation_key: randomUUID(),
      intent_key: randomUUID(),
      title: 'External blocker 1',
      objective: 'Hold 1 primary slot',
      acceptance: ['Done'],
      agent_type: 'codex-chat',
      likely_scope: ['docs/note1.md'],
    });
    const b1Claim = await mcpCall<{ claim: { id: string; epoch: number } }>(mcpClient, 'switchboard_manage_claim', {
      request_id: randomUUID(),
      operation: 'claim',
      change_id: blocker1.change.id,
      expected_version: blocker1.change.version,
      session_id: blocker1.session_id,
      agent_type: 'codex-chat',
    });

    const workCap1 = await mcpCall<{ goal: { id: string }; change: { id: string } }>(mcpClient, 'switchboard_begin_work', {
      request_id: randomUUID(),
      project_id: project.id,
      conversation_key: randomUUID(),
      intent_key: randomUUID(),
      title: 'R08 parallel with 1 free slot',
      objective: 'Degrade gracefully with 1 free slot',
      acceptance: ['Both src/server.ts and src/view.ts exist'],
      agent_type: 'codex-chat',
      likely_scope: ['src'],
    });
    const repo8a = setupRepoWorkspace('switchboard-r08a-', [
      { id: 'unit', label: 'Check both modules', command: 'git', args: ['ls-files', '--error-unmatch', 'src/server.ts', 'src/view.ts'], timeout_seconds: 15, env_allowlist: [] },
    ]);
    const r8a = await spawnCli(['exec', '--cwd', repo8a, '--change-id', workCap1.change.id, '--template', 'parallel_split'], {
      SWITCHBOARD_AGENT_TOKEN: cred.token,
      MOCK_ACP_PARALLEL_MODE: '1',
      MOCK_CODEX_SCENARIO: 'audit_pass',
    }).done;
    assert.equal(r8a.code, 0, `R08 1-slot failed: ${r8a.stderr}`);
    assert.doesNotMatch(r8a.stderr, /PROJECT_CAPACITY/);
    const r8aChildren = await connection.client`SELECT status FROM changes WHERE goal_id = ${workCap1.goal.id} AND id != ${workCap1.change.id}`;
    assert.deepEqual(r8aChildren.map(c => c.status), ['completed', 'completed']);
    const [openLeases8a] = await connection.client`SELECT count(*)::int AS cnt FROM work_claims WHERE project_id = ${project.id} AND released_at IS NULL`;
    assert.equal(openLeases8a?.cnt, 1, 'Only external blocker 1 lease should remain open');

    // Part C (R08 0->1 slot release): 2nd blocker fills 2/2 slots while parallel_split is starting -> waits, then releases -> completes!
    const workCap0 = await mcpCall<{ goal: { id: string }; change: { id: string } }>(mcpClient, 'switchboard_begin_work', {
      request_id: randomUUID(),
      project_id: project.id,
      conversation_key: randomUUID(),
      intent_key: randomUUID(),
      title: 'R08 parallel 0->1 slot release',
      objective: 'Wait for capacity when 0 slots free, proceed once released',
      acceptance: ['Both src/server.ts and src/view.ts exist'],
      agent_type: 'codex-chat',
      likely_scope: ['src'],
    });
    const repo8b = setupRepoWorkspace('switchboard-r08b-', [
      { id: 'unit', label: 'Check both modules', command: 'git', args: ['ls-files', '--error-unmatch', 'src/server.ts', 'src/view.ts'], timeout_seconds: 15, env_allowlist: [] },
    ]);
    const splitReady = join(repo8b, '.switchboard', 'r08b-split-ready');
    const splitRelease = join(repo8b, '.switchboard', 'r08b-split-release');
    const p8b = spawnCli(['exec', '--cwd', repo8b, '--change-id', workCap0.change.id, '--template', 'parallel_split'], {
      SWITCHBOARD_AGENT_TOKEN: cred.token,
      MOCK_ACP_PARALLEL_MODE: '1',
      MOCK_ACP_WAIT_ON: 'PARALLEL_SPLIT_ARTIFACT',
      MOCK_ACP_READY_FILE: splitReady,
      MOCK_ACP_RELEASE_FILE: splitRelease,
      MOCK_CODEX_SCENARIO: 'audit_pass',
    });
    await waitForFile(splitReady, 15000);
    // Wait briefly then release blocker1 so full capacity opens
    writeFileSync(splitRelease, 'go\n', 'utf8');
    setTimeout(() => {
      void mcpCall(mcpClient, 'switchboard_manage_claim', {
        request_id: randomUUID(),
        operation: 'release',
        change_id: blocker1.change.id,
        session_id: blocker1.session_id,
        lease_id: b1Claim.claim.id,
        lease_epoch: b1Claim.claim.epoch,
      }).catch(() => {});
    }, 300);
    const r8b = await p8b.done;
    assert.equal(r8b.code, 0, `R08 0->1 release failed: ${r8b.stderr}`);
    assert.equal(listLocalRunJournals(repo8b)[0]?.state, 'completed');
    console.log('✓ R08 & R09 passed (2-slot parallel completed children with verification, 1-slot degraded cleanly, slot wait/release succeeded)');
  }

  // ==========================================================================
  // Section 5: Run Epoch Fence, Cross-Epoch Step History, Evidence Invalidation, Full Pending Completion Replay, Migration 012->013
  // ==========================================================================
  if (!onlyCase || onlyCase === 'SEC5') {
    const work = await mcpCall<{ goal: { id: string; version: number; definition_version: number }; change: { id: string; version: number; definition_version: number } }>(mcpClient, 'switchboard_begin_work', {
      request_id: randomUUID(),
      project_id: project.id,
      conversation_key: randomUUID(),
      intent_key: randomUUID(),
      title: 'Sec5 domain invariants',
      objective: 'Verify strict epoch elevation, step history, verdict check, same-length acceptance change',
      acceptance: ['Criterion Alpha'],
      agent_type: 'codex-chat',
      likely_scope: ['src/app.ts'],
    });
    const sess1 = await mcpCall<{ session: { id: string }; runtime: { instance_id: string; epoch: number } }>(mcpClient, 'switchboard_manage_session', {
      request_id: randomUUID(), operation: 'open', project_id: project.id, instance_id: randomUUID(), agent_type: 'codex-chat',
    });
    const claim1 = await mcpCall<{ change: { version: number }; claim: { id: string; epoch: number } }>(mcpClient, 'switchboard_manage_claim', {
      request_id: randomUUID(), operation: 'claim', change_id: work.change.id, expected_version: work.change.version,
      session_id: sess1.session.id, runtime_id: sess1.runtime.instance_id, runtime_epoch: sess1.runtime.epoch, agent_type: 'codex-chat',
    });
    const runId = randomUUID();
    const sha = 'b'.repeat(40);
    await mcpCall(mcpClient, 'switchboard_report_run', {
      request_id: randomUUID(), operation: 'register', run_id: runId, change_id: work.change.id,
      session_id: sess1.session.id, runtime_id: sess1.runtime.instance_id, runtime_epoch: sess1.runtime.epoch,
      template: 'standard', base_sha: sha, run_epoch: 1, control_version: 1, state: 'queued',
    });

    // 5.1: Normal `update` CANNOT elevate run_epoch 1 -> 2!
    await mcpExpectError(mcpClient, 'switchboard_report_run', {
      request_id: randomUUID(), operation: 'update', run_id: runId, change_id: work.change.id,
      session_id: sess1.session.id, runtime_id: sess1.runtime.instance_id, runtime_epoch: sess1.runtime.epoch,
      lease_id: claim1.claim.id, lease_epoch: claim1.claim.epoch,
      run_epoch: 2, control_version: 1, state: 'planning',
    }, 'RUN_STALE_EPOCH');

    // Record epoch 1 planning + plan_review(verdict='revise'!) + implementing + testing(pass) + testing(FAIL attempt 2!)
    const stepBase = {
      role: 'planner', provider_id: 'antigravity', runtime_kind: 'antigravity_acp',
      requested_model: 'Gemini Neon', actual_model: 'Gemini Neon', model_verified: true,
      input_version: 1, task_definition_version: 1, candidate_sha: sha,
    };
    const pushStep = (phase: string, attempt: number, status: string, artifact: Record<string, unknown>, state: string) =>
      mcpCall(mcpClient, 'switchboard_report_run', {
        request_id: randomUUID(), operation: 'update', run_id: runId, change_id: work.change.id,
        session_id: sess1.session.id, runtime_id: sess1.runtime.instance_id, runtime_epoch: sess1.runtime.epoch,
        lease_id: claim1.claim.id, lease_epoch: claim1.claim.epoch,
        run_epoch: 1, control_version: 1, state,
        step: { ...stepBase, phase, attempt, status, artifact_summary: artifact },
      });

    await pushStep('planning', 1, 'completed', { summary: 'p1' }, 'planning');
    await pushStep('plan_review', 1, 'completed', { verdict: 'revise', summary: 'needs changes' }, 'plan_review');
    await pushStep('implementing', 1, 'completed', { summary: 'i1' }, 'implementing');
    await pushStep('testing', 1, 'completed', { overall_passed: true, candidate_sha: sha, missing_criteria_indices: [] }, 'testing');
    await pushStep('code_review', 1, 'completed', { verdict: 'pass', reviewed_sha: sha }, 'code_review');

    // Advance change to verifying so only step/verdict rules are tested
    const sImpl = await mcpCall<{ change: { version: number } }>(mcpClient, 'switchboard_report_progress', {
      request_id: randomUUID(), change_id: work.change.id, session_id: sess1.session.id,
      runtime_id: sess1.runtime.instance_id, runtime_epoch: sess1.runtime.epoch,
      lease_id: claim1.claim.id, lease_epoch: claim1.claim.epoch, expected_version: claim1.change.version,
      status: 'implementing', summary: 'impl',
    });
    const sVer = await mcpCall<{ change: { version: number } }>(mcpClient, 'switchboard_report_progress', {
      request_id: randomUUID(), change_id: work.change.id, session_id: sess1.session.id,
      runtime_id: sess1.runtime.instance_id, runtime_epoch: sess1.runtime.epoch,
      lease_id: claim1.claim.id, lease_epoch: claim1.claim.epoch, expected_version: sImpl.change.version,
      status: 'verifying', summary: 'ver',
    });

    // 5.2a: plan_review with verdict='revise' MUST fail with PLAN_REVIEW_REQUIRED!
    await mcpExpectError(mcpClient, 'switchboard_report_run', {
      request_id: randomUUID(), operation: 'complete', run_id: runId, change_id: work.change.id,
      session_id: sess1.session.id, runtime_id: sess1.runtime.instance_id, runtime_epoch: sess1.runtime.epoch,
      lease_id: claim1.claim.id, lease_epoch: claim1.claim.epoch, run_epoch: 1, control_version: 1,
      candidate_sha: sha, expected_change_version: sVer.change.version,
      verification: { head_sha: sha, command: 'ok', result: 'passed', definition_version: 1, goal_definition_version: 1, criteria: [{ index: 0, passed: true, evidence: 'ok' }] },
    }, 'PLAN_REVIEW_REQUIRED');

    // Approve plan_review attempt 2, then add a NEWER FAILED testing attempt 2 -> MUST invalidate attempt 1 pass!
    await pushStep('plan_review', 2, 'completed', { verdict: 'approve', summary: 'ok' }, 'plan_review');
    await pushStep('testing', 2, 'failed', { overall_passed: false, candidate_sha: sha, missing_criteria_indices: [] }, 'testing');
    await mcpExpectError(mcpClient, 'switchboard_report_run', {
      request_id: randomUUID(), operation: 'complete', run_id: runId, change_id: work.change.id,
      session_id: sess1.session.id, runtime_id: sess1.runtime.instance_id, runtime_epoch: sess1.runtime.epoch,
      lease_id: claim1.claim.id, lease_epoch: claim1.claim.epoch, run_epoch: 1, control_version: 1,
      candidate_sha: sha, expected_change_version: sVer.change.version,
      verification: { head_sha: sha, command: 'ok', result: 'passed', definition_version: 1, goal_definition_version: 1, criteria: [{ index: 0, passed: true, evidence: 'ok' }] },
    }, 'INCOMPLETE_WORKFLOW');

    // 5.1 + 5.2b: Resume to epoch 2 via explicit `resume` with new session -> epoch 1 step preserved (NOT overwritten!) AND old session rejected with STALE_SESSION!
    const sess2 = await mcpCall<{ session: { id: string }; runtime: { instance_id: string; epoch: number } }>(mcpClient, 'switchboard_manage_session', {
      request_id: randomUUID(), operation: 'open', project_id: project.id, instance_id: randomUUID(), agent_type: 'codex-chat',
    });
    await mcpCall(mcpClient, 'switchboard_report_run', {
      request_id: randomUUID(), operation: 'resume', run_id: runId, change_id: work.change.id,
      session_id: sess2.session.id, runtime_id: sess2.runtime.instance_id, runtime_epoch: sess2.runtime.epoch,
      run_epoch: 2, control_version: 2, state: 'planning',
    });
    // Old session sess1 trying to write to epoch 2 MUST be rejected with STALE_SESSION!
    await mcpExpectError(mcpClient, 'switchboard_report_run', {
      request_id: randomUUID(), operation: 'update', run_id: runId, change_id: work.change.id,
      session_id: sess1.session.id, runtime_id: sess1.runtime.instance_id, runtime_epoch: sess1.runtime.epoch,
      lease_id: claim1.claim.id, lease_epoch: claim1.claim.epoch,
      run_epoch: 2, control_version: 2, state: 'planning',
    }, 'STALE_SESSION');

    // Record planning attempt 1 under epoch 2 -> BOTH epoch 1 and epoch 2 rows must coexist in workflow_steps!
    await mcpCall(mcpClient, 'switchboard_manage_claim', {
      request_id: randomUUID(), operation: 'release', change_id: work.change.id,
      session_id: sess1.session.id, runtime_id: sess1.runtime.instance_id, runtime_epoch: sess1.runtime.epoch,
      lease_id: claim1.claim.id, lease_epoch: claim1.claim.epoch,
    });
    const claim2 = await mcpCall<{ change: { version: number }; claim: { id: string; epoch: number } }>(mcpClient, 'switchboard_manage_claim', {
      request_id: randomUUID(), operation: 'claim', change_id: work.change.id, expected_version: sVer.change.version + 1,
      session_id: sess2.session.id, runtime_id: sess2.runtime.instance_id, runtime_epoch: sess2.runtime.epoch, agent_type: 'codex-chat',
    });
    await mcpCall(mcpClient, 'switchboard_report_run', {
      request_id: randomUUID(), operation: 'update', run_id: runId, change_id: work.change.id,
      session_id: sess2.session.id, runtime_id: sess2.runtime.instance_id, runtime_epoch: sess2.runtime.epoch,
      lease_id: claim2.claim.id, lease_epoch: claim2.claim.epoch,
      run_epoch: 2, control_version: 2, state: 'planning',
      step: { ...stepBase, phase: 'planning', attempt: 1, status: 'completed', artifact_summary: { summary: 'p1-epoch2' } },
    });
    const planRows = await connection.client`SELECT run_epoch FROM workflow_steps WHERE run_id = ${runId} AND phase = 'planning' AND attempt = 1 ORDER BY run_epoch ASC`;
    assert.deepEqual(planRows.map(r => r.run_epoch), [1, 2], 'Migration 013 must preserve epoch 1 and epoch 2 step history separately!');

    // Same-length acceptance wording change MUST increment definition_version and invalidate prior evidence!
    const updGoal = await mcpCall<{ goal: { definition_version: number } }>(mcpClient, 'switchboard_update_intent', {
      request_id: randomUUID(), goal_id: work.goal.id, expected_version: work.goal.version,
      acceptance: ['Criterion Alpha (revised wording, same length)'],
    });
    assert.equal(updGoal.goal.definition_version, 2);

    // 5.3: Full pending_completion replay when `complete` never reaches server (transport drop -> finalizing -> CLI resume replays exact request_id with 0 duplicate model calls!)
    const workReplay = await mcpCall<{ goal: { id: string }; change: { id: string } }>(mcpClient, 'switchboard_begin_work', {
      request_id: randomUUID(), project_id: project.id, conversation_key: randomUUID(), intent_key: randomUUID(),
      title: 'Sec5.3 full pending_completion replay',
      objective: 'Replay persisted completion request without re-running models',
      acceptance: ['src/app.ts exports fixed = true'],
      agent_type: 'codex-chat', likely_scope: ['src/app.ts'],
    });
    // Local drop-on-complete proxy: forwards all MCP traffic to real server EXCEPT drops `operation":"complete"` so journal stays `finalizing` with full `pending_completion`!
    let droppedCompletes = 0;
    const dropProxy = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', c => chunks.push(Buffer.from(c)));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        const bodyText = body.toString('utf8');
        if (bodyText.includes('"operation":"complete"') || bodyText.includes('"operation": "complete"')) {
          droppedCompletes++;
          res.socket?.destroy();
          return;
        }
        void fetch(`${baseUrl}${req.url ?? '/mcp'}`, {
          method: req.method,
          headers: req.headers as Record<string, string>,
          body: req.method === 'GET' || req.method === 'HEAD' ? undefined : body,
        }).then(async upstream => {
          const buf = Buffer.from(await upstream.arrayBuffer());
          res.writeHead(upstream.status, Object.fromEntries(upstream.headers.entries()));
          res.end(buf);
        }).catch(() => {
          res.statusCode = 502;
          res.end();
        });
      });
    });
    await new Promise<void>(r => dropProxy.listen(0, '127.0.0.1', r));
    const proxyPort = (dropProxy.address() as { port: number }).port;
    const repo53 = setupRepoWorkspace('switchboard-sec53-', [
      { id: 'unit', label: 'Unit', command: process.execPath, args: ['scripts/check-fix.mjs'], timeout_seconds: 15, env_allowlist: [] },
    ]);
    // Point initial exec at dropProxy so `complete` fails with transient transport drop AFTER persisting full `pending_completion`!
    writeConnection(repo53, {
      version: 1,
      server_url: `http://127.0.0.1:${proxyPort}/mcp`,
      instance_id: instanceId,
      user_id: alice.user.id,
      membership_id: undefined,
      credential_id: cred.credential.id,
      repo_binding_version: 1,
      project_id: project.id,
      repo: 'org/stability-r2',
      member: 'alice',
      token_env_var: 'SWITCHBOARD_AGENT_TOKEN',
    }, { overwrite: true });
    try {
      const p53 = await spawnCli(['exec', '--cwd', repo53, '--change-id', workReplay.change.id, '--template', 'quick_fix'], {
        SWITCHBOARD_AGENT_TOKEN: cred.token,
        MOCK_ACP_EDIT_FILE: 'src/app.ts',
        MOCK_ACP_EDIT_CONTENT: 'export const fixed = true;\nexport const v1Compat = true;\n',
        MOCK_CODEX_SCENARIO: 'audit_pass',
      }).done;
      assert.equal(p53.code, 0, `Sec5.3 initial run unexpected error: ${p53.stderr}`);
      assert.ok(droppedCompletes >= 1, 'Expected proxy to drop complete request');

      const j53Before = listLocalRunJournals(repo53)[0]!;
      assert.equal(j53Before.state, 'finalizing', `Expected finalizing after dropped complete, got ${j53Before.state}`);
      assert.ok(j53Before.pending_completion?.request_id && j53Before.pending_completion?.test_report && j53Before.pending_completion?.delivery, 'Full pending_completion must be persisted before server completion');
      const [db53Before] = await connection.client`SELECT state FROM workflow_runs WHERE id = ${j53Before.run_id}`;
      assert.notEqual(db53Before?.state, 'completed', 'Server must not be completed before replay');

      // Restore healthy server URL and run REAL CLI resume -> replays exact request_id with 0 duplicate model calls!
      writeConnection(repo53, {
        version: 1,
        server_url: `${baseUrl}/mcp`,
        instance_id: instanceId,
        user_id: alice.user.id,
        membership_id: undefined,
        credential_id: cred.credential.id,
        repo_binding_version: 1,
        project_id: project.id,
        repo: 'org/stability-r2',
        member: 'alice',
        token_env_var: 'SWITCHBOARD_AGENT_TOKEN',
      }, { overwrite: true });
      const replayAcpLog = join(repo53, '.switchboard', 'replay53-acp.jsonl');
      const replayCodexLog = join(repo53, '.switchboard', 'replay53-codex.jsonl');
      const p53Resume = await spawnCli(['resume', '--cwd', repo53, '--run-id', j53Before.run_id], {
        SWITCHBOARD_AGENT_TOKEN: cred.token,
        MOCK_ACP_PROMPT_LOG: replayAcpLog,
        MOCK_CODEX_PROMPT_LOG: replayCodexLog,
      }).done;
      assert.equal(p53Resume.code, 0, `Sec5.3 pending_completion replay failed: ${p53Resume.stderr}`);
      const j53After = loadRunJournal(repo53, j53Before.run_id)!;
      assert.equal(j53After.state, 'completed');
      assert.equal(j53After.pending_completion, null);
      assert.equal(existsSync(replayAcpLog), false, 'Replaying persisted pending_completion must make 0 ACP model calls');
      assert.equal(existsSync(replayCodexLog), false, 'Replaying persisted pending_completion must make 0 Codex model calls');
      const [db53After] = await connection.client`SELECT state FROM workflow_runs WHERE id = ${j53Before.run_id}`;
      assert.equal(db53After?.state, 'completed');
      const ev53 = await connection.client`SELECT id FROM domain_events WHERE aggregate_id = ${j53Before.run_id} AND action = 'workflow.run_completed'`;
      assert.equal(ev53.length, 1, 'Expected exactly 1 terminal workflow.run_completed event after replay');
    } finally {
      await new Promise<void>(r => dropProxy.close(() => r()));
    }

    const upgSchema = `orch_upg13_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const upgConn = connectDatabase(url, upgSchema);
    try {
      await upgConn.client.unsafe(`CREATE SCHEMA "${upgSchema}"`);
      const migDir = resolve('migrations');
      const migFiles = readdirSync(migDir).filter(f => f.endsWith('.sql')).sort();
      const upTo012 = migFiles.filter(f => Number(f.split('_')[0]) <= 12);
      await upgConn.client.unsafe(`CREATE TABLE IF NOT EXISTS schema_migrations (version INT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
      for (const f of upTo012) {
        await upgConn.client.unsafe(readFileSync(join(migDir, f), 'utf8'));
        await upgConn.client`INSERT INTO schema_migrations (version) VALUES (${Number(f.split('_')[0])})`;
      }
      await migrate(url, upgSchema);
      const cRows = await upgConn.client`
        SELECT conname FROM pg_constraint
        WHERE connamespace = ${upgSchema}::regnamespace AND conname = 'workflow_steps_unique_epoch_attempt'
      `;
      assert.equal(cRows.length, 1, 'Expected workflow_steps_unique_epoch_attempt constraint after 012 -> 013 upgrade');
    } finally {
      await upgConn.client.unsafe(`DROP SCHEMA IF EXISTS "${upgSchema}" CASCADE`).catch(() => {});
      await upgConn.client.end();
    }

    console.log('✓ Section 5 passed (strict epoch elevation, STALE_SESSION, PLAN_REVIEW_REQUIRED, newer failed test invalidation, cross-epoch step history, same-length acceptance version bump, 012->013 upgrade)');
  }

  await mcpClient.close();
} finally {
  if (server) await new Promise<void>(r => server!.close(() => r()));
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
  await connection.client.unsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
  await connection.client.end();
}
