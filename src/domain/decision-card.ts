import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Database, Transaction } from '../db/client.js';
import { decisionOptions } from '../orchestration/types.js';
import { redact } from './contracts.js';
import { audit, authorized, conflict, lockProjects, missing, type AdminScope } from './lifecycle.js';

const target = z.object({project:z.uuid(),run:z.uuid()});
const versioned = target.extend({revision:z.string().regex(/^\d+$/),turn:z.string().regex(/^\d+$/)});
export const decisionInput = z.discriminatedUnion('op',[
  target.extend({op:z.literal('inspect')}).strict(),
  versioned.extend({op:z.literal('answer'),text:z.string().trim().min(1).max(1600),dispatch:z.boolean()}).strict(),
  versioned.extend({op:z.literal('ask'),text:z.string().trim().min(1).max(800)}).strict(),
  versioned.extend({op:z.enum(['defer','hold','send','prepare_redo','redo'])}).strict(),
]);
type Card = {id:string;title:string;revision:string;turn:string;run_epoch:number;control_version:number;state:string;
  issue:string;phase:string|null;waiting_reason:string|null;artifact:Record<string,unknown>|null;choice:string|null;answer:string|null;
  stale:boolean;online:boolean;can_ask:boolean;prepared:boolean;status:string|null;command_id:string|null;action:string|null;
  awaiting:boolean;uncertain:boolean;replacement:string|null;detail:string|null;budget:Record<string,number>;budget_usage:Record<string,number>};

async function load(tx:Transaction,scope:AdminScope,project:string,id:string) {
  const [r]=await tx.execute<Card>(sql`select q.* from run_cards q join live_projects p on p.id=q.project_id
    where q.id=${id} and p.id=${project} and ${authorized(scope)}
      and ${scope.userId ? sql`q.initiator_user_id=${scope.userId}`:sql`true`}`);
  if (!r) missing();
  return r;
}

export async function decideRun(db:Database,scope:AdminScope,d:z.infer<typeof decisionInput>) {
  return db.transaction(async tx=>{
    if (d.op!=='inspect') {
      await lockProjects(tx,scope,[d.project]);
      await tx.execute(sql`select id from workflow_runs where id=${d.run} and project_id=${d.project} for update`);
      await tx.execute(sql`select id from admin_commands where run_id=${d.run} and status in ('pending','dispatching') for update`);
    }
    const r=await load(tx,scope,d.project,d.run);
    if (d.op==='inspect') {
      const history=await tx.execute(sql`select e.kind,e.body,e.created_at,e.snapshot=q.snapshot as current,
        case when a.status in ('pending','dispatching') and a.expires_at<=now() then 'expired' else a.status end status
        from run_decision_events e join run_questions q on q.id=e.run_id left join admin_commands a on a.id=e.command_id
        where e.run_id=${d.run} order by e.seq desc limit 40`);
      const a=r.issue==='business' ? r.artifact : null;
      const options=decisionOptions.safeParse(a?.decision_options);
      const reason=r.waiting_reason?.replace(/^(Code audit needs user decision:|Plan review needs user input:)\s*/,'');
      return {title:r.title,state:r.state,revision:r.revision,turn:r.turn,phase:r.phase,issue:r.issue,choice:r.choice,
        answer:r.answer,reason,summary:typeof a?.summary==='string'?a.summary:null,
        options:options.success?options.data:[],history:Array.from(history).reverse(),online:r.online,canAsk:r.can_ask,
        action:r.action,status:r.status,command:r.command_id,awaiting:r.awaiting,uncertain:r.uncertain,detail:r.detail,
        stale:r.stale,prepared:r.prepared,replacement:r.replacement,models:r.budget.max_model_tasks,minutes:r.budget.max_minutes,
        used:r.budget_usage.model_tasks};
    }
    if (r.revision!==d.revision || r.turn!==d.turn) conflict('运行或决定已更新，请重新打开核对。');
    if (r.stale || (d.op==='redo' ? r.state!=='cancelled' || !r.prepared || r.replacement : r.state!=='waiting_input')) conflict('当前状态或任务版本不允许此操作');
    if (r.uncertain || r.awaiting || ['pending','dispatching'].includes(r.status??'')) conflict('请先核对正在交接的指令');
    const business=r.issue==='business';
    if (['answer','send','ask'].includes(d.op) && !business) conflict('该问题不能通过文字放行');
    if (d.op==='defer' && !['business','permission','history','restricted'].includes(r.issue)) conflict('当前事项不能暂缓');
    if (['prepare_redo','hold'].includes(d.op) && r.issue!=='history') conflict('不适用历史证据处理');
    if (d.op==='send' && !r.answer) conflict('请先记录业务决定');
    const action=d.op==='ask'?'ask':d.op==='prepare_redo'?'cancel':d.op==='redo'?'redo':
      d.op==='send' || (d.op==='answer' && d.dispatch) ? 'resume' : null;
    const text='text' in d ? redact(d.text) : null;
    const command=action?randomUUID():null;
    if (action) {
      if (['prepare_redo','redo'].includes(d.op) && (!Number.isInteger(r.budget.max_model_tasks) || !Number.isInteger(r.budget.max_minutes))) conflict('未核实重做预算，不能停止或重做');
      if (!r.online || (action==='ask' && !r.can_ask)) conflict('原执行端当前无法接收，请刷新或仅保存决定');
      if (action==='redo' && (await tx.execute(sql`select 1 from workflow_runs where change_id=(select change_id from workflow_runs where id=${d.run})
          and id<>${d.run} and (state not in ('failed','cancelled','completed') or started_at>=(select started_at from workflow_runs where id=${d.run}))`)).length) conflict('已存在其他运行');
      await tx.execute(sql`update admin_commands set status='expired',answer=null where run_id=${d.run}
        and status in ('pending','dispatching') and expires_at<=now()`);
      await tx.execute(sql`insert into admin_commands(id,run_id,action,actor,epoch,control_version,state,revision,answer)
        values(${command},${d.run},${action},${scope.member},${r.run_epoch},${r.control_version},${r.state},${r.revision},
        ${action==='resume' ? text??r.answer : action==='ask'?text:null})`);
    }
    await tx.execute(sql`insert into run_decision_events(run_id,snapshot,kind,body,actor,command_id)
      select id,snapshot,${d.op},${text},${scope.member},${command} from run_questions where id=${d.run}`);
    await audit(tx,scope,d.project,d.run,'decision.'+d.op);
    return {status:command?'pending':'recorded',command};
  }, d.op==='inspect'?{isolationLevel:'repeatable read',accessMode:'read only'}:undefined);
}
