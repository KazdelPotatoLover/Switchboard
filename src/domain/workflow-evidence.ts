import { isDeepStrictEqual } from 'node:util';
import { and, asc, eq } from 'drizzle-orm';
import { z } from 'zod';
import type { QueryDatabase } from '../db/client.js';
import * as t from '../db/schema.js';
import { boundEvidenceSchema, testReportArtifactSchema } from '../orchestration/types.js';
import { DomainError, type schemas } from './contracts.js';

type Report=ReturnType<typeof schemas.switchboard_report_run.parse>;
function requireFact(condition:unknown, reason:string):asserts condition {
  if (!condition) throw new DomainError('VERIFICATION_REQUIRED',reason,409);
}
const scope=(run:t.WorkflowRunRow)=>and(eq(t.workflowEvidence.project_id,run.project_id),eq(t.workflowEvidence.run_id,run.id));

/** A child's indices refer to the goal, while the final test reports parent-local indices. */
export function checkIntegratedProof(parent:t.Change,child:t.Change,binding:t.WorkflowRunSubtaskRow,
  verification:NonNullable<Report['completed_subtasks']>[number]['verification'],test:t.WorkflowStepRow,audit:t.WorkflowStepRow) {
  const ref=verification.integration;
  requireFact(ref && binding.worker_session_id && ref.run_id===binding.run_id && ref.change_id===child.id &&
    ref.subtask_id===binding.subtask_id && ref.subtask_sha===binding.subtask_sha && ref.test_step_id===test.id &&
    !test.subtask_id && !audit.subtask_id && test.role==='local_test_runner' && test.runtime_kind==='deterministic_process' &&
    test.completed_at && Date.parse(test.completed_at)<=Date.parse(audit.started_at),'子任务缺少独立归属或最终集成测试引用');
  const parsed=testReportArtifactSchema.shape.criteria_evidence.safeParse(test.artifact_summary.criteria_evidence);
  requireFact(parsed.success && child.goal_criteria_indices.length===verification.criteria.length,'缺少集成验收映射');
  for (const c of verification.criteria) {
    const goalIndex=child.goal_criteria_indices[c.index];
    const index=goalIndex===undefined ? -1 : parent.lifecycle==='managed' ? parent.goal_criteria_indices.indexOf(goalIndex) : goalIndex;
    const rows=parsed.data.filter(e=>e.criterion_index===index);
    const row=rows[0];
    requireFact(index>=0 && rows.length===1 && row?.passed && c.evidence===
      row.evidence+' [subtask_sha='+ref.subtask_sha.slice(0,12)+', integrated_sha='+verification.head_sha.slice(0,12)+']',
      '子任务验收项与集成测试不匹配');
  }
}

/** Legacy rows have no binding. Their evidence can never authorize a new transport. */
export function requireSupportedTransport(snapshot:Record<string,unknown> | undefined) {
  if (!snapshot) return;
  requireFact((!Object.hasOwn(snapshot,'restricted_transport') || snapshot.restricted_transport==='offline_module') &&
    (!Object.hasOwn(snapshot,'evidence_version') || snapshot.evidence_version===2),
    '尚不支持该隔离执行方式或证据版本，禁止降级到 v2');
}

export async function appendEvidence(db:QueryDatabase,run:t.WorkflowRunRow,change:t.Change,input:Report) {
  requireSupportedTransport(run.config_snapshot);
  if (!input.evidence) return;
  requireFact(input.operation==='update' && (input.state==='code_review' || input.state==='finalizing') &&
    change.acceptance_contract && run.template!=='parallel_split' && input.session_id===run.executor_session_id,'证据只接受受控审计期间的执行器追加');
  const prior=await db.select().from(t.workflowEvidence).where(scope(run));
  const known=new Map(prior.map(row=>[row.evidence_id,row.record]));
  const added:typeof prior=[];
  for (const e of input.evidence) {
    requireFact(e.project_id===run.project_id && e.change_id===change.id && e.run_id===run.id && !e.subtask_id && e.step_id &&
      e.requirement_version===change.goal_definition_version && e.task_definition_version===change.definition_version &&
      e.base_sha===run.base_sha && e.candidate_sha===input.candidate_sha && change.acceptance_contract.rules.some(r=>r.id===e.rule_id),'证据与运行、规则或候选不符');
    const old=known.get(e.evidence_id);
    if (old) { requireFact(isDeepStrictEqual(old,e),'禁止改写历史证据'); continue; }
    requireFact(e.run_epoch===run.run_epoch,'不能新增过期代次证据');
    known.set(e.evidence_id,e);
    added.push({project_id:run.project_id,run_id:run.id,rule_id:e.rule_id,evidence_id:e.evidence_id,record:e});
  }
  if (added.length) await db.insert(t.workflowEvidence).values(added);
}

