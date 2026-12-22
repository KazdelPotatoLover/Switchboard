import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readConnection } from '../client/connection.js';
import { createDefaultOrchestrationConfig, loadOrchestrationConfig, ORCHESTRATION_CONFIG_RELATIVE_PATH, sanitizeConfigForWeb } from '../orchestration/config.js';
import { applyLocalRunControl, confirmLocalStop, getLocalRunStatus } from '../orchestration/controller.js';
import { syncCompletedRunMemoryWrites, syncOfflineRunCancellation } from '../orchestration/control-sync.js';
import { runOfflineDiagnostics } from '../orchestration/diagnostics.js';
import { createAdaptersFromConfig, OrchestrationEngine } from '../orchestration/engine.js';
import { assertRunIdentity, loadRunJournal, matchesRunConnection } from '../orchestration/journal.js';
import { McpOrchestrationReporter } from '../orchestration/server-reporter.js';
import { WORKFLOW_TEMPLATES, type WorkflowTemplateName } from '../orchestration/types.js';
import { restrictedTransportSchema } from '../orchestration/config.js';

function parseFlags(args: string[]): { subcommand: string; flags: Record<string, string | boolean> } {
  const subcommand = args[0] && !args[0].startsWith('--') ? args[0] : 'help';
  const flags: Record<string, string | boolean> = {};
  for (let i = subcommand === 'help' ? 0 : 1; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith('--')) continue;
    const key = arg.slice(2);
    const next = args[i + 1];
    if (!next || next.startsWith('--')) flags[key] = true;
    else {
      flags[key] = next;
      i++;
    }
  }
  return { subcommand, flags };
}

function strFlag(flags: Record<string, string | boolean>, name: string, fallback = ''): string {
  const v = flags[name];
  return typeof v === 'string' ? v : fallback;
}

async function runOnlineProbe(cwd: string, configPath?: string) {
  const offline = await runOfflineDiagnostics({ cwd, configPath });
  const config = loadOrchestrationConfig(cwd, configPath);
  if (config.restricted_transport === 'online_proposal') throw new Error('Use offline doctor --restricted; online boundary unverified');
  const adapters = createAdaptersFromConfig(config);
  try {
    for (const p of offline.providers) {
      if (!p.enabled || !p.installed) continue;
      const adapter = adapters[p.provider_id];
      if (!adapter) continue;
      const avail = await adapter.checkAvailability();
      p.online_probed = true;
      p.authenticated = avail.authenticated;
      p.discovered_models = avail.models ?? [];
      p.status = avail.available ? 'ready' : 'unavailable';
      if (!avail.available && avail.reason) p.remediation = avail.reason;
      p.limitations = adapter.getCapabilities().limitations;
    }
    offline.mode = 'online';
    return offline;
  } finally {
    await Promise.all(Object.values(adapters).map(a => a.dispose().catch(() => {})));
  }
}

