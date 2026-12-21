type Run={id:string;template:string;state:string};
type Step={run_id:string;phase:string;status:string;verdict:string|null;model_verified:boolean;actual_model:string|null;usage:Record<string,unknown>|null};
type Event={run_id:string;event_type:string;category:string|null;created_at:string};
const ratio=(n:number,d:number)=>d ? Number((n/d).toFixed(3)):null;
function index<T extends {run_id:string}>(rows:T[]) {
  const result=new Map<string,T[]>();
  for (const row of rows) {
    const list=result.get(row.run_id) ?? [];
    list.push(row);
    result.set(row.run_id,list);
  }
  return result;
}
function empty() {
  return {runs:0,first_audits:0,first_passes:0,collection_runs:0,resolved:0,waiting:0,terminated:0,
    repeated_questions:0,extra_audit_calls:0,unknown_audit_usage:0,wait_ms:0,open_waits:0,human_interventions:0,
    business_decisions:0,confirmed_violations:0,evidence_gaps:0,unconfirmed_suspicions:0};
}
function finish(c:ReturnType<typeof empty>) {
  return {...c,first_audit_pass_rate:ratio(c.first_passes,c.first_audits),collection_success_rate:ratio(c.resolved,c.collection_runs),
    human_intervention_rate:ratio(c.human_interventions,c.runs)};
}
/** Inputs are ordered by epoch/attempt and epoch/sequence. Never group by a requested model. */
export function summarizeAuditEffects(runs:Run[],steps:Step[],events:Event[],now=Date.now()) {
  const total=empty();
  const groups=new Map<string,{template:string;model:string;counts:ReturnType<typeof empty>}>();
  const byRun=index(steps.filter(s=>s.phase==='code_review'));
  const history=index(events);
  for (const run of new Map(runs.map(r=>[r.id,r])).values()) {
    const audits=byRun.get(run.id) ?? [];
    const first=audits[0];
    const model=first?.model_verified && first.actual_model ? first.actual_model:'unknown';
    const key=JSON.stringify([run.template,model]);
    const group=groups.get(key) ?? {template:run.template,model,counts:empty()};
    groups.set(key,group);
    const list=history.get(run.id) ?? [];
    const has=(type:string)=>list.some(e=>e.event_type===type);
    let since:number|undefined,wait=0;
    for (const e of list) {
      const at=Date.parse(e.created_at);
      if (!Number.isFinite(at)) continue;
      if (e.event_type==='run.waiting_input') since??=at;
      if (since!==undefined && ['run.resumed','control.cancel','run.cancelled','run.failed','run.completed'].includes(e.event_type)) {
        wait+=Math.max(0,at-since); since=undefined;
      }
    }
    const questions=audits.filter(s=>s.verdict==='needs_input').length;
    const collected=has('evidence.collecting');
    const missing=collected || list.some(e=>e.category==='evidence') || audits.some(s=>s.verdict==='missing_evidence');
    const violation=has('policy.violated');
    for (const c of [total,group.counts]) {
      c.runs++;
      if (first) c.first_audits++;
      if (first?.status==='completed' && first.verdict==='pass') c.first_passes++;
      if (collected) {
        c.collection_runs++;
        if (has('evidence.added') && audits.at(-1)?.verdict==='pass' && run.state==='completed') c.resolved++;
        else if (['cancelled','failed','completed'].includes(run.state)) c.terminated++;
        else c.waiting++;
      }
      const calls=audits.map(a=>a.usage?.requests);
      if (calls.some(n=>typeof n!=='number' || !Number.isSafeInteger(n) || n<0)) c.unknown_audit_usage++;
      else c.extra_audit_calls+=Math.max(0,(calls as number[]).reduce((a,b)=>a+b,0)-1);
      c.repeated_questions+=Math.max(0,questions-1);
      if (questions || list.some(e=>e.category==='business')) c.business_decisions++;
      if (violation) c.confirmed_violations++;
      else if (audits.some(s=>s.verdict==='policy_violation')) c.unconfirmed_suspicions++;
      if (missing) c.evidence_gaps++;
      if (list.some(e=>['control.correct','control.stop_confirmed','control.switch_role_model','control.pause','control.cancel'].includes(e.event_type))) c.human_interventions++;
      c.wait_ms+=wait;
      if (since!==undefined && run.state==='waiting_input') { c.wait_ms+=Math.max(0,now-since); c.open_waits++; }
    }
  }
  return {total:finish(total),groups:[...groups.values()].map(({template,model,counts})=>({template,model,...finish(counts)}))};
}
