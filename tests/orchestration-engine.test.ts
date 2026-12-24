import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { canAsk, reviewQuestion } from '../src/client/review-question.js';
import { defineAcceptance } from '../src/domain/acceptance.js';
import { AntigravityACPAdapter } from '../src/adapter/antigravity.js';
import { CodexAppServerAdapter } from '../src/adapter/codex-orchestration.js';
import { CompanyGPTAPIAdapter } from '../src/adapter/company-gpt.js';
import { createDefaultOrchestrationConfig, intersectWriteScopes } from '../src/orchestration/config.js';
import { OrchestrationEngine } from '../src/orchestration/engine.js';
import { applyLocalRunControl, confirmLocalStop, getLocalRunStatus } from '../src/orchestration/controller.js';
import { enqueueRunControlCommand, loadRunJournal, saveRunJournal } from '../src/orchestration/journal.js';
import { detectParallelScopeOverlaps, integrateParallelBranches } from '../src/orchestration/parallel.js';
import type {
  AdapterAvailability,
  AdapterCapabilities,
  AdapterInstallStatus,
  AdapterSessionHandle,
  AgentAdapter,
  CreateSessionOptions,
  DiscoveredModel,
  RequirementSnapshot,
  RunTaskInput,
  RunTaskResult,
} from '../src/orchestration/types.js';
import { createRunWorktree, inspectRepoBaseline } from '../src/orchestration/workspace.js';

const MOCK_ACP = resolve('tests/helpers/mock-acp-server.mjs');
const MOCK_CODEX = resolve('tests/helpers/mock-codex-server.mjs');

function makeTempRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'switchboard-orch-eng-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  mkdirSync(join(dir, 'src'), { recursive: true });
  mkdirSync(join(dir, 'public'), { recursive: true });
  writeFileSync(join(dir, 'src', 'app.ts'), 'export const fixed = false;\n', 'utf8');
  writeFileSync(join(dir, 'public', 'ui.js'), 'export const uiReady = false;\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir });
  return dir;
}

function makeRequirement(projectId = randomUUID(), goalId = randomUUID(), changeId = randomUUID()): RequirementSnapshot {
  return {
    project_id: projectId,
    goal_id: goalId,
    change_id: changeId,
    title: 'Fix login timeout',
    objective: 'Fix timeout while keeping existing API compatible',
    acceptance: [{ index: 0, text: 'src/app.ts exports fixed = true and tests pass' }],
    prohibited_changes: ['Do not break existing API'],
    allowed_write_paths: ['src', 'public'],
    requirement_version: 1,
    related_work_ids: [],
    relevant_feedback: [],
  };
}

class ScriptedAdapter implements AgentAdapter {
  public readonly kind: 'antigravity_acp' | 'codex_app_server';
  public calls = 0;
  private sessions = new Map<string, CreateSessionOptions>();

  constructor(
    public readonly providerId: string,
    kind: 'antigravity_acp' | 'codex_app_server',
    private readonly handler: (opts: CreateSessionOptions, input: RunTaskInput, callIndex: number) => Promise<RunTaskResult> | RunTaskResult,
  ) {
    this.kind = kind;
  }

  async detectInstalled(): Promise<AdapterInstallStatus> { return { installed: true }; }
  async checkAvailability(): Promise<AdapterAvailability> { return { available: true, authenticated: true }; }
  async listModels(): Promise<DiscoveredModel[]> { return []; }
  getCapabilities(): AdapterCapabilities {
    return {
      provider_id: this.providerId, kind: this.kind, protocol: 'scripted',
      supports_model_discovery: true, supports_model_selection: true, supports_reasoning_effort: false,
      supports_read_only_enforcement: true, supports_permission_callbacks: true, supports_interrupt: true,
      supports_session_resume: false, supports_usage_reporting: true, supports_workspace_write: true, limitations: [],
    };
  }
  async createSession(options: CreateSessionOptions): Promise<AdapterSessionHandle> {
    const id = `s-${randomUUID()}`;
    this.sessions.set(id, options);
    return {
      session_id: id, provider_id: this.providerId, kind: this.kind, role: options.role,
      access_mode: options.access_mode, cwd: options.cwd, requested_model: options.requested_model,
      actual_model: options.requested_model, model_verified: true, resumable: false, created_at: new Date().toISOString(),
    };
  }
  async selectModel(session: AdapterSessionHandle, modelId: string): Promise<AdapterSessionHandle> {
    return { ...session, requested_model: modelId, actual_model: modelId, model_verified: true };
  }
  async runTask(session: AdapterSessionHandle, input: RunTaskInput): Promise<RunTaskResult> {
    const opts = this.sessions.get(session.session_id)!;
    this.calls++;
    return this.handler(opts, input, this.calls);
  }
  async interrupt(): Promise<void> {}
  async resumeSession(session: AdapterSessionHandle): Promise<AdapterSessionHandle> { return session; }
  async closeSession(session: AdapterSessionHandle): Promise<void> { this.sessions.delete(session.session_id); }
  async dispose(): Promise<void> { this.sessions.clear(); }
}

function makeTestConfig() {
  const cfg = createDefaultOrchestrationConfig();
  cfg.enabled = true;
  cfg.test_commands = [
    {
      id: 'unit',
      label: 'Check fixed flag',
      command: process.execPath,
      args: ['-e', 'const fs=require("fs"); if(!fs.readFileSync("src/app.ts","utf8").includes("fixed = true")) process.exit(1); console.log("OK");'],
      timeout_seconds: 15,
      env_allowlist: [],
    },
  ];
  cfg.default_test_command_ids = ['unit'];
  return cfg;
}