async function main() {
  const { subcommand, flags } = parseFlags(process.argv.slice(2));
  const cwd = resolve(strFlag(flags, 'cwd', process.cwd()));
  const configPath = strFlag(flags, 'config') || undefined;

  if (subcommand === 'help' || flags.help) {
    console.log([
      'Switchboard Local Multi-Model Orchestration CLI',
      '',
      'Usage: npm run orch -- <command> [options]',
      'Commands:',
      '  init     [--cwd <repo>] [--enable]                      Create .switchboard/orchestration.json from safe defaults',
      '  doctor   [--cwd <repo>] [--online]                      Run offline diagnostics (or explicit --online capability probe)',
      '  doctor   --restricted [--transport offline_module|online_proposal] [--template <name>] [--implementer <role>] (offline only)',
      '  models   [--cwd <repo>]                                 Show sanitized configured providers, models, and role bindings',
      '  list     [--cwd <repo>]                                 List local orchestration runs',
      '  status   --run-id <uuid> [--cwd <repo>]                 Inspect run status, steps, controls, and timeline events',
      '  exec     --change-id <uuid> [--run-id <uuid>] [--template standard|quick_fix|audit_only|parallel_split] [--expected-requirement-version <n>] [--implementer <role>] [--allow-dirty]',
      '  resume   --run-id <uuid> [--cwd <repo>]                 Resume a paused/waiting/recovery_required/finalizing run',
      '  pause    --run-id <uuid> --control-version <n> [--reason <text>]',
      '  cancel   --run-id <uuid> --control-version <n> [--reason <text>]',
      '  confirm-stop --run-id <uuid> --control-version <n>      人工核实原进程树已停止后解除保护，不自动恢复',
      '  sync-cancel --run-id <uuid> [--cwd <repo>]              Reconcile pending offline/outage cancellation with server',
      '  sync-memory --run-id <uuid> [--cwd <repo>]              Idempotently flush unsynced findings/feedback for a completed run',
      '  correct  --run-id <uuid> --control-version <n> --objective <text> [--scope <a,b>]',
      '  export   --run-id <uuid> [--cwd <repo>]                 Export sanitized JSON delivery summary',
    ].join('\n'));
    return;
  }

  if (subcommand === 'init') {
    const target = resolve(cwd, ORCHESTRATION_CONFIG_RELATIVE_PATH);
    if (existsSync(target) && !flags.force) {
      console.error(`Config already exists at ${target}. Use --force to overwrite.`);
      process.exit(1);
    }
    const cfg = createDefaultOrchestrationConfig();
    if (flags.enable) cfg.enabled = true;
    mkdirSync(resolve(cwd, '.switchboard'), { recursive: true, mode: 0o700 });
    writeFileSync(target, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 });
    console.log(JSON.stringify({ ok: true, path: target, enabled: cfg.enabled }, null, 2));
    return;
  }

  if (subcommand === 'doctor') {
    const restricted = flags.restricted || flags.transport || flags.template || flags.implementer;
    if (restricted && flags.online) throw new Error('Restricted preflight is offline only');
    const template = flags.template as WorkflowTemplateName | undefined;
    if (template !== undefined && !WORKFLOW_TEMPLATES.includes(template)) throw new Error('Unknown template');
    const transport = restrictedTransportSchema.optional().parse(flags.transport);
    const report = flags.online
      ? await runOnlineProbe(cwd, configPath)
      : await runOfflineDiagnostics({ cwd, configPath, template, transport, implementer:strFlag(flags,'implementer') || undefined });
    console.log(JSON.stringify(report, null, 2));
    if (!report.overall_ready_offline || (restricted && !report.restricted_dispatch?.can_dispatch)) process.exit(1);
    return;
  }

  if (subcommand === 'models') {
    const cfg = loadOrchestrationConfig(cwd, configPath);
    console.log(JSON.stringify(sanitizeConfigForWeb(cfg), null, 2));
    return;
  }

  if (subcommand === 'list') {
    console.log(JSON.stringify(getLocalRunStatus(cwd), null, 2));
    return;
  }

  if (subcommand === 'status') {
    const runId = strFlag(flags, 'run-id');
    if (!runId) throw new Error('--run-id is required');
    console.log(JSON.stringify(getLocalRunStatus(cwd, runId), null, 2));
    return;
  }

  if (subcommand === 'confirm-stop') {
    const runId = strFlag(flags, 'run-id');
    if (!runId) throw new Error('--run-id is required');
    console.log(JSON.stringify(confirmLocalStop(cwd, runId, Number(strFlag(flags, 'control-version')))));
    return;
  }

  if (subcommand === 'export') {
    const runId = strFlag(flags, 'run-id');
    if (!runId) throw new Error('--run-id is required');
    const j = loadRunJournal(cwd, runId);
    if (!j) throw new Error(`Run ${runId} not found`);
    assertRunIdentity(cwd, j);
    console.log(JSON.stringify({
      run_id: j.run_id,
      project_id: j.project_id,
      change_id: j.change_id,
      template: j.template,
      state: j.state,
      candidate_branch: j.candidate_branch,
      candidate_sha: j.candidate_sha,
      delivery_report: j.delivery_report,
    }, null, 2));
    return;
  }

  if (subcommand === 'pause' || subcommand === 'cancel' || subcommand === 'correct') {
    const runId = strFlag(flags, 'run-id');
    const cv = Number(strFlag(flags, 'control-version'));
    if (!runId || !Number.isInteger(cv) || cv < 1) {
      throw new Error('--run-id and positive integer --control-version are required');
    }
    const scopeStr = strFlag(flags, 'scope');
    let token: string | undefined;
    try {
      const conn = readConnection(cwd);
      token = process.env[conn.token_env_var]?.trim() ?? process.env.SWITCHBOARD_AGENT_TOKEN?.trim() ?? undefined;
    } catch { /* local-only */ }
    const result = applyLocalRunControl({
      cwd,
      run_id: runId,
      action: subcommand,
      expected_control_version: cv,
      request_id: randomUUID(),
      reason: strFlag(flags, 'reason') || undefined,
      token,
      spawnWorker: subcommand !== 'cancel',
      ...(subcommand === 'correct'
        ? {
          correction: {
            objective: strFlag(flags, 'objective') || undefined,
            allowed_write_paths: scopeStr ? scopeStr.split(',').map(s => s.trim()).filter(Boolean) : undefined,
            replan: true,
          },
        }
        : {}),
    });
    if (subcommand === 'cancel' && result.state === 'cancelling') {
      const synced = await syncOfflineRunCancellation({ cwd, runId, token });
      console.log(JSON.stringify({ ...result, state: synced.state, server_synced: synced.synced, sync_error: synced.error }, null, 2));
      return;
    }
    if (subcommand === 'cancel' && result.state === 'recovery_required') {
      console.log(JSON.stringify({ ...result, server_synced: false, sync_error: 'Writer stop unconfirmed; refusing to cancel on server' }, null, 2));
      return;
    }
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (subcommand === 'sync-cancel') {
    const runId = strFlag(flags, 'run-id');
    if (!runId) throw new Error('--run-id is required');
    const result = await syncOfflineRunCancellation({ cwd, runId });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (subcommand === 'sync-memory') {
    const runId = strFlag(flags, 'run-id');
    if (!runId) throw new Error('--run-id is required');
    const result = await syncCompletedRunMemoryWrites({ cwd, runId });
    console.log(JSON.stringify(result, null, 2));
    if (!result.synced) process.exit(1);
    return;
  }

  if (subcommand === 'resume') {
    const runId = strFlag(flags, 'run-id');
    if (!runId) throw new Error('--run-id is required');
    const persisted = loadRunJournal(cwd, runId);
    const conn = readConnection(cwd);
    if (persisted && !matchesRunConnection(persisted, conn)) throw new Error('IDENTITY_MISMATCH');
    const effectiveConfigPath = configPath ?? persisted?.config_path;
    const config = loadOrchestrationConfig(cwd, effectiveConfigPath);
    const token = process.env[conn.token_env_var]?.trim() ?? process.env.SWITCHBOARD_AGENT_TOKEN?.trim() ?? '';
    if (!token) throw new Error(`Missing token in ${conn.token_env_var} or SWITCHBOARD_AGENT_TOKEN`);

    const reporter = new McpOrchestrationReporter(conn, token);
    const engine = new OrchestrationEngine(config, undefined, reporter, effectiveConfigPath);
    try {
      const result = await engine.resume({
        runId,
        repoRoot: cwd,
        configPath: effectiveConfigPath,
        implementerRole: strFlag(flags, 'implementer') || undefined,
        heartbeatMs: process.env.SWITCHBOARD_ORCH_HEARTBEAT_MS ? Number(process.env.SWITCHBOARD_ORCH_HEARTBEAT_MS) : undefined,
      });
      console.log(JSON.stringify(result.delivery, null, 2));
    } finally {
      await engine.dispose();
    }
    return;
  }

  if (subcommand === 'exec') {
    const changeId = strFlag(flags, 'change-id');
    if (!changeId) throw new Error('--change-id is required');
    const runId = strFlag(flags, 'run-id') || randomUUID();
    const config = loadOrchestrationConfig(cwd, configPath);
    const conn = readConnection(cwd);
    const existing = loadRunJournal(cwd, runId);
    if (existing && (!matchesRunConnection(existing, conn) || existing.change_id !== changeId)) throw new Error('IDENTITY_MISMATCH');
    // A worker can start after a queued run was cancelled. Let the engine acknowledge
    // that control without registering a server session or dispatching a model.
    const cancelledBeforeStart = existing?.state === 'cancelled' && !existing.server_registered &&
      !existing.executor_session_id && !existing.steps.length && !existing.events.length;
    if (existing && existing.state !== 'queued' && !cancelledBeforeStart) throw new Error('请用 resume 恢复已有运行，不要重复 exec');
    const token = process.env[conn.token_env_var]?.trim() ?? process.env.SWITCHBOARD_AGENT_TOKEN?.trim() ?? '';
    if (!token) throw new Error(`Missing token in ${conn.token_env_var} or SWITCHBOARD_AGENT_TOKEN`);

    const expectedReqVerRaw = strFlag(flags, 'expected-requirement-version');
    const expectedRequirementVersion = expectedReqVerRaw ? Number(expectedReqVerRaw) : undefined;

    const reporter = new McpOrchestrationReporter(conn, token);
    const engine = new OrchestrationEngine(config, undefined, reporter, configPath);
    try {
      // F1: NO fake placeholder requirement! Engine hydrates authoritative goal, task_acceptance,
      // definition versions, related work, and historical feedback directly from the Switchboard server.
      const result = await engine.run({
        runId,
        repoRoot: cwd,
        configPath,
        projectId: conn.project_id,
        changeId,
        expectedRequirementVersion,
        template: (strFlag(flags, 'template') || undefined) as WorkflowTemplateName | undefined,
        implementerRole: strFlag(flags, 'implementer') || undefined,
        allowDirtyBase: Boolean(flags['allow-dirty']),
        heartbeatMs: process.env.SWITCHBOARD_ORCH_HEARTBEAT_MS ? Number(process.env.SWITCHBOARD_ORCH_HEARTBEAT_MS) : undefined,
        identity: {
          serverUrl: conn.server_url,
          instanceId: conn.instance_id,
          userId: conn.user_id,
          membershipId: conn.membership_id,
          credentialId: conn.credential_id,
          repoBindingVersion: conn.repo_binding_version,
          member: conn.member,
          repo: conn.repo,
        },
      });
      console.log(JSON.stringify(result.delivery, null, 2));
    } finally {
      await engine.dispose();
    }
    return;
  }

  throw new Error(`Unknown subcommand "${subcommand}". Run with --help for usage.`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch(err => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
