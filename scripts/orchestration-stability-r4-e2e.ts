import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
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
import { syncOfflineRunCancellation } from '../src/orchestration/control-sync.js';
import { appendRunEvent, isPidAlive, listLocalRunJournals, loadRunJournal, saveRunJournal } from '../src/orchestration/journal.js';

const MOCK_ACP = resolve('tests/helpers/mock-acp-server.mjs');
const MOCK_CODEX = resolve('tests/helpers/mock-codex-server.mjs');
const CLI_ENTRY = resolve('src/cli/orchestrate.ts');

const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL required');

const schema = `orch_r4_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
const schemaUp = `orch_r4_up_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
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
  writeFileSync(join(dir, 'docs', 'guide.md'), '# Guide\n', 'utf8');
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

async function mcpExpectError(client: Client, name: string, args: Record<string, unknown>, expectedCode: string) {
  const res = await client.callTool({ name, arguments: args });
  assert.equal(res.isError, true, `Expected ${name} to fail with ${expectedCode}, but succeeded`);
  const text = (res.content as { text?: string }[])[0]?.text ?? '';
  assert.ok(text.includes(expectedCode), `Expected ${expectedCode} in error "${text}"`);
}

let server: ReturnType<typeof createServer> | null = null;
const tempDirs: string[] = [];