describe('真实协议故障回归（仅模拟子进程）', () => {
  it('只读追问携带前文并计入预算，不生成步骤或恢复任务，最后一次额度留给复审',async()=>{
    const repo=makeTempRepo(),config=makeTestConfig(),requirement=makeRequirement();
    config.test_commands[0]!.args=['--version'];
    const reviewer=new ScriptedAdapter('codex','codex_app_server',(opt,input)=>{
      const sha=input.prompt.match(/CANDIDATE_SHA: +([0-9a-f]+)/i)?.[1];
      return {status:'completed',actual_model:opt.requested_model,model_verified:true,usage:null,duration_ms:1,events_count:1,
        final_text:JSON.stringify({verdict:'needs_input',reviewed_sha:sha,summary:'需要确认',questions_for_user:['兼容吗？']})};
    });
    const engine=new OrchestrationEngine(config,{codex:reviewer});
    try {
      const {journal}=await engine.run({repoRoot:repo,requirement,template:'audit_only'});
      writeFileSync(join(repo,'.switchboard','orchestration.json'),JSON.stringify(config));
      const current=loadRunJournal(repo,journal.run_id)!;
      current.owner_pid=0;
      current.budget_usage.model_tasks=config.budgets.max_model_tasks-2;
      saveRunJournal(repo,current);
      const j=loadRunJournal(repo,journal.run_id)!;
      vi.stubEnv('SWITCHBOARD_ADMIN_QUESTIONS','0');
      expect(canAsk(repo,j)).toBe(false);
      vi.stubEnv('SWITCHBOARD_ADMIN_QUESTIONS','1');
      expect(canAsk(repo,j)).toBe(true);
      const chat=new ScriptedAdapter('codex','codex_app_server',(opt,input)=>{
        expect(opt.access_mode).toBe('read_only');expect(opt.allowed_write_paths).toEqual([]);
        expect(input.prompt).toContain('旧客户端');expect(input.prompt).toContain('还有谁在用');
        return {status:'completed',actual_model:opt.requested_model,model_verified:true,usage:null,duration_ms:1,events_count:1,
          final_text:JSON.stringify({answer:'外部调用尚不确定'})};
      });
      expect(await reviewQuestion(repo,j,'还有谁在用？',[{kind:'reply',body:'旧客户端'}],()=>({codex:chat}))).toBe('外部调用尚不确定');
      const next=loadRunJournal(repo,journal.run_id)!;
      expect(next.state).toBe('waiting_input');expect(next.run_epoch).toBe(j.run_epoch);
      expect(next.steps).toEqual(j.steps);expect(next.budget_usage.model_tasks).toBe(j.budget_usage.model_tasks+1);
      expect(canAsk(repo,next)).toBe(false);expect(chat.calls).toBe(1);
    } finally {vi.unstubAllEnvs();await engine.dispose();rmSync(repo,{recursive:true,force:true});}
  });
  it('后台回复仅交给恢复轮次，重新执行代码审查而非直接通过', async () => {
    const repo=makeTempRepo(), config=makeTestConfig(), requirement=makeRequirement();
    config.test_commands[0]!.args=['-e','process.exit(0)'];
    const prompts:string[]=[];
    const reviewer=new ScriptedAdapter('codex','codex_app_server',(opt,input)=>{
      prompts.push(input.prompt);
      const sha=input.prompt.match(/CANDIDATE_SHA: +([0-9a-f]+)/i)?.[1];
      return {status:'completed',actual_model:opt.requested_model,model_verified:true,usage:null,duration_ms:1,events_count:1,
        final_text:JSON.stringify({verdict:'needs_input',reviewed_sha:sha,summary:'需要确认',questions_for_user:['兼容旧接口吗？']})};
    });
    const engine=new OrchestrationEngine(config,{codex:reviewer,antigravity:reviewer});
    try {
      const {journal}=await engine.run({repoRoot:repo,requirement,template:'audit_only'});
      expect(journal.state).toBe('waiting_input');
      expect(prompts).toHaveLength(1);
      applyLocalRunControl({cwd:repo,run_id:journal.run_id,action:'resume',expected_control_version:journal.control_version,
        admin_snapshot:{epoch:journal.run_epoch,goal:journal.requirement_version,task:journal.task_definition_version,
          state:journal.state,candidate:journal.candidate_sha},request_id:randomUUID(),admin_reply:'兼容旧接口',spawnWorker:false});
      const next=await engine.resume({repoRoot:repo,runId:journal.run_id,requirement});
      expect(prompts).toHaveLength(2);
      expect(prompts[1]).toContain('兼容旧接口');
      expect(next.journal.waiting_reason).toMatch(/^重复提问/);
      expect(next.journal.state).toBe('waiting_input');
      expect(next.journal.steps.at(-1)?.artifact_summary.verdict).toBe('needs_input');
    } finally { await engine.dispose(); rmSync(repo,{recursive:true,force:true}); }
  });
  it('A10：受限任务显式撤销所有写入授权时不能恢复为旧范围',async()=>{
    const repo=makeTempRepo(),cfg=makeTestConfig(),requirement=makeRequirement();
    requirement.acceptance_contract=defineAcceptance(['功能'],'本地候选',undefined,['src'])!;
    cfg.providers.antigravity!.isolated_stdio_module=MOCK_ACP;
    cfg.providers.codex!.isolated_stdio_module=MOCK_CODEX;
    const engine=new OrchestrationEngine(cfg);
    try {
      const {journal}=await engine.run({repoRoot:repo,requirement,afterStepHook(phase,j){
        if (phase==='planning' && j.control_version===1) enqueueRunControlCommand(repo,j.run_id,{
          id:randomUUID(),action:'correct',expected_control_version:1,reason:'撤销本次写入授权',
          correction:{allowed_write_paths:[],replan:true},created_at:new Date().toISOString(),applied:false,
        });
      }});
      expect(journal.scope_policy?.authorized_paths).toEqual([]);
      expect(journal.state).toBe('waiting_input');
      const {journal:next}=await engine.resume({repoRoot:repo,runId:journal.run_id,requirement});
      expect(next.steps.some(s=>s.phase==='implementing')).toBe(false);
      expect(next.allowed_write_paths).toEqual([]);
    } finally { await engine.dispose(); rmSync(repo,{recursive:true,force:true}); }
  });
  it('A04：被拒工具产生独立的脱敏事实，不产生已发生的违规',async()=>{
    const repo=makeTempRepo(),cfg=makeTestConfig(),requirement=makeRequirement();
    requirement.objective='deny_probe';
    requirement.acceptance_contract=defineAcceptance(['功能'],'本地候选',undefined,['src'])!;
    cfg.providers.antigravity!.isolated_stdio_module=MOCK_ACP;
    cfg.providers.codex!.isolated_stdio_module=MOCK_CODEX;
    cfg.resilience.backoff_ms=400;
    const engine=new OrchestrationEngine(cfg);
    try {
      const {journal}=await engine.run({repoRoot:repo,requirement});
      expect(journal.state).not.toBe('completed');
      const denied=journal.events.filter(e=>e.event_type==='policy.denied');
      expect(denied.length).toBeGreaterThan(0);
      expect(denied[0]?.payload.step_id).toBe(journal.steps[0]?.id);
      expect(JSON.stringify(denied)).not.toContain('/tmp/x');
      expect(journal.events.some(e=>e.event_type==='policy.violated')).toBe(false);
    } finally { await engine.dispose(); rmSync(repo,{recursive:true,force:true}); }
  });
  it.each(['start','audit','violated','external','unknown','wrong_epoch'])('A04/A08/A10：审计通过仍须核对 %s',async fault=>{
    const repo=makeTempRepo(), cfg=makeTestConfig(), requirement=makeRequirement();
    requirement.acceptance_contract=defineAcceptance(['功能'],'本地候选',undefined,['src'])!;
    cfg.providers.antigravity!.isolated_stdio_module=MOCK_ACP;
    cfg.providers.codex!.isolated_stdio_module=MOCK_CODEX;
    const engine=new OrchestrationEngine(cfg);
    try {
      const {journal:j}=await engine.run({repoRoot:repo,requirement,afterStepHook(phase,run){
        if (phase!=='code_review') return;
        const evidence=run.evidence!.find(e=>e.summary==='no_push')!;
        if (fault==='violated' || fault==='unknown') evidence.judgment=fault;
        else if (fault==='wrong_epoch') evidence.run_epoch++;
        else if (fault==='external') execFileSync('git',['commit','--allow-empty','-m','external'],{cwd:repo});
        else run.events=run.events.filter(e=>e.event_type!=='policy.'+fault);
      }});
      expect(j.steps.at(-1)?.phase).toBe('code_review');
      expect(j.state).toBe(fault==='violated'?'failed':'waiting_input');
      expect(j.events.filter(e=>e.event_type==='policy.violated')).toHaveLength(fault==='violated'?1:0);
      expect(j.failure_reason ?? j.waiting_reason).toContain(fault==='external'?'无法归因':fault==='violated'?'已确认违反':'缺少历史证据');
    } finally { await engine.dispose(); rmSync(repo,{recursive:true,force:true}); }
  });
  it.each(['audit_only','quick_fix','parallel_split'] as const)('T21/A16：受限 %s',async template=>{
    const repo=makeTempRepo(), cfg=makeTestConfig(), requirement=makeRequirement();
    requirement.acceptance_contract=defineAcceptance(['功能'],'本地候选',undefined,template==='audit_only'?[]:['src'])!;
    cfg.providers.antigravity!.isolated_stdio_module=MOCK_ACP;
    cfg.providers.codex!.isolated_stdio_module=MOCK_CODEX;
    if (template==='audit_only') cfg.test_commands[0]!.args=['-e','if (!require("fs").existsSync("src/app.ts")) process.exit(1)'];
    const engine=new OrchestrationEngine(cfg);
    try {
      const {journal:j}=await engine.run({repoRoot:repo,requirement,template});
      const expected={audit_only:['testing','code_review'],quick_fix:['planning','implementing','testing','code_review'],parallel_split:[]};
      expect(j.steps.map(s=>s.phase),j.waiting_reason ?? '').toEqual(expected[template]);
      expect(j.state).toBe(template==='quick_fix'?'completed':'waiting_input');
      if(template==='parallel_split') expect(j.waiting_reason).toContain('并行');
    } finally { await engine.dispose(); rmSync(repo,{recursive:true,force:true}); }
  });
  it('R05: online selection cannot fall back to an installed offline module or an ordinary session', async () => {
    const repo = makeTempRepo(), cfg = makeTestConfig(), requirement = makeRequirement();
    Object.assign(cfg, { restricted_transport:'online_proposal' });
    cfg.providers.antigravity!.isolated_stdio_module = MOCK_ACP;
    cfg.providers.codex!.isolated_stdio_module = MOCK_CODEX;
    const engine = new OrchestrationEngine(cfg);
    try {
      const { journal } = await engine.run({repoRoot:repo, requirement});
      expect(journal.budget_usage.model_tasks).toBe(0);
      expect(journal.waiting_reason).toContain('egress_policy_unavailable');
      expect(journal.worktree_path).toBeFalsy();
      expect(journal.candidate_sha).toBeNull();
      const other = new OrchestrationEngine(makeTestConfig());
      try {
        await expect(other.resume({repoRoot:repo,runId:journal.run_id})).rejects.toThrow(/transport/);
      } finally { await other.dispose(); }
    } finally { await engine.dispose(); rmSync(repo,{recursive:true,force:true}); }
  });
  it('B01: checks all required providers before planning or creating a worktree', async () => {
    const repo = makeTempRepo(), cfg = makeTestConfig(), requirement = makeRequirement();
    requirement.acceptance_contract = defineAcceptance(['功能'],'本地候选',undefined,['src'])!;
    cfg.providers.antigravity!.isolated_stdio_module = MOCK_ACP;
    requirement.objective = 'manifest_probe';
    const engine = new OrchestrationEngine(cfg);
    try {
      const { journal } = await engine.run({ repoRoot: repo, requirement });
      expect(journal.budget_usage.model_tasks).toBe(0);
      expect(journal.waiting_reason).toContain('auditor');
      expect(journal.worktree_path).toBeFalsy();
      expect(execFileSync('git',['branch','--list','codex/run-*'],{cwd:repo,encoding:'utf8'})).toBe('');
    } finally { await engine.dispose(); rmSync(repo,{recursive:true,force:true}); }
  });
  it('A03：缺少强制隔离能力，派发次数为零', async () => {
    const repo = makeTempRepo();
    const requirement = makeRequirement();
    requirement.acceptance_contract = defineAcceptance(['功能'],'本地候选',undefined,['src'])!;
    const mock = new ScriptedAdapter('antigravity','antigravity_acp',()=>{ throw new Error('不应派发'); });
    const engine = new OrchestrationEngine(makeTestConfig(),{ antigravity:mock });
    try {
      const { journal } = await engine.run({repoRoot:repo,requirement});
      expect(journal.waiting_reason).toContain('隔离');
      expect(mock.calls).toBe(0);
    } finally { await engine.dispose(); rmSync(repo,{recursive:true,force:true}); }
  });
  it.each(['manifest_probe','manifest_probe repeat_probe','violation_probe','budget_manifest_probe'])('A06/A07/A08/A09：%s',async objective=>{
    const repo=makeTempRepo(), cfg=makeTestConfig(), requirement=makeRequirement();
    requirement.objective=objective;
    requirement.acceptance_contract=defineAcceptance(['功能'],'本地候选',undefined,['src'])!;
    cfg.providers.antigravity!.isolated_stdio_module=MOCK_ACP;
    cfg.providers.codex!.isolated_stdio_module=MOCK_CODEX;
    if (objective.startsWith('budget')) cfg.evidence_limits={max_rounds:0,max_seconds:10};
    const engine=new OrchestrationEngine(cfg);
    try {
      const {journal:j}=await engine.run({repoRoot:repo,requirement});
      const collect=objective.startsWith('manifest');
      expect(j.steps.map(s=>s.phase),j.waiting_reason ?? '').toEqual(['planning','plan_review','implementing','testing','code_review',...(collect?['code_review']:[])]);
      expect(j.collections?.length ?? 0).toBe(collect?1:0);
      if (objective==='manifest_probe') expect(j.state,j.waiting_reason ?? '').toBe('completed');
      else {
        expect(j.state).toBe('waiting_input');
        const {journal:next}=await engine.resume({repoRoot:repo,runId:j.run_id,requirement});
        expect(next.budget_usage.model_tasks).toBe(j.budget_usage.model_tasks);
      }
    } finally { await engine.dispose(); rmSync(repo,{recursive:true,force:true}); }
  });
  it('A15：旧版三项共用 unit，恢复不能为同一缺口重复支付审计预算', async () => {
    const repo = makeTempRepo();
    const cfg = makeTestConfig();
    cfg.test_commands[0]!.covers_all_criteria = true;
    const requirement = makeRequirement();
    requirement.acceptance = ['新增 clamp', '补充测试', '保持兼容'].map((text,index) => ({ text,index }));
    const engine = new OrchestrationEngine(cfg, {
      antigravity: new AntigravityACPAdapter({ binary: process.execPath, args: [MOCK_ACP], env: {
        MOCK_ACP_EDIT_FILE: 'src/app.ts', MOCK_ACP_EDIT_CONTENT: 'export const fixed = true;',
      } }),
      codex: new CodexAppServerAdapter({ binary: process.execPath, args: [MOCK_CODEX], env: { MOCK_CODEX_SCENARIO: 'legacy_gap' } }),
    });
    try {
      const { journal: first } = await engine.run({ repoRoot: repo, requirement });
      expect(getLocalRunStatus(repo,first.run_id)).toMatchObject({legacy_diagnosis:{history_verified:false,estimated_model_tasks:0}});
      expect(first.state).toBe('waiting_input');
      expect(first.steps.find(s => s.phase === 'testing')?.artifact_summary.criteria_evidence).toMatchObject(
        [0,1,2].map(criterion_index => ({ criterion_index, command_id: 'unit', passed: true })));
      const { journal } = await engine.resume({ repoRoot: repo, runId: first.run_id, requirement });
      expect(journal.steps.map(s => s.phase)).toEqual(['planning','plan_review','implementing','testing','code_review']);
      expect([first.budget_usage.model_tasks,journal.budget_usage.model_tasks,journal.state]).toEqual([4,4,'waiting_input']);
    } finally { await engine.dispose(); rmSync(repo, { recursive: true, force: true }); }
  });
  it('T01：旧版三项输入出现限制时不得进入普通工作树', async()=>{
    const repo=makeTempRepo(),requirement=makeRequirement();
    requirement.acceptance=['新增 clamp','补充测试','不合并、不推送'].map((text,index)=>({text,index}));
    const mock=new ScriptedAdapter('antigravity','antigravity_acp',()=>{throw new Error('不得派发');});
    const engine=new OrchestrationEngine(makeTestConfig(),{antigravity:mock});
    try {
      const {journal}=await engine.run({repoRoot:repo,requirement});
      expect(journal.waiting_reason).toContain('v2');
      expect(journal.steps).toHaveLength(0);
    } finally { await engine.dispose();rmSync(repo,{recursive:true,force:true}); }
  });
  it.each(['停机未确认', '只读残留'])('%s：换执行器也不能绕过原运行保护', async mode => {
    const repo = makeTempRepo();
    const cfg = makeTestConfig();
    cfg.resilience.max_retries = 0;
    const requirement = makeRequirement();
    const mock = new ScriptedAdapter('antigravity', 'antigravity_acp', opts => {
      if (mode === '只读残留') writeFileSync(join(opts.cwd, 'src/extra.ts'), '// unexpected');
      throw new Error('unexpected EOF');
    });
    if (mode === '停机未确认') mock.dispose = async () => { throw new Error('STOP_UNCONFIRMED'); };
    const engine = new OrchestrationEngine(cfg, { antigravity: mock });
    const next = new OrchestrationEngine(cfg, { antigravity: mock });
    try {
      const { journal: j } = await engine.run({ repoRoot: repo, requirement });
      expect(j.steps[0]?.failure_code).toBe('policy_blocked');
      if (mode === '停机未确认') {
        expect(j.state).toBe('recovery_required');
        expect(() => applyLocalRunControl({ cwd: repo, run_id: j.run_id, action: 'resume', spawnWorker: false,
          request_id: randomUUID(), expected_control_version: j.control_version })).toThrow(/STOP_UNCONFIRMED/);
      }
      await expect(next.resume({ repoRoot: repo, runId: j.run_id, requirement })).rejects.toThrow(/STOP_UNCONFIRMED|只读/);
      expect(mock.calls).toBe(1);
      expect(loadRunJournal(repo, j.run_id)?.run_epoch).toBe(j.run_epoch);
      if (mode === '停机未确认') {
        expect(applyLocalRunControl({ cwd: repo, run_id: j.run_id, action: 'cancel', spawnWorker: false,
          request_id: randomUUID(), expected_control_version: j.control_version }).control_status).toBe('rejected');
        expect(() => confirmLocalStop(repo, j.run_id, j.control_version + 1)).toThrow(/STALE_CONTROL_VERSION/);
        expect(confirmLocalStop(repo, j.run_id, j.control_version).next).toBe('resume');
        expect(mock.calls).toBe(1);
      }
      if (mode === '只读残留') {
        rmSync(join(j.worktree_path!, 'src/extra.ts'));
        await next.resume({ repoRoot: repo, runId: j.run_id, requirement });
        expect(mock.calls).toBe(2);
      }
    } finally { await engine.dispose(); await next.dispose(); rmSync(repo, { recursive: true, force: true }); }
  });
  it('恢复后展示生效预算并保留变更记录', async () => {
    const repo = makeTempRepo();
    const cfg = makeTestConfig();
    cfg.budgets.max_model_tasks = 1;
    cfg.resilience.max_retries = 0;
    const requirement = makeRequirement();
    const mock = new ScriptedAdapter('antigravity', 'antigravity_acp', () => { throw new Error('unexpected EOF'); });
    const engine = new OrchestrationEngine(cfg, { antigravity: mock });
    try {
      const { journal: j } = await engine.run({ repoRoot: repo, requirement });
      cfg.budgets.max_model_tasks = 5;
      const { journal: updated } = await engine.resume({ repoRoot: repo, runId: j.run_id, requirement });
      expect(getLocalRunStatus(repo, j.run_id)).toMatchObject({ budget: { max_model_tasks: 5 }, budget_usage: { model_tasks: 2 } });
      expect(updated.events.filter(e => e.event_type === 'run.budget_changed')).toHaveLength(1);
    } finally { await engine.dispose(); rmSync(repo, { recursive: true, force: true }); }
  });
  async function pilot(fault: string, opts: { tasks?: number; stepMs?: number; retries?: number; control?: 'pause' | 'cancel'; workflowMs?: number } = {}) {
    const repo = makeTempRepo();
    const cfg = makeTestConfig();
    cfg.budgets.max_model_tasks = opts.tasks ?? 8;
    cfg.budgets.step_timeout_seconds = (opts.stepMs ?? 2500) / 1000;
    if (opts.workflowMs) cfg.budgets.max_minutes = opts.workflowMs / 60000;
    cfg.resilience = { ...cfg.resilience, first_response_ms: 350, idle_ms: 280, session_ms: fault.startsWith('slow') ? 140 : 1500,
      max_retries: opts.retries ?? 1, backoff_ms: opts.control ? 1200 : 80 };
    const log = join(repo, '.switchboard', 'mock-prompts');
    const engine = new OrchestrationEngine(cfg, {
      antigravity: new AntigravityACPAdapter({ binary: process.execPath, args: [MOCK_ACP], env: {
        MOCK_ACP_FAULT: fault, MOCK_ACP_ONCE: log + '.once', MOCK_ACP_PROMPT_LOG: log,
        MOCK_ACP_SESSION_DELAY: fault === 'slow' ? '300' : '0', MOCK_ACP_SCENARIO: fault === 'malformed' ? 'invalid_json_once' : 'ok',
        MOCK_ACP_EDIT_FILE: 'src/app.ts', MOCK_ACP_EDIT_CONTENT: 'export const fixed = true;',
      } }),
      codex: new CodexAppServerAdapter({ binary: process.execPath, args: [MOCK_CODEX], env: {
        MOCK_CODEX_ONCE: log + '.codex',
        MOCK_CODEX_SCENARIO: fault === 'active' ? 'stream_tools' : ['item_only','reset_once'].includes(fault) ? fault : 'audit_pass',
      } }),
    });
    const requirement = makeRequirement();
    const runId = randomUUID();
    const timer = opts.control && setInterval(() => {
      const j = loadRunJournal(repo, runId);
      if (!j?.events.some(e => e.event_type === 'step.retry')) return;
      clearInterval(timer!);
      enqueueRunControlCommand(repo, runId, { action: opts.control!, expected_control_version: j.control_version,
        id: randomUUID(), status: 'accepted', applied: false, created_at: new Date().toISOString() });
    }, 30);
    try {
      const first = await engine.run({ repoRoot: repo, runId, requirement });
      const resumed = first.journal.state === 'paused' ? await engine.resume({ repoRoot: repo, runId, requirement }) : undefined;
      const prompts = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(l => String(JSON.parse(l).prompt)) : [];
      return { j: first.journal, resumed: resumed?.journal, prompts,
        source: readFileSync(join(first.journal.worktree_path!, 'src/app.ts'), 'utf8') };
    } finally {
      if (timer) clearInterval(timer);
      await engine.dispose();
      rmSync(repo, { recursive: true, force: true });
    }
  }
  it('ACP 和 Codex 的有效工具事件延长空闲窗口，不记录工具内容', async () => {
    const { j } = await pilot('active');
    expect(j.state).toBe('completed');
    expect(j.events.filter(e => e.event_type === 'step.activity').length).toBeGreaterThan(1);
    expect(JSON.stringify(j)).not.toContain('SECRET_TOOL_TITLE');
  });
  it.each([['slow', 'session_timeout'], ['silent', 'first_response_timeout'], ['repeat', 'idle_timeout'], ['whitespace', 'first_response_timeout']])('%s 独立超时', async (fault, code) => {
    const { j } = await pilot(fault!, { retries: 0 });
    expect(j.steps[0]?.failure_code).toBe(code);
    expect(j.state).toBe('waiting_input');
  });
  it.each([['exit', 'process_crashed'], ['tool_failed', 'tool_failed'], ['eof', 'stream_eof'], ['empty', 'empty_response'], ['denied', 'permission_denied'], ['malformed', 'invalid_output']])('%s 保留上下文并准确分类', async (fault, code) => {
    const { j, prompts } = await pilot(fault!);
    expect(j.state).toBe('completed');
    expect(j.events.find(e => e.event_type === 'step.retry')?.payload.reason).toBe(code);
    expect(prompts[1]).toContain('src/app.ts exports fixed = true');
    expect(prompts[1]).toContain('verification_plan');
    expect(j.budget_usage.model_tasks).toBe(5);
    if (fault === 'malformed') expect(j.steps[0]?.usage).toMatchObject({ total_tokens: 330, requests: 2 });
    if (fault === 'eof') expect(j.steps[0]?.usage).toMatchObject({ requests: 2, unknown_usage_requests: 1 });
  });
  it('会话超时后成功重建，不重复计入未发出的模型请求', async () => {
    const { j } = await pilot('slow_once');
    expect(j.state).toBe('completed');
    expect(j.events.find(e => e.event_type === 'step.retry')?.payload.reason).toBe('session_timeout');
    expect(j.budget_usage.model_tasks).toBe(4);
  });
  it('只读角色实际改动工作树时阻止交付', async () => {
    const { j } = await pilot('read_mutation');
    expect(j.steps[0]?.failure_code).toBe('policy_blocked');
    expect(j.budget_usage.model_tasks).toBe(1);
  });
  it('写入后 EOF 不重复执行', async () => {
    const { j, source } = await pilot('writer_eof');
    expect(j.state).toBe('waiting_input');
    expect(source.match(/partial/g)).toHaveLength(1);
    expect(j.waiting_reason).toContain('stream_eof');
    expect(j.budget_usage.model_tasks).toBe(3);
  });
  it('写请求已派发且停机异常时，新的执行器不能重新派发写者', async () => {
    const repo = makeTempRepo();
    const requirement = makeRequirement();
    const cfg = makeTestConfig();
    const acp = new AntigravityACPAdapter({ binary: process.execPath, args: [MOCK_ACP], env: {
      MOCK_ACP_FAULT: 'writer_eof', MOCK_ACP_ONCE: join(repo, '.switchboard', 'writer-once'),
      MOCK_ACP_EDIT_FILE: 'src/app.ts', MOCK_ACP_EDIT_CONTENT: 'export const fixed = true;',
    } });
    const dispose = acp.dispose.bind(acp);
    const runTask = acp.runTask.bind(acp);
    let writes = 0;
    acp.runTask = async (s, ...args) => {
      if (s.access_mode === 'workspace_write') writes++;
      return runTask(s, ...args);
    };
    acp.dispose = async () => {
      await dispose();
      if (writes) throw new Error('STOP_UNCONFIRMED');
    };
    const adapters = { antigravity: acp, codex: new CodexAppServerAdapter({ binary: process.execPath, args: [MOCK_CODEX] }) };
    const engine = new OrchestrationEngine(cfg, adapters);
    const next = new OrchestrationEngine(cfg, adapters);
    try {
      const { journal: j } = await engine.run({ repoRoot: repo, requirement });
      expect(j.state).toBe('recovery_required');
      await expect(next.resume({ repoRoot: repo, runId: j.run_id, requirement })).rejects.toThrow(/STOP_UNCONFIRMED/);
      expect(writes).toBe(1);
    } finally { await engine.dispose(); await next.dispose(); rmSync(repo, { recursive: true, force: true }); }
  });
  it('Codex 连接重置后重建只读审查线程，单独的最终消息也能交付', async () => {
    const reset = await pilot('reset_once');
    expect(reset.j.state).toBe('completed');
    expect(reset.j.events.find(e => e.event_type === 'step.retry')?.payload.reason).toBe('network_error');
    expect(reset.j.budget_usage.model_tasks).toBe(5);
    expect((await pilot('item_only')).j.state).toBe('completed');
  });
  it('不突破调用预算', async () => {
    const { j, prompts } = await pilot('eof', { tasks: 1 });
    expect(prompts).toHaveLength(1);
    expect(j.waiting_reason).toContain('max_model_tasks');
  });
  it.each(['pause', 'cancel'] as const)('退避期间响应 %s', async control => {
    const { j, resumed } = await pilot('eof', { control });
    expect(j.state).toBe(control === 'pause' ? 'paused' : 'cancelled');
    expect(j.budget_usage.model_tasks).toBe(1);
    if (control === 'pause') {
      expect(resumed?.run_id).toBe(j.run_id);
      expect(resumed?.state).toBe('completed');
    }
  });
  it('有效活动也无法越过单步及工作流上限', async () => {
    expect((await pilot('active', { stepMs: 370 })).j.steps[0]?.failure_code).toBe('step_timeout');
    expect((await pilot('active', { workflowMs: 480 })).j.steps[0]?.failure_code).toBe('workflow_timeout');
  });
});

