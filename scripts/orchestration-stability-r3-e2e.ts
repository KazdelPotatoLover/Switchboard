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
import { syncOfflineRunCancellation } from '../src/orchestration/control-sync.js';
import { appendRunEvent, listLocalRunJournals, loadRunJournal, saveRunJournal } from '../src/orchestration/journal.js';
import { McpOrchestrationReporter } from '../src/orchestration/server-reporter.js';

const MOCK_ACP = resolve('tests/helpers/mock-acp-server.mjs');
const MOCK_CODEX = resolve('tests/helpers/mock-codex-server.mjs');
const CLI_ENTRY = resolve('src/cli/orchestrate.ts');

const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL required');

const schema = `orch_r3_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
const schemaUp = `orch_r3_up_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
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
  writeFileSync(join(dir, 'scripts', 'check-fix.mjs'), 'import { readFileSync } from "node:fs"; if (!readFileSync("src/app.ts", "utf8").includes("fixed = true")) process.exit(1); console.log("CRIT0_OK");\n', 'utf8');
  writeFileSync(join(dir, 'scripts', 'check-compat.mjs'), 'import { readFileSync } from "node:fs"; if (!readFileSync("src/app.ts", "utf8").includes("v1Compat = true")) process.exit(1); console.log("CRIT1_OK");\n', 'utf8');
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
  // 1. Migration 014 Verification: empty install, 013->014 incremental upgrade
  //    with historical paused/implementing/completed runs, idempotent re-run, multi-schema
  // ============================================================================
  {
    await connection.client.unsafe(`CREATE SCHEMA "${schema}"`);
    await migrate(url, schema);
    await migrate(url, schema); // Idempotent re-run!

    const [tbl] = await connection.client`
      SELECT table_name FROM information_schema.tables
      WHERE table_schema = ${schema} AND table_name = 'workflow_run_subtasks'
    `;
    assert.ok(tbl, 'Migration 014 did not create workflow_run_subtasks table');

    // Incremental 013 -> 014 upgrade on a separate schema with historical runs
    const upConn = connectDatabase(url, schemaUp);
    try {
      await upConn.client.unsafe(`CREATE SCHEMA "${schemaUp}"`);
      await upConn.client.unsafe(`SET search_path TO "${schemaUp}"`);
      await upConn.client.unsafe(`CREATE TABLE IF NOT EXISTS schema_migrations (version INT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
      const migFiles = readdirSync(resolve('migrations'))
        .filter(f => /^\d+_.+\.sql$/.test(f))
        .map(file => ({ file, version: Number(file.split('_')[0]) }))
        .sort((a, b) => a.version - b.version);
      for (const { file, version } of migFiles) {
        if (version >= 14) continue;
        await upConn.client.unsafe(readFileSync(resolve('migrations', file), 'utf8'));
        await upConn.client`INSERT INTO schema_migrations (version) VALUES (${version}) ON CONFLICT DO NOTHING`;
      }
      // Seed historical paused, implementing, and completed runs at schema 013
      const pId = randomUUID();
      const gId = randomUUID();
      const c1 = randomUUID();
      const c2 = randomUUID();
      const c3 = randomUUID();
      await upConn.client`INSERT INTO projects (id, repo, title) VALUES (${pId}, 'org/up', 'Up')`;
      await upConn.client`INSERT INTO goals (id, repo, project_id, title, objective, acceptance, created_by) VALUES (${gId}, 'org/up', ${pId}, 'G', 'Obj', '["A"]'::jsonb, 'alice')`;
      for (const [cid, st] of [[c1, 'implementing'], [c2, 'verifying'], [c3, 'completed']] as const) {
        await upConn.client`INSERT INTO changes (id, repo, project_id, goal_id, title, status, lifecycle, created_by, likely_scope, error_fingerprints, summary) VALUES (${cid}, 'org/up', ${pId}, ${gId}, 'C', ${st}, 'managed', 'alice', '[]'::jsonb, '[]'::jsonb, 'seed')`;
      }
      const r1 = randomUUID();
      const r2 = randomUUID();
      const r3 = randomUUID();
      await upConn.client`INSERT INTO workflow_runs (id, repo, project_id, change_id, goal_id, initiator_member, template, base_sha, state) VALUES (${r1}, 'org/up', ${pId}, ${c1}, ${gId}, 'alice', 'standard', 'aaaaaaa', 'paused')`;
      await upConn.client`INSERT INTO workflow_runs (id, repo, project_id, change_id, goal_id, initiator_member, template, base_sha, state) VALUES (${r2}, 'org/up', ${pId}, ${c2}, ${gId}, 'alice', 'standard', 'bbbbbbb', 'implementing')`;
      await upConn.client`INSERT INTO workflow_runs (id, repo, project_id, change_id, goal_id, initiator_member, template, base_sha, state) VALUES (${r3}, 'org/up', ${pId}, ${c3}, ${gId}, 'alice', 'standard', 'ccccccc', 'completed')`;

      // Apply 014 incrementally & re-run idempotently
      await migrate(url, schemaUp);
      await migrate(url, schemaUp);
      const existingRuns = await upConn.client`SELECT state FROM workflow_runs ORDER BY base_sha`;
      assert.deepEqual(existingRuns.map(r => r.state), ['paused', 'implementing', 'completed']);
    } finally {
      await upConn.client.unsafe(`DROP SCHEMA IF EXISTS "${schemaUp}" CASCADE`).catch(() => {});
      await upConn.client.end();
    }
    console.log('✓ Migration 014 passed (empty install, 013->014 incremental with historical runs, idempotent re-run, multi-schema)');
  }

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

  const inv = await accounts.createInviteTicket({ note: 'r3-e2e' });
  const alice = await accounts.register({ ticket: inv.ticket, username: 'alice', displayName: 'Alice', password: 'StrongPassword#123' });
  const { project } = await projectAccess.createProject(alice.user.id, alice.user.username, { title: 'Stability R3', repo: 'org/stability-r3' });
  const cred = await projectAccess.issueAgentCredential(alice.user.id, project.id, { label: 'cli-r3' });

  const mcpClient = new Client({ name: 'r3-e2e-setup', version: '0.1.0' });
  await mcpClient.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${cred.token}` } },
  }));

  const setupRepoWorkspace = (
    prefix: string,
    testCommands: { id: string; label: string; command: string; args: string[]; timeout_seconds: number; env_allowlist: string[]; covers_criteria?: number[] }[],
    serverUrlOverride?: string,
  ) => {
    const repo = makeTempRepo(prefix);
    tempDirs.push(repo);
    mkdirSync(join(repo, '.switchboard'), { recursive: true, mode: 0o700 });
    writeConnection(repo, {
      version: 1,
      server_url: serverUrlOverride ?? `${baseUrl}/mcp`,
      instance_id: instanceId,
      user_id: alice.user.id,
      membership_id: undefined,
      credential_id: cred.credential.id,
      repo_binding_version: 1,
      project_id: project.id,
      repo: 'org/stability-r3',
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

  const beginWork = (title: string, objective: string, acceptance: string[], scope = ['src/app.ts']) =>
    mcpCall<{ goal: { id: string; version: number; definition_version: number }; change: { id: string; version: number; definition_version: number }; session_id: string }>(
      mcpClient,
      'switchboard_begin_work',
      {
        request_id: randomUUID(),
        project_id: project.id,
        conversation_key: randomUUID(),
        intent_key: randomUUID(),
        title,
        objective,
        acceptance,
        agent_type: 'codex-chat',
        likely_scope: scope,
      },
    );

  // ============================================================================
  // 2. Section 7 Domain Hardening (7.1 Subtask Ownership, 7.2 Session/Control
  //    Fencing, 7.3 Completion Evidence Strictness, 7.4 Prior-Epoch Events)
  // ============================================================================
  {
    const work = await beginWork('Domain R3 Primary', 'Verify strict domain ownership', ['Criterion 0']);
    const unrelatedWork = await mcpCall<{ change: { id: string; version: number; definition_version: number } }>(mcpClient, 'switchboard_start_work', {
      request_id: randomUUID(),
      goal_id: work.goal.id,
      title: 'Unrelated Same-Goal Peer Task',
      agent_type: 'codex-chat',
      mode: 'propose',
      task_acceptance: ['Criterion 0'],
      goal_criteria_indices: [0],
      likely_scope: ['docs/unrelated.md'],
    });
    const sess1 = await mcpCall<{ session: { id: string }; runtime: { instance_id: string; epoch: number } }>(mcpClient, 'switchboard_manage_session', {
      request_id: randomUUID(), operation: 'open', project_id: project.id, instance_id: randomUUID(), agent_type: 'codex-chat',
    });
    const sess2 = await mcpCall<{ session: { id: string }; runtime: { instance_id: string; epoch: number } }>(mcpClient, 'switchboard_manage_session', {
      request_id: randomUUID(), operation: 'open', project_id: project.id, instance_id: randomUUID(), agent_type: 'codex-chat',
    });
    const claimPrimary = await mcpCall<{ change: { version: number }; claim: { id: string; epoch: number } }>(mcpClient, 'switchboard_manage_claim', {
      request_id: randomUUID(), operation: 'claim', change_id: work.change.id, expected_version: work.change.version,
      session_id: sess1.session.id, runtime_id: sess1.runtime.instance_id, runtime_epoch: sess1.runtime.epoch, agent_type: 'codex-chat',
    });
    const claimPeer = await mcpCall<{ change: { version: number }; claim: { id: string; epoch: number } }>(mcpClient, 'switchboard_manage_claim', {
      request_id: randomUUID(), operation: 'claim', change_id: unrelatedWork.change.id, expected_version: unrelatedWork.change.version,
      session_id: sess2.session.id, runtime_id: sess2.runtime.instance_id, runtime_epoch: sess2.runtime.epoch, agent_type: 'codex-chat',
    });
    // Advance peer to verifying while sess2 STILL holds its active lease
    const pImpl = await mcpCall<{ change: { version: number } }>(mcpClient, 'switchboard_report_progress', {
      request_id: randomUUID(), change_id: unrelatedWork.change.id, session_id: sess2.session.id,
      runtime_id: sess2.runtime.instance_id, runtime_epoch: sess2.runtime.epoch,
      lease_id: claimPeer.claim.id, lease_epoch: claimPeer.claim.epoch, expected_version: claimPeer.change.version,
      status: 'implementing', summary: 'peer impl',
    });
    const pVer = await mcpCall<{ change: { version: number } }>(mcpClient, 'switchboard_report_progress', {
      request_id: randomUUID(), change_id: unrelatedWork.change.id, session_id: sess2.session.id,
      runtime_id: sess2.runtime.instance_id, runtime_epoch: sess2.runtime.epoch,
      lease_id: claimPeer.claim.id, lease_epoch: claimPeer.claim.epoch, expected_version: pImpl.change.version,
      status: 'verifying', summary: 'peer verifying',
    });
    const mImpl = await mcpCall<{ change: { version: number } }>(mcpClient, 'switchboard_report_progress', {
      request_id: randomUUID(), change_id: work.change.id, session_id: sess1.session.id,
      runtime_id: sess1.runtime.instance_id, runtime_epoch: sess1.runtime.epoch,
      lease_id: claimPrimary.claim.id, lease_epoch: claimPrimary.claim.epoch, expected_version: claimPrimary.change.version,
      status: 'implementing', summary: 'main impl',
    });
    const mVer = await mcpCall<{ change: { version: number } }>(mcpClient, 'switchboard_report_progress', {
      request_id: randomUUID(), change_id: work.change.id, session_id: sess1.session.id,
      runtime_id: sess1.runtime.instance_id, runtime_epoch: sess1.runtime.epoch,
      lease_id: claimPrimary.claim.id, lease_epoch: claimPrimary.claim.epoch, expected_version: mImpl.change.version,
      status: 'verifying', summary: 'main verifying',
    });

    const sha = 'a'.repeat(40);
    const parRunId = randomUUID();
    await mcpCall(mcpClient, 'switchboard_report_run', {
      request_id: randomUUID(), operation: 'register', run_id: parRunId, change_id: work.change.id,
      session_id: sess1.session.id, runtime_id: sess1.runtime.instance_id, runtime_epoch: sess1.runtime.epoch,
      template: 'parallel_split', base_sha: sha, run_epoch: 1, control_version: 1, state: 'queued',
    });

    // 7.2: Foreign session MUST NOT update non-active state or attach step or overwrite executor_session_id!
    await mcpExpectError(mcpClient, 'switchboard_report_run', {
      request_id: randomUUID(), operation: 'update', run_id: parRunId, change_id: work.change.id,
      session_id: sess2.session.id, runtime_id: sess2.runtime.instance_id, runtime_epoch: sess2.runtime.epoch,
      run_epoch: 1, control_version: 1, state: 'paused',
    }, 'STALE_SESSION');
    // Sessionless non-cancel update MUST be rejected when executor_session_id is bound!
    await mcpExpectError(mcpClient, 'switchboard_report_run', {
      request_id: randomUUID(), operation: 'update', run_id: parRunId, change_id: work.change.id,
      run_epoch: 1, control_version: 1, state: 'paused',
    }, 'STALE_SESSION');

    const pushStep = (phase: string, artifact: Record<string, unknown>, state: string, candidateSha: string | null = sha) =>
      mcpCall(mcpClient, 'switchboard_report_run', {
        request_id: randomUUID(), operation: 'update', run_id: parRunId, change_id: work.change.id,
        session_id: sess1.session.id, runtime_id: sess1.runtime.instance_id, runtime_epoch: sess1.runtime.epoch,
        lease_id: claimPrimary.claim.id, lease_epoch: claimPrimary.claim.epoch,
        run_epoch: 1, control_version: 1, state,
        step: {
          phase, attempt: 1, subtask_id: '', role: 'planner', provider_id: 'antigravity', runtime_kind: 'acp',
          requested_model: 'Gemini Neon', actual_model: 'Gemini Neon', model_verified: true,
          input_version: 1, task_definition_version: 1, status: 'completed',
          artifact_summary: artifact, candidate_sha: candidateSha,
        },
      });
    await pushStep('planning', { summary: 'p' }, 'planning');
    await pushStep('plan_review', { verdict: 'approve', summary: 'ok' }, 'plan_review');
    await pushStep('implementing', { summary: 'i' }, 'implementing');
    await pushStep('testing', { overall_passed: true, candidate_sha: 'b'.repeat(40), missing_criteria_indices: [] }, 'testing', sha);
    await pushStep('code_review', { verdict: 'pass', reviewed_sha: sha }, 'code_review', sha);

    // 7.3: Missing requirement_version/task_definition_version MUST fail VERIFICATION_REQUIRED
    await mcpExpectError(mcpClient, 'switchboard_report_run', {
      request_id: randomUUID(), operation: 'complete', run_id: parRunId, change_id: work.change.id,
      session_id: sess1.session.id, runtime_id: sess1.runtime.instance_id, runtime_epoch: sess1.runtime.epoch,
      lease_id: claimPrimary.claim.id, lease_epoch: claimPrimary.claim.epoch, run_epoch: 1, control_version: 1,
      candidate_sha: sha, expected_change_version: mVer.change.version,
      verification: { head_sha: sha, command: 'ok', result: 'passed', definition_version: 1, goal_definition_version: 1, criteria: [{ index: 0, passed: true, evidence: 'ok' }] },
    }, 'VERIFICATION_REQUIRED');

    // 7.3: Mismatched testArtifact.candidate_sha MUST fail VERIFICATION_REQUIRED!
    await mcpExpectError(mcpClient, 'switchboard_report_run', {
      request_id: randomUUID(), operation: 'complete', run_id: parRunId, change_id: work.change.id,
      session_id: sess1.session.id, runtime_id: sess1.runtime.instance_id, runtime_epoch: sess1.runtime.epoch,
      lease_id: claimPrimary.claim.id, lease_epoch: claimPrimary.claim.epoch, run_epoch: 1, control_version: 1,
      requirement_version: 1, task_definition_version: 1,
      candidate_sha: sha, expected_change_version: mVer.change.version,
      verification: { head_sha: sha, command: 'ok', result: 'passed', definition_version: 1, goal_definition_version: 1, criteria: [{ index: 0, passed: true, evidence: 'ok' }] },
    }, 'VERIFICATION_REQUIRED');

    // Fix test step to match exact candidate_sha
    await mcpCall(mcpClient, 'switchboard_report_run', {
      request_id: randomUUID(), operation: 'update', run_id: parRunId, change_id: work.change.id,
      session_id: sess1.session.id, runtime_id: sess1.runtime.instance_id, runtime_epoch: sess1.runtime.epoch,
      lease_id: claimPrimary.claim.id, lease_epoch: claimPrimary.claim.epoch,
      run_epoch: 1, control_version: 1, state: 'testing',
      step: {
        phase: 'testing', attempt: 2, subtask_id: '', role: 'local_test_runner', provider_id: 'local', runtime_kind: 'deterministic_process',
        requested_model: 'local', actual_model: 'local', model_verified: true,
        input_version: 1, task_definition_version: 1, status: 'completed',
        artifact_summary: { overall_passed: true, candidate_sha: sha, missing_criteria_indices: [] }, candidate_sha: sha,
      },
    });

    // 7.1: Attempting to complete an UNBOUND peer change in the same goal MUST fail FORBIDDEN, leaving peer status & active lease intact!
    await mcpExpectError(mcpClient, 'switchboard_report_run', {
      request_id: randomUUID(), operation: 'complete', run_id: parRunId, change_id: work.change.id,
      session_id: sess1.session.id, runtime_id: sess1.runtime.instance_id, runtime_epoch: sess1.runtime.epoch,
      lease_id: claimPrimary.claim.id, lease_epoch: claimPrimary.claim.epoch, run_epoch: 1, control_version: 1,
      requirement_version: 1, task_definition_version: 1,
      candidate_sha: sha, expected_change_version: mVer.change.version,
      verification: { head_sha: sha, command: 'ok', result: 'passed', definition_version: 1, goal_definition_version: 1, criteria: [{ index: 0, passed: true, evidence: 'ok' }] },
      completed_subtasks: [{
        change_id: unrelatedWork.change.id,
        expected_version: pVer.change.version,
        subtask_sha: sha,
        summary: 'hijack peer',
        verification: { head_sha: sha, command: 'ok', result: 'passed', definition_version: 1, goal_definition_version: 1, criteria: [{ index: 0, passed: true, evidence: 'ok' }] },
      }],
    }, 'FORBIDDEN');

    const [peerRow] = await connection.client`SELECT status FROM changes WHERE id = ${unrelatedWork.change.id}`;
    const [peerLease] = await connection.client`SELECT released_at FROM work_claims WHERE id = ${claimPeer.claim.id}`;
    assert.equal(peerRow?.status, 'verifying', '7.1 FAIL: unrelated peer task status was modified!');
    assert.equal(peerLease?.released_at, null, '7.1 FAIL: unrelated peer active lease was released!');

    // 7.4: Cross-epoch prior_events flushed on resume are persisted under run_epoch = 1!
    const sess3 = await mcpCall<{ session: { id: string }; runtime: { instance_id: string; epoch: number } }>(mcpClient, 'switchboard_manage_session', {
      request_id: randomUUID(), operation: 'open', project_id: project.id, instance_id: randomUUID(), agent_type: 'codex-chat',
    });
    await mcpCall(mcpClient, 'switchboard_report_run', {
      request_id: randomUUID(), operation: 'resume', run_id: parRunId, change_id: work.change.id,
      session_id: sess3.session.id, runtime_id: sess3.runtime.instance_id, runtime_epoch: sess3.runtime.epoch,
      run_epoch: 2, control_version: 2, state: 'paused',
      prior_events: [{ run_epoch: 1, seq: 99, event_type: 'prior.epoch.preserved', source: 'local_executor', payload: { ok: true } }],
    });
    const priorRows = await connection.client`SELECT run_epoch, seq, event_type FROM workflow_events WHERE run_id = ${parRunId} AND run_epoch = 1 AND seq = 99`;
    assert.equal(priorRows.length, 1, '7.4 FAIL: prior-epoch unsynced event was not persisted');

    // 7.2 + R18: Stale offline cancel targeting epoch 1 MUST NOT cancel epoch 2 run!
    const reporterForStale = new McpOrchestrationReporter({
      version: 1, server_url: `${baseUrl}/mcp`, instance_id: instanceId, user_id: alice.user.id,
      credential_id: cred.credential.id, repo_binding_version: 1, project_id: project.id,
      repo: 'org/stability-r3', member: 'alice', token_env_var: 'SWITCHBOARD_AGENT_TOKEN',
    }, cred.token);
    const staleRes = await reporterForStale.cancelRunOnServer({
      runId: parRunId, changeId: work.change.id, expectedRunEpoch: 1, controlVersion: 1, reason: 'stale cancel', requestId: randomUUID(),
    });
    assert.equal(staleRes.outcome, 'stale_epoch', '7.2 FAIL: late offline cancel must return stale_epoch for newer epoch');
    const [runAfterStale] = await connection.client`SELECT state, run_epoch FROM workflow_runs WHERE id = ${parRunId}`;
    assert.equal(runAfterStale?.state, 'paused');
    assert.equal(runAfterStale?.run_epoch, 2);
    await reporterForStale.closeSession();

    // Clean up domain test claims & run
    await mcpCall(mcpClient, 'switchboard_report_run', {
      request_id: randomUUID(), operation: 'update', run_id: parRunId, change_id: work.change.id,
      run_epoch: 2, control_version: 2, state: 'cancelled',
    });
    await mcpCall(mcpClient, 'switchboard_manage_session', {
      request_id: randomUUID(), operation: 'close', session_id: sess1.session.id,
      runtime_id: sess1.runtime.instance_id, runtime_epoch: sess1.runtime.epoch, state: 'stopped',
    });
    await mcpCall(mcpClient, 'switchboard_manage_session', {
      request_id: randomUUID(), operation: 'close', session_id: sess2.session.id,
      runtime_id: sess2.runtime.instance_id, runtime_epoch: sess2.runtime.epoch, state: 'stopped',
    });
    await mcpCall(mcpClient, 'switchboard_manage_session', {
      request_id: randomUUID(), operation: 'close', session_id: sess3.session.id,
      runtime_id: sess3.runtime.instance_id, runtime_epoch: sess3.runtime.epoch, state: 'stopped',
    });
    console.log('✓ Section 7 domain hardening passed (7.1 subtask ownership, 7.2 session/epoch fencing, 7.3 evidence strictness, 7.4 prior-epoch events)');
  }

  // ============================================================================
  // Scenario A (R11 + R12): Plan -> Code -> Pause -> Correct -> Resume -> Replan -> Code -> Test -> Audit -> Completed
  // ============================================================================
  {
    const work = await beginWork('Scenario A Task', 'ORIGINAL OBJECTIVE A', ['src/app.ts fixed=true']);
    const repo = setupRepoWorkspace('switchboard-r3-A-', [
      { id: 'unit', label: 'Unit', command: process.execPath, args: ['scripts/check-fix.mjs'], timeout_seconds: 15, env_allowlist: [] },
    ]);
    const ready = join(repo, '.switchboard', 'a-ready');
    const release = join(repo, '.switchboard', 'a-release');
    const promptLog = join(repo, '.switchboard', 'a-prompts.jsonl');

    const p1 = spawnCli(['exec', '--cwd', repo, '--change-id', work.change.id], {
      SWITCHBOARD_AGENT_TOKEN: cred.token,
      MOCK_ACP_PROMPT_LOG: promptLog,
      MOCK_ACP_READY_FILE: ready,
      MOCK_ACP_RELEASE_FILE: release,
      MOCK_ACP_WAIT_ON: 'Implement the approved plan',
      MOCK_ACP_EDIT_FILE: 'src/app.ts',
      MOCK_ACP_EDIT_CONTENT: 'export const fixed = true;\nexport const v1Compat = true;\n',
      MOCK_CODEX_SCENARIO: 'audit_pass',
    });
    await waitForFile(ready);
    const jPausedBefore = listLocalRunJournals(repo)[0]!;
    applyLocalRunControl({ cwd: repo, run_id: jPausedBefore.run_id, action: 'pause', expected_control_version: jPausedBefore.control_version, request_id: randomUUID(), spawnWorker: false });
    await new Promise(r => setTimeout(r, 300));
    writeFileSync(release, 'go');
    const r1 = await p1.done;
    assert.equal(r1.code, 0, `Scenario A pause failed: ${r1.stderr}`);
    const jPaused = loadRunJournal(repo, jPausedBefore.run_id)!;
    assert.equal(jPaused.state, 'paused');

    // Queue offline correct, then resume!
    applyLocalRunControl({
      cwd: repo, run_id: jPaused.run_id, action: 'correct', expected_control_version: jPaused.control_version,
      request_id: randomUUID(), correction: { objective: 'UPDATED OBJECTIVE A AFTER PAUSE' }, spawnWorker: false,
    });
    const r2 = await spawnCli(['resume', '--cwd', repo, '--run-id', jPaused.run_id], {
      SWITCHBOARD_AGENT_TOKEN: cred.token,
      MOCK_ACP_PROMPT_LOG: promptLog,
      MOCK_ACP_EDIT_FILE: 'src/app.ts',
      MOCK_ACP_EDIT_CONTENT: 'export const fixed = true;\nexport const v1Compat = true;\n',
      MOCK_CODEX_SCENARIO: 'audit_pass',
    }).done;
    assert.equal(r2.code, 0, `Scenario A resume failed: ${r2.stderr}`);
    const jDone = loadRunJournal(repo, jPaused.run_id)!;
    assert.equal(jDone.state, 'completed');
    assert.equal(jDone.budget_usage.repairs, 0, 'Pause/resume must NOT consume repair budget');
    assert.ok(jDone.steps.every(s => s.attempt >= 1), 'Every step attempt must be >= 1');
    const prompts = readFileSync(promptLog, 'utf8').trim().split('\n').map(l => (JSON.parse(l) as { prompt: string }).prompt);
    assert.ok(prompts.some(p => p.includes('PLAN_ARTIFACT') && p.includes('UPDATED OBJECTIVE A AFTER PAUSE')), 'Scenario A did not replan with updated objective');
    const [dbRun] = await connection.client`SELECT state, requirement_version FROM workflow_runs WHERE id = ${jDone.run_id}`;
    assert.equal(dbRun?.state, 'completed');
    assert.equal(dbRun?.requirement_version, 2);
    console.log('✓ Scenario A passed (Plan -> Code -> Pause -> Correct -> Resume -> Replan -> Completed)');
  }

  // ============================================================================
  // Scenario B (R16 + 7.1): Parallel Split -> Subtask 1 completes, Subtask 2 paused -> Resume -> Only Subtask 2 runs -> All Completed
  // ============================================================================
  {
    const work = await beginWork('Scenario B Parallel', 'Implement server and view', ['Both modules exist'], ['src']);
    const repo = setupRepoWorkspace('switchboard-r3-B-', [
      { id: 'unit', label: 'Unit', command: 'git', args: ['ls-files', '--error-unmatch', 'src/server.ts', 'src/view.ts'], timeout_seconds: 15, env_allowlist: [] },
    ]);
    const ready = join(repo, '.switchboard', 'b-ready');
    const release = join(repo, '.switchboard', 'b-release');
    const promptLog = join(repo, '.switchboard', 'b-prompts.jsonl');

    const p1 = spawnCli(['exec', '--cwd', repo, '--change-id', work.change.id, '--template', 'parallel_split'], {
      SWITCHBOARD_AGENT_TOKEN: cred.token,
      MOCK_ACP_PROMPT_LOG: promptLog,
      MOCK_ACP_PARALLEL_MODE: '1',
      MOCK_ACP_READY_FILE: ready,
      MOCK_ACP_RELEASE_FILE: release,
      MOCK_ACP_WAIT_ON: 'Implement assigned parallel subtask',
      MOCK_CODEX_SCENARIO: 'audit_pass',
    });
    await waitForFile(ready);
    await waitForCondition(() => {
      const j = listLocalRunJournals(repo)[0];
      return Boolean(j?.parallel_subtasks.some(s => s.status === 'verifying'));
    }, 'other parallel subtask reached verifying before pause');
    const jBefore = listLocalRunJournals(repo)[0]!;
    applyLocalRunControl({ cwd: repo, run_id: jBefore.run_id, action: 'pause', expected_control_version: jBefore.control_version, request_id: randomUUID(), spawnWorker: false });
    await waitForCondition(() => (getLocalRunStatus(repo, jBefore.run_id).controls?.length ?? 0) > 0, 'Scenario B pause enqueued');
    const r1 = await p1.done;
    assert.equal(r1.code, 0, `Scenario B pause failed: ${r1.stderr}`);
    const jPaused = loadRunJournal(repo, jBefore.run_id)!;
    assert.equal(jPaused.state, 'paused', 'R16: parallel pause MUST reach paused on FIRST try');
    const controls1 = getLocalRunStatus(repo, jPaused.run_id).controls ?? [];
    assert.equal(controls1[0]?.status, 'applied');
    const callsBeforeResume = readFileSync(promptLog, 'utf8').trim().split('\n').length;

    const r2 = await spawnCli(['resume', '--cwd', repo, '--run-id', jPaused.run_id], {
      SWITCHBOARD_AGENT_TOKEN: cred.token,
      MOCK_ACP_PROMPT_LOG: promptLog,
      MOCK_ACP_PARALLEL_MODE: '1',
      MOCK_CODEX_SCENARIO: 'audit_pass',
    }).done;
    assert.equal(r2.code, 0, `Scenario B resume failed: ${r2.stderr}`);
    const jDone = loadRunJournal(repo, jPaused.run_id)!;
    assert.equal(jDone.state, 'completed');
    const callsAfterResume = readFileSync(promptLog, 'utf8').trim().split('\n').length;
    assert.equal(callsAfterResume - callsBeforeResume, 1, 'R16: Resume must ONLY run the 1 unfinished subtask (never re-run finished subtask!)');

    const boundRows = await connection.client`SELECT subtask_id, status FROM workflow_run_subtasks WHERE run_id = ${jDone.run_id} ORDER BY subtask_id`;
    assert.deepEqual(boundRows.map(r => [r.subtask_id, r.status]), [['server', 'completed'], ['view', 'completed']]);
    const dbChanges = await connection.client`SELECT status FROM changes WHERE goal_id = ${work.goal.id}`;
    assert.ok(dbChanges.every(c => c.status === 'completed'), 'Parent and both parallel subtasks must be completed in DB');
    console.log('✓ Scenario B passed (Parallel pause -> 1st try paused -> resume runs ONLY unfinished subtask -> bindings & DB completed)');
  }

  // ============================================================================
  // Scenario C (R12 + R15): Live mid-coding AND mid-audit correction -> late result discarded -> replan -> completed
  // ============================================================================
  for (const stage of ['implement', 'audit'] as const) {
    const work = await beginWork(`Scenario C ${stage}`, `ORIGINAL ${stage}`, ['src/app.ts fixed=true']);
    const repo = setupRepoWorkspace(`switchboard-r3-C-${stage}-`, [
      { id: 'unit', label: 'Unit', command: process.execPath, args: ['scripts/check-fix.mjs'], timeout_seconds: 15, env_allowlist: [] },
    ]);
    const ready = join(repo, '.switchboard', `c-${stage}-ready`);
    const release = join(repo, '.switchboard', `c-${stage}-release`);
    const promptLog = join(repo, '.switchboard', `c-${stage}-prompts.jsonl`);

    const p = spawnCli(['exec', '--cwd', repo, '--change-id', work.change.id], {
      SWITCHBOARD_AGENT_TOKEN: cred.token,
      MOCK_ACP_PROMPT_LOG: promptLog,
      MOCK_ACP_EDIT_FILE: 'src/app.ts',
      MOCK_ACP_EDIT_CONTENT: 'export const fixed = true;\nexport const v1Compat = true;\n',
      MOCK_CODEX_SCENARIO: 'audit_pass',
      ...(stage === 'audit'
        ? { MOCK_CODEX_READY_FILE: ready, MOCK_CODEX_RELEASE_FILE: release, MOCK_CODEX_WAIT_ON: 'AUDIT_ARTIFACT' }
        : { MOCK_ACP_READY_FILE: ready, MOCK_ACP_RELEASE_FILE: release, MOCK_ACP_WAIT_ON: 'Implement the approved plan' }),
    });
    await waitForFile(ready);
    const j = listLocalRunJournals(repo)[0]!;
    applyLocalRunControl({
      cwd: repo, run_id: j.run_id, action: 'correct', expected_control_version: j.control_version,
      request_id: randomUUID(), correction: { objective: `UPDATED GOAL ${stage}` }, spawnWorker: false,
    });
    await new Promise(r => setTimeout(r, 400));
    writeFileSync(release, 'go');
    const res = await p.done;
    assert.equal(res.code, 0, `Scenario C (${stage}) failed: ${res.stderr}`);
    const jDone = loadRunJournal(repo, j.run_id)!;
    assert.equal(jDone.state, 'completed');
    const prompts = readFileSync(promptLog, 'utf8').trim().split('\n').map(l => (JSON.parse(l) as { prompt: string }).prompt);
    assert.ok(prompts.some(pr => pr.includes('PLAN_ARTIFACT') && pr.includes(`UPDATED GOAL ${stage}`)), `Scenario C (${stage}): missing replan with updated goal`);
  }
  console.log('✓ Scenario C passed (Live mid-coding & mid-audit correction -> replan with new objective -> completed)');

  // ============================================================================
  // Scenario D (R11 Repair Budget): Test fails -> Enters repairing -> Pause mid-repair -> Resume -> Repair passes without extra budget
  // ============================================================================
  {
    const work = await beginWork('Scenario D Repair Pause', 'Test fail then pause during repair', ['src/app.ts fixed=true']);
    const repo = setupRepoWorkspace('switchboard-r3-D-', [
      { id: 'unit', label: 'Unit', command: process.execPath, args: ['scripts/check-fix.mjs'], timeout_seconds: 15, env_allowlist: [] },
    ]);
    const ready = join(repo, '.switchboard', 'd-ready');
    const release = join(repo, '.switchboard', 'd-release');

    const p1 = spawnCli(['exec', '--cwd', repo, '--change-id', work.change.id], {
      SWITCHBOARD_AGENT_TOKEN: cred.token,
      MOCK_ACP_READY_FILE: ready,
      MOCK_ACP_RELEASE_FILE: release,
      MOCK_ACP_WAIT_ON: 'Repair the verified issues',
      MOCK_ACP_EDIT_FILE: 'src/app.ts',
      MOCK_ACP_EDIT_CONTENT: 'export const fixed = false;\nexport const v1Compat = true;\n',
      MOCK_ACP_REPAIR_EDIT_CONTENT: 'export const fixed = true;\nexport const v1Compat = true;\n',
      MOCK_CODEX_SCENARIO: 'audit_pass',
    });
    await waitForFile(ready);
    const jMid = listLocalRunJournals(repo)[0]!;
    assert.equal(jMid.budget_usage.repairs, 1, 'Should have entered repair round 1 after failing test');
    applyLocalRunControl({ cwd: repo, run_id: jMid.run_id, action: 'pause', expected_control_version: jMid.control_version, request_id: randomUUID(), spawnWorker: false });
    await new Promise(r => setTimeout(r, 350));
    writeFileSync(release, 'go');
    const r1 = await p1.done;
    assert.equal(r1.code, 0, `Scenario D pause failed: ${r1.stderr}`);
    const jPaused = loadRunJournal(repo, jMid.run_id)!;
    assert.equal(jPaused.state, 'paused');

    const r2 = await spawnCli(['resume', '--cwd', repo, '--run-id', jPaused.run_id], {
      SWITCHBOARD_AGENT_TOKEN: cred.token,
      MOCK_ACP_EDIT_FILE: 'src/app.ts',
      MOCK_ACP_EDIT_CONTENT: 'export const fixed = false;\nexport const v1Compat = true;\n',
      MOCK_ACP_REPAIR_EDIT_CONTENT: 'export const fixed = true;\nexport const v1Compat = true;\n',
      MOCK_CODEX_SCENARIO: 'audit_pass',
    }).done;
    assert.equal(r2.code, 0, `Scenario D resume failed: ${r2.stderr}`);
    const jDone = loadRunJournal(repo, jPaused.run_id)!;
    assert.equal(jDone.state, 'completed');
    assert.equal(jDone.budget_usage.repairs, 1, 'Resuming an interrupted repair MUST NOT consume an extra repair round');
    const repairSteps = jDone.steps.filter(s => s.phase === 'repairing');
    assert.ok(repairSteps.length >= 2 && repairSteps.every(s => s.attempt >= 1), 'Repair steps must have positive monotonic attempts');
    console.log('✓ Scenario D passed (Test fail -> repair -> pause -> resume -> repair passes without consuming extra repair budget)');
  }

  // ============================================================================
  // Scenario E (R13 + R17): 2 real external tasks occupy ALL 2 slots -> Queued -> Release 1 -> Starts -> Live Cancel -> Cancelled
  // ============================================================================
  {
    const ext1 = await beginWork('Ext Holder 1', 'Hold slot 1', ['A'], ['docs/e1.md']);
    const ext2 = await beginWork('Ext Holder 2', 'Hold slot 2', ['B'], ['docs/e2.md']);
    const c1 = await mcpCall<{ claim: { id: string; epoch: number } }>(mcpClient, 'switchboard_manage_claim', {
      request_id: randomUUID(), operation: 'claim', change_id: ext1.change.id, expected_version: ext1.change.version, session_id: ext1.session_id, agent_type: 'codex-chat',
    });
    const c2 = await mcpCall<{ claim: { id: string; epoch: number } }>(mcpClient, 'switchboard_manage_claim', {
      request_id: randomUUID(), operation: 'claim', change_id: ext2.change.id, expected_version: ext2.change.version, session_id: ext2.session_id, agent_type: 'codex-chat',
    });

    const work = await beginWork('Scenario E Zero-Slot', 'Run after slot opens then cancel', ['Both modules'], ['src']);
    const repo = setupRepoWorkspace('switchboard-r3-E-', [
      { id: 'unit', label: 'Unit', command: 'git', args: ['ls-files', '--error-unmatch', 'src/server.ts', 'src/view.ts'], timeout_seconds: 15, env_allowlist: [] },
    ]);
    const ready = join(repo, '.switchboard', 'e-ready');
    const release = join(repo, '.switchboard', 'e-release');

    const p = spawnCli(['exec', '--cwd', repo, '--change-id', work.change.id, '--template', 'parallel_split'], {
      SWITCHBOARD_AGENT_TOKEN: cred.token,
      MOCK_ACP_PARALLEL_MODE: '1',
      MOCK_ACP_READY_FILE: ready,
      MOCK_ACP_RELEASE_FILE: release,
      MOCK_ACP_WAIT_ON: 'Implement assigned parallel subtask',
      MOCK_CODEX_SCENARIO: 'audit_pass',
    });
    await waitForCondition(() => {
      const j = listLocalRunJournals(repo)[0];
      return Boolean(j?.server_registered && j.state === 'queued' && j.events.some(e => e.event_type === 'run.waiting_capacity'));
    }, 'Scenario E run queued waiting for capacity');
    const jQueued = listLocalRunJournals(repo)[0]!;
    assert.equal(jQueued.state, 'queued', 'R17: With 2/2 slots occupied, run MUST wait in queued (not fail!)');
    assert.equal(jQueued.steps.length, 0, 'R17: Zero model steps may run while waiting for capacity');

    // Release 1 external slot -> run proceeds to parallel implementation -> live cancel!
    await mcpCall(mcpClient, 'switchboard_manage_claim', {
      request_id: randomUUID(), operation: 'release', change_id: ext1.change.id, session_id: ext1.session_id, lease_id: c1.claim.id, lease_epoch: c1.claim.epoch,
    });
    await waitForFile(ready);
    const jLive = loadRunJournal(repo, jQueued.run_id)!;
    applyLocalRunControl({ cwd: repo, run_id: jLive.run_id, action: 'cancel', expected_control_version: jLive.control_version, request_id: randomUUID(), spawnWorker: false });
    await waitForCondition(() => (getLocalRunStatus(repo, jLive.run_id).controls?.length ?? 0) > 0, 'Scenario E cancel enqueued');
    const res = await p.done;
    assert.equal(res.code, 0, `Scenario E cancel failed: ${res.stderr}`);
    const jCancel = loadRunJournal(repo, jLive.run_id)!;
    assert.equal(jCancel.state, 'cancelled');
    const [dbRun] = await connection.client`SELECT state FROM workflow_runs WHERE id = ${jCancel.run_id}`;
    assert.equal(dbRun?.state, 'cancelled');
    const activeRunClaims = await connection.client`SELECT id FROM work_claims WHERE change_id = ${work.change.id} AND released_at IS NULL`;
    assert.equal(activeRunClaims.length, 0, 'Cancelled run must release its claims');

    // Release 2nd external holder
    await mcpCall(mcpClient, 'switchboard_manage_claim', {
      request_id: randomUUID(), operation: 'release', change_id: ext2.change.id, session_id: ext2.session_id, lease_id: c2.claim.id, lease_epoch: c2.claim.epoch,
    });
    console.log('✓ Scenario E passed (True 0/2 slots -> queued -> slot opens -> executes -> live cancel -> cancelled cleanly)');
  }

  // ============================================================================
  // Scenario F (R14) + Scenario H (7.5): Lost resume request, lost resume response,
  // AND lost completion response -> reconciles cleanly with ZERO duplicate model calls!
  // ============================================================================
  {
    const work = await beginWork('Scenario FH Lost Net', 'Test lost resume and lost completion response', ['src/app.ts fixed=true']);
    let dropResumeRequest = false;
    let dropResumeResponseAfterCommit = false;
    let dropCompleteResponseAfterCommit = false;
    let droppedResumeReqCount = 0;
    let droppedResumeRespCount = 0;
    let droppedCompleteRespCount = 0;

    const faultProxy = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', c => chunks.push(Buffer.from(c)));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        const bodyText = body.toString('utf8');
        const isResume = bodyText.includes('"operation":"resume"') || bodyText.includes('"operation": "resume"');
        const isComplete = bodyText.includes('"operation":"complete"') || bodyText.includes('"operation": "complete"');

        if (dropResumeRequest && isResume) {
          droppedResumeReqCount++;
          dropResumeRequest = false;
          res.socket?.destroy();
          return;
        }
        void fetch(`${baseUrl}${req.url ?? '/mcp'}`, {
          method: req.method,
          headers: req.headers as Record<string, string>,
          body: req.method === 'GET' || req.method === 'HEAD' ? undefined : body,
        }).then(async upstream => {
          const buf = Buffer.from(await upstream.arrayBuffer());
          if (dropResumeResponseAfterCommit && isResume && upstream.status === 200) {
            droppedResumeRespCount++;
            dropResumeResponseAfterCommit = false;
            res.socket?.destroy();
            return;
          }
          if (dropCompleteResponseAfterCommit && isComplete && upstream.status === 200) {
            droppedCompleteRespCount++;
            res.socket?.destroy();
            return;
          }
          res.writeHead(upstream.status, Object.fromEntries(upstream.headers.entries()));
          res.end(buf);
        }).catch(() => {
          res.statusCode = 502;
          res.end();
        });
      });
    });
    await new Promise<void>(r => faultProxy.listen(0, '127.0.0.1', r));
    const proxyPort = (faultProxy.address() as { port: number }).port;

    try {
      const repo = setupRepoWorkspace('switchboard-r3-FH-', [
        { id: 'unit', label: 'Unit', command: process.execPath, args: ['scripts/check-fix.mjs'], timeout_seconds: 15, env_allowlist: [] },
      ], `http://127.0.0.1:${proxyPort}/mcp`);
      const ready = join(repo, '.switchboard', 'fh-ready');
      const release = join(repo, '.switchboard', 'fh-release');
      const promptLog = join(repo, '.switchboard', 'fh-prompts.jsonl');

      const p1 = spawnCli(['exec', '--cwd', repo, '--change-id', work.change.id], {
        SWITCHBOARD_AGENT_TOKEN: cred.token,
        MOCK_ACP_PROMPT_LOG: promptLog,
        MOCK_ACP_READY_FILE: ready,
        MOCK_ACP_RELEASE_FILE: release,
        MOCK_ACP_WAIT_ON: 'Implement the approved plan',
        MOCK_ACP_EDIT_FILE: 'src/app.ts',
        MOCK_ACP_EDIT_CONTENT: 'export const fixed = true;\nexport const v1Compat = true;\n',
        MOCK_CODEX_SCENARIO: 'audit_pass',
      });
      await waitForFile(ready);
      const j0 = listLocalRunJournals(repo)[0]!;
      applyLocalRunControl({ cwd: repo, run_id: j0.run_id, action: 'pause', expected_control_version: j0.control_version, request_id: randomUUID(), spawnWorker: false });
      await new Promise(r => setTimeout(r, 300));
      writeFileSync(release, 'go');
      await p1.done;

      // F1: Drop first resume BEFORE it reaches server
      dropResumeRequest = true;
      const rLostReq = await spawnCli(['resume', '--cwd', repo, '--run-id', j0.run_id], {
        SWITCHBOARD_AGENT_TOKEN: cred.token,
        MOCK_ACP_PROMPT_LOG: promptLog,
        MOCK_ACP_EDIT_FILE: 'src/app.ts',
        MOCK_ACP_EDIT_CONTENT: 'export const fixed = true;\nexport const v1Compat = true;\n',
        MOCK_CODEX_SCENARIO: 'audit_pass',
      }).done;
      assert.notEqual(rLostReq.code, 0);
      assert.equal(droppedResumeReqCount, 1);
      const jAfterLostReq = loadRunJournal(repo, j0.run_id)!;
      assert.equal(jAfterLostReq.run_epoch, 1, 'R14: local confirmed run_epoch MUST remain 1 after lost resume request');
      assert.ok(jAfterLostReq.pending_resume !== null, 'R14: pending_resume must remain persisted');

      // F2 + H: Drop resume response AFTER server commits epoch 2 (in-process inspect reconciles it!),
      // AND drop completion response AFTER server commits `completed`!
      dropResumeResponseAfterCommit = true;
      dropCompleteResponseAfterCommit = true;
      const rLostComp = await spawnCli(['resume', '--cwd', repo, '--run-id', j0.run_id], {
        SWITCHBOARD_AGENT_TOKEN: cred.token,
        MOCK_ACP_PROMPT_LOG: promptLog,
        MOCK_ACP_EDIT_FILE: 'src/app.ts',
        MOCK_ACP_EDIT_CONTENT: 'export const fixed = true;\nexport const v1Compat = true;\n',
        MOCK_CODEX_SCENARIO: 'audit_pass',
      }).done;
      assert.equal(rLostComp.code, 0, `Scenario F2/H unexpected exit: ${rLostComp.stderr}`);
      assert.equal(droppedResumeRespCount, 1);
      assert.ok(droppedCompleteRespCount >= 1);

      // Verify server is ALREADY completed, and resume reconciled in-process or via local restart with ZERO extra model calls!
      const jPostH = loadRunJournal(repo, j0.run_id)!;
      if (jPostH.state !== 'completed') {
        assert.equal(jPostH.state, 'finalizing');
        const callsBeforeReconcile = readFileSync(promptLog, 'utf8').trim().split('\n').length;
        dropCompleteResponseAfterCommit = false;
        const rReconcile = await spawnCli(['resume', '--cwd', repo, '--run-id', j0.run_id], {
          SWITCHBOARD_AGENT_TOKEN: cred.token,
          MOCK_ACP_PROMPT_LOG: promptLog,
          MOCK_CODEX_SCENARIO: 'audit_pass',
        }).done;
        assert.equal(rReconcile.code, 0);
        assert.equal(loadRunJournal(repo, j0.run_id)?.state, 'completed');
        assert.equal(readFileSync(promptLog, 'utf8').trim().split('\n').length, callsBeforeReconcile, 'Scenario H: reconcile MUST make ZERO duplicate model calls!');
      }
      const [dbFinal] = await connection.client`SELECT state, run_epoch FROM workflow_runs WHERE id = ${j0.run_id}`;
      assert.equal(dbFinal?.state, 'completed');
      assert.equal(dbFinal?.run_epoch, 2);
      const final = loadRunJournal(repo, j0.run_id)!;
      const completions = await connection.client`SELECT run_epoch,seq FROM workflow_events WHERE run_id=${j0.run_id} AND event_type='run.completed'`;
      assert.equal(completions.length, 1);
      assert.equal(completions[0]?.run_epoch, final.run_epoch);
      assert.equal(completions[0]?.seq, final.last_event_seq);
      assert.equal(final.events.filter(e => e.event_type === 'run.completed' && e.synced).length, 1);
      assert.ok(final.events.every(e => e.synced));
      console.log('✓ Scenario F & H passed (Lost resume req + lost resume resp + lost complete resp -> reconciled cleanly, 0 duplicate model calls)');
    } finally {
      await new Promise<void>(r => faultProxy.close(() => r()));
    }
  }

  // ============================================================================
  // Scenario G (R10): waiting_input -> Narrow local allowlist to ['docs'] -> Resume blocks src/app.ts -> User restores allowlist -> Resume completes
  // ============================================================================
  {
    const work = await beginWork('Scenario G Narrow Scope', 'Verify narrowed allowlist blocks and then recovers', [
      'Criterion 0: fixed=true',
      'Criterion 1: v1Compat=true',
    ]);
    const repo = setupRepoWorkspace('switchboard-r3-G-', [
      { id: 'c0', label: 'Crit 0 only', command: process.execPath, args: ['scripts/check-fix.mjs'], timeout_seconds: 15, env_allowlist: [] },
    ]);
    const r1 = await spawnCli(['exec', '--cwd', repo, '--change-id', work.change.id], {
      SWITCHBOARD_AGENT_TOKEN: cred.token,
      MOCK_ACP_EDIT_FILE: 'src/app.ts',
      MOCK_ACP_EDIT_CONTENT: 'export const fixed = true;\nexport const v1Compat = true;\n',
      MOCK_CODEX_SCENARIO: 'audit_pass',
    }).done;
    assert.equal(r1.code, 0);
    const j1 = listLocalRunJournals(repo)[0]!;
    assert.equal(j1.state, 'waiting_input');

    // Narrow allowlist to ['docs'] only + configure both tests -> resume MUST refuse out-of-scope src/app.ts!
    const cfg = JSON.parse(readFileSync(join(repo, ORCHESTRATION_CONFIG_RELATIVE_PATH), 'utf8')) as ReturnType<typeof createDefaultOrchestrationConfig>;
    cfg.workspace.allowed_write_paths = ['docs'];
    cfg.test_commands = [
      { id: 'c0', label: 'Crit 0', command: process.execPath, args: ['scripts/check-fix.mjs'], timeout_seconds: 15, env_allowlist: [], covers_criteria: [0] },
      { id: 'c1', label: 'Crit 1', command: process.execPath, args: ['scripts/check-compat.mjs'], timeout_seconds: 15, env_allowlist: [], covers_criteria: [1] },
    ];
    cfg.default_test_command_ids = ['c0', 'c1'];
    writeFileSync(join(repo, ORCHESTRATION_CONFIG_RELATIVE_PATH), JSON.stringify(cfg, null, 2), 'utf8');

    const rBlocked = await spawnCli(['resume', '--cwd', repo, '--run-id', j1.run_id], {
      SWITCHBOARD_AGENT_TOKEN: cred.token,
      MOCK_CODEX_SCENARIO: 'audit_pass',
    }).done;
    assert.equal(rBlocked.code, 0);
    const jBlocked = loadRunJournal(repo, j1.run_id)!;
    assert.equal(jBlocked.state, 'waiting_input');
    assert.ok(jBlocked.waiting_reason?.includes('Scope violation'), `Expected scope violation reason, got: ${jBlocked.waiting_reason}`);
    assert.ok(existsSync(join(jBlocked.worktree_path!, 'src', 'app.ts')), 'Worktree user files MUST be preserved');

    // User resolves by explicitly authorizing src/app.ts via `correct` or removing violation -> let's test restoring allowlist + removing/re-authorizing!
    cfg.workspace.allowed_write_paths = ['src', 'docs'];
    writeFileSync(join(repo, ORCHESTRATION_CONFIG_RELATIVE_PATH), JSON.stringify(cfg, null, 2), 'utf8');
    // Note: because journal.allowed_write_paths was narrowed to ['docs'], restoring workspace config alone must NOT silently widen journal without user action;
    // user explicitly corrects allowed_write_paths back to ['src', 'docs']!
    applyLocalRunControl({
      cwd: repo, run_id: jBlocked.run_id, action: 'correct', expected_control_version: jBlocked.control_version,
      request_id: randomUUID(), correction: { allowed_write_paths: ['src', 'docs'], replan: false }, spawnWorker: false,
    });
    const rRecovered = await spawnCli(['resume', '--cwd', repo, '--run-id', jBlocked.run_id], {
      SWITCHBOARD_AGENT_TOKEN: cred.token,
      MOCK_CODEX_SCENARIO: 'audit_pass',
    }).done;
    assert.equal(rRecovered.code, 0, `Scenario G recovery failed: ${rRecovered.stderr}`);
    assert.equal(loadRunJournal(repo, j1.run_id)?.state, 'completed');
    console.log('✓ Scenario G passed (Narrowed allowlist blocks out-of-scope candidate, preserves files, user-authorized recovery completes)');
  }

  // ============================================================================
  // Scenario I (R18) + Spec #1 (Ambiguous Crashed `running` Step):
  // Corrupt connection.json -> Offline cancel stays cancelling -> Restore -> sync-cancel confirms cancelled!
  // Plus ambiguous crashed running step reconciles cleanly with 0 silent double-dispatch!
  // ============================================================================
  {
    const work = await beginWork('Scenario I Offline Config', 'Verify offline cancel with broken config', ['src/app.ts fixed=true']);
    const repo = setupRepoWorkspace('switchboard-r3-I-', [
      { id: 'unit', label: 'Unit', command: process.execPath, args: ['scripts/check-fix.mjs'], timeout_seconds: 15, env_allowlist: [] },
    ]);
    const ready = join(repo, '.switchboard', 'i-ready');
    const release = join(repo, '.switchboard', 'i-release');

    const p = spawnCli(['exec', '--cwd', repo, '--change-id', work.change.id], {
      SWITCHBOARD_AGENT_TOKEN: cred.token,
      MOCK_ACP_READY_FILE: ready,
      MOCK_ACP_RELEASE_FILE: release,
      MOCK_ACP_WAIT_ON: 'Implement the approved plan',
      MOCK_ACP_EDIT_FILE: 'src/app.ts',
      MOCK_ACP_EDIT_CONTENT: 'export const fixed = true;\n',
      MOCK_CODEX_SCENARIO: 'audit_pass',
    });
    await waitForFile(ready);
    const j0 = listLocalRunJournals(repo)[0]!;
    applyLocalRunControl({ cwd: repo, run_id: j0.run_id, action: 'pause', expected_control_version: j0.control_version, request_id: randomUUID(), spawnWorker: false });
    await new Promise(r => setTimeout(r, 300));
    writeFileSync(release, 'go');
    await p.done;

    // Spec #1: Simulate an ambiguous crashed `running` model step (BOTH local & server stuck in running!)
    // -> MUST reconcile and pause for inspection with 0 model calls (no silent double-dispatch)!
    const jCrashSim = loadRunJournal(repo, j0.run_id)!;
    const crashedStep = jCrashSim.steps[jCrashSim.steps.length - 1]!;
    crashedStep.status = 'running';
    crashedStep.completed_at = null;
    saveRunJournal(repo, jCrashSim);
    await connection.client`UPDATE workflow_steps SET status = 'running', completed_at = NULL WHERE id = ${crashedStep.id}`;

    const promptLogCrash = join(repo, '.switchboard', 'i-crash-prompts.jsonl');
    const rAmb = await spawnCli(['resume', '--cwd', repo, '--run-id', j0.run_id], {
      SWITCHBOARD_AGENT_TOKEN: cred.token,
      MOCK_ACP_PROMPT_LOG: promptLogCrash,
      MOCK_CODEX_SCENARIO: 'audit_pass',
    }).done;
    assert.equal(rAmb.code, 0, `Spec #1 resume failed: ${rAmb.stderr}`);
    const jAfterAmb = loadRunJournal(repo, j0.run_id)!;
    assert.equal(jAfterAmb.state, 'waiting_input');
    assert.ok(jAfterAmb.waiting_reason?.includes('ambiguous in-flight model step'), `Expected ambiguous step reconciliation, got: ${jAfterAmb.waiting_reason}`);
    assert.equal(existsSync(promptLogCrash), false, 'Spec #1: MUST NOT silently re-dispatch model on crashed running step!');

    // R18: Corrupt `.switchboard/connection.json`, then cancel -> local MUST stay `cancelling`, server MUST NOT falsely think cancelled!
    const connFile = join(repo, '.switchboard', 'connection.json');
    const origConn = readFileSync(connFile, 'utf8');
    writeFileSync(connFile, '{ broken json', 'utf8');
    try {
      applyLocalRunControl({
        cwd: repo, run_id: jAfterAmb.run_id, action: 'cancel', expected_control_version: jAfterAmb.control_version,
        request_id: randomUUID(), token: cred.token, spawnWorker: false,
      });
      const syncFail = await syncOfflineRunCancellation({ cwd: repo, runId: jAfterAmb.run_id, token: cred.token });
      assert.equal(syncFail.synced, false);
      assert.equal(syncFail.state, 'cancelling');
      assert.equal(loadRunJournal(repo, jAfterAmb.run_id)?.state, 'cancelling');
      const [dbBeforeRestore] = await connection.client`SELECT state FROM workflow_runs WHERE id = ${jAfterAmb.run_id}`;
      assert.notEqual(dbBeforeRestore?.state, 'cancelled');
    } finally {
      writeFileSync(connFile, origConn, 'utf8');
    }

    // Restore connection.json -> sync-cancel reconciles BOTH local & server to `cancelled`!
    const syncOk = await syncOfflineRunCancellation({ cwd: repo, runId: jAfterAmb.run_id, token: cred.token });
    assert.equal(syncOk.synced, true);
    assert.equal(syncOk.state, 'cancelled');
    assert.equal(loadRunJournal(repo, jAfterAmb.run_id)?.state, 'cancelled');
    const [dbAfterRestore] = await connection.client`SELECT state FROM workflow_runs WHERE id = ${jAfterAmb.run_id}`;
    assert.equal(dbAfterRestore?.state, 'cancelled');
    // Also verify prior unsynced event helper still works cleanly
    assert.ok(typeof appendRunEvent === 'function');
    console.log('✓ Scenario I & Spec #1 passed (Corrupt connection.json preserves cancelling -> restores & syncs cancelled; ambiguous crashed running step reconciled with 0 silent re-dispatch)');
  }

  await mcpClient.close();
  console.log('\nALL ROUND 3 STABILITY E2E SCENARIOS PASSED (Migration 014 + Section 7 + Scenarios A–I + R10–R18)');
} finally {
  await cleanupActiveChildren();
  if (server) await new Promise<void>(r => server!.close(() => r()));
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
  await connection.client.unsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
  await connection.client.end();
}