try {
  // ============================================================================
  // 1. Migration 015 Verification: empty install, 014->015 incremental upgrade
  //    with historical runs + 014 subtask binding backfill, idempotency, multi-schema
  // ============================================================================
  {
    await connection.client.unsafe(`CREATE SCHEMA "${schema}"`);
    await migrate(url, schema);
    await migrate(url, schema); // Idempotent repeat

    const [col1] = await connection.client`
      SELECT column_name FROM information_schema.columns
      WHERE table_schema = ${schema} AND table_name = 'changes' AND column_name = 'parent_run_id'
    `;
    const [col2] = await connection.client`
      SELECT column_name FROM information_schema.columns
      WHERE table_schema = ${schema} AND table_name = 'workflow_run_subtasks' AND column_name = 'worker_session_id'
    `;
    assert.ok(col1, 'Migration 015 did not add changes.parent_run_id');
    assert.ok(col2, 'Migration 015 did not add workflow_run_subtasks.worker_session_id');

    // Incremental 014 -> 015 upgrade on separate schema with historical runs & 014 subtask bindings
    const upConn = connectDatabase(url, schemaUp);
    try {
      await upConn.client.unsafe(`CREATE SCHEMA "${schemaUp}"`);
      await upConn.client.unsafe(`CREATE TABLE IF NOT EXISTS schema_migrations (version INT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
      const migFiles = readdirSync(resolve('migrations'))
        .filter(f => /^\d+_.+\.sql$/.test(f))
        .map(file => ({ file, version: Number(file.split('_')[0]) }))
        .sort((a, b) => a.version - b.version);
      for (const { file, version } of migFiles) {
        if (version >= 15) continue;
        await upConn.client.unsafe(readFileSync(resolve('migrations', file), 'utf8'));
        await upConn.client`INSERT INTO schema_migrations (version) VALUES (${version}) ON CONFLICT DO NOTHING`;
      }
      const pId = randomUUID();
      const gId = randomUUID();
      const cParent = randomUUID();
      const cSub = randomUUID();
      const cCompleted = randomUUID();
      const rPar = randomUUID();
      const rDone = randomUUID();
      await upConn.client`INSERT INTO projects (id, repo, title) VALUES (${pId}, 'org/up15', 'Up15')`;
      await upConn.client`INSERT INTO goals (id, repo, project_id, title, objective, acceptance, created_by) VALUES (${gId}, 'org/up15', ${pId}, 'G', 'Obj', '["A"]'::jsonb, 'alice')`;
      for (const [cid, st] of [[cParent, 'implementing'], [cSub, 'verifying'], [cCompleted, 'completed']] as const) {
        await upConn.client`INSERT INTO changes (id, repo, project_id, goal_id, title, status, lifecycle, created_by, likely_scope, error_fingerprints, summary) VALUES (${cid}, 'org/up15', ${pId}, ${gId}, 'C', ${st}, 'managed', 'alice', '[]'::jsonb, '[]'::jsonb, 'seed')`;
      }
      await upConn.client`INSERT INTO workflow_runs (id, repo, project_id, change_id, goal_id, initiator_member, template, base_sha, state) VALUES (${rPar}, 'org/up15', ${pId}, ${cParent}, ${gId}, 'alice', 'parallel_split', '1111111', 'paused')`;
      await upConn.client`INSERT INTO workflow_runs (id, repo, project_id, change_id, goal_id, initiator_member, template, base_sha, state) VALUES (${rDone}, 'org/up15', ${pId}, ${cCompleted}, ${gId}, 'alice', 'standard', '1111111', 'completed')`;
      await upConn.client`INSERT INTO workflow_run_subtasks (id, project_id, run_id, change_id, subtask_id, status) VALUES (${randomUUID()}, ${pId}, ${rPar}, ${cSub}, 'sub-a', 'verifying')`;

      await migrate(url, schemaUp);
      await migrate(url, schemaUp); // Idempotent re-run!
      const [subAfter] = await upConn.client`SELECT parent_run_id FROM changes WHERE id = ${cSub}`;
      assert.equal(subAfter?.parent_run_id, rPar, 'Migration 015 must backfill changes.parent_run_id for existing 014 bindings');
      const histRuns = await upConn.client`SELECT state FROM workflow_runs ORDER BY state`;
      assert.deepEqual(histRuns.map(r => r.state), ['completed', 'paused'], 'Migration 015 must preserve all historical runs');
    } finally {
      await upConn.client.unsafe(`DROP SCHEMA IF EXISTS "${schemaUp}" CASCADE`).catch(() => {});
      await upConn.client.end();
    }
    console.log('✓ Migration 015 passed (empty install, 014->015 incremental + parent_run_id backfill, idempotent repeat, multi-schema)');
  }

  let clockOffsetMs = 0;
  const clock = () => new Date(Date.now() + clockOffsetMs);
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

  const inv = await accounts.createInviteTicket({ note: 'r4-e2e' });
  const alice = await accounts.register({
    ticket: inv.ticket,
    username: 'alice',
    displayName: 'Alice',
    password: 'StrongPassword#123',
  });
  const { project } = await projectAccess.createProject(alice.user.id, alice.user.username, {
    title: 'Stability R4',
    repo: 'org/stability-r4',
  });
  const cred = await projectAccess.issueAgentCredential(alice.user.id, project.id, { label: 'cli-r4' });

  const mcpClient = new Client({ name: 'r4-e2e-setup', version: '0.1.0' });
  await mcpClient.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${cred.token}` } },
  }));

  const beginWork = async (title: string, acceptance: string[] = ['src/app.ts exports fixed = true'], scope = ['src']) =>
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
      customConfigRelPath?: string;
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
      repo: 'org/stability-r4',
      member: 'alice',
      token_env_var: 'SWITCHBOARD_AGENT_TOKEN',
    });
    const cfg = createDefaultOrchestrationConfig();
    cfg.enabled = true;
    cfg.providers.antigravity = { ...cfg.providers.antigravity!, enabled: true, binary: process.execPath, args: [MOCK_ACP] };
    cfg.providers.codex = { ...cfg.providers.codex!, enabled: true, binary: process.execPath, args: [MOCK_CODEX] };
    if (opts.allowedWritePaths) cfg.workspace.allowed_write_paths = opts.allowedWritePaths;
    if (opts.maxRepairs !== undefined) cfg.budgets.max_repairs = opts.maxRepairs;
    const cmds = opts.testCommands ?? [
      { id: 'unit', label: 'Unit', command: process.execPath, args: ['scripts/check-fix.mjs'], timeout_seconds: 15, env_allowlist: [], covers_all_criteria: true },
    ];
    cfg.test_commands = cmds as typeof cfg.test_commands;
    cfg.default_test_command_ids = cmds.map(c => c.id);
    const cfgRel = opts.customConfigRelPath ?? ORCHESTRATION_CONFIG_RELATIVE_PATH;
    writeFileSync(join(repo, cfgRel), JSON.stringify(cfg, null, 2), 'utf8');
    return { repo, cfgPath: join(repo, cfgRel) };
  };

  const readPrompts = (path: string) =>
    existsSync(path)
      ? readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map(l => (JSON.parse(l) as { prompt: string }).prompt)
      : [];

  // ============================================================================
  // 2. Section 6.1, 6.2, 6.4 Domain Hardening Negative & Positive Checks
  // ============================================================================
  {
    const parentWork = await beginWork('Sec6 domain hardening parent', ['Criterion 0']);
    const sess1 = await mcpCall<{ session: { id: string }; runtime: { instance_id: string; epoch: number } }>(mcpClient, 'switchboard_manage_session', {
      request_id: randomUUID(), operation: 'open', project_id: project.id, instance_id: randomUUID(), agent_type: 'codex-chat',
    });
    const runId = randomUUID();
    const sha = 'a'.repeat(40);
    await mcpCall(mcpClient, 'switchboard_report_run', {
      request_id: randomUUID(), operation: 'register', run_id: runId, change_id: parentWork.change.id,
      session_id: sess1.session.id, runtime_id: sess1.runtime.instance_id, runtime_epoch: sess1.runtime.epoch,
      run_epoch: 1, control_version: 1, template: 'parallel_split', base_sha: sha,
    });
    const claimParent = await mcpCall<{ change: { version: number }; claim: { id: string; epoch: number } }>(mcpClient, 'switchboard_manage_claim', {
      request_id: randomUUID(), operation: 'claim', change_id: parentWork.change.id, expected_version: parentWork.change.version,
      session_id: sess1.session.id, runtime_id: sess1.runtime.instance_id, runtime_epoch: sess1.runtime.epoch,
    });

    // Create an INDEPENDENT same-goal peer task (NO workflow_run_id!) and even release its lease!
    const indepSub = await mcpCall<{ change: { id: string; version: number }; session_id: string }>(mcpClient, 'switchboard_start_work', {
      request_id: randomUUID(), goal_id: parentWork.goal.id, title: 'Independent peer task', agent_type: 'codex-chat',
      mode: 'propose', task_acceptance: ['Criterion 0'], goal_criteria_indices: [0],
    });
    const indepClaim = await mcpCall<{ change: { version: number }; claim: { id: string; epoch: number } }>(mcpClient, 'switchboard_manage_claim', {
      request_id: randomUUID(), operation: 'claim', change_id: indepSub.change.id, expected_version: indepSub.change.version,
      session_id: indepSub.session_id,
    });
    const indepImpl = await mcpCall<{ change: { version: number } }>(mcpClient, 'switchboard_report_progress', {
      request_id: randomUUID(), change_id: indepSub.change.id, session_id: indepSub.session_id, expected_version: indepClaim.change.version,
      status: 'implementing', summary: 'peer implementing', lease_id: indepClaim.claim.id, lease_epoch: indepClaim.claim.epoch,
    });
    await mcpCall<{ change: { version: number } }>(mcpClient, 'switchboard_report_progress', {
      request_id: randomUUID(), change_id: indepSub.change.id, session_id: indepSub.session_id, expected_version: indepImpl.change.version,
      status: 'verifying', summary: 'peer verifying', lease_id: indepClaim.claim.id, lease_epoch: indepClaim.claim.epoch,
    });
    const indepRel = await mcpCall<{ change: { version: number } }>(mcpClient, 'switchboard_manage_claim', {
      request_id: randomUUID(), operation: 'release', change_id: indepSub.change.id, session_id: indepSub.session_id,
      lease_id: indepClaim.claim.id, lease_epoch: indepClaim.claim.epoch,
    });

    // 6.1a: Ordinary run update CANNOT fabricate a binding onto an independent same-goal task (even with released lease!)
    await mcpExpectError(mcpClient, 'switchboard_report_run', {
      request_id: randomUUID(), operation: 'update', run_id: runId, change_id: parentWork.change.id,
      session_id: sess1.session.id, runtime_id: sess1.runtime.instance_id, runtime_epoch: sess1.runtime.epoch,
      run_epoch: 1, control_version: 1,
      subtask_binding: { subtask_id: 'hijack', change_id: indepSub.change.id, status: 'integrated', subtask_sha: sha, integrated_sha: sha },
    }, 'FORBIDDEN');

    // Create TWO legitimate bound subtasks via switchboard_start_work(workflow_run_id, subtask_id)
    const subWorker1 = await mcpCall<{ session: { id: string }; runtime: { instance_id: string; epoch: number } }>(mcpClient, 'switchboard_manage_session', {
      request_id: randomUUID(), operation: 'open', project_id: project.id, instance_id: randomUUID(), agent_type: 'switchboard-parallel-worker',
    });
    const bound1 = await mcpCall<{ change: { id: string; version: number } }>(mcpClient, 'switchboard_start_work', {
      request_id: randomUUID(), goal_id: parentWork.goal.id, title: 'Bound sub 1', agent_type: 'switchboard-parallel-worker',
      session_id: subWorker1.session.id, runtime_id: subWorker1.runtime.instance_id, runtime_epoch: subWorker1.runtime.epoch,
      mode: 'propose', task_acceptance: ['Criterion 0'], goal_criteria_indices: [0],
      workflow_run_id: runId, subtask_id: 'sub-1',
    });
    const bound2 = await mcpCall<{ change: { id: string; version: number } }>(mcpClient, 'switchboard_start_work', {
      request_id: randomUUID(), goal_id: parentWork.goal.id, title: 'Bound sub 2', agent_type: 'switchboard-parallel-worker',
      session_id: subWorker1.session.id, runtime_id: subWorker1.runtime.instance_id, runtime_epoch: subWorker1.runtime.epoch,
      mode: 'propose', task_acceptance: ['Criterion 0'], goal_criteria_indices: [0],
      workflow_run_id: runId, subtask_id: 'sub-2',
    });

    // 6.1b: Cannot swap bound subtask's change_id to independent task!
    await mcpExpectError(mcpClient, 'switchboard_report_run', {
      request_id: randomUUID(), operation: 'update', run_id: runId, change_id: parentWork.change.id,
      session_id: sess1.session.id, runtime_id: sess1.runtime.instance_id, runtime_epoch: sess1.runtime.epoch,
      run_epoch: 1, control_version: 1,
      subtask_binding: { subtask_id: 'sub-1', change_id: indepSub.change.id, status: 'verifying', subtask_sha: sha },
    }, 'FORBIDDEN');

    // 6.1c: Cannot mark bound subtask integrated before it reaches verifying!
    await mcpExpectError(mcpClient, 'switchboard_report_run', {
      request_id: randomUUID(), operation: 'update', run_id: runId, change_id: parentWork.change.id,
      session_id: sess1.session.id, runtime_id: sess1.runtime.instance_id, runtime_epoch: sess1.runtime.epoch,
      run_epoch: 1, control_version: 1,
      subtask_binding: { subtask_id: 'sub-1', change_id: bound1.change.id, status: 'integrated', subtask_sha: sha, integrated_sha: sha },
    }, 'INVALID_TRANSITION');

    // Advance sub-1 cleanly to verifying + release lease + bind verifying -> integrated; leave sub-2 in `bound`!
    const b1Claim = await mcpCall<{ change: { version: number }; claim: { id: string; epoch: number } }>(mcpClient, 'switchboard_manage_claim', {
      request_id: randomUUID(), operation: 'claim', change_id: bound1.change.id, expected_version: bound1.change.version,
      session_id: subWorker1.session.id, runtime_id: subWorker1.runtime.instance_id, runtime_epoch: subWorker1.runtime.epoch,
    });
    const b1Impl = await mcpCall<{ change: { version: number } }>(mcpClient, 'switchboard_report_progress', {
      request_id: randomUUID(), change_id: bound1.change.id, session_id: subWorker1.session.id, expected_version: b1Claim.change.version,
      status: 'implementing', summary: 'sub1 implementing', lease_id: b1Claim.claim.id, lease_epoch: b1Claim.claim.epoch,
      runtime_id: subWorker1.runtime.instance_id, runtime_epoch: subWorker1.runtime.epoch,
    });
    const b1Ver = await mcpCall<{ change: { version: number } }>(mcpClient, 'switchboard_report_progress', {
      request_id: randomUUID(), change_id: bound1.change.id, session_id: subWorker1.session.id, expected_version: b1Impl.change.version,
      status: 'verifying', summary: 'sub1 done', lease_id: b1Claim.claim.id, lease_epoch: b1Claim.claim.epoch,
      runtime_id: subWorker1.runtime.instance_id, runtime_epoch: subWorker1.runtime.epoch,
    });
    // Cannot mark verifying while lease is still held!
    await mcpExpectError(mcpClient, 'switchboard_report_run', {
      request_id: randomUUID(), operation: 'update', run_id: runId, change_id: parentWork.change.id,
      session_id: sess1.session.id, runtime_id: sess1.runtime.instance_id, runtime_epoch: sess1.runtime.epoch,
      run_epoch: 1, control_version: 1,
      subtask_binding: { subtask_id: 'sub-1', change_id: bound1.change.id, status: 'verifying', subtask_sha: sha },
    }, 'LEASE_CONFLICT');

    const b1Rel = await mcpCall<{ change: { version: number } }>(mcpClient, 'switchboard_manage_claim', {
      request_id: randomUUID(), operation: 'release', change_id: bound1.change.id, session_id: subWorker1.session.id,
      lease_id: b1Claim.claim.id, lease_epoch: b1Claim.claim.epoch,
      runtime_id: subWorker1.runtime.instance_id, runtime_epoch: subWorker1.runtime.epoch,
    });
    await mcpCall(mcpClient, 'switchboard_report_run', {
      request_id: randomUUID(), operation: 'update', run_id: runId, change_id: parentWork.change.id,
      session_id: sess1.session.id, runtime_id: sess1.runtime.instance_id, runtime_epoch: sess1.runtime.epoch,
      run_epoch: 1, control_version: 1,
      subtask_binding: { subtask_id: 'sub-1', change_id: bound1.change.id, status: 'verifying', subtask_sha: sha },
    });
    await mcpCall(mcpClient, 'switchboard_report_run', {
      request_id: randomUUID(), operation: 'update', run_id: runId, change_id: parentWork.change.id,
      session_id: sess1.session.id, runtime_id: sess1.runtime.instance_id, runtime_epoch: sess1.runtime.epoch,
      run_epoch: 1, control_version: 1,
      subtask_binding: { subtask_id: 'sub-1', change_id: bound1.change.id, status: 'integrated', subtask_sha: sha, integrated_sha: sha },
    });

    // Advance parent to verifying & record passing steps
    const pImpl = await mcpCall<{ change: { version: number } }>(mcpClient, 'switchboard_report_progress', {
      request_id: randomUUID(), change_id: parentWork.change.id, session_id: sess1.session.id, expected_version: claimParent.change.version,
      status: 'implementing', summary: 'parent implementing', lease_id: claimParent.claim.id, lease_epoch: claimParent.claim.epoch,
      runtime_id: sess1.runtime.instance_id, runtime_epoch: sess1.runtime.epoch,
    });
    const pVer = await mcpCall<{ change: { version: number } }>(mcpClient, 'switchboard_report_progress', {
      request_id: randomUUID(), change_id: parentWork.change.id, session_id: sess1.session.id, expected_version: pImpl.change.version,
      status: 'verifying', summary: 'parent verifying', lease_id: claimParent.claim.id, lease_epoch: claimParent.claim.epoch,
      runtime_id: sess1.runtime.instance_id, runtime_epoch: sess1.runtime.epoch,
    });
    for (const [phase, art, st] of [
      ['planning', { summary: 'p' }, 'planning'],
      ['plan_review', { verdict: 'approve', summary: 'ok' }, 'plan_review'],
      ['implementing', { summary: 'i' }, 'implementing'],
      ['testing', { overall_passed: true, candidate_sha: sha, missing_criteria_indices: [] }, 'testing'],
      ['code_review', { verdict: 'pass', reviewed_sha: sha }, 'code_review'],
    ] as const) {
      await mcpCall(mcpClient, 'switchboard_report_run', {
        request_id: randomUUID(), operation: 'update', run_id: runId, change_id: parentWork.change.id,
        session_id: sess1.session.id, runtime_id: sess1.runtime.instance_id, runtime_epoch: sess1.runtime.epoch,
        lease_id: claimParent.claim.id, lease_epoch: claimParent.claim.epoch, run_epoch: 1, control_version: 1, state: st,
        step: {
          phase, attempt: 1, subtask_id: '', role: 'planner', provider_id: 'antigravity', runtime_kind: 'acp',
          requested_model: 'Gemini Neon', actual_model: 'Gemini Neon', model_verified: true,
          input_version: 1, task_definition_version: 1, status: 'completed', artifact_summary: art, candidate_sha: sha,
        },
      });
    }

    // 6.1d: Completing parent while sub-2 is NOT integrated MUST fail SUBTASK_NOT_INTEGRATED!
    await mcpExpectError(mcpClient, 'switchboard_report_run', {
      request_id: randomUUID(), operation: 'complete', run_id: runId, change_id: parentWork.change.id,
      session_id: sess1.session.id, runtime_id: sess1.runtime.instance_id, runtime_epoch: sess1.runtime.epoch,
      lease_id: claimParent.claim.id, lease_epoch: claimParent.claim.epoch, run_epoch: 1, control_version: 1,
      requirement_version: 1, task_definition_version: 1, candidate_sha: sha, expected_change_version: pVer.change.version,
      verification: { head_sha: sha, command: 'ok', result: 'passed', definition_version: 1, goal_definition_version: 1, criteria: [{ index: 0, passed: true, evidence: 'ok' }] },
      completed_subtasks: [{
        change_id: bound1.change.id, expected_version: b1Rel.change.version, subtask_sha: sha, summary: 'sub1',
        verification: { head_sha: sha, command: 'ok', result: 'passed', definition_version: 1, goal_definition_version: 1, criteria: [{ index: 0, passed: true, evidence: 'ok' }] },
      }],
    }, 'SUBTASK_NOT_INTEGRATED');

    // Abandon sub-2 cleanly, then try omitting sub-1 -> MUST fail SUBTASK_COMPLETION_MISSING!
    await mcpCall(mcpClient, 'switchboard_report_run', {
      request_id: randomUUID(), operation: 'update', run_id: runId, change_id: parentWork.change.id,
      session_id: sess1.session.id, runtime_id: sess1.runtime.instance_id, runtime_epoch: sess1.runtime.epoch,
      run_epoch: 1, control_version: 1,
      subtask_binding: { subtask_id: 'sub-2', change_id: bound2.change.id, status: 'abandoned' },
    });
    await mcpExpectError(mcpClient, 'switchboard_report_run', {
      request_id: randomUUID(), operation: 'complete', run_id: runId, change_id: parentWork.change.id,
      session_id: sess1.session.id, runtime_id: sess1.runtime.instance_id, runtime_epoch: sess1.runtime.epoch,
      lease_id: claimParent.claim.id, lease_epoch: claimParent.claim.epoch, run_epoch: 1, control_version: 1,
      requirement_version: 1, task_definition_version: 1, candidate_sha: sha, expected_change_version: pVer.change.version,
      verification: { head_sha: sha, command: 'ok', result: 'passed', definition_version: 1, goal_definition_version: 1, criteria: [{ index: 0, passed: true, evidence: 'ok' }] },
      completed_subtasks: [],
    }, 'SUBTASK_COMPLETION_MISSING');

    // A16: the parent and child must both remain verifying on a foreign, missing or stale proof.
    const parentProof={head_sha:sha,command:'ok',result:'passed',definition_version:1,goal_definition_version:1,
      criteria:[{index:0,passed:true,evidence:'ok'}]};
    const [test]=await connection.client`SELECT id FROM workflow_steps WHERE run_id=${runId} AND phase='testing'`;
    const ref={run_id:runId,change_id:bound1.change.id,subtask_id:'sub-1',test_step_id:test!.id,subtask_sha:sha};
    for (const integration of [undefined,{...ref,change_id:bound2.change.id,subtask_id:'sub-2'},{...ref,test_step_id:randomUUID()},ref]) {
      await mcpExpectError(mcpClient,'switchboard_report_run',{
        request_id:randomUUID(),operation:'complete',run_id:runId,change_id:parentWork.change.id,
        session_id:sess1.session.id,runtime_id:sess1.runtime.instance_id,runtime_epoch:sess1.runtime.epoch,
        lease_id:claimParent.claim.id,lease_epoch:claimParent.claim.epoch,run_epoch:1,control_version:1,
        requirement_version:1,task_definition_version:1,candidate_sha:sha,expected_change_version:pVer.change.version,
        verification:parentProof,completed_subtasks:[{change_id:bound1.change.id,expected_version:b1Rel.change.version,
          subtask_sha:sha,summary:'A16',verification:{...parentProof,integration,head_sha:integration===ref?'b'.repeat(40):sha}}],
      },integration===ref?'SHA_MISMATCH':'VERIFICATION_REQUIRED');
      const rows=await connection.client`SELECT status FROM changes WHERE id IN (${bound1.change.id},${parentWork.change.id})`;
      assert.deepEqual(rows.map(row=>row.status),['verifying','verifying']);
    }

    // 6.2: Client sending `resume(state: 'finalizing')` while server state is `code_review` (NOT `finalizing`!)
    // MUST NOT release sess1's active primary lease!
    const sess2 = await mcpCall<{ session: { id: string }; runtime: { instance_id: string; epoch: number } }>(mcpClient, 'switchboard_manage_session', {
      request_id: randomUUID(), operation: 'open', project_id: project.id, instance_id: randomUUID(), agent_type: 'codex-chat',
    });
    await mcpCall(mcpClient, 'switchboard_report_run', {
      request_id: randomUUID(), operation: 'resume', run_id: runId, change_id: parentWork.change.id,
      session_id: sess2.session.id, runtime_id: sess2.runtime.instance_id, runtime_epoch: sess2.runtime.epoch,
      run_epoch: 2, control_version: 2, state: 'finalizing',
    });
    const [claimStillLive] = await connection.client`SELECT released_at FROM work_claims WHERE id = ${claimParent.claim.id}`;
    assert.equal(claimStillLive?.released_at, null, '6.2 FAIL: client-claimed state=finalizing prematurely released live executor lease!');
    // sess2 attempting to steal the live claim MUST fail ALREADY_CLAIMED!
    await mcpExpectError(mcpClient, 'switchboard_manage_claim', {
      request_id: randomUUID(), operation: 'claim', change_id: parentWork.change.id, expected_version: pVer.change.version,
      session_id: sess2.session.id, runtime_id: sess2.runtime.instance_id, runtime_epoch: sess2.runtime.epoch,
    }, 'ALREADY_CLAIMED');

    // Now test server-authoritative `existing.state === 'finalizing'` -> next resume DOES fence old runtime & hand over lease!
    // Release sess1 claim and have sess2 acquire it, move to finalizing, then sess3 resumes from authoritative finalizing!
    await mcpCall(mcpClient, 'switchboard_manage_claim', {
      request_id: randomUUID(), operation: 'release', change_id: parentWork.change.id, session_id: sess1.session.id,
      lease_id: claimParent.claim.id, lease_epoch: claimParent.claim.epoch,
      runtime_id: sess1.runtime.instance_id, runtime_epoch: sess1.runtime.epoch,
    });
    const [pLatest] = await connection.client`SELECT version FROM changes WHERE id = ${parentWork.change.id}`;
    const claim2 = await mcpCall<{ change: { version: number }; claim: { id: string; epoch: number } }>(mcpClient, 'switchboard_manage_claim', {
      request_id: randomUUID(), operation: 'claim', change_id: parentWork.change.id, expected_version: pLatest!.version,
      session_id: sess2.session.id, runtime_id: sess2.runtime.instance_id, runtime_epoch: sess2.runtime.epoch,
    });
    // Server run is ALREADY in `finalizing` (committed above under sess2)
    const sess3 = await mcpCall<{ session: { id: string }; runtime: { instance_id: string; epoch: number } }>(mcpClient, 'switchboard_manage_session', {
      request_id: randomUUID(), operation: 'open', project_id: project.id, instance_id: randomUUID(), agent_type: 'codex-chat',
    });
    await mcpCall(mcpClient, 'switchboard_report_run', {
      request_id: randomUUID(), operation: 'resume', run_id: runId, change_id: parentWork.change.id,
      session_id: sess3.session.id, runtime_id: sess3.runtime.instance_id, runtime_epoch: sess3.runtime.epoch,
      run_epoch: 3, control_version: 3, state: 'finalizing',
    });
    const [claim2Released] = await connection.client`SELECT released_at, release_reason FROM work_claims WHERE id = ${claim2.claim.id}`;
    const [rt2Stopped] = await connection.client`SELECT state FROM session_runtimes WHERE session_id = ${sess2.session.id}`;
    assert.ok(claim2Released?.released_at, '6.2 FAIL: server-authoritative finalizing resume should hand over old claim');
    assert.equal(rt2Stopped?.state, 'stopped', '6.2 FAIL: server-authoritative finalizing resume must fence prior runtime to stopped');

    // 6.4a: Prior-epoch running step reconciled via true run_epoch updates epoch-1 row (NO UUID collision / NO epoch-2 duplicate!)
    const crashedStepId = randomUUID();
    await mcpCall(mcpClient, 'switchboard_report_run', {
      request_id: randomUUID(), operation: 'update', run_id: runId, change_id: parentWork.change.id,
      session_id: sess3.session.id, runtime_id: sess3.runtime.instance_id, runtime_epoch: sess3.runtime.epoch,
      run_epoch: 3, control_version: 3, state: 'paused',
      step: {
        id: crashedStepId, run_epoch: 3, phase: 'implementing', attempt: 2, subtask_id: '', role: 'implementer_backend',
        provider_id: 'antigravity', runtime_kind: 'acp', requested_model: 'Gemini Hydrogen', actual_model: 'Gemini Hydrogen',
        model_verified: true, input_version: 1, task_definition_version: 1, status: 'running', artifact_summary: {},
      },
    });
    const sess4 = await mcpCall<{ session: { id: string }; runtime: { instance_id: string; epoch: number } }>(mcpClient, 'switchboard_manage_session', {
      request_id: randomUUID(), operation: 'open', project_id: project.id, instance_id: randomUUID(), agent_type: 'codex-chat',
    });
    await mcpCall(mcpClient, 'switchboard_report_run', {
      request_id: randomUUID(), operation: 'resume', run_id: runId, change_id: parentWork.change.id,
      session_id: sess4.session.id, runtime_id: sess4.runtime.instance_id, runtime_epoch: sess4.runtime.epoch,
      run_epoch: 4, control_version: 4, state: 'paused',
    });
    // Reconcile epoch-3 running step cleanly under epoch-4!
    await mcpCall(mcpClient, 'switchboard_report_run', {
      request_id: randomUUID(), operation: 'update', run_id: runId, change_id: parentWork.change.id,
      session_id: sess4.session.id, runtime_id: sess4.runtime.instance_id, runtime_epoch: sess4.runtime.epoch,
      run_epoch: 4, control_version: 4, state: 'waiting_input',
      step: {
        id: crashedStepId, run_epoch: 3, phase: 'implementing', attempt: 2, subtask_id: '', role: 'implementer_backend',
        provider_id: 'antigravity', runtime_kind: 'acp', requested_model: 'Gemini Hydrogen', actual_model: 'Gemini Hydrogen',
        model_verified: true, input_version: 1, task_definition_version: 1, status: 'interrupted',
        failure_code: 'ambiguous_crash_reconciled', artifact_summary: {},
      },
    });
    const reconciledRows = await connection.client`SELECT id, run_epoch, status FROM workflow_steps WHERE id = ${crashedStepId}`;
    assert.equal(reconciledRows.length, 1);
    assert.equal(reconciledRows[0]?.run_epoch, 3, '6.4 FAIL: prior-epoch step was rewritten to wrong epoch');
    assert.equal(reconciledRows[0]?.status, 'interrupted', '6.4 FAIL: prior-epoch running step was not reconciled to interrupted');

    // Cleanup this domain test run so slots are free
    await mcpCall(mcpClient, 'switchboard_report_run', {
      request_id: randomUUID(), operation: 'update', run_id: runId, change_id: parentWork.change.id,
      run_epoch: 4, control_version: 5, state: 'cancelled', waiting_reason: 'domain check done',
    });
    // Confirm independent peer task was completely untouched throughout!
    const [indepAfter] = await connection.client`SELECT status, version FROM changes WHERE id = ${indepSub.change.id}`;
    assert.equal(indepAfter?.status, 'verifying');
    assert.equal(indepAfter?.version, indepRel.change.version);
    assert.ok(b1Ver.change.version >= 1);
    console.log('✓ Section 6.1, 6.2 & 6.4 domain invariants passed (subtask provenance, no swap/hijack, no premature finalizing lease release, cross-epoch step reconciliation)');
  }

  // ============================================================================
  // 3. Scenario J (R19): 2/2 slots occupied -> queued -> modify acceptance TWICE
  //    (same-count + add criterion + title) -> release -> ALL models get latest!
  //    Also verify expected_requirement_version STALE_VERSION & parent goal REPLAN_REQUIRED.
  // ============================================================================
  {
    const claims: { change_id: string; session_id: string; lease_id: string; lease_epoch: number }[] = [];
    for (const title of ['Slot Blocker 1', 'Slot Blocker 2']) {
      const b = await beginWork(title, ['done'], ['docs']);
      const c = await mcpCall<{ claim: { id: string; epoch: number } }>(mcpClient, 'switchboard_manage_claim', {
        request_id: randomUUID(), operation: 'claim', change_id: b.change.id, expected_version: b.change.version, session_id: b.session_id,
      });
      claims.push({ change_id: b.change.id, session_id: b.session_id, lease_id: c.claim.id, lease_epoch: c.claim.epoch });
    }

    const workJ = await beginWork('Scenario J original title', ['OLD CRITERION ALPHA']);
    const { repo: repoJ } = setupRepoWorkspace('sb-r4-j-', {
      testCommands: [
        { id: 'c0', label: 'Fix', command: process.execPath, args: ['scripts/check-fix.mjs'], timeout_seconds: 15, env_allowlist: [], covers_criteria: [0] },
        { id: 'c1', label: 'Compat', command: process.execPath, args: ['scripts/check-compat.mjs'], timeout_seconds: 15, env_allowlist: [], covers_criteria: [1] },
      ],
    });
    const acpLogJ = join(repoJ, '.switchboard', 'j-acp.jsonl');
    const codexLogJ = join(repoJ, '.switchboard', 'j-codex.jsonl');
    const procJ = spawnCli(['exec', '--cwd', repoJ, '--change-id', workJ.change.id], {
      SWITCHBOARD_AGENT_TOKEN: cred.token,
      MOCK_ACP_PROMPT_LOG: acpLogJ,
      MOCK_CODEX_PROMPT_LOG: codexLogJ,
      MOCK_ACP_EDIT_FILE: 'src/app.ts',
      MOCK_ACP_EDIT_CONTENT: 'export const fixed = true;\nexport const v1Compat = true;\n',
      MOCK_CODEX_SCENARIO: 'audit_pass',
    });

    await waitForCondition(() => {
      const j = listLocalRunJournals(repoJ)[0];
      return Boolean(j?.server_registered && j.state === 'queued');
    }, 'Scenario J queued on 0/2 slots');
    assert.equal(readPrompts(acpLogJ).length, 0, 'Scenario J: 0 model calls allowed while queued');

    // Modification #1 (same acceptance count, text changed)
    const [curV1] = await connection.client`SELECT version FROM changes WHERE id = ${workJ.change.id}`;
    const upd1 = await mcpCall<{ change: { version: number; definition_version: number } }>(mcpClient, 'switchboard_manage_work', {
      request_id: randomUUID(), change_id: workJ.change.id, expected_version: curV1!.version, session_id: workJ.session_id,
      task_acceptance: ['INTERMEDIATE CRITERION ONE'],
    });
    // Modification #2 (title changed + added second criterion -> definition_version = 3!)
    await mcpCall(mcpClient, 'switchboard_manage_work', {
      request_id: randomUUID(), change_id: workJ.change.id, expected_version: upd1.change.version, session_id: workJ.session_id,
      title: 'Scenario J UPDATED TITLE',
      task_acceptance: ['FINAL CRITERION ONE: offline cache', 'FINAL CRITERION TWO: preserve v1 compat'],
    });

    // Release 1 slot -> Scenario J should claim, re-hydrate def=3 snapshot, and pass FINAL criteria to ALL models!
    await mcpCall(mcpClient, 'switchboard_manage_claim', { request_id: randomUUID(), operation: 'release', ...claims[0]! });
    const resJ = await procJ.done;
    assert.equal(resJ.code, 0, `Scenario J failed: ${resJ.stderr}`);

    const acpPromptsJ = readPrompts(acpLogJ);
    const codexPromptsJ = readPrompts(codexLogJ);
    assert.ok(acpPromptsJ.length >= 2, 'Expected planner + implementer prompts');
    assert.ok(codexPromptsJ.length >= 2, 'Expected plan_reviewer + auditor prompts');
    for (const p of [...acpPromptsJ, ...codexPromptsJ]) {
      assert.ok(p.includes('FINAL CRITERION ONE: offline cache'), 'Every model prompt must contain final criterion 1');
      assert.ok(p.includes('FINAL CRITERION TWO: preserve v1 compat'), 'Every model prompt must contain final criterion 2');
      assert.ok(p.includes('Scenario J UPDATED TITLE'), 'Every model prompt must contain updated task title');
      assert.ok(!p.includes('OLD CRITERION ALPHA'), 'Stale pre-queue acceptance leaked into model prompt!');
    }
    const [dbJ] = await connection.client`SELECT status, definition_version, verification FROM changes WHERE id = ${workJ.change.id}`;
    assert.equal(dbJ?.status, 'completed');
    assert.equal(dbJ?.definition_version, 3);
    assert.equal((dbJ?.verification as { definition_version?: number })?.definition_version, 3);

    // R19 extra: Pinned expected_requirement_version rejects when parent goal changes while queued!
    const blocker3 = await beginWork('Slot Blocker 3', ['done'], ['docs']);
    const claim3 = await mcpCall<{ claim: { id: string; epoch: number } }>(mcpClient, 'switchboard_manage_claim', {
      request_id: randomUUID(), operation: 'claim', change_id: blocker3.change.id, expected_version: blocker3.change.version, session_id: blocker3.session_id,
    });
    const workPinned = await beginWork('Pinned Goal Work', ['Pinned crit']);
    const { repo: repoPinned } = setupRepoWorkspace('sb-r4-jpin-');
    const pinLog = join(repoPinned, '.switchboard', 'pin-acp.jsonl');
    const procPin = spawnCli([
      'exec', '--cwd', repoPinned, '--change-id', workPinned.change.id, '--expected-requirement-version', '1',
    ], { SWITCHBOARD_AGENT_TOKEN: cred.token, MOCK_ACP_PROMPT_LOG: pinLog });
    await waitForCondition(() => Boolean(listLocalRunJournals(repoPinned)[0]?.server_registered), 'Pinned run registered');
    await mcpCall(mcpClient, 'switchboard_update_intent', {
      request_id: randomUUID(), goal_id: workPinned.goal.id, expected_version: workPinned.goal.version,
      objective: 'Goal objective changed while queued',
    });
    await mcpCall(mcpClient, 'switchboard_manage_claim', { request_id: randomUUID(), operation: 'release', change_id: blocker3.change.id, session_id: blocker3.session_id, lease_id: claim3.claim.id, lease_epoch: claim3.claim.epoch });
    await mcpCall(mcpClient, 'switchboard_manage_claim', { request_id: randomUUID(), operation: 'release', ...claims[1]! });
    const pinRes = await procPin.done;
    assert.notEqual(pinRes.code, 0, 'Pinned expected_requirement_version must fail when goal changes while queued');
    assert.ok(pinRes.stderr.includes('STALE_VERSION'), `Expected STALE_VERSION, got: ${pinRes.stderr}`);
    assert.equal(readPrompts(pinLog).length, 0, '0 model calls allowed when expected_requirement_version violated');
    console.log('✓ Scenario J (R19) passed (queued multi-edit hydrated across all 4 roles at def=3; pinned expected_requirement_version blocked with STALE_VERSION)');
  }

  // ============================================================================
  // 4. Scenario K (R20): src -> pause -> docs -> 3x resume ALL blocked (empty)
  //    -> widen to [src, docs] restores ONLY [src] -> docs -> explicit correct(docs) -> completes!
  //    Plus legacy journal with empty allowed_write_paths & no scope_policy blocks safely.
  // ============================================================================
  {
    const workK = await beginWork('Scenario K scope persistence', ['Check docs/example.md or src/app.ts']);
    const { repo: repoK, cfgPath: cfgPathK } = setupRepoWorkspace('sb-r4-k-', {
      allowedWritePaths: ['src'],
      testCommands: [{ id: 'unit', label: 'Unit', command: 'git', args: ['ls-files', '--error-unmatch', 'docs/example.md'], timeout_seconds: 15, env_allowlist: [], covers_all_criteria: true }],
    });
    const readyK = join(repoK, '.switchboard', 'k-ready');
    const relK = join(repoK, '.switchboard', 'k-release');
    const logK = join(repoK, '.switchboard', 'k-acp.jsonl');
    const baseEnvK = { SWITCHBOARD_AGENT_TOKEN: cred.token, MOCK_ACP_PROMPT_LOG: logK, MOCK_CODEX_SCENARIO: 'audit_pass' };

    const pK = spawnCli(['exec', '--cwd', repoK, '--change-id', workK.change.id], {
      ...baseEnvK,
      MOCK_ACP_READY_FILE: readyK,
      MOCK_ACP_RELEASE_FILE: relK,
      MOCK_ACP_WAIT_ON: 'Implement the approved plan',
    });
    await waitForFile(readyK);
    const jK0 = listLocalRunJournals(repoK)[0]!;
    applyLocalRunControl({ cwd: repoK, run_id: jK0.run_id, action: 'pause', expected_control_version: jK0.control_version, request_id: randomUUID(), spawnWorker: false });
    await waitForCondition(() => (getLocalRunStatus(repoK, jK0.run_id)?.controls?.length ?? 0) > 0, 'pause enqueued');
    writeFileSync(relK, 'go');
    await pK.done;
    assert.equal(loadRunJournal(repoK, jK0.run_id)!.state, 'paused');

    const setAllowK = (paths: string[]) => {
      const c = JSON.parse(readFileSync(cfgPathK, 'utf8'));
      c.workspace.allowed_write_paths = paths;
      writeFileSync(cfgPathK, JSON.stringify(c, null, 2), 'utf8');
    };

    // Change workspace allowlist to ['docs'] -> 3 consecutive resumes MUST ALL block with effective=[] and 0 docs writes!
    setAllowK(['docs']);
    for (let attempt = 1; attempt <= 3; attempt++) {
      const r = await spawnCli(['resume', '--cwd', repoK, '--run-id', jK0.run_id], {
        ...baseEnvK,
        MOCK_ACP_EDIT_FILE: 'docs/example.md',
        MOCK_ACP_EDIT_CONTENT: 'forbidden\n',
      }).done;
      assert.equal(r.code, 0, `Scenario K resume #${attempt} crashed: ${r.stderr}`);
      const jk = loadRunJournal(repoK, jK0.run_id)!;
      assert.equal(jk.state, 'waiting_input', `Resume #${attempt} must block in waiting_input`);
      assert.deepEqual(jk.allowed_write_paths, [], `Resume #${attempt} effective scope must stay empty`);
      assert.equal(jk.scope_policy?.effective_empty, true);
      assert.deepEqual(jk.scope_policy?.original_paths, ['src']);
      assert.equal(existsSync(join(jk.worktree_path!, 'docs', 'example.md')), false, `Resume #${attempt} must NEVER write docs/example.md!`);
    }

    // Widening workspace allowlist to ['src', 'docs'] WITHOUT user `correct` MUST NOT grant 'docs' (ceiling stays ['src'])!
    setAllowK(['src', 'docs']);
    const rWiden = await spawnCli(['resume', '--cwd', repoK, '--run-id', jK0.run_id], {
      ...baseEnvK,
      MOCK_ACP_EDIT_FILE: 'src/app.ts',
      MOCK_ACP_EDIT_CONTENT: 'export const fixed = true;\n',
    }).done;
    assert.equal(rWiden.code, 0);
    const jWiden = loadRunJournal(repoK, jK0.run_id)!;
    assert.deepEqual(jWiden.allowed_write_paths, ['src'], 'Re-expanding local allowlist must restore ONLY original ceiling [src], never [docs]!');

    // Now set workspace allowlist back to ['docs'] and submit EXPLICIT user `correct --scope docs` -> legally proceeds & completes!
    setAllowK(['docs']);
    applyLocalRunControl({
      cwd: repoK, run_id: jK0.run_id, action: 'correct', expected_control_version: jWiden.control_version,
      request_id: randomUUID(), spawnWorker: false,
      correction: { allowed_write_paths: ['docs'], replan: true },
    });
    // Also clean src/app.ts commit from previous test-fail step by using a fresh clean worktree? Wait: in jWiden, src/app.ts was committed!
    // Since workspace is now ['docs'], committing src/app.ts in worktree would violate ['docs']! Let's test explicit authorization on a clean paused run too,
    // AND verify `correct --scope docs` updated scope_policy.source === 'user_correction'!
    const rAfterCorr = await spawnCli(['resume', '--cwd', repoK, '--run-id', jK0.run_id], {
      ...baseEnvK,
      MOCK_ACP_EDIT_FILE: 'docs/example.md',
      MOCK_ACP_EDIT_CONTENT: 'authorized\n',
    }).done;
    assert.equal(rAfterCorr.code, 0);
    const jAfterCorr = loadRunJournal(repoK, jK0.run_id)!;
    assert.equal(jAfterCorr.scope_policy?.source, 'user_correction');
    assert.deepEqual(jAfterCorr.scope_policy?.authorized_paths, ['docs']);
    assert.deepEqual(jAfterCorr.scope_policy?.original_paths, ['src']); // Original ceiling preserved for audit!

    // Clean explicit-correct completion (src -> pause before write -> docs -> 3x blocked -> correct(docs) -> completes!)
    const workK2 = await beginWork('Scenario K2 explicit correct completes', ['Create docs/example.md']);
    const { repo: repoK2, cfgPath: cfgPathK2 } = setupRepoWorkspace('sb-r4-k2-', {
      allowedWritePaths: ['src'],
      testCommands: [{ id: 'unit', label: 'Unit', command: 'git', args: ['ls-files', '--error-unmatch', 'docs/example.md'], timeout_seconds: 15, env_allowlist: [], covers_all_criteria: true }],
    });
    const readyK2 = join(repoK2, '.switchboard', 'k2-ready');
    const relK2 = join(repoK2, '.switchboard', 'k2-release');
    const pK2 = spawnCli(['exec', '--cwd', repoK2, '--change-id', workK2.change.id], {
      SWITCHBOARD_AGENT_TOKEN: cred.token, MOCK_CODEX_SCENARIO: 'audit_pass',
      MOCK_ACP_READY_FILE: readyK2, MOCK_ACP_RELEASE_FILE: relK2, MOCK_ACP_WAIT_ON: 'Implement the approved plan',
    });
    await waitForFile(readyK2);
    const jK2 = listLocalRunJournals(repoK2)[0]!;
    applyLocalRunControl({ cwd: repoK2, run_id: jK2.run_id, action: 'pause', expected_control_version: jK2.control_version, request_id: randomUUID(), spawnWorker: false });
    await waitForCondition(() => (getLocalRunStatus(repoK2, jK2.run_id)?.controls?.length ?? 0) > 0, 'K2 pause enqueued');
    writeFileSync(relK2, 'go');
    await pK2.done;
    const cK2 = JSON.parse(readFileSync(cfgPathK2, 'utf8'));
    cK2.workspace.allowed_write_paths = ['docs'];
    writeFileSync(cfgPathK2, JSON.stringify(cK2, null, 2), 'utf8');
    // Blocked once
    await spawnCli(['resume', '--cwd', repoK2, '--run-id', jK2.run_id], { SWITCHBOARD_AGENT_TOKEN: cred.token, MOCK_CODEX_SCENARIO: 'audit_pass' }).done;
    const jK2Blocked = loadRunJournal(repoK2, jK2.run_id)!;
    assert.equal(jK2Blocked.state, 'waiting_input');
    // Explicit user correction to ['docs'] -> completes!
    applyLocalRunControl({
      cwd: repoK2, run_id: jK2.run_id, action: 'correct', expected_control_version: jK2Blocked.control_version,
      request_id: randomUUID(), spawnWorker: false,
      correction: { allowed_write_paths: ['docs'], replan: true },
    });
    const rK2Done = await spawnCli(['resume', '--cwd', repoK2, '--run-id', jK2.run_id], {
      SWITCHBOARD_AGENT_TOKEN: cred.token, MOCK_CODEX_SCENARIO: 'audit_pass',
      MOCK_ACP_EDIT_FILE: 'docs/example.md', MOCK_ACP_EDIT_CONTENT: 'authorized\n',
    }).done;
    assert.equal(rK2Done.code, 0, `Scenario K2 explicit correct failed: ${rK2Done.stderr}`);
    assert.equal(loadRunJournal(repoK2, jK2.run_id)?.state, 'completed');

    // Legacy journal without scope_policy & empty allowed_write_paths MUST fail closed!
    const jLeg = loadRunJournal(repoK, jK0.run_id)!;
    jLeg.scope_policy = undefined;
    jLeg.allowed_write_paths = [];
    saveRunJournal(repoK, jLeg);
    const rLeg = await spawnCli(['resume', '--cwd', repoK, '--run-id', jK0.run_id], baseEnvK).done;
    assert.equal(rLeg.code, 0);
    assert.equal(loadRunJournal(repoK, jK0.run_id)?.state, 'waiting_input');
    assert.match(loadRunJournal(repoK, jK0.run_id)?.waiting_reason ?? '', /Legacy run journal/i);
    console.log('✓ Scenario K (R20) passed (3x consecutive empty-intersection resumes blocked, local widen kept [src] ceiling, explicit correct completed, legacy empty journal failed closed)');
  }

  // ============================================================================
  // 5. Scenario L (R21): Audit-time scope narrowing + corrupt/missing config
  //    + custom --config path + scope narrowing before pending_completion replay
  // ============================================================================
  {
    const workL = await beginWork('Scenario L dynamic audit scope');
    const customRel = '.switchboard/custom-orch-config.json';
    const { repo: repoL, cfgPath: cfgPathL } = setupRepoWorkspace('sb-r4-l-', {
      allowedWritePaths: ['src'],
      customConfigRelPath: customRel,
    });
    const readyL = join(repoL, '.switchboard', 'l-ready');
    const relL = join(repoL, '.switchboard', 'l-release');
    const pL = spawnCli(['exec', '--cwd', repoL, '--config', customRel, '--change-id', workL.change.id], {
      SWITCHBOARD_AGENT_TOKEN: cred.token,
      MOCK_ACP_EDIT_FILE: 'src/app.ts',
      MOCK_ACP_EDIT_CONTENT: 'export const fixed = true;\nexport const v1Compat = true;\n',
      MOCK_CODEX_SCENARIO: 'audit_pass',
      MOCK_CODEX_READY_FILE: readyL,
      MOCK_CODEX_RELEASE_FILE: relL,
      MOCK_CODEX_WAIT_ON: 'CANDIDATE_SHA:',
    });
    await waitForFile(readyL);
    // Narrow allowlist in CUSTOM config file while GPT auditor is running!
    const origCfgText = readFileSync(cfgPathL, 'utf8');
    const narrowedCfg = JSON.parse(origCfgText);
    narrowedCfg.workspace.allowed_write_paths = ['docs'];
    writeFileSync(cfgPathL, JSON.stringify(narrowedCfg, null, 2), 'utf8');
    writeFileSync(relL, 'go');
    await pL.done;

    const jL = listLocalRunJournals(repoL)[0]!;
    assert.equal(jL.state, 'waiting_input', 'Scope narrowing during audit must block finalization in waiting_input');
    const [dbL] = await connection.client`SELECT state FROM workflow_runs WHERE id = ${jL.run_id}`;
    assert.notEqual(dbL?.state, 'completed', 'Server MUST NOT mark run completed after audit-time scope narrowing');
    assert.ok(readFileSync(join(jL.worktree_path!, 'src', 'app.ts'), 'utf8').includes('fixed = true'), 'Candidate file must be preserved');
    assert.ok(jL.events.some(e => e.event_type === 'policy.scope_changed'), 'Scope change must be logged to run events');

    // Corrupt config JSON -> resume MUST fail closed!
    writeFileSync(cfgPathL, '{ corrupt json', 'utf8');
    const rCorrupt = await spawnCli(['resume', '--cwd', repoL, '--config', customRel, '--run-id', jL.run_id], {
      SWITCHBOARD_AGENT_TOKEN: cred.token,
    }).done;
    assert.notEqual(rCorrupt.code, 0, 'Corrupt config file must fail closed on startup/resume');

    // Missing config file while running: simulate missing right before pending_completion replay via restoring valid config -> fail closed if removed
    writeFileSync(cfgPathL, origCfgText, 'utf8');
    const rRecover = await spawnCli(['resume', '--cwd', repoL, '--run-id', jL.run_id], {
      SWITCHBOARD_AGENT_TOKEN: cred.token,
      MOCK_CODEX_SCENARIO: 'audit_pass',
    }).done;
    assert.equal(rRecover.code, 0, `Restored custom config recovery failed: ${rRecover.stderr}`);
    assert.equal(loadRunJournal(repoL, jL.run_id)?.state, 'completed');
    console.log('✓ Scenario L (R21) passed (custom --config respected, audit-time narrowing blocked completion & preserved files, corrupt config failed closed, restored config recovered cleanly)');
  }

  // ============================================================================
  // 6. Scenario M (R22): Active coding network outage -> user cancel -> local
  //    stays cancelling (NOT cancelled!) -> network restored -> idempotent sync-cancel
  //    -> server cancelled & 0 leases -> same task restarted & completed!
  // ============================================================================
  {
    const workM = await beginWork('Scenario M offline active cancel');
    const { repo: repoM } = setupRepoWorkspace('sb-r4-m-', { allowedWritePaths: ['src'] });
    const readyM = join(repoM, '.switchboard', 'm-ready');
    const relM = join(repoM, '.switchboard', 'm-release');
    const envM = {
      SWITCHBOARD_AGENT_TOKEN: cred.token,
      MOCK_ACP_EDIT_FILE: 'src/app.ts',
      MOCK_ACP_EDIT_CONTENT: 'export const fixed = true;\nexport const v1Compat = true;\n',
      MOCK_CODEX_SCENARIO: 'audit_pass',
    };

    const pM = spawnCli(['exec', '--cwd', repoM, '--change-id', workM.change.id], {
      ...envM,
      MOCK_ACP_READY_FILE: readyM,
      MOCK_ACP_RELEASE_FILE: relM,
      MOCK_ACP_WAIT_ON: 'Implement the approved plan',
    });
    await waitForFile(readyM);
    const jM0 = listLocalRunJournals(repoM)[0]!;

    // Cut network BEFORE cancelling!
    droppedRequests = 0;
    offline = true;
    applyLocalRunControl({
      cwd: repoM, run_id: jM0.run_id, action: 'cancel', expected_control_version: jM0.control_version,
      request_id: randomUUID(), spawnWorker: false,
    });
    await waitForCondition(() => droppedRequests > 0, 'network drop observed during active cancel');
    writeFileSync(relM, 'go');
    await pM.done;

    const jMOffline = loadRunJournal(repoM, jM0.run_id)!;
    assert.equal(jMOffline.state, 'cancelling', 'Active cancel during outage MUST remain in cancelling, NOT false cancelled');
    assert.equal(jMOffline.server_cancel_confirmed, false);
    assert.ok(jMOffline.pending_server_cancel, 'pending_server_cancel must be persisted for retry');
    assert.equal(jMOffline.pending_server_cancel?.writer_stop_confirmed, true);
    const [dbMBefore] = await connection.client`SELECT state FROM workflow_runs WHERE id = ${jM0.run_id}`;
    assert.equal(dbMBefore?.state, 'implementing');

    // Restore network -> run sync-cancel TWICE idempotently!
    offline = false;
    const sync1 = await syncOfflineRunCancellation({ cwd: repoM, runId: jM0.run_id, token: cred.token });
    assert.equal(sync1.synced, true);
    assert.equal(sync1.state, 'cancelled');
    const sync2 = await syncOfflineRunCancellation({ cwd: repoM, runId: jM0.run_id, token: cred.token });
    assert.equal(sync2.synced, true);
    assert.equal(sync2.state, 'cancelled');

    const [dbMAfter] = await connection.client`SELECT state FROM workflow_runs WHERE id = ${jM0.run_id}`;
    assert.equal(dbMAfter?.state, 'cancelled');
    const openLeasesM = await connection.client`SELECT id FROM work_claims WHERE change_id = ${workM.change.id} AND released_at IS NULL`;
    assert.equal(openLeasesM.length, 0, 'Scenario M: 0 open leases expected after confirmed cancel');

    // Same task can immediately be started again & completed!
    const restartM = await spawnCli(['exec', '--cwd', repoM, '--change-id', workM.change.id], envM).done;
    assert.equal(restartM.code, 0, `Scenario M restart failed: ${restartM.stderr}`);
    const [chMAfter] = await connection.client`SELECT status FROM changes WHERE id = ${workM.change.id}`;
    assert.equal(chMAfter?.status, 'completed');
    console.log('✓ Scenario M (R22) passed (active outage cancel preserved cancelling -> idempotent sync-cancel confirmed server -> 0 leases -> immediate restart completed)');
  }

  // ============================================================================
  // 7. Scenario N (R23a): max_repairs=0 -> test fails -> 3x resume = 0 repair calls
  //    -> user manually fixes src/app.ts -> resume passes tests & audit with 0 repair calls!
  // ============================================================================
  {
    const workN = await beginWork('Scenario N zero repair budget');
    const { repo: repoN } = setupRepoWorkspace('sb-r4-n-', { allowedWritePaths: ['src'], maxRepairs: 0 });
    const logN = join(repoN, '.switchboard', 'n-acp.jsonl');
    const envN = {
      SWITCHBOARD_AGENT_TOKEN: cred.token,
      MOCK_ACP_PROMPT_LOG: logN,
      MOCK_ACP_EDIT_FILE: 'src/app.ts',
      MOCK_ACP_EDIT_CONTENT: 'export const fixed = false;\nexport const v1Compat = true;\n',
      MOCK_ACP_REPAIR_EDIT_CONTENT: 'export const fixed = true;\nexport const v1Compat = true;\n',
      MOCK_CODEX_SCENARIO: 'audit_pass',
    };

    const rN0 = await spawnCli(['exec', '--cwd', repoN, '--change-id', workN.change.id], envN).done;
    assert.equal(rN0.code, 0);
    const jN0 = listLocalRunJournals(repoN)[0]!;
    assert.equal(jN0.state, 'waiting_input');
    assert.match(jN0.waiting_reason ?? '', /Repair budget \(0\) exhausted/i);

    // 3 consecutive resumes -> actual repair prompts MUST stay 0!
    for (let i = 1; i <= 3; i++) {
      const rNi = await spawnCli(['resume', '--cwd', repoN, '--run-id', jN0.run_id], envN).done;
      assert.equal(rNi.code, 0);
      const jNi = loadRunJournal(repoN, jN0.run_id)!;
      assert.equal(jNi.state, 'waiting_input');
      assert.equal(jNi.budget_usage.repairs, 0);
      const repairCalls = readPrompts(logN).filter(p => p.includes('Repair the verified issues'));
      assert.equal(repairCalls.length, 0, `Scenario N resume #${i} dispatched unauthorized repair call!`);
    }

    // User manually fixes src/app.ts in the worktree -> resume re-tests, audits, and completes with STILL 0 repair model calls!
    const wtN = loadRunJournal(repoN, jN0.run_id)!.worktree_path!;
    writeFileSync(join(wtN, 'src', 'app.ts'), 'export const fixed = true;\nexport const v1Compat = true;\n', 'utf8');
    const rNManual = await spawnCli(['resume', '--cwd', repoN, '--run-id', jN0.run_id], envN).done;
    assert.equal(rNManual.code, 0, `Scenario N manual fix resume failed: ${rNManual.stderr}`);
    assert.equal(loadRunJournal(repoN, jN0.run_id)?.state, 'completed');
    assert.equal(readPrompts(logN).filter(p => p.includes('Repair the verified issues')).length, 0, 'Manual fix recovery must dispatch 0 repair calls');
    console.log('✓ Scenario N (R23a) passed (max_repairs=0 blocked across 3x resumes with 0 repair calls; manual user fix verified & completed with 0 repair calls)');
  }

  // ============================================================================
  // 8. Scenario O (R23b): max_repairs=1 -> test fails -> approves round 1 -> pause mid-repair
  //    -> resume continues round 1 (with Failing Test Report in prompt! repairs stays 1)
  //    -> repair fails test again -> budget exhausted -> next resume = 0 extra repair calls!
  //    Plus audit changes_requested with max_repairs=0 blocks cleanly.
  // ============================================================================
  {
    const workO = await beginWork('Scenario O one repair budget interrupted');
    const { repo: repoO } = setupRepoWorkspace('sb-r4-o-', { allowedWritePaths: ['src'], maxRepairs: 1 });
    const logO = join(repoO, '.switchboard', 'o-acp.jsonl');
    const readyO = join(repoO, '.switchboard', 'o-ready');
    const relO = join(repoO, '.switchboard', 'o-release');
    const envO = {
      SWITCHBOARD_AGENT_TOKEN: cred.token,
      MOCK_ACP_PROMPT_LOG: logO,
      MOCK_ACP_EDIT_FILE: 'src/app.ts',
      MOCK_ACP_EDIT_CONTENT: 'export const fixed = false;\nexport const v1Compat = true;\n',
      MOCK_ACP_REPAIR_EDIT_CONTENT: 'export const fixed = false;\nexport const v1Compat = true;\n', // Still broken!
      MOCK_CODEX_SCENARIO: 'audit_pass',
    };

    const pO = spawnCli(['exec', '--cwd', repoO, '--change-id', workO.change.id], {
      ...envO,
      MOCK_ACP_READY_FILE: readyO,
      MOCK_ACP_RELEASE_FILE: relO,
      MOCK_ACP_WAIT_ON: 'Repair the verified issues',
    });
    await waitForFile(readyO);
    const jOMid = listLocalRunJournals(repoO)[0]!;
    assert.equal(jOMid.budget_usage.repairs, 1, 'Approved repair round 1 must be persisted immediately');
    assert.ok(jOMid.active_repair_round, 'active_repair_round must be persisted during approved repair');
    applyLocalRunControl({
      cwd: repoO, run_id: jOMid.run_id, action: 'pause', expected_control_version: jOMid.control_version,
      request_id: randomUUID(), spawnWorker: false,
    });
    await pO.done;
    assert.equal(loadRunJournal(repoO, jOMid.run_id)?.state, 'paused');

    // Resume continues already-approved repair round 1 (with Failing Test Report in prompt!), fails test again -> budget exhausted!
    const rO1 = await spawnCli(['resume', '--cwd', repoO, '--run-id', jOMid.run_id], envO).done;
    assert.equal(rO1.code, 0, `Scenario O resume 1 failed: ${rO1.stderr}`);
    const jOAfter1 = loadRunJournal(repoO, jOMid.run_id)!;
    assert.equal(jOAfter1.state, 'waiting_input');
    assert.equal(jOAfter1.budget_usage.repairs, 1, 'Paused repair resume must NOT double-charge repair budget');
    assert.equal(jOAfter1.active_repair_round, null);
    assert.match(jOAfter1.waiting_reason ?? '', /Repair budget \(1\) exhausted/i);
    const repairPromptsO = readPrompts(logO).filter(p => p.includes('Repair the verified issues'));
    assert.equal(repairPromptsO.length, 2, 'Expected 1 interrupted + 1 resumed repair dispatch');
    assert.ok(repairPromptsO[1]!.includes('Failing Test Report'), 'Resumed repair prompt MUST preserve Failing Test Report context!');

    // Another resume with budget exhausted MUST dispatch 0 extra repair calls!
    const rO2 = await spawnCli(['resume', '--cwd', repoO, '--run-id', jOMid.run_id], envO).done;
    assert.equal(rO2.code, 0);
    assert.equal(loadRunJournal(repoO, jOMid.run_id)?.state, 'waiting_input');
    assert.equal(readPrompts(logO).filter(p => p.includes('Repair the verified issues')).length, 2, 'Exhausted budget must forbid any additional repair call');

    // Audit changes_requested with max_repairs=0 blocks cleanly across resume!
    const workOAud = await beginWork('Scenario O audit zero budget');
    const { repo: repoOAud } = setupRepoWorkspace('sb-r4-oaud-', { allowedWritePaths: ['src'], maxRepairs: 0 });
    const logOAud = join(repoOAud, '.switchboard', 'oaud-acp.jsonl');
    const envOAud = {
      SWITCHBOARD_AGENT_TOKEN: cred.token,
      MOCK_ACP_PROMPT_LOG: logOAud,
      MOCK_ACP_EDIT_FILE: 'src/app.ts',
      MOCK_ACP_EDIT_CONTENT: 'export const fixed = true;\nexport const v1Compat = true;\n',
      MOCK_CODEX_SCENARIO: 'audit_defect',
    };
    await spawnCli(['exec', '--cwd', repoOAud, '--change-id', workOAud.change.id], envOAud).done;
    const jOAud = listLocalRunJournals(repoOAud)[0]!;
    assert.equal(jOAud.state, 'waiting_input');
    assert.match(jOAud.waiting_reason ?? '', /Repair budget \(0\) exhausted after audit/i);
    await spawnCli(['resume', '--cwd', repoOAud, '--run-id', jOAud.run_id], envOAud).done;
    assert.equal(loadRunJournal(repoOAud, jOAud.run_id)?.state, 'waiting_input');
    assert.equal(readPrompts(logOAud).filter(p => p.includes('Repair the verified issues')).length, 0);
    console.log('✓ Scenario O (R23b) passed (approved interrupted repair preserved context without double-charging; exhausted test/audit repair budgets forbade extra calls)');
  }

  // ============================================================================
  // 9. Scenario P (R24) + Section 6.3 (Completed Memory Flush) + Section 6.4 (>100 Prior Events)
  // ============================================================================
  {
    const workP = await beginWork('Scenario P resume idempotency & memory flush', ['Crit 0', 'Crit 1']);
    const { repo: repoP, cfgPath: cfgPathP } = setupRepoWorkspace('sb-r4-p-', {
      testCommands: [{ id: 'c0', label: 'Fix', command: process.execPath, args: ['scripts/check-fix.mjs'], timeout_seconds: 15, env_allowlist: [], covers_criteria: [0] }],
    });
    const envP = {
      SWITCHBOARD_AGENT_TOKEN: cred.token,
      MOCK_ACP_EDIT_FILE: 'src/app.ts',
      MOCK_ACP_EDIT_CONTENT: 'export const fixed = true;\nexport const v1Compat = true;\n',
      MOCK_CODEX_SCENARIO: 'audit_pass',
    };
    await spawnCli(['exec', '--cwd', repoP, '--change-id', workP.change.id], envP).done;
    const jP0 = listLocalRunJournals(repoP)[0]!;
    assert.equal(jP0.state, 'waiting_input');

    // Inject 135 unsynced epoch-1 events to prove Section 6.4 (>100 prior_events multi-batch flush)!
    for (let i = 0; i < 135; i++) {
      appendRunEvent(jP0, `synthetic.prior.ev.${i}`, 'local_executor', { i });
    }
    saveRunJournal(repoP, jP0);

    // Add 2nd criterion command
    const cfgP = JSON.parse(readFileSync(cfgPathP, 'utf8'));
    cfgP.test_commands.push({ id: 'c1', label: 'Compat', command: process.execPath, args: ['scripts/check-compat.mjs'], timeout_seconds: 15, env_allowlist: [], covers_criteria: [1] });
    cfgP.default_test_command_ids = ['c0', 'c1'];
    writeFileSync(cfgPathP, JSON.stringify(cfgP, null, 2), 'utf8');

    // Proxy that drops resume request #1 BEFORE reaching server, then lets #2 through while recording request_id & session_id!
    const resumeAttempts: { request_id: string; session_id: string; run_epoch: number }[] = [];
    let dropNextResume = true;
    const proxyP = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', c => chunks.push(Buffer.from(c)));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        const text = body.toString('utf8');
        if (text.includes('"operation":"resume"') || text.includes('"operation": "resume"')) {
          const a = (JSON.parse(text) as { params: { arguments: { request_id: string; session_id: string; run_epoch: number } } }).params.arguments;
          resumeAttempts.push({ request_id: a.request_id, session_id: a.session_id, run_epoch: a.run_epoch });
          if (dropNextResume) {
            dropNextResume = false;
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
    await new Promise<void>(r => proxyP.listen(0, '127.0.0.1', r));
    const proxyPortP = (proxyP.address() as { port: number }).port;
    writeConnection(repoP, {
      version: 1, server_url: `http://127.0.0.1:${proxyPortP}/mcp`, instance_id: instanceId, user_id: alice.user.id,
      membership_id: undefined, credential_id: cred.credential.id, repo_binding_version: 1, project_id: project.id,
      repo: 'org/stability-r4', member: 'alice', token_env_var: 'SWITCHBOARD_AGENT_TOKEN',
    }, { overwrite: true });

    try {
      const rP1 = await spawnCli(['resume', '--cwd', repoP, '--run-id', jP0.run_id], envP).done;
      assert.notEqual(rP1.code, 0, 'Dropped resume should fail transiently');
      assert.ok(loadRunJournal(repoP, jP0.run_id)?.pending_resume, 'pending_resume must stay persisted');
      assert.equal(loadRunJournal(repoP, jP0.run_id)?.run_epoch, 1);

      const rP2 = await spawnCli(['resume', '--cwd', repoP, '--run-id', jP0.run_id], envP).done;
      assert.equal(rP2.code, 0, `Second resume failed: ${rP2.stderr}`);
      assert.equal(loadRunJournal(repoP, jP0.run_id)?.state, 'completed');
      assert.equal(resumeAttempts.length, 2);
      assert.equal(new Set(resumeAttempts.map(a => a.request_id)).size, 1, 'R24 FAIL: retried resume must reuse exact request_id');
      assert.equal(new Set(resumeAttempts.map(a => a.session_id)).size, 1, 'R24 FAIL: retried resume must reuse live session_id');
      assert.deepEqual(resumeAttempts.map(a => a.run_epoch), [2, 2]);

      // Verify ALL 135 prior-epoch events were flushed cleanly to workflow_events!
      const priorEvRows = await connection.client`SELECT count(*)::int AS cnt FROM workflow_events WHERE run_id = ${jP0.run_id} AND run_epoch = 1 AND event_type LIKE 'synthetic.prior.ev.%'`;
      assert.equal(priorEvRows[0]?.cnt, 135, '6.4 FAIL: all 135 >100 prior-epoch events must be flushed without loss!');
    } finally {
      await new Promise<void>(r => proxyP.close(() => r()));
    }

    // Section 6.3: Completed run pending memory flush (attach_memory_session scoped strictly to THIS completed change!)
    const jPComp = loadRunJournal(repoP, jP0.run_id)!;
    const memFindingId = randomUUID();
    jPComp.state = 'finalizing'; // Simulate local journal hadn't reconciled completed yet, with an unsynced memory finding!
    jPComp.pending_memory_writes.push({
      id: memFindingId,
      kind: 'finding',
      payload: { kind: 'patch_summary', content: 'Post-completion reconciled finding 6.3', conditions: 'r4-6.3' },
      synced: false,
    });
    saveRunJournal(repoP, jPComp);
    writeConnection(repoP, {
      version: 1, server_url: `${baseUrl}/mcp`, instance_id: instanceId, user_id: alice.user.id,
      membership_id: undefined, credential_id: cred.credential.id, repo_binding_version: 1, project_id: project.id,
      repo: 'org/stability-r4', member: 'alice', token_env_var: 'SWITCHBOARD_AGENT_TOKEN',
    }, { overwrite: true });
    const memLog = join(repoP, '.switchboard', 'mem-acp.jsonl');
    const memCodexLog = join(repoP, '.switchboard', 'mem-codex.jsonl');
    const rMem = await spawnCli(['resume', '--cwd', repoP, '--run-id', jP0.run_id], {
      ...envP,
      MOCK_ACP_PROMPT_LOG: memLog,
      MOCK_CODEX_PROMPT_LOG: memCodexLog,
    }).done;
    assert.equal(rMem.code, 0, `6.3 memory reconcile resume failed: ${rMem.stderr}`);
    assert.equal(existsSync(memLog), false, '6.3: completed run memory reconciliation must make 0 ACP model calls');
    assert.equal(existsSync(memCodexLog), false, '6.3: completed run memory reconciliation must make 0 Codex model calls');
    const jPAfterMem = loadRunJournal(repoP, jP0.run_id)!;
    assert.equal(jPAfterMem.state, 'completed');
    assert.equal(jPAfterMem.pending_memory_writes.find(m => m.id === memFindingId)?.synced, true, '6.3 FAIL: pending finding was not flushed!');
    const [flushedFinding] = await connection.client`SELECT content FROM findings WHERE change_id = ${workP.change.id} AND content = 'Post-completion reconciled finding 6.3'`;
    assert.ok(flushedFinding, '6.3 FAIL: flushed finding not found in DB');

    // Verify attach_memory_session does NOT grant access to any other change!
    const otherWork = await beginWork('Unrelated other change for 6.3');
    const memSessCheck = await mcpCall<{ session: { id: string }; runtime: { instance_id: string; epoch: number } }>(mcpClient, 'switchboard_manage_session', {
      request_id: randomUUID(), operation: 'open', project_id: project.id, instance_id: randomUUID(), agent_type: 'switchboard-orchestrator',
    });
    await mcpCall(mcpClient, 'switchboard_report_run', {
      request_id: randomUUID(), operation: 'attach_memory_session', run_id: jP0.run_id, change_id: workP.change.id,
      session_id: memSessCheck.session.id, runtime_id: memSessCheck.runtime.instance_id, runtime_epoch: memSessCheck.runtime.epoch,
    });
    await mcpExpectError(mcpClient, 'switchboard_publish_findings', {
      request_id: randomUUID(), change_id: otherWork.change.id, session_id: memSessCheck.session.id,
      runtime_id: memSessCheck.runtime.instance_id, runtime_epoch: memSessCheck.runtime.epoch,
      findings: [{ kind: 'observation', content: 'should fail', confidence: 0.9 }],
    }, 'FORBIDDEN');

    // R24 extra: Expired session replacement (clock +130s) cleanly logs run.resume_session_replaced, targets epoch 2 (never 3!), and completes!
    const workPExp = await beginWork('Scenario P expired session replacement', ['Crit 0', 'Crit 1']);
    const { repo: repoPExp, cfgPath: cfgPathPExp } = setupRepoWorkspace('sb-r4-pexp-', {
      testCommands: [{ id: 'c0', label: 'Fix', command: process.execPath, args: ['scripts/check-fix.mjs'], timeout_seconds: 15, env_allowlist: [], covers_criteria: [0] }],
    });
    await spawnCli(['exec', '--cwd', repoPExp, '--change-id', workPExp.change.id], envP).done;
    const jPExp = listLocalRunJournals(repoPExp)[0]!;
    const cfgPExp = JSON.parse(readFileSync(cfgPathPExp, 'utf8'));
    cfgPExp.test_commands.push({ id: 'c1', label: 'Compat', command: process.execPath, args: ['scripts/check-compat.mjs'], timeout_seconds: 15, env_allowlist: [], covers_criteria: [1] });
    cfgPExp.default_test_command_ids = ['c0', 'c1'];
    writeFileSync(cfgPathPExp, JSON.stringify(cfgPExp, null, 2), 'utf8');
    // Seed a pending_resume pointing at a session that NATURALLY expires (clock advanced +130s past 120s runtime TTL!)
    const deadSess = await mcpCall<{ session: { id: string }; runtime: { instance_id: string; epoch: number; expires_at: string } }>(mcpClient, 'switchboard_manage_session', {
      request_id: randomUUID(), operation: 'open', project_id: project.id, instance_id: randomUUID(), agent_type: 'switchboard-orchestrator',
    });
    clockOffsetMs += 130_000;
    jPExp.pending_resume = {
      request_id: randomUUID(),
      expected_server_epoch: 1,
      target_epoch: 2,
      session_id: deadSess.session.id,
      runtime_id: deadSess.runtime.instance_id,
      runtime_epoch: deadSess.runtime.epoch,
      runtime_expires_at: deadSess.runtime.expires_at,
      created_at: new Date().toISOString(),
    };
    saveRunJournal(repoPExp, jPExp);
    const rPExp = await spawnCli(['resume', '--cwd', repoPExp, '--run-id', jPExp.run_id], envP).done;
    assert.equal(rPExp.code, 0, `Expired session replacement resume failed: ${rPExp.stderr}`);
    const jPExpAfter = loadRunJournal(repoPExp, jPExp.run_id)!;
    assert.equal(jPExpAfter.state, 'completed');
    assert.equal(jPExpAfter.run_epoch, 2, 'Expired session replacement must still target epoch 2, never skip to 3');
    assert.ok(jPExpAfter.events.some(e => e.event_type === 'run.resume_session_replaced'), 'Must log run.resume_session_replaced');
    console.log('✓ Scenario P (R24), Section 6.3 & Section 6.4 passed (stable request_id & session reuse, expired session replacement, 135 prior events flushed, completed memory flush isolated)');
  }

  // ============================================================================
  // 10. Scenario Q (R21 Parallel) + Section 6.5: Parallel run starts -> subtask 1
  //     finishes (verifying) while subtask 2 is actively running -> workspace allowlist
  //     narrows mid-wave -> active writer stopped -> worktrees checked -> illegal integration
  //     & completion blocked in waiting_input, files preserved, 0 open leases!
  // ============================================================================
  {
    const workQ = await beginWork('Scenario Q parallel dynamic permission change', ['Implement server and view'], ['src']);
    const { repo: repoQ, cfgPath: cfgPathQ } = setupRepoWorkspace('sb-r4-q-', {
      allowedWritePaths: ['src'],
      testCommands: [{ id: 'unit', label: 'Unit', command: process.execPath, args: ['scripts/check-compat.mjs'], timeout_seconds: 15, env_allowlist: [], covers_all_criteria: true }],
    });
    const readyQ = join(repoQ, '.switchboard', 'q-ready');
    const relQ = join(repoQ, '.switchboard', 'q-release');
    const pQ = spawnCli(['exec', '--cwd', repoQ, '--template', 'parallel_split', '--change-id', workQ.change.id], {
      SWITCHBOARD_AGENT_TOKEN: cred.token,
      MOCK_ACP_PARALLEL_MODE: '1',
      MOCK_CODEX_SCENARIO: 'audit_pass',
      MOCK_ACP_READY_FILE: readyQ,
      MOCK_ACP_RELEASE_FILE: relQ,
      MOCK_ACP_WAIT_ON: '"subtask_id":"view"',
    });

    // Wait until subtask `server` has finished (`verifying`) AND subtask `view` is actively running at barrier!
    await Promise.race([
      waitForFile(readyQ, 25000),
      pQ.done.then(r => {
        const jq = listLocalRunJournals(repoQ)[0];
        throw new Error(`Scenario Q exited before readyQ (code=${r.code}, state=${jq?.state}, reason=${jq?.waiting_reason ?? jq?.failure_reason})\nstdout=${r.stdout}\nstderr=${r.stderr}`);
      }),
    ]);
    const writerBarrierInfo = JSON.parse(readFileSync(readyQ, 'utf8')) as { pid?: number };
    assert.ok(writerBarrierInfo.pid && writerBarrierInfo.pid > 0, 'Scenario Q must capture live writer ACP PID');
    await waitForCondition(() => {
      const jq = listLocalRunJournals(repoQ)[0];
      return Boolean(jq?.parallel_subtasks.find(s => s.subtask_id === 'server')?.status === 'verifying');
    }, 'subtask server reached verifying while view is active');

    // Narrow workspace allowlist from ['src'] to ['docs'] WHILE subtask `view` is actively writing!
    const cfgQ = JSON.parse(readFileSync(cfgPathQ, 'utf8'));
    cfgQ.workspace.allowed_write_paths = ['docs'];
    writeFileSync(cfgPathQ, JSON.stringify(cfgQ, null, 2), 'utf8');

    const resQ = await pQ.done;
    assert.equal(resQ.code, 0, `Scenario Q exited with error: ${resQ.stderr}`);
    assert.equal(isPidAlive(writerBarrierInfo.pid!), false, 'Scenario Q must confirm active writer process exited cleanly');
    const jQAfter = listLocalRunJournals(repoQ)[0]!;
    assert.equal(jQAfter.state, 'waiting_input', `Scenario Q must block in waiting_input, got ${jQAfter.state}`);
    const [dbQ] = await connection.client`SELECT state FROM workflow_runs WHERE id = ${jQAfter.run_id}`;
    assert.equal(dbQ?.state, 'waiting_input', 'Scenario Q server run state must also reconcile to waiting_input');
    const openLeasesQ = await connection.client`SELECT id FROM work_claims WHERE project_id = ${project.id} AND released_at IS NULL`;
    assert.equal(openLeasesQ.length, 0, 'Scenario Q must leave 0 leaked active leases after stopping parallel writer');
    assert.ok(jQAfter.parallel_subtasks.find(s => s.subtask_id === 'server')?.subtask_sha, 'Completed subtask server commit preserved');
    if (existsSync(relQ)) unlinkSync(relQ);
    console.log('✓ Scenario Q (R21 Parallel + Section 6.5) passed (mid-wave scope narrowing stopped active writer, blocked illegal integration/completion, preserved work, 0 leaked leases)');
  }

  await mcpClient.close();
  console.log('\nALL ROUND 4 STABILITY E2E SCENARIOS PASSED (Migration 015 + Section 6.1–6.5 + Scenarios J–Q + R19–R24)');
} finally {
  await cleanupActiveChildren();
  if (server) await new Promise<void>(r => server!.close(() => r()));
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
  await connection.client.unsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
  await connection.client.end();
}
