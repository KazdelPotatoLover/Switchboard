import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, openSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readConnection } from '../client/connection.js';
import { canonical } from '../domain/contracts.js';
import { recoveryAdvice } from './model-step.js';
import { restrictedPreflight } from './online-capability.js';
import { buildInitialScopePolicy, loadOrchestrationConfig, sanitizeConfigForWeb, type OrchestrationConfig } from './config.js';
import {
  appendRunEvent,
  assertRunIdentity,
  enqueueRunControlCommand,
  hasUnconfirmedStop,
  findActiveLocalRunForChange,
  isPidAlive,
  localPreflightOnly,
  isRunServerRegistered,
  listLocalRunJournals,
  loadControlQueue,
  loadRunJournal,
  lockRunJournal,
  matchesRunConnection,
  markControlCommandOutcome,
  saveRunJournal,
  type OrchestrationRunJournal,
  type RunControlCommand,
} from './journal.js';
import { WORKFLOW_TEMPLATES, type WorkflowTemplateName } from './types.js';

export type LocalRunStartInput = {
  redo_guard?: {task:number;base:string};
  allowed_write_paths?: string[];
  cwd: string;
  change_id: string;
  template?: WorkflowTemplateName;
  expected_requirement_version?: number;
  implementer_role?: string;
  role_overrides?: Record<string, string>;
  request_id: string;
  allow_dirty_base?: boolean;
  config_path?: string;
};

export type LocalRunControlInput = {
  cwd: string;
  run_id: string;
  action: 'pause' | 'resume' | 'cancel' | 'correct' | 'switch_role_model';
  expected_control_version: number;
  admin_reply?: string;
  admin_snapshot?: RunControlCommand['admin_snapshot'];
  request_id: string;
  reason?: string;
  correction?: {
    confirm_upgrade?:true;
    conversation_key?: string;
    acceptance_contract?: import('../domain/acceptance.js').AcceptanceContract;
    objective?: string;
    acceptance?: string[];
    allowed_write_paths?: string[];
    prohibited_changes?: string[];
    replan?: boolean;
  };
  role_override?: {
    role: string;
    model_profile: string;
  };
  token?: string;
  spawnWorker?: boolean;
};

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_PATH = resolve(__dirname, '../cli/orchestrate.ts');

export function isOrchestrationSubagentProcess(): boolean {
  return process.env.SWITCHBOARD_ORCHESTRATION_SUBAGENT === '1';
}

function spawnDetachedCli(cwd: string, runId: string, args: string[], token?: string): void {
  const logDir = resolve(cwd, '.switchboard', 'orchestration-logs');
  mkdirSync(logDir, { recursive: true, mode: 0o700 });
  const logFd = openSync(resolve(logDir, `${runId}.log`), 'a', 0o600);
  const child = spawn(process.execPath, ['--import', 'tsx', CLI_PATH, ...args], {
    cwd: resolve(__dirname, '../..'),
    detached: true,
    stdio: ['ignore', logFd, logFd],
    env: {
      ...process.env,
      ...(token ? { SWITCHBOARD_AGENT_TOKEN: token } : {}),
    },
  });
  child.unref();
}

/**
 * Starts a local multi-model orchestration run in a detached background local executor process,
 * enforcing idempotency by request_id + params hash, forwarding role_overrides & expected_requirement_version.
 */
export function launchLocalOrchestrationRun(
  input: LocalRunStartInput,
  opts: { spawnWorker?: boolean; token?: string; configOverride?: OrchestrationConfig } = {},
): { run_id: string; status: string; template: WorkflowTemplateName; already_active?: boolean; preflight?: ReturnType<typeof preflightFacts> } {
  if (isOrchestrationSubagentProcess()) {
    throw new Error('POLICY_BLOCKED: Subagents are forbidden from starting recursive orchestration runs');
  }
  // Serialize the entire deduplication + seed operation across independent bridge processes.
  const unlock = lockRunJournal(input.cwd, 'start');
  try { return seedLocalRun(input, opts); } finally { unlock(); }
}

