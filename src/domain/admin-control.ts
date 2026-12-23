import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Database } from '../db/client.js';
import { redact, type Actor } from './contracts.js';
import { audit, authorized, conflict, lockProjects, missing, type AdminScope } from './lifecycle.js';

export const controlInput = z.object({
  run:z.uuid(), project:z.uuid(), revision:z.string().regex(/^[0-9]+$/),
  action:z.enum(['pause','resume','cancel','retry','withdraw']),
  answer:z.string().trim().min(1).max(1600).optional(), command:z.uuid().optional(),
}).strict();

export async function requestControl(db:Database, scope:AdminScope, input:z.infer<typeof controlInput>) {
  return db.transaction(async tx=>{
    const {run,project,action,answer}=input;
    await lockProjects(tx,scope,[project]);
    const [r]=await tx.execute<{state:string;run_epoch:number;control_version:number;revision:string;change_id:string;stale:boolean}>(sql`
      select r.state,r.run_epoch,r.control_version,r.xmin::text revision,r.change_id,
        (c.definition_version<>r.task_definition_version or g.definition_version<>r.requirement_version or
          g.plan_state<>'ready' or p.state<>'active' or c.status in ('completed','abandoned')) stale
      from workflow_runs r join live_changes c on c.id=r.change_id join live_goals g on g.id=r.goal_id
      join live_projects p on p.id=r.project_id where r.id=${run} and p.id=${project} and ${authorized(scope)}
      and ${scope.userId ? sql`r.initiator_user_id=${scope.userId}`:sql`true`} for update of r`);
    if (!r) missing();
    if (input.revision!==r.revision) conflict('运行已更新，请刷新后重试');
    if (action==='withdraw') {
      const removed=await tx.execute(sql`update admin_commands set status='withdrawn',answer=null where id=${input.command??null}
        and run_id=${run} and status='pending' and expires_at>now() returning id`);
      if (!removed.length) conflict('命令已被领取或撤回，请刷新');
    } else {
      const terminal=['failed','cancelled','completed'].includes(r.state);
      if (answer || (r.state==='waiting_input' && action==='resume')) conflict('请使用问题卡片提交决定，不能直接恢复等待中的运行');
      if ((action==='retry' && r.state!=='failed') || (action!=='retry' && terminal) ||
          (action==='resume' && !['paused','recovery_required'].includes(r.state)) ||
          (action==='pause' && ['paused','waiting_input','recovery_required','cancelling'].includes(r.state))) {
        conflict('该状态不接受此操作');
      }
      if (['resume','retry'].includes(action) && r.stale) conflict('任务已关闭、定义变化或需求尚未就绪，请先核查');
      if (action==='retry' && (await tx.execute(sql`select 1 from workflow_runs where change_id=${r.change_id} and id<>${run}
        and (state not in ('completed','failed','cancelled') or started_at>=(select started_at from workflow_runs where id=${run}))`)).length) conflict('该任务已有更新的运行');
      await tx.execute(sql`update admin_commands set status='expired',answer=null where run_id=${run} and status in ('pending','dispatching') and expires_at<=now()`);
      if ((await tx.execute(sql`select 1 from admin_commands where run_id=${run} and (status in ('pending','dispatching')
        or (status='delivered' and action<>'ask' and revision=${r.revision} and expires_at>now()))`)).length) conflict('已有待确认的命令，请等待执行端上报');
      await tx.execute(sql`insert into admin_commands(id,run_id,action,actor,epoch,control_version,state,revision)
        values(${randomUUID()},${run},${action},${scope.member},${r.run_epoch},${r.control_version},${r.state},${r.revision})`);
    }
    await audit(tx,scope,project,run,'control.'+action);
    return {status:action==='withdraw'?'withdrawn':'pending'};
  });
}