describe('OrchestrationEngine serial, audit/repair, SHA invalidation, parallel, and Company API', () => {
  it('测试环境故障暂停且不扣返修额度；恢复先复测，只有实际代码失败才返修', async () => {
    const repo = makeTempRepo();
    const cfg = makeTestConfig();
    const requirement = makeRequirement();
    const unit = cfg.test_commands[0]!;
    const check = unit.args;
    unit.args = ['-e', 'console.error("# Error [ERR_NO_TYPESCRIPT]: Node.js is not compiled with TypeScript support"); process.exit(1)'];
    const engine = new OrchestrationEngine(cfg, {
      antigravity: new AntigravityACPAdapter({ binary: process.execPath, args: [MOCK_ACP], env: {
        MOCK_ACP_EDIT_FILE: 'src/app.ts', MOCK_ACP_EDIT_CONTENT: 'export const fixed = 0;\n',
        MOCK_ACP_REPAIR_EDIT_CONTENT: 'export const fixed = true;\n',
      } }),
      codex: new CodexAppServerAdapter({ binary: process.execPath, args: [MOCK_CODEX], env: { MOCK_CODEX_SCENARIO: 'audit_pass' } }),
    });
    try {
      const { journal } = await engine.run({ repoRoot: repo, requirement });
      expect(journal.state).toBe('waiting_input');
      expect(journal.budget_usage.repairs).toBe(0);
      expect(journal.steps.at(-1)).toMatchObject({ phase: 'testing', status: 'failed', failure_code: 'test_environment' });
      expect(journal.waiting_reason).toMatch(/unit.*TypeScript/);
      const resume = () => engine.resume({ repoRoot: repo, requirement, runId: journal.run_id });
      unit.args = check;
      cfg.test_commands.push({ ...unit, id: 'runner', command: 'switchboard-nonexistent-test-binary', args: [] });
      cfg.default_test_command_ids.push('runner');
      const { journal: blocked } = await resume();
      expect(blocked.state).toBe('waiting_input');
      expect(blocked.waiting_reason).toContain('runner');
      expect(blocked.budget_usage.repairs).toBe(0);
      expect(blocked.budget_usage.model_tasks).toBe(journal.budget_usage.model_tasks);
      expect(blocked.active_repair_round).toBeNull();
      cfg.test_commands[1]!.command = process.execPath;
      cfg.test_commands[1]!.args = ['--version'];
      const { journal: done } = await resume();
      expect(done.state).toBe('completed');
      expect(done.budget_usage.repairs).toBe(1);
      expect(done.steps.map(s => s.phase)).toEqual([
        'planning', 'plan_review', 'implementing', 'testing', 'testing', 'testing', 'repairing', 'testing', 'code_review',
      ]);
      expect(done.steps.filter(s => s.phase === 'testing').slice(0, 3).every(s => s.candidate_sha === journal.candidate_sha)).toBe(true);
    } finally {
      await engine.dispose();
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('T02: executes full serial workflow via real mock ACP + Codex subprocesses in isolated worktree', async () => {
    const repo = makeTempRepo();
    try {
      const cfg = makeTestConfig();
      const acp = new AntigravityACPAdapter({
        binary: process.execPath,
        args: [MOCK_ACP],
        env: {
          MOCK_ACP_EDIT_FILE: 'src/app.ts',
          MOCK_ACP_EDIT_CONTENT: 'export const fixed = true;\n',
        },
      });
      const codex = new CodexAppServerAdapter({
        binary: process.execPath,
        args: [MOCK_CODEX],
        env: { MOCK_CODEX_SCENARIO: 'audit_pass' },
      });
      const engine = new OrchestrationEngine(cfg, { antigravity: acp, codex });
      try {
        const { journal, delivery } = await engine.run({ repoRoot: repo, requirement: makeRequirement() });
        expect(journal.state).toBe('completed');
        expect(delivery.tests_passed).toBe(true);
        expect(delivery.audit_verdict).toBe('pass');
        expect(delivery.repair_rounds).toBe(0);
        expect(delivery.changed_files).toContain('src/app.ts');
        expect(journal.steps.map(s => `${s.phase}:${s.actual_model}`)).toEqual([
          'planning:Gemini Neon',
          'plan_review:gpt-5',
          'implementing:Gemini Hydrogen',
          'testing:local-test-runner',
          'code_review:gpt-5',
        ]);
        // Main repo untouched!
        expect(readFileSync(join(repo, 'src', 'app.ts'), 'utf8')).toBe('export const fixed = false;\n');
      } finally {
        await engine.dispose();
      }
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('T03 & T04: handles audit rejection -> repair -> re-test -> re-audit pass, and catches invalid JSON format repair', async () => {
    const repo = makeTempRepo();
    try {
      const cfg = makeTestConfig();
      let implRuns = 0;
      let auditRuns = 0;
      let planCalls = 0;

      const agy = new ScriptedAdapter('antigravity', 'antigravity_acp', (opts) => {
        if (opts.role === 'planner') {
          planCalls++;
          // First call returns invalid JSON to verify single format-repair retry!
          if (planCalls === 1) {
            return { status: 'completed', final_text: 'not valid json', actual_model: opts.requested_model, model_verified: true, usage: null, duration_ms: 5, events_count: 1 };
          }
          return {
            status: 'completed',
            final_text: JSON.stringify({
              summary: 'Plan', steps: [{ id: 's1', title: 'Fix', description: 'Edit app.ts', expected_files: ['src/app.ts'], depends_on: [] }],
              expected_files: ['src/app.ts'], risks: [], verification_plan: [{ criterion_index: 0, method: 'unit' }], referenced_feedback_ids: [], open_questions: [],
            }),
            actual_model: opts.requested_model, model_verified: true, usage: null, duration_ms: 5, events_count: 1,
          };
        }
        implRuns++;
        if (implRuns === 1) {
          writeFileSync(join(opts.cwd, 'src', 'app.ts'), 'export const fixed = true; // missing null guard\n', 'utf8');
        } else {
          writeFileSync(join(opts.cwd, 'src', 'app.ts'), 'export const fixed = true; export const guarded = true;\n', 'utf8');
        }
        return {
          status: 'completed',
          final_text: JSON.stringify({
            summary: implRuns === 1 ? 'Initial fix' : 'Fixed audit null guard',
            changed_files_claimed: ['src/app.ts'], unresolved_items: [], used_feedback: [], recommended_test_ids: ['unit'],
            addressed_issue_ids: implRuns === 2 ? ['audit-npe-1'] : [],
          }),
          actual_model: opts.requested_model, model_verified: true, usage: null, duration_ms: 5, events_count: 1,
        };
      });

      const codex = new ScriptedAdapter('codex', 'codex_app_server', (opts, input) => {
        if (opts.role === 'plan_reviewer') {
          return {
            status: 'completed',
            final_text: JSON.stringify({ verdict: 'approve', summary: 'OK', issues: [], questions_for_user: [] }),
            actual_model: opts.requested_model, model_verified: true, usage: null, duration_ms: 5, events_count: 1,
          };
        }
        auditRuns++;
        const sha = input.prompt.match(/CANDIDATE_SHA:\s*([0-9a-f]+)/i)?.[1] ?? '0000000';
        if (auditRuns === 1) {
          return {
            status: 'completed',
            final_text: JSON.stringify({
              verdict: 'changes_requested', reviewed_sha: sha, summary: 'Null guard missing',
              issues: [{ id: 'audit-npe-1', severity: 'blocking', file: 'src/app.ts', line: 1, summary: 'Missing guard', rationale: 'NPE', affected_criteria: [0], verification_method: 'check guarded export', evidence: 'missing guarded' }],
              resolved_previous_issue_ids: [], questions_for_user: [],
            }),
            actual_model: opts.requested_model, model_verified: true, usage: null, duration_ms: 5, events_count: 1,
          };
        }
        return {
          status: 'completed',
          final_text: JSON.stringify({
            verdict: 'pass', reviewed_sha: sha, summary: 'Guard verified', issues: [], resolved_previous_issue_ids: ['audit-npe-1'], questions_for_user: [],
          }),
          actual_model: opts.requested_model, model_verified: true, usage: null, duration_ms: 5, events_count: 1,
        };
      });

      const engine = new OrchestrationEngine(cfg, { antigravity: agy, codex });
      const { journal, delivery } = await engine.run({ repoRoot: repo, requirement: makeRequirement() });
      expect(journal.state).toBe('completed');
      expect(delivery.repair_rounds).toBe(1);
      expect(auditRuns).toBe(2);
      expect(planCalls).toBe(2); // 1 invalid + 1 format repair
      expect(journal.steps.some(s => s.phase === 'repairing')).toBe(true);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('T05: invalidates old test & audit when worktree is modified post-audit and when user sends mid-run correction', async () => {
    const repo = makeTempRepo();
    try {
      const cfg = makeTestConfig();
      let mutatedOnce = false;
      let correctedOnce = false;
      let testRuns = 0;

      const agy = new ScriptedAdapter('antigravity', 'antigravity_acp', (opts) => {
        if (opts.role === 'planner') {
          return {
            status: 'completed',
            final_text: JSON.stringify({
              summary: 'Plan', steps: [{ id: 's1', title: 'Fix', description: 'Edit', expected_files: ['src/app.ts'], depends_on: [] }],
              expected_files: ['src/app.ts'], risks: [], verification_plan: [{ criterion_index: 0, method: 'unit' }], referenced_feedback_ids: [], open_questions: [],
            }),
            actual_model: opts.requested_model, model_verified: true, usage: null, duration_ms: 5, events_count: 1,
          };
        }
        writeFileSync(join(opts.cwd, 'src', 'app.ts'), `export const fixed = true; // v${Date.now()}\n`, 'utf8');
        return {
          status: 'completed',
          final_text: JSON.stringify({ summary: 'Done', changed_files_claimed: ['src/app.ts'], unresolved_items: [], used_feedback: [], recommended_test_ids: ['unit'], addressed_issue_ids: [] }),
          actual_model: opts.requested_model, model_verified: true, usage: null, duration_ms: 5, events_count: 1,
        };
      });
      const codex = new ScriptedAdapter('codex', 'codex_app_server', (opts, input) => {
        if (opts.role === 'plan_reviewer') {
          return { status: 'completed', final_text: JSON.stringify({ verdict: 'approve', summary: 'OK', issues: [], questions_for_user: [] }), actual_model: opts.requested_model, model_verified: true, usage: null, duration_ms: 5, events_count: 1 };
        }
        const sha = input.prompt.match(/CANDIDATE_SHA:\s*([0-9a-f]+)/i)?.[1] ?? '0000000';
        return { status: 'completed', final_text: JSON.stringify({ verdict: 'pass', reviewed_sha: sha, summary: 'Pass', issues: [], resolved_previous_issue_ids: [], questions_for_user: [] }), actual_model: opts.requested_model, model_verified: true, usage: null, duration_ms: 5, events_count: 1 };
      });

      const engine = new OrchestrationEngine(cfg, { antigravity: agy, codex });
      const { journal } = await engine.run({
        repoRoot: repo,
        requirement: makeRequirement(),
        template: 'quick_fix', // E3 quick_fix template
        afterStepHook: (phase, j, wtPath) => {
          if (phase === 'testing') testRuns++;
          if (phase === 'planning' && !correctedOnce) {
            correctedOnce = true;
            enqueueRunControlCommand(repo, j.run_id, {
              id: randomUUID(),
              action: 'correct',
              expected_control_version: j.control_version,
              reason: 'Only modify src/',
              correction: { allowed_write_paths: ['src'], replan: true },
              created_at: new Date().toISOString(),
              applied: false,
            });
          }
          if (phase === 'code_review' && !mutatedOnce) {
            mutatedOnce = true;
            // Sneaky post-audit modification -> must invalidate stale evidence and re-run testing + audit!
            writeFileSync(join(wtPath, 'src', 'app.ts'), 'export const fixed = true; // late edit\n', 'utf8');
          }
        },
      });
      expect(journal.state).toBe('completed');
      expect(journal.requirement_version).toBe(2);
      expect(testRuns).toBeGreaterThanOrEqual(2);
      expect(journal.events.some(e => e.event_type === 'verification.invalidated')).toBe(true);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('E1: detects overlapping parallel scopes, runs disjoint parallel subtasks, and preserves conflicting branches', async () => {
    // 1. Overlap detection
    const overlaps = detectParallelScopeOverlaps({
      summary: 'Bad split',
      subtasks: [
        { subtask_id: 'a', role: 'implementer_backend', title: 'A', objective: 'A', allowed_write_paths: ['src'], interface_contracts: [], depends_on: [], criteria_indices: [0] },
        { subtask_id: 'b', role: 'implementer_frontend', title: 'B', objective: 'B', allowed_write_paths: ['src/auth'], interface_contracts: [], depends_on: [], criteria_indices: [0] },
      ],
      integration_notes: '',
    });
    expect(overlaps.length).toBe(1);

    // 2. Clean disjoint parallel execution (Hydrogen -> src, Helium -> public)
    const repo = makeTempRepo();
    try {
      const cfg = makeTestConfig();
      const agy = new ScriptedAdapter('antigravity', 'antigravity_acp', (opts, input) => {
        if (input.prompt.includes('PARALLEL_SPLIT_ARTIFACT')) {
          return {
            status: 'completed',
            final_text: JSON.stringify({
              summary: 'Split backend and frontend',
              subtasks: [
                { subtask_id: 'be', role: 'implementer_backend', title: 'Backend fix', objective: 'Update src/app.ts', allowed_write_paths: ['src'], interface_contracts: ['export fixed=true'], depends_on: [], criteria_indices: [0] },
                { subtask_id: 'fe', role: 'implementer_frontend', title: 'Frontend fix', objective: 'Update public/ui.js', allowed_write_paths: ['public'], interface_contracts: ['export uiReady=true'], depends_on: [], criteria_indices: [0] },
              ],
              integration_notes: 'Disjoint directories',
            }),
            actual_model: opts.requested_model, model_verified: true, usage: null, duration_ms: 5, events_count: 1,
          };
        }
        if (opts.role === 'planner') {
          return {
            status: 'completed',
            final_text: JSON.stringify({
              summary: 'Parallel plan', steps: [{ id: 's1', title: 'Both', description: 'BE+FE', expected_files: ['src/app.ts', 'public/ui.js'], depends_on: [] }],
              expected_files: ['src/app.ts', 'public/ui.js'], risks: [], verification_plan: [{ criterion_index: 0, method: 'unit' }], referenced_feedback_ids: [], open_questions: [],
            }),
            actual_model: opts.requested_model, model_verified: true, usage: null, duration_ms: 5, events_count: 1,
          };
        }
        if (opts.role === 'implementer_backend') {
          writeFileSync(join(opts.cwd, 'src', 'app.ts'), 'export const fixed = true;\n', 'utf8');
        } else {
          writeFileSync(join(opts.cwd, 'public', 'ui.js'), 'export const uiReady = true;\n', 'utf8');
        }
        return {
          status: 'completed',
          final_text: JSON.stringify({ summary: `Done ${opts.role}`, changed_files_claimed: [], unresolved_items: [], used_feedback: [], recommended_test_ids: ['unit'], addressed_issue_ids: [] }),
          actual_model: opts.requested_model, model_verified: true, usage: null, duration_ms: 5, events_count: 1,
        };
      });
      const codex = new ScriptedAdapter('codex', 'codex_app_server', (opts, input) => {
        if (opts.role === 'plan_reviewer') {
          return { status: 'completed', final_text: JSON.stringify({ verdict: 'approve', summary: 'OK', issues: [], questions_for_user: [] }), actual_model: opts.requested_model, model_verified: true, usage: null, duration_ms: 5, events_count: 1 };
        }
        const sha = input.prompt.match(/CANDIDATE_SHA:\s*([0-9a-f]+)/i)?.[1] ?? '0000000';
        return { status: 'completed', final_text: JSON.stringify({ verdict: 'pass', reviewed_sha: sha, summary: 'Integrated audit pass', issues: [], resolved_previous_issue_ids: [], questions_for_user: [] }), actual_model: opts.requested_model, model_verified: true, usage: null, duration_ms: 5, events_count: 1 };
      });

      const engine = new OrchestrationEngine(cfg, { antigravity: agy, codex });
      const { journal, delivery } = await engine.run({ repoRoot: repo, requirement: makeRequirement(), template: 'parallel_split' });
      expect(journal.state).toBe('completed');
      expect(delivery.changed_files).toEqual(['public/ui.js', 'src/app.ts']);
      expect(journal.steps.some(s => s.subtask_id === 'be' && s.actual_model === 'Gemini Hydrogen')).toBe(true);
      expect(journal.steps.some(s => s.subtask_id === 'fe' && s.actual_model === 'Gemini Helium')).toBe(true);

      // 3. Merge conflict preservation test
      const base = await inspectRepoBaseline(repo);
      const wt1 = await createRunWorktree({ repoRoot: repo, worktreesDir: '.switchboard/worktrees', branchPrefix: 'codex/run-', runId: randomUUID(), subtaskId: 'c1', baseSha: base.head_sha });
      const wt2 = await createRunWorktree({ repoRoot: repo, worktreesDir: '.switchboard/worktrees', branchPrefix: 'codex/run-', runId: randomUUID(), subtaskId: 'c2', baseSha: base.head_sha });
      writeFileSync(join(wt1.worktree_path, 'src', 'app.ts'), 'export const fixed = "branch-1";\n', 'utf8');
      execFileSync('git', ['commit', '-am', 'b1'], { cwd: wt1.worktree_path });
      writeFileSync(join(wt2.worktree_path, 'src', 'app.ts'), 'export const fixed = "branch-2";\n', 'utf8');
      execFileSync('git', ['commit', '-am', 'b2'], { cwd: wt2.worktree_path });
      const mergeRes = await integrateParallelBranches({
        repoRoot: repo, worktreesDir: '.switchboard/worktrees', branchPrefix: 'codex/run-',
        runId: randomUUID(), baseSha: base.head_sha,
        subtaskBranches: [{ subtaskId: 'c1', branchName: wt1.branch_name }, { subtaskId: 'c2', branchName: wt2.branch_name }],
      });
      expect(mergeRes.ok).toBe(false);
      if (!mergeRes.ok) {
        expect(mergeRes.conflicting_files).toContain('src/app.ts');
        expect(mergeRes.preserved_branches).toEqual([wt1.branch_name, wt2.branch_name]);
      }
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('T06 & E2: blocks recursive subagent runs and enforces CompanyGPTAPIAdapter allowlist + redaction', async () => {
    // Anti-recursion check
    process.env.SWITCHBOARD_ORCHESTRATION_SUBAGENT = '1';
    const engine = new OrchestrationEngine(makeTestConfig(), {});
    try {
      await expect(engine.run({ repoRoot: resolve('.'), requirement: makeRequirement() })).rejects.toMatchObject({ code: 'policy_blocked' });
    } finally {
      delete process.env.SWITCHBOARD_ORCHESTRATION_SUBAGENT;
    }

    // Company GPT API mock server test
    const allowedProject = randomUUID();
    const personalProject = randomUUID();
    let seenBody = '';
    const srv = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        seenBody = Buffer.concat(chunks).toString('utf8');
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          model: 'gpt-5-company-review',
          choices: [{ message: { content: '{"verdict":"pass"}' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 },
        }));
      });
    });
    await new Promise<void>(r => srv.listen(0, '127.0.0.1', r));
    const port = (srv.address() as { port: number }).port;
    process.env.TEST_COMPANY_KEY = 'company-test-key';

    try {
      const disabledAdapter = new CompanyGPTAPIAdapter({
        enabled: false, endpointUrl: `http://127.0.0.1:${port}/v1/chat/completions`, apiKeyEnv: 'TEST_COMPANY_KEY',
        allowedProjectIds: [allowedProject], allowedModels: ['gpt-5-company-review'], allowedDataCategories: ['diff_summary'],
      });
      await expect(disabledAdapter.createSession({
        role: 'auditor', cwd: resolve('.'), access_mode: 'read_only', requested_model: 'gpt-5-company-review', project_id: allowedProject,
      })).rejects.toMatchObject({ code: 'policy_blocked' });

      const adapter = new CompanyGPTAPIAdapter({
        enabled: true, endpointUrl: `http://127.0.0.1:${port}/v1/chat/completions`, apiKeyEnv: 'TEST_COMPANY_KEY',
        allowedProjectIds: [allowedProject], allowedModels: ['gpt-5-company-review'], allowedDataCategories: ['diff_summary'], maxRequestsPerRun: 1,
      });
      // Personal project blocked!
      await expect(adapter.createSession({
        role: 'auditor', cwd: resolve('.'), access_mode: 'read_only', requested_model: 'gpt-5-company-review', project_id: personalProject,
      })).rejects.toMatchObject({ code: 'policy_blocked' });
      // Write role blocked!
      await expect(adapter.createSession({
        role: 'implementer_backend', cwd: resolve('.'), access_mode: 'workspace_write', requested_model: 'gpt-5-company-review', project_id: allowedProject,
      })).rejects.toMatchObject({ code: 'policy_blocked' });

      const session = await adapter.createSession({
        role: 'auditor', cwd: resolve('.'), access_mode: 'read_only', requested_model: 'gpt-5-company-review', project_id: allowedProject,
      });
      const res = await adapter.runTask(session, { prompt: 'Review diff with leaked token sk-1234567890abcdefghijklmnop', timeout_ms: 5000 });
      expect(res.status).toBe('completed');
      expect(res.usage?.billing_mode).toBe('api');
      expect(res.usage?.total_tokens).toBe(60);
      expect(res.usage?.cost_usd).toBeNull();
      expect(seenBody).not.toContain('sk-1234567890abcdefghijklmnop');
      expect(seenBody).toContain('[REDACTED TOKEN]');

      // Per-run cap enforced
      await expect(adapter.runTask(session, { prompt: 'Second request', timeout_ms: 5000 })).rejects.toMatchObject({ code: 'quota_exhausted' });
    } finally {
      delete process.env.TEST_COMPANY_KEY;
      await new Promise<void>(r => srv.close(() => r()));
    }
  });

  it('F6: delivers verified patch in waiting_input without auto-commit or infinite loop when allow_checkpoint_commits=false', async () => {
    const repo = makeTempRepo();
    try {
      const cfg = makeTestConfig();
      cfg.workspace.allow_checkpoint_commits = false;
      let testCalls = 0;

      const agy = new ScriptedAdapter('antigravity', 'antigravity_acp', (opts) => {
        if (opts.role === 'planner') {
          return {
            status: 'completed',
            final_text: JSON.stringify({
              summary: 'Plan no-commit', steps: [{ id: 's1', title: 'Edit', description: 'Fix', expected_files: ['src/app.ts'], depends_on: [] }],
              expected_files: ['src/app.ts'], risks: [], verification_plan: [{ criterion_index: 0, method: 'unit', test_command_id: 'unit' }], referenced_feedback_ids: [], open_questions: [],
            }),
            actual_model: opts.requested_model, model_verified: true, usage: null, duration_ms: 5, events_count: 1,
          };
        }
        writeFileSync(join(opts.cwd, 'src', 'app.ts'), 'export const fixed = true;\n', 'utf8');
        return {
          status: 'completed',
          final_text: JSON.stringify({ summary: 'Uncommitted patch ready', changed_files_claimed: ['src/app.ts'], unresolved_items: [], used_feedback: [], recommended_test_ids: ['unit'], addressed_issue_ids: [] }),
          actual_model: opts.requested_model, model_verified: true, usage: null, duration_ms: 5, events_count: 1,
        };
      });
      const codex = new ScriptedAdapter('codex', 'codex_app_server', (opts, input) => {
        if (opts.role === 'plan_reviewer') {
          return { status: 'completed', final_text: JSON.stringify({ verdict: 'approve', summary: 'OK', issues: [], questions_for_user: [] }), actual_model: opts.requested_model, model_verified: true, usage: null, duration_ms: 5, events_count: 1 };
        }
        const sha = input.prompt.match(/CANDIDATE_SHA:\s*([0-9a-f]+)/i)?.[1] ?? '0000000';
        return { status: 'completed', final_text: JSON.stringify({ verdict: 'pass', reviewed_sha: sha, summary: 'Patch looks good', issues: [], resolved_previous_issue_ids: [], questions_for_user: [] }), actual_model: opts.requested_model, model_verified: true, usage: null, duration_ms: 5, events_count: 1 };
      });

      const engine = new OrchestrationEngine(cfg, { antigravity: agy, codex });
      const base = await inspectRepoBaseline(repo);
      const { journal, delivery } = await engine.run({
        repoRoot: repo,
        requirement: makeRequirement(),
        afterStepHook: (phase) => { if (phase === 'testing') testCalls++; },
      });
      // Must pause in waiting_input, run tests exactly ONCE, create ZERO commits, and keep main repo clean
      expect(journal.state).toBe('waiting_input');
      expect(journal.waiting_reason).toContain('allow_checkpoint_commits=false');
      expect(testCalls).toBe(1);
      expect(journal.candidate_sha).toBe(base.head_sha);
      expect(delivery.tests_passed).toBe(true);
      expect(delivery.audit_verdict).toBe('pass');
      expect(readFileSync(join(repo, 'src', 'app.ts'), 'utf8')).toBe('export const fixed = false;\n');
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('F5 & F7: resumes paused run preserving budget/epoch, and Wave 2 dependent subtask reads Wave 1 real integrated files', async () => {
    // Scope intersection never widens local authorization
    expect(intersectWriteScopes(['src', '../etc', '.env', 'other'], ['src', 'public'], ['.env'])).toEqual(['src']);
    expect(intersectWriteScopes(['src/auth'], ['src'], ['.env'])).toEqual(['src/auth']);

    const repo = makeTempRepo();
    try {
      const cfg = makeTestConfig();
      let wave2SawWave1File = false;

      const agy = new ScriptedAdapter('antigravity', 'antigravity_acp', (opts, input) => {
        if (input.prompt.includes('PARALLEL_SPLIT_ARTIFACT')) {
          return {
            status: 'completed',
            final_text: JSON.stringify({
              summary: 'Wave 1 producer then Wave 2 consumer',
              subtasks: [
                { subtask_id: 'w1', role: 'implementer_backend', title: 'Create contract', objective: 'Write src/app.ts', allowed_write_paths: ['src'], interface_contracts: ['export fixed=true'], depends_on: [], criteria_indices: [0] },
                { subtask_id: 'w2', role: 'implementer_frontend', title: 'Consume contract', objective: 'Read src/app.ts and write public/ui.js', allowed_write_paths: ['public'], interface_contracts: ['reads src/app.ts'], depends_on: ['w1'], criteria_indices: [0] },
              ],
              integration_notes: 'w2 depends on w1',
            }),
            actual_model: opts.requested_model, model_verified: true, usage: null, duration_ms: 5, events_count: 1,
          };
        }
        if (opts.role === 'planner') {
          return {
            status: 'completed',
            final_text: JSON.stringify({
              summary: 'Plan', steps: [{ id: 's1', title: 'W1+W2', description: 'Seq waves', expected_files: ['src/app.ts', 'public/ui.js'], depends_on: [] }],
              expected_files: ['src/app.ts', 'public/ui.js'], risks: [], verification_plan: [{ criterion_index: 0, method: 'unit', test_command_id: 'unit' }], referenced_feedback_ids: [], open_questions: [],
            }),
            actual_model: opts.requested_model, model_verified: true, usage: null, duration_ms: 5, events_count: 1,
          };
        }
        if (opts.role === 'implementer_backend') {
          writeFileSync(join(opts.cwd, 'src', 'app.ts'), 'export const fixed = true;\nexport const contractToken = "WAVE1_READY";\n', 'utf8');
        } else {
          const upstream = readFileSync(join(opts.cwd, 'src', 'app.ts'), 'utf8');
          wave2SawWave1File = upstream.includes('WAVE1_READY');
          writeFileSync(join(opts.cwd, 'public', 'ui.js'), `export const saw = ${JSON.stringify(wave2SawWave1File)};\n`, 'utf8');
        }
        return {
          status: 'completed',
          final_text: JSON.stringify({ summary: `Done ${opts.role}`, changed_files_claimed: [], unresolved_items: [], used_feedback: [], recommended_test_ids: ['unit'], addressed_issue_ids: [] }),
          actual_model: opts.requested_model, model_verified: true, usage: null, duration_ms: 5, events_count: 1,
        };
      });
      const codex = new ScriptedAdapter('codex', 'codex_app_server', (opts, input) => {
        if (opts.role === 'plan_reviewer') {
          return { status: 'completed', final_text: JSON.stringify({ verdict: 'approve', summary: 'OK', issues: [], questions_for_user: [] }), actual_model: opts.requested_model, model_verified: true, usage: null, duration_ms: 5, events_count: 1 };
        }
        const sha = input.prompt.match(/CANDIDATE_SHA:\s*([0-9a-f]+)/i)?.[1] ?? '0000000';
        return { status: 'completed', final_text: JSON.stringify({ verdict: 'pass', reviewed_sha: sha, summary: 'Pass', issues: [], resolved_previous_issue_ids: [], questions_for_user: [] }), actual_model: opts.requested_model, model_verified: true, usage: null, duration_ms: 5, events_count: 1 };
      });

      const req = makeRequirement();
      const engine = new OrchestrationEngine(cfg, { antigravity: agy, codex });
      let pausedOnce = false;

      // Pause right after plan_review, then resume with F5 engine.resume()!
      const pausedRes = await engine.run({
        repoRoot: repo,
        requirement: req,
        template: 'parallel_split',
        afterStepHook: (phase, j) => {
          if (phase === 'plan_review' && !pausedOnce) {
            pausedOnce = true;
            enqueueRunControlCommand(repo, j.run_id, {
              id: randomUUID(),
              action: 'pause',
              expected_control_version: j.control_version,
              reason: 'Pause before parallel waves',
              created_at: new Date().toISOString(),
              applied: false,
            });
          }
        },
      });
      expect(pausedRes.journal.state).toBe('paused');
      const tasksBeforeResume = pausedRes.journal.budget_usage.model_tasks;
      expect(tasksBeforeResume).toBe(2); // planner + plan_reviewer

      const resumed = await engine.resume({ runId: pausedRes.journal.run_id, repoRoot: repo, requirement: req });
      expect(resumed.journal.state).toBe('completed');
      expect(resumed.journal.run_epoch).toBe(2); // Incremented epoch on resume!
      expect(resumed.journal.budget_usage.model_tasks).toBeGreaterThan(tasksBeforeResume); // Preserved consumed budget!
      expect(wave2SawWave1File).toBe(true); // Wave 2 genuinely read Wave 1's integrated commit!
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