function preflightFacts(j:OrchestrationRunJournal) {
  if (j.state !== 'waiting_input') return;
  const blocked=j.events.filter(e=>e.run_epoch===j.run_epoch && e.event_type==='run.preflight_blocked').at(-1);
  if (!blocked) return;
  return {can_dispatch:false, blockers:blocked.payload.blockers, model_requests:j.budget_usage.model_tasks,
    wrote:j.steps.some(s=>s.phase==='implementing'||s.phase==='repairing') ? 'unknown' : false,
    recovery:j.restricted_transport==='online_proposal'
      ? '等待官方出站、工具与身份隔离及服务端证据版本核验；当前仅可查询或取消，不得改用其他通道'
      : '按角色核对离线模块与写入授权，再恢复原运行'};
}

function seedLocalRun(input: LocalRunStartInput, opts: { spawnWorker?: boolean; token?: string; configOverride?: OrchestrationConfig }) {
  const config = opts.configOverride ?? loadOrchestrationConfig(input.cwd, input.config_path);
  const conn = existsSync(resolve(input.cwd, '.switchboard/connection.json')) ? readConnection(input.cwd) : null;
  if (!config.enabled) {
    throw new Error('ORCHESTRATION_DISABLED: Local orchestration is disabled. Enable it in .switchboard/orchestration.json first.');
  }

  const template = input.template ?? config.default_template;
  if (!WORKFLOW_TEMPLATES.includes(template)) {
    throw new Error(`VALIDATION_ERROR: Unknown template "${template}"`);
  }

  const paramsHash = createHash('sha256').update(canonical({
    ...(input.allowed_write_paths ? {allowed_write_paths:input.allowed_write_paths} : {}),
    ...(config.restricted_transport==='online_proposal' ? {restricted_transport:config.restricted_transport} : {}),
    change_id: input.change_id,
    template,
    expected_requirement_version: input.expected_requirement_version ?? null,
    ...(input.redo_guard?{redo_guard:input.redo_guard}:{}),
    implementer_role: input.implementer_role ?? null,
    role_overrides: input.role_overrides ?? {},
  })).digest('hex');

  // F1: Request-ID idempotency & parameter conflict check across existing runs
  const existingByReq = listLocalRunJournals(input.cwd).find(j => j.start_request_id === input.request_id);
  if (existingByReq) {
    if (conn && !matchesRunConnection(existingByReq, conn)) throw new Error('IDENTITY_MISMATCH');
    if (existingByReq.start_params_hash && existingByReq.start_params_hash !== paramsHash) {
      throw new Error(`IDEMPOTENCY_CONFLICT: request_id ${input.request_id} was already used with different start parameters`);
    }
    return {
      run_id: existingByReq.run_id,
      status: existingByReq.state,
      template: existingByReq.template,
      preflight: preflightFacts(existingByReq),
      already_active: !['completed', 'cancelled', 'failed'].includes(existingByReq.state),
    };
  }

  // Single active run guard per change
  const active = findActiveLocalRunForChange(input.cwd, input.change_id);
  if (active) {
    if (conn && !matchesRunConnection(active, conn)) throw new Error('IDENTITY_MISMATCH');
    return {
      run_id: active.run_id,
      status: active.state,
      template: active.template,
      preflight: preflightFacts(active),
      already_active: true,
    };
  }

  // Validate role_overrides against configured roles & models upfront
  for (const [role, profile] of Object.entries(input.role_overrides ?? {})) {
    if (!config.roles[role]) throw new Error(`VALIDATION_ERROR: Unknown role "${role}" in role_overrides`);
    if (!config.models[profile]) throw new Error(`VALIDATION_ERROR: Unknown model_profile "${profile}" in role_overrides`);
  }

  const runId = randomUUID();
  const nowIso = new Date().toISOString();

  const initialScopePolicy = buildInitialScopePolicy(input.allowed_write_paths, config.workspace.allowed_write_paths, config.workspace.deny_write_paths);
  if (input.allowed_write_paths && (!input.allowed_write_paths.length || initialScopePolicy.effective_empty)) {
    throw new Error('POLICY_BLOCKED: empty write scope');
  }
  if (input.implementer_role && !Object.hasOwn(config.roles,input.implementer_role)) throw new Error('VALIDATION_ERROR: unknown implementer');
  const journal: OrchestrationRunJournal = {
    version: 1,
    run_id: runId,
    start_request_id: input.request_id,
    start_params_hash: paramsHash,
    server_url: conn?.server_url,
    server_registered: false,
    confirmed_server_epoch: 1,
    instance_id: conn?.instance_id,
    user_id: conn?.user_id,
    membership_id: conn?.membership_id,
    credential_id: conn?.credential_id,
    repo_binding_version: conn?.repo_binding_version,
    project_id: conn?.project_id ?? '00000000-0000-4000-8000-000000000000',
    goal_id: '00000000-0000-4000-8000-000000000000',
    change_id: input.change_id,
    repo: conn?.repo ?? 'local/repo',
    member: conn?.member ?? 'local',
    template,
    state: 'queued',
    run_epoch: 1,
    control_version: 1,
    requirement_version: input.expected_requirement_version ?? 1,
    task_definition_version: 1,
    expected_requirement_version: input.expected_requirement_version,
    redo_guard:input.redo_guard,
    base_sha: '0000000',
    candidate_branch: null,
    candidate_sha: null,
    worktree_path: null,
    worktree_fingerprint: null,
    executor_session_id: null,
    lease_id: null,
    lease_epoch: null,
    owner_pid: 0,
    waiting_reason: null,
    failure_reason: null,
    budget: { ...config.budgets },
    budget_usage: { model_tasks: 0, plan_revisions: 0, repairs: 0, elapsed_ms: 0 },
    role_overrides: { ...(input.role_overrides ?? {}) },
    config_path: input.config_path,
    restricted_transport: config.restricted_transport ?? 'offline_module',
    scope_policy: initialScopePolicy,
    allowed_write_paths: [...initialScopePolicy.effective_paths],
    prohibited_changes: [],
    active_repair_round: null,
    server_cancel_confirmed: false,
    provider_sessions: {},
    last_event_seq: 0,
    steps: [],
    events: [],
    pending_controls: [],
    pending_memory_writes: [],
    parallel_subtasks: [],
    pending_resume: null,
    pending_server_cancel: null,
    pending_completion: null,
    delivery_report: null,
    started_at: nowIso,
    updated_at: nowIso,
    completed_at: null,
  };
  if (config.restricted_transport==='online_proposal') {
    const report=restrictedPreflight(config,{template,implementer:input.implementer_role,overrides:journal.role_overrides,
      environmentReady:!!conn,connectionReady:false,authorized:false});
    journal.state='waiting_input';
    journal.waiting_reason='联网隔离能力不支持，未派发、未写入';
    appendRunEvent(journal,'run.preflight_blocked','local_executor',{blockers:report.blockers});
    saveRunJournal(input.cwd,journal);
    return {run_id:runId,status:journal.state,template,already_active:false,preflight:preflightFacts(journal)};
  }
  saveRunJournal(input.cwd, journal);

  if (opts.spawnWorker !== false) {
    const args = [
      'exec',
      '--cwd', resolve(input.cwd),
      '--run-id', runId,
      '--change-id', input.change_id,
      '--template', template,
    ];
    if (input.implementer_role) args.push('--implementer', input.implementer_role);
    if (input.expected_requirement_version !== undefined) {
      args.push('--expected-requirement-version', String(input.expected_requirement_version));
    }
    if (input.allow_dirty_base) args.push('--allow-dirty');
    if (input.config_path) args.push('--config', input.config_path);
    spawnDetachedCli(input.cwd, runId, args, opts.token);
  }

  return {
    run_id: runId,
    status: 'queued',
    template,
    already_active: false,
  };
}

