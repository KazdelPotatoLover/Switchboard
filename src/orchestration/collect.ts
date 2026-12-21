import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { appendRunEvent, type OrchestrationRunJournal as Journal } from './journal.js';
import { boundEvidenceSchema, type AuditArtifact, type BoundEvidence } from './types.js';

const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
export function currentRecords(j:Journal,sha:string,fp:string) {
  const test=j.steps.filter(s=>s.phase==='testing').at(-1);
  return (j.evidence ?? []).filter(e=>e.run_id===j.run_id && e.project_id===j.project_id && e.change_id===j.change_id &&
    e.requirement_version===j.requirement_version && e.task_definition_version===j.task_definition_version &&
    e.policy_version===j.scope_policy?.policy_version && e.base_sha===j.base_sha && e.candidate_sha===sha &&
    e.worktree_fingerprint===fp && e.step_id===test?.id);
}

/** A fixed read-only checker. No input from an audit is ever interpreted as a path or command. */
export async function collect(j:Journal, records:BoundEvidence[], requests:NonNullable<AuditArtifact['evidence_requests']>,
  limits:{max_rounds:number;max_seconds:number}, deadline:number, checkpoint:()=>Promise<void>, stopped:()=>boolean) {
  const rounds=j.collections??=[];
  const unique=[...new Map(requests.map(r=>[r.rule_id+':'+r.type,r])).entries()].sort(([a],[b])=>a.localeCompare(b));
  const facts=[...new Set(records.filter(e=>e.summary!=='file_manifest').map(e=>[e.rule_id,e.summary,e.judgment].join(':')))].sort();
  const first=records[0];
  if (!first || !j.worktree_path || unique.some(([,r])=>!records.some(e=>e.rule_id===r.rule_id))) return '补证请求无法绑定';
  const key=hash([j.requirement_version,j.task_definition_version,first.policy_version,first.base_sha,first.candidate_sha,
    first.worktree_fingerprint,unique.map(([k])=>k),facts]);
  let row=rounds.find(r=>r.key===key);
  if (row && row.result!=='pending') return '补证无新增事实，保留候选';
  if (!limits.max_seconds || !limits.max_rounds || deadline<=Date.now() || (!row && rounds.length>=limits.max_rounds)) return '补证预算不足';
  if (!row) {
    row={key,round:rounds.length+1,requests:unique.map(([,r])=>r),result:'pending',started_at:new Date().toISOString()};
    rounds.push(row);
    appendRunEvent(j,'evidence.collecting','local_executor',{round:row.round,candidate_sha:first.candidate_sha});
    await checkpoint();
  }
  if (stopped()) return '补证被中断';
  const end=Math.min(deadline,Date.parse(row.started_at ?? '')+limits.max_seconds*1000);
  const timeout=end-Date.now();
  row.result='unavailable';
  if (timeout>0 && row.requests.every(r=>r.type==='file_manifest')) {
    try {
      const {stdout}=await promisify(execFile)('git',['diff','--raw','--no-abbrev','--no-ext-diff','--no-textconv','-z',first.base_sha,first.candidate_sha,'--'],
        {cwd:j.worktree_path,timeout,maxBuffer:1024*1024,encoding:'buffer'});
      if (stopped()) { row.result='pending'; return '补证被中断'; }
      if (Date.now()<end && stdout.length) {
        const digest=createHash('sha256').update(stdout).digest('hex');
        row.material=digest;
        row.result=records.some(e=>e.summary==='file_manifest')?'unchanged':'added';
        if (row.result==='added') {
          const now=new Date().toISOString();
          for (const r of row.requests) {
            const base=records.find(e=>e.rule_id===r.rule_id)!;
            j.evidence!.push(boundEvidenceSchema.parse({...base,source:'local_executor',summary:'file_manifest',judgment:'verified',
              evidence_id:randomUUID(),run_epoch:j.run_epoch,start:row.started_at,end:now,collected_at:now,material:digest}));
          }
        }
      }
    } catch { row.result='unavailable'; }
  }
  appendRunEvent(j,'evidence.'+row.result,'local_executor',{round:row.round,result:row.result,candidate_sha:first.candidate_sha,
    duration_ms:row.started_at ? Math.max(0,Date.now()-Date.parse(row.started_at)) : undefined});
  await checkpoint();
  if (row.result!=='added') return '补证无新增事实或缺少历史证据，保留候选';
}
