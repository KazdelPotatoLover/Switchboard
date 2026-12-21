import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { appendRunEvent, type OrchestrationRunJournal as Journal } from './journal.js';
import { boundEvidenceSchema, type TestReportArtifact } from './types.js';
import { assertGitBoundary } from './isolation.js';

export function observe(j: Journal, phase: 'start'|'tool'|'written'|'tested'|'audit'|'delivery', step?: string) {
  if (!j.acceptance_contract) return;
  appendRunEvent(j,'policy.'+phase,'local_executor',{ step_id:step, candidate_sha:phase==='start'?null:j.candidate_sha,
    base_sha:j.base_sha, fingerprint:j.worktree_fingerprint, policy_version:j.scope_policy?.policy_version,
    requirement_version:j.requirement_version, task_definition_version:j.task_definition_version });
}

export function policyGap(j: Journal, repo: string, report: TestReportArtifact | null, delivery=false) {
  const contract=j.acceptance_contract;
  if (!contract) return;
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
    if (previous?.some(e=>e.step_id===test.id)) continue;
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