export function getLocalRunStatus(cwd: string, runId?: string, sinceSeq = 0, connection?: ReturnType<typeof readConnection>) {
  connection ??= existsSync(resolve(cwd, '.switchboard/connection.json')) ? readConnection(cwd) : undefined;
  if (!runId) {
    const runs = listLocalRunJournals(cwd).filter(run => connection ? matchesRunConnection(run, connection) : !run.server_url);
    return {
      runs: runs.slice(0, 20).map(r => ({
        run_id: r.run_id,
        change_id: r.change_id,
        template: r.template,
        state: r.state,
        run_epoch: r.run_epoch,
        control_version: r.control_version,
        candidate_branch: r.candidate_branch,
        candidate_sha: r.candidate_sha,
        waiting_reason: r.waiting_reason,
        failure_reason: r.failure_reason,
        budget_usage: r.budget_usage,
        steps_count: r.steps.length,
        started_at: r.started_at,
        updated_at: r.updated_at,
      })),
    };
  }
  const journal = loadRunJournal(cwd, runId);
  if (journal && (connection ? !matchesRunConnection(journal, connection) : journal.server_url)) throw new Error('IDENTITY_MISMATCH');
  if (!journal) throw new Error(`RUN_NOT_FOUND: Run ${runId} was not found in local journals; 历史材料不可再取`);
  const terminal=['completed','cancelled','failed'].includes(journal.state);
  const wrote=journal.steps.some(s=>['implementing','repairing'].includes(s.phase));
  const config = loadOrchestrationConfig(cwd, journal.config_path);
  const controls = loadControlQueue(cwd, runId);
  const active = journal.steps.filter(s => s.status === 'running' && s.run_epoch === journal.run_epoch);
  const latest = journal.steps.at(-1);
  const progress = (s: OrchestrationRunJournal['steps'][number]) => ({
    step_id: s.id, phase: s.phase, role: s.role, status: s.status,
    actual_model: s.model_verified && !s.artifact_summary.reconnecting && s.phase !== 'testing' ? s.actual_model : null,
    last_verified_model: s.model_verified && s.phase !== 'testing' ? s.actual_model : null,
    reconnecting: s.status === 'running' && s.artifact_summary.reconnecting === true,
    observed_activity: s.artifact_summary.activity ?? null,
    last_activity_at: s.artifact_summary.last_activity_at ?? null,
    observed_at: s.artifact_summary.observed_at ?? s.completed_at ?? s.started_at,
    elapsed_ms: s.duration_ms ?? Math.max(0, Date.now() - Date.parse(s.started_at)),
    last_retry: s.artifact_summary.last_retry ?? null,
    failure_code: s.failure_code, suggestion: s.failure_code ? recoveryAdvice(s.failure_code) : null,
  });
  return {
    run_id: journal.run_id,
    progress: (active.length ? active : latest ? [latest] : []).map(progress),
    retries: journal.events.filter(e => e.event_type === 'step.retry').map(e => ({ ...e.payload, at: e.created_at })),
    project_id: journal.project_id,
    change_id: journal.change_id,
    template: journal.template,
    state: journal.state,
    restricted_transport:journal.restricted_transport,
    preflight:preflightFacts(journal),
    sync_pending:!localPreflightOnly(journal) && (!!journal.pending_completion || journal.events.some(e=>!e.synced)),
    legacy_diagnosis:journal.acceptance_contract || localPreflightOnly(journal) ? undefined : {
      acceptance_version:1,history_verified:false,requires_confirmation:!terminal,
      reusable:journal.steps.filter(s=>s.status==='completed').map(s=>s.phase),
      reusable_as:'仅供追溯；定义变化后不沿用批准', missing:['policy_interval','rule_bindings'],
      affected_permissions:['merge','push','workspace_write'], candidate_sha:journal.candidate_sha,
      estimated_model_tasks:terminal || wrote ? 0 : ({standard:4,quick_fix:3,audit_only:1,parallel_split:null})[journal.template],
      action:terminal?'保留原版本':wrote?'历史不可追认；升级仅记录缺口，受控重做需另行决定':'原会话明确确认并重新验证',
    },
    run_epoch: journal.run_epoch,
    control_version: journal.control_version,
    requirement_version: journal.requirement_version,
    candidate_branch: journal.candidate_branch,
    candidate_sha: journal.candidate_sha,
    waiting_reason: journal.waiting_reason,
    failure_reason: journal.failure_reason,
    budget: journal.budget,
    stop_unconfirmed: hasUnconfirmedStop(journal),
    read_only_check_pending: !!journal.read_only_fingerprint,
    budget_usage: journal.budget_usage,
    evidence_collection:{rounds:journal.collections?.length ?? 0, remaining:Math.max(0,(config.evidence_limits?.max_rounds ?? 2)-(journal.collections?.length ?? 0)),
      result:journal.collections?.at(-1)?.result ?? null, material:journal.collections?.at(-1)?.material ?? null},
    role_overrides: journal.role_overrides,
    controls: controls.map(c => ({
      id: c.id,
      action: c.action,
      status: c.status,
      status_reason: c.status_reason ?? null,
      created_at: c.created_at,
      applied_at: c.applied_at ?? null,
    })),
    pending_memory_writes: journal.pending_memory_writes.filter(m => !m.synced).length,
    steps: journal.steps.map(s => ({
      id: s.id,
      run_epoch: s.run_epoch,
      phase: s.phase,
      attempt: s.attempt,
      subtask_id: s.subtask_id,
      role: s.role,
      provider_id: s.provider_id,
      requested_model: s.requested_model,
      actual_model: s.actual_model,
      model_verified: s.model_verified,
      status: s.status,
      candidate_sha: s.candidate_sha,
      duration_ms: s.duration_ms,
      usage: s.usage,
      failure_code: s.failure_code,
      failure_message: s.failure_message,
    })),
    events: journal.events.filter(e => e.seq > sinceSeq),
    delivery_report: journal.delivery_report,
    config_summary: sanitizeConfigForWeb(config),
  };
}