const testProjection=z.object({worktree_dirty:z.literal(false),worktree_fingerprint:z.string().length(32),
  commands:z.array(z.object({command_id:z.string(),passed:z.literal(true),exit_code:z.literal(0),timed_out:z.literal(false)})).min(1),
  rule_results:testReportArtifactSchema.shape.rule_results.unwrap(),
});
export async function checkEvidence(db:QueryDatabase,run:t.WorkflowRunRow,change:t.Change,input:Report,
  test:t.WorkflowStepRow,audit:t.WorkflowStepRow,steps:t.WorkflowStepRow[]) {
  requireSupportedTransport(run.config_snapshot);
  const contract=change.acceptance_contract;
  const policy=run.policy_history?.at(-1);
  const v=input.verification;
  const refs=v?.rule_refs;
  requireFact(contract && policy && v && refs && policy.task===change.definition_version && policy.goal===change.goal_definition_version &&
    isDeepStrictEqual(contract,policy.contract) && ['standard','quick_fix'].includes(run.template) && run.state==='finalizing' &&
    run.control_version===input.control_version && run.executor_session_id===input.session_id && run.candidate_sha===input.candidate_sha &&
    run.candidate_branch===input.candidate_branch && !input.step && !input.evidence && !input.subtask_binding,'缺少受控执行条件或规则引用');
  const parsed=testProjection.safeParse(test.artifact_summary);
  const seen=z.array(z.uuid()).safeParse(audit.artifact_summary.evidence_ids);
  requireFact(parsed.success && seen.success && audit.artifact_summary.worktree_fingerprint===parsed.data.worktree_fingerprint &&
    !test.subtask_id && !audit.subtask_id && test.role==='local_test_runner' && test.runtime_kind==='deterministic_process' &&
    audit.role==='auditor' && test.completed_at && Date.parse(test.completed_at)<=Date.parse(audit.started_at) &&
    audit.artifact_summary.reviewed_sha===run.candidate_sha,'审计未绑定最新测试与指纹');
  const {commands,rule_results,worktree_fingerprint}=parsed.data;
  const events=await db.select().from(t.workflowEvents).where(and(eq(t.workflowEvents.project_id,run.project_id),
    eq(t.workflowEvents.run_id,run.id),eq(t.workflowEvents.source,'local_executor'))).orderBy(asc(t.workflowEvents.run_epoch),asc(t.workflowEvents.seq));
  const position=(kind:string,id?:string)=>events.reduce((last,e,i)=>e.event_type==='policy.'+kind && (!id || e.payload.step_id===id) ? i:last,-1);
  const start=position('start'),tested=position('tested',test.id),review=position('audit'),delivery=position('delivery');
  requireFact(position('violated')<0,'存在已确认的违规事件，禁止交付');
  const matchesPolicy=(i:number)=>events[i]!.payload.base_sha===run.base_sha &&
    events[i]!.payload.policy_version===events[tested]!.payload.policy_version &&
    events[i]!.payload.requirement_version===policy.goal && events[i]!.payload.task_definition_version===policy.task;
  requireFact(start>=0 && start<tested && tested<review && review<delivery &&
    events[tested]!.run_epoch===test.run_epoch && events[review]!.run_epoch===audit.run_epoch &&
    Number.isSafeInteger(events[tested]!.payload.policy_version) && events[start]!.payload.base_sha===run.base_sha &&
    [tested,review,delivery].every(i=>matchesPolicy(i) && events[i]!.payload.candidate_sha===run.candidate_sha &&
      events[i]!.payload.fingerprint===worktree_fingerprint),'缺少完整执行区间');
  for (const step of steps.filter(s=>['implementing','repairing'].includes(s.phase) && s.status==='completed')) {
    const tool=position('tool',step.id),write=position('written',step.id);
    requireFact(start<tool && tool<write && write<tested && events[tool]!.run_epoch===step.run_epoch &&
      events[write]!.run_epoch===step.run_epoch && events[tool]!.payload.base_sha===run.base_sha &&
      events[write]!.payload.base_sha===run.base_sha && events[tool]!.payload.policy_version===events[write]!.payload.policy_version,
      '写入缺少执行期记录或测试已过期');
  }
  const rows=await db.select().from(t.workflowEvidence).where(scope(run));
  const recordsForRun=rows.map(r=>boundEvidenceSchema.parse(r.record));
  requireFact(!recordsForRun.some(e=>e.source==='local_executor' && e.judgment==='violated'),'禁止用新候选覆盖已确认的执行违规');
  const current=recordsForRun.filter(e=>e.candidate_sha===run.candidate_sha && e.requirement_version===policy.goal &&
    e.task_definition_version===policy.task && e.policy_version===events[tested]!.payload.policy_version && e.worktree_fingerprint===worktree_fingerprint);
  requireFact(current.every(e=>e.judgment!=='unknown' && e.judgment!=='violated') && refs.length===contract.rules.length &&
    new Set(refs.map(r=>r.evidence_id)).size===refs.length,'证据未知、冲突或重复');
  const records=current.filter(e=>e.step_id===test.id);
  requireFact(records.length===seen.data.length && records.every(e=>seen.data.includes(e.evidence_id)),'未审阅最新证据');
  for (const rule of contract.rules) {
    const ref=refs.find(r=>r.rule_id===rule.id);
    const row=records.find(e=>e.evidence_id===ref?.evidence_id && e.rule_id===rule.id);
    requireFact(row && row.run_id===run.id && row.change_id===change.id && row.project_id===run.project_id && !row.subtask_id &&
      row.base_sha===run.base_sha && row.run_epoch<=audit.run_epoch && Date.parse(row.start)<=Date.parse(test.started_at) &&
      Date.parse(row.end)>=Date.parse(test.completed_at) && Date.parse(row.collected_at)<=Date.parse(audit.started_at) &&
      isDeepStrictEqual(row.coverage,rule.criterion_index===null?[]:[rule.criterion_index]),'规则证据未绑定当前工作和测试');
    if (rule.kind==='functional') {
      const results=rule_results.filter(r=>r.rule_id===rule.id);
      const r=results[0];
      requireFact(row.source==='test_runner' && row.summary==='functional' && row.judgment==='verified' && results.length===1 && r &&
        r.status==='passed' && r.command_ids.length && r.command_ids.every(id=>commands.some(c=>c.command_id===id)) &&
        rule.command_ids.every(id=>r.command_ids.includes(id)),'功能测试缺失或失败');
    } else requireFact(row.source==='local_executor' && row.summary===rule.check && row.judgment===(rule.check==='write_scope'?'verified':'enforced') &&
      Date.parse(row.start)<=Math.min(...steps.filter(s=>['implementing','repairing'].includes(s.phase)).map(s=>Date.parse(s.started_at))),'限制未覆盖写入区间');
  }
  for (const c of v.criteria) {
    const required=contract.rules.filter(r=>r.criterion_index===c.index);
    requireFact(required.length && c.rule_refs?.length===required.length && required.every(r=>c.rule_refs?.some(ref=>ref.rule_id===r.id &&
      refs.some(x=>x.rule_id===r.id && x.evidence_id===ref.evidence_id))),'验收索引与必要规则不匹配');
  }
  return true;
}