// Agent-only pull protocol. No filesystem paths, model selections or shell input
// come from HTTP. A client must match the existing run identity before pickup.
export const exchangeInput=z.discriminatedUnion('op',[
  z.object({op:z.literal('poll'),project:z.uuid(),ready:z.array(z.object({id:z.uuid(),epoch:z.number().int(),
    cv:z.number().int(),candidate:z.string().max(64).nullable(),goal:z.number().int(),task:z.number().int(),
    state:z.enum(['waiting_input','cancelled']),ask:z.boolean()}).strict()).max(50).optional()}).strict(),
  z.object({op:z.literal('take'),project:z.uuid(),id:z.uuid()}).strict(),
  z.object({op:z.literal('ack'),project:z.uuid(),id:z.uuid(),result:z.enum(['delivered','rejected']),replacement:z.uuid().optional(),
    reply:z.string().trim().min(1).max(1600).optional()}).strict(),
]);
export async function exchange(db:Database, actor:Actor, d:z.infer<typeof exchangeInput>) {
  if (actor.role!=='agent' || (actor.account && actor.account.project_id!==d.project) ||
      (actor.localClientProject && actor.localClientProject!==d.project)) missing();
  const identity=actor.account ? sql`r.credential_id=${actor.account.credential_id} and r.initiator_user_id=${actor.account.user_id}`
    :sql`r.repo=${actor.repo} and r.initiator_member=${actor.member} and r.initiator_user_id is null`;
  return db.transaction(async tx=>{
    const select=sql`from admin_commands a join workflow_runs r on r.id=a.run_id join live_changes c on c.id=r.change_id
      join live_goals g on g.id=r.goal_id join live_projects p on p.id=r.project_id
      where r.project_id=${d.project} and ${identity}`;
    if (d.op==='poll') {
      if (d.ready?.length) await tx.execute(sql`insert into run_receivers(run_id,epoch,control_version,candidate,can_ask)
        select r.id,r.run_epoch,r.control_version,r.candidate_sha,b.ask from workflow_runs r
        join jsonb_to_recordset(${JSON.stringify(d.ready)}::jsonb) b(id uuid,epoch int,cv int,candidate text,goal int,task int,state text,ask boolean)
          on b.id=r.id and b.epoch=r.run_epoch and b.cv=r.control_version and b.candidate is not distinct from r.candidate_sha
          and b.goal=r.requirement_version and b.task=r.task_definition_version and b.state=r.state
        where r.project_id=${d.project} and ${identity}
        on conflict(run_id) do update set epoch=excluded.epoch,control_version=excluded.control_version,
          candidate=excluded.candidate,can_ask=excluded.can_ask,seen_at=clock_timestamp()`);
      return Array.from(await tx.execute(sql`select a.id,a.run_id ${select} and a.status='pending'
        and (a.action not in ('ask','redo') or ${!!d.ready}) and a.expires_at>now() order by a.created_at limit 50`));
    }
    const [row]=await tx.execute<{valid:boolean;status:string;action:string;run_id:string;epoch:number;control_version:number;
      state:string;answer:string|null;change_id:string;candidate_sha:string|null;requirement_version:number;task_definition_version:number;budget:Record<string,number>}>(sql`
      select a.status,a.action,a.run_id,a.epoch,a.control_version,a.state,a.answer,r.change_id,r.candidate_sha,r.requirement_version,r.task_definition_version,r.budget,
        (a.expires_at>now() and a.epoch=r.run_epoch and a.control_version=r.control_version and
        ((a.action in ('pause','cancel') and r.state=a.state) or a.revision=r.xmin::text) and
        (a.action in ('pause','cancel') or (p.state='active' and g.plan_state='ready' and c.status not in ('abandoned','completed')
          and c.definition_version=r.task_definition_version and g.definition_version=r.requirement_version
          and (a.action not in ('retry','redo') or not exists(select from workflow_runs newer where newer.change_id=r.change_id
            and newer.id<>r.id and (newer.started_at>=r.started_at or newer.state not in ('completed','failed','cancelled'))))
          and (a.action not in ('ask','resume') or a.state<>'waiting_input' or exists(select from run_questions q join run_decision_events e
            on e.run_id=q.id and e.snapshot=q.snapshot where e.command_id=a.id and q.id=r.id and q.issue='business'))))) as valid
        ${select} and a.id=${d.id} for update of a`);
    if (!row) missing();
    if (d.op==='ack') {
      if (row.status!=='dispatching') conflict('交接已结束');
      if ((d.result==='delivered' && ['retry','redo'].includes(row.action)) !== !!d.replacement ||
          (row.action==='ask' && d.result==='delivered') !== !!d.reply) conflict('回执类型不匹配');
      if (d.reply) {
        if (!row.valid) conflict('问题已变化，不能接收旧答复');
        await tx.execute(sql`insert into run_decision_events(run_id,snapshot,kind,body,actor,command_id)
          select id,snapshot,'reply',${redact(d.reply)},${actor.member},${d.id} from run_questions where id=${row.run_id}`);
      }
      await tx.execute(sql`update admin_commands set status=${d.result},answer=null,replacement=${d.replacement??null},
        detail=${d.result==='rejected'?'执行端拒绝，请检查本地运行日志、版本与安全限制':null} where id=${d.id}`);
      return null;
    }
    if (row.status!=='pending') conflict('请求已被领取或撤销');
    if (!row.valid) {
      await tx.execute(sql`update admin_commands set status='expired',answer=null where id=${d.id}`);
      return null;
    }
    await tx.execute(sql`update admin_commands set status='dispatching',answer=null,taken_at=clock_timestamp() where id=${d.id}`);
    const conversation=row.action==='ask'?Array.from(await tx.execute(sql`select e.kind,e.body from run_decision_events e
      join run_questions q on q.id=e.run_id and q.snapshot=e.snapshot where e.run_id=${row.run_id}
      and e.command_id<>${d.id} and (e.kind='reply' or (e.kind='ask' and exists(select from run_decision_events b where b.command_id=e.command_id and b.kind='reply')))
      order by e.seq desc limit 6`)).reverse():undefined;
    return {...row,id:d.id,conversation};
  });
}
