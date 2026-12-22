import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { appendRunEvent, type OrchestrationRunJournal as Journal } from './journal.js';
import { boundEvidenceSchema, type TestReportArtifact } from './types.js';
import { assertGitBoundary } from './isolation.js';

export function observe(j: Journal, phase: 'start'|'tool'|'written'|'tested'|'audit'|'delivery', step?: string) {
  if (j.restricted_transport === 'online_proposal') throw new Error('online_evidence_unavailable');
  if (!j.acceptance_contract) return;
  appendRunEvent(j,'policy.'+phase,'local_executor',{ step_id:step, candidate_sha:phase==='start'?null:j.candidate_sha,
    base_sha:j.base_sha, fingerprint:j.worktree_fingerprint, policy_version:j.scope_policy?.policy_version,
    requirement_version:j.requirement_version, task_definition_version:j.task_definition_version });
}

export function policyGap(j: Journal, repo: string, report: TestReportArtifact | null, delivery=false) {
  if (j.restricted_transport === 'online_proposal') return '缺少联网边界及停止证明，不接受 v2 证据';
  const contract=j.acceptance_contract;
  if (!contract) return;
  const breach=j.evidence?.find(e=>e.judgment==='violated' && e.source==='local_executor' && e.run_id===j.run_id &&
    e.project_id===j.project_id && e.change_id===j.change_id && e.base_sha===j.base_sha && e.run_epoch<=j.run_epoch &&
    contract.rules.some(r=>r.kind==='execution_policy' && r.id===e.rule_id && r.check===e.summary));
  if (breach) {
    if (!j.events.some(e=>e.event_type==='policy.violated')) appendRunEvent(j,'policy.violated','local_executor',{
      step_id:breach.step_id,candidate_sha:breach.candidate_sha,result:breach.summary,first_at:breach.start});
    return '已确认违反限制：'+breach.summary+'；保留候选并停止交付';
  }
  if (j.events.some(e=>e.event_type==='policy.violated' && e.source==='local_executor')) return '已确认违反限制：存在执行器违规记录，禁止交付';
  const start=j.events.find(e=>e.event_type==='policy.start' && e.source==='local_executor');
  const writes=j.steps.filter(s=>['implementing','repairing'].includes(s.phase) && s.status==='completed');
  const gap='缺少历史证据：从派发到停机的隔离记录不完整；保留候选，需确认后重新受控执行';
  if (!start || j.stop_unconfirmed || !j.worktree_path || !j.candidate_branch || !j.scope_policy || !report?.overall_passed || !report.worktree_fingerprint || report.worktree_dirty) return gap;
  if (j.template!=='audit_only' && !writes.length) return gap;
  const events = j.events;
  const saw = (kind:string,id:string) => events.some(e=>e.event_type==='policy.'+kind && e.payload.step_id===id && e.source==='local_executor');
  if (writes.some(s=>!saw('tool',s.id) || !saw('written',s.id))) return gap;
  const test = j.steps.filter(s=>s.phase==='testing').at(-1);
  if (!test || !saw('tested',test.id) || test.candidate_sha!==report.candidate_sha || test.input_version!==j.requirement_version || test.task_definition_version!==j.task_definition_version) return gap;
  const tested=events.find(e=>e.event_type==='policy.tested' && e.payload.step_id===test.id && e.source==='local_executor');
  const follows=(a:typeof start,b:typeof start)=>a.run_epoch>b.run_epoch || (a.run_epoch===b.run_epoch && a.seq>b.seq);
  const bound=(event:typeof start)=>event.payload.candidate_sha===report.candidate_sha && event.payload.fingerprint===report.worktree_fingerprint &&
    event.payload.policy_version===j.scope_policy?.policy_version && event.payload.requirement_version===j.requirement_version &&
    event.payload.task_definition_version===j.task_definition_version && event.payload.base_sha===j.base_sha && event.run_epoch<=j.run_epoch;
  if (!tested || !follows(tested,start) || !bound(tested)) return gap;
  if (delivery && !events.some(e=>e.event_type==='policy.audit' && e.source==='local_executor' && follows(e,tested) && bound(e))) return gap;
  try {
    assertGitBoundary(j.worktree_path,j.candidate_branch);
    const head=execFileSync('git',['rev-parse','HEAD'],{cwd:repo,encoding:'utf8',timeout:3000}).trim();
    if (head!==j.base_sha) return '目标引用已变化，无法归因；请核对并重建基线';
  } catch { return '无法确认候选分支或宿主引用'; }
  const end=new Date().toISOString();
  for (const rule of contract.rules) {
    if (rule.kind==='functional' && !report.rule_results?.some(r=>r.rule_id===rule.id && r.status==='passed')) return '缺少功能验证：'+rule.id;
    const previous=j.evidence?.filter(r=>r.rule_id===rule.id && r.candidate_sha===report.candidate_sha && r.worktree_fingerprint===report.worktree_fingerprint && r.requirement_version===j.requirement_version && r.task_definition_version===j.task_definition_version && r.policy_version===j.scope_policy?.policy_version && r.summary!=='file_manifest');
    if (previous?.some(e=>e.judgment==='violated' || e.judgment==='unknown')) return gap;
    if (previous?.some(e=>e.step_id===test.id && e.run_epoch<=j.run_epoch && e.project_id===j.project_id && e.change_id===j.change_id &&
      e.run_id===j.run_id && e.base_sha===j.base_sha && !e.subtask_id && (rule.kind==='functional'
        ? e.source==='test_runner' && e.summary==='functional' && e.judgment==='verified'
        : e.source==='local_executor' && e.summary===rule.check && e.judgment===(rule.check==='write_scope'?'verified':'enforced')))) continue;
    if (delivery) return gap;
    const functional=rule.kind==='functional';
    (j.evidence??=[]).push(boundEvidenceSchema.parse({version:2, evidence_id:randomUUID(),rule_id:rule.id,step_id:test.id,
      project_id:j.project_id,change_id:j.change_id,run_id:j.run_id,run_epoch:j.run_epoch,subtask_id:'',requirement_version:j.requirement_version,
      task_definition_version:j.task_definition_version,policy_version:j.scope_policy.policy_version,base_sha:j.base_sha,candidate_sha:report.candidate_sha,
      worktree_fingerprint:report.worktree_fingerprint,start:functional?test.started_at:start.created_at,end,collected_at:end,
      coverage:rule.criterion_index===null?[]:[rule.criterion_index],source:functional?'test_runner':'local_executor',
      summary:functional?'functional':rule.check,judgment:functional || rule.check==='write_scope'?'verified':'enforced'}));
  }
}

export function queueAuditObservation(j:Journal,category:'business'|'evidence'|'suspected'|'violation'|'resolved') {
  if (!j.acceptance_contract || j.template==='audit_only') return;
  const text={business:'模型提出待决问题；仅原对话可确认，不能以测试结果替代决策。',
    evidence:'执行器未能核实必要材料；先检查执行期记录，不用结束快照回填。',
    suspected:'模型提出违规疑点，执行器尚未确认，不能据此归因。',
    violation:'执行器确认违反约束，当前候选不得交付。',
    resolved:'执行器补充文件清单并复用同候选测试，复审通过。'};
  const conditions='workflow:v2:'+j.template+':'+category;
  if (j.pending_memory_writes.some(w=>w.kind==='finding' && w.payload.conditions===conditions)) return;
  const model=category==='business' || category==='suspected';
  j.pending_memory_writes.push({id:randomUUID(),kind:'finding',synced:false,payload:{kind:model?'hypothesis':'observation',
    content:text[category],conditions,confidence:model?0.5:0.9}});
}