/**
 * Enqueues a control command into the dedicated `<runId>.controls.json` queue (never overwriting the executor's journal!).
 * For `resume` when the previous executor process has exited, actually launches a recovery executor process (F5).
 */
// Human acknowledgement only. Never invoked by automatic recovery or by a bridge tool.
export function confirmLocalStop(cwd: string, runId: string, version: number) {
  if (isOrchestrationSubagentProcess()) throw new Error('POLICY_BLOCKED');
  const unlock = lockRunJournal(cwd, 'run-' + runId);
  try {
    const j = loadRunJournal(cwd, runId);
    if (!j) throw new Error('RUN_NOT_FOUND');
    assertRunIdentity(cwd, j);
    if (j.control_version !== version) throw new Error('STALE_CONTROL_VERSION');
    if (isPidAlive(j.owner_pid) || !hasUnconfirmedStop(j)) throw new Error('STOP_CONFIRMATION_NOT_ALLOWED');
    j.stop_unconfirmed = false;
    if (j.pending_server_cancel) j.pending_server_cancel.writer_stop_confirmed = true;
    j.state = j.pending_server_cancel ? 'cancelling' : 'recovery_required';
    j.waiting_reason = '用户已核实旧进程停止，等待' + (j.pending_server_cancel ? '取消对账' : '手动恢复');
    appendRunEvent(j, 'control.stop_confirmed', 'user_control', { control_version: version });
    saveRunJournal(cwd, j);
    return { run_id: runId, state: j.state, next: j.pending_server_cancel ? 'sync-cancel' : 'resume' };
  } finally { unlock(); }
}

export function applyLocalRunControl(input: LocalRunControlInput) {
  if (isOrchestrationSubagentProcess()) {
    throw new Error('POLICY_BLOCKED: Subagents are forbidden from invoking orchestration control actions');
  }

  if (input.action!=='cancel' && loadRunJournal(input.cwd,input.run_id)?.restricted_transport==='online_proposal') {
    throw new Error('POLICY_BLOCKED: online_proposal 暂不支持恢复或改换模式');
  }
  if (input.action==='correct' && input.correction?.acceptance_contract) {
    const prior=loadRunJournal(input.cwd,input.run_id);
    if (!prior?.acceptance_contract && (!input.correction.confirm_upgrade || !input.reason?.trim() || !input.correction.conversation_key)) {
      throw new Error('UPGRADE_CONFIRMATION_REQUIRED: 先查看旧运行诊断，再由原对话确认');
    }
  }
  const { journal, command, duplicate } = enqueueRunControlCommand(input.cwd, input.run_id, {
    id: input.request_id,
    action: input.action,
    expected_control_version: input.expected_control_version,
    admin_reply: input.admin_reply,
    admin_snapshot: input.admin_snapshot,
    reason: input.reason,
    correction: input.correction
      ? { ...input.correction, replan: input.correction.replan ?? true }
      : undefined,
    role_override: input.role_override,
    created_at: new Date().toISOString(),
    status: 'accepted',
    applied: false,
  });

  const ownerAlive = isPidAlive(journal.owner_pid);
  let cancelSyncSpawned = false;

  // Only mutate journal directly if NO live executor process owns it!
  if (!ownerAlive && !duplicate) {
    if (input.action === 'cancel' && ['queued', 'paused', 'waiting_input', 'recovery_required', 'cancelling', 'finalizing'].includes(journal.state)) {
      const reason = input.reason ?? 'Cancelled by user';
      // R27: Executor PID disappearing does NOT prove an unconfirmed writer subprocess stopped!
      // NEVER overwrite `writer_stop_confirmed === false` or downgrade `recovery_required` on repeated cancel.
      if (hasUnconfirmedStop(journal)) {
        const msg = 'Cannot complete cancellation: previous cancel left local writer stop unconfirmed; inspect processes and worktree before reconciling.';
        journal.state = 'recovery_required';
        journal.waiting_reason = journal.waiting_reason ?? msg;
        markControlCommandOutcome(input.cwd, journal.run_id, command.id, 'rejected', msg);
        saveRunJournal(input.cwd, journal);
        return {
          run_id: journal.run_id,
          state: journal.state,
          control_version: journal.control_version,
          queued_control_id: command.id,
          control_status: 'rejected' as const,
          duplicate,
          cancel_sync_spawned: false,
          resumed_worker_spawned: false,
        };
      }
      // R18: Determine server registration from persisted journal metadata, NEVER by guessing from connection.json parse errors!
      const wasRegisteredOnServer = isRunServerRegistered(journal);
      if (wasRegisteredOnServer) {
        // R07 + R18 + R27: Do NOT claim final `cancelled` until the server confirms, and preserve any existing stable cancel request_id!
        const existingPending = journal.pending_server_cancel;
        journal.control_version += 1;
        journal.state = 'cancelling';
        journal.server_cancel_confirmed = false;
        journal.waiting_reason = `Cancellation pending server sync: ${reason}`;
        journal.pending_server_cancel = {
          request_id: existingPending?.request_id ?? input.request_id,
          reason: existingPending?.reason ?? reason,
          target_run_epoch: existingPending?.target_run_epoch ?? (journal.confirmed_server_epoch ?? journal.run_epoch),
          target_control_version: existingPending?.target_control_version ?? journal.control_version,
          writer_stop_confirmed: true,
          created_at: existingPending?.created_at ?? new Date().toISOString(),
        };
        saveRunJournal(input.cwd, journal);
        if (input.spawnWorker !== false && process.env.SWITCHBOARD_ORCH_NO_SPAWN !== '1') {
          spawnDetachedCli(input.cwd, journal.run_id, [
            'sync-cancel',
            '--cwd', resolve(input.cwd),
            '--run-id', journal.run_id,
          ], input.token);
          cancelSyncSpawned = true;
        }
      } else {
        journal.control_version += 1;
        journal.state = 'cancelled';
        journal.server_cancel_confirmed = true;
        journal.waiting_reason = reason;
        journal.completed_at = new Date().toISOString();
        saveRunJournal(input.cwd, journal);
      }
    } else if (input.action === 'switch_role_model' && input.role_override && ['queued', 'paused', 'waiting_input'].includes(journal.state)) {
      journal.control_version += 1;
      journal.role_overrides[input.role_override.role] = input.role_override.model_profile;
      saveRunJournal(input.cwd, journal);
    } else if (input.action === 'resume' && ['paused', 'waiting_input', 'recovery_required', 'finalizing'].includes(journal.state)) {
      // F5: Actually launch a recovery executor process instead of leaving an orphaned queued resume command!
      if (input.spawnWorker !== false && process.env.SWITCHBOARD_ORCH_NO_SPAWN !== '1') {
        const resumeArgs = [
          'resume',
          '--cwd', resolve(input.cwd),
          '--run-id', journal.run_id,
        ];
        if (journal.config_path) resumeArgs.push('--config', journal.config_path);
        spawnDetachedCli(input.cwd, journal.run_id, resumeArgs, input.token);
      }
    }
  }

  return {
    run_id: journal.run_id,
    state: journal.state,
    control_version: journal.control_version,
    queued_control_id: command.id,
    control_status: command.status,
    duplicate,
    cancel_sync_spawned: cancelSyncSpawned,
    resumed_worker_spawned: !ownerAlive && input.action === 'resume' && input.spawnWorker !== false && process.env.SWITCHBOARD_ORCH_NO_SPAWN !== '1',
  };
}
