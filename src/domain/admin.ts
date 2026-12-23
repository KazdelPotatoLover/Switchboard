import { sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Database } from '../db/client.js';
import type { CollaborationService } from './service.js';
import { DomainError, type Actor } from './contracts.js';
import { audit, authorized, conflict, lockProjects, missing, resourceKind, type AdminScope } from './lifecycle.js';
import { Reliability } from './reliability.js';

export const adminQuery = z.object({
  view: z.enum(['project','goal','task','inbox','run','trash','audit']),
  q: z.string().trim().max(200).default(''), state: z.string().max(60).default(''),
  project: z.uuid().optional(), page: z.coerce.number().int().min(1).max(100000).default(1),
  bucket:z.enum(['attention','business','permission','working','fault','saved','all']).default('attention'),
}).strict();

export async function listAdmin(db: Database, scope: AdminScope, query: z.infer<typeof adminQuery>) {
  const owned = sql`select p.* from projects p where ${authorized(scope)}
    and ${query.project ? sql`p.id=${query.project}` : sql`true`}`;
  const runs = sql`select r.id, r.project_id,c.title,r.state,r.updated_at as at,
    jsonb_build_object('kind','run','version',r.revision,'reason',coalesce(r.waiting_reason,r.failure_reason),
      'epoch',r.run_epoch,'member',r.initiator_member,'change',r.change_id,'issue',r.issue,'choice',r.choice,'online',r.online,
      'prepared',r.prepared,'turn',r.turn,'bucket',case
        when r.stale or r.uncertain then 'fault'
        when r.status in ('dispatching','pending') or r.awaiting or r.state in ('queued','planning','plan_review','implementing','testing','code_review','finalizing','cancelling') then 'working'
        when r.state='cancelled' and r.prepared and r.replacement is null then 'permission'
        when r.choice is not null then 'saved'
        when r.issue in ('business','restricted') then 'business'
        when r.issue in ('history','permission') then 'permission' else 'fault' end,
      'command',case when r.command_id is not null then jsonb_build_object('action',r.action,'id',r.command_id,'detail',r.detail,
        'replacement',r.replacement,'awaiting',r.awaiting,'status',r.status,'uncertain',r.uncertain) end) as info
    from run_cards r join live_changes c on c.id=r.change_id join owned on owned.id=r.project_id
    where ${scope.userId ? sql`r.initiator_user_id=${scope.userId}` : sql`true`}`;
  const inbox = sql`${runs} and (r.state not in ('completed','cancelled') or (r.state='cancelled' and r.prepared and r.replacement is null))
    and (r.state not in ('failed','cancelled') or (c.status not in ('completed','abandoned') and not exists
      (select 1 from workflow_runs n where n.change_id=r.change_id and n.started_at>r.started_at)))
    union all select d.id,d.project_id,d.question,d.status,d.created_at,
      jsonb_build_object('kind','decision','bucket','business','version',d.version,'reason',d.context,'options',d.options,'recommendation',d.recommendation)
      from live_decisions d join owned on owned.id=d.project_id where d.status='needs_input'`;
  const sources = {
    project: sql`select p.id,p.id project_id,p.title,p.state,p.created_at as at,
      jsonb_build_object('version',p.version,'description',p.description,'default',p.is_default,
        'goals',(select count(*) from live_goals g where g.project_id=p.id),
        'tasks',(select count(*) from live_changes c where c.project_id=p.id)) info from owned p where trash_id is null`,
    goal: sql`select g.id,g.project_id,g.title,g.plan_state state,g.created_at as at,
      jsonb_build_object('version',g.version,'objective',g.objective,'acceptance',g.acceptance,'restricted',g.acceptance_contract is not null,
        'member',g.created_by) info from live_goals g join owned on owned.id=g.project_id`,
    task: sql`select c.id,c.project_id,c.title,c.status state,c.updated_at as at,
      jsonb_build_object('version',c.version,'acceptance',c.task_acceptance,'goal',g.title,'managed',c.lifecycle='managed',
        'restricted',c.acceptance_contract is not null,'member',c.created_by,'summary',c.summary) info
      from live_changes c join live_goals g on g.id=c.goal_id join owned on owned.id=c.project_id`,
    run: runs, inbox,
    trash: sql`select a.target id,a.project_id,a.title,a.kind state,a.deleted_at as at,
      jsonb_build_object('member',a.actor,'until',a.retain_until,'group',a.id) info from admin_trash a join owned on owned.id=a.project_id where restored_at is null`,
    audit: sql`select e.id,e.project_id,e.action title,e.actor state,e.created_at as at,jsonb_build_object('target',e.aggregate_id) info
      from domain_events e join owned on owned.id=e.project_id
      union all select a.id,a.project_id,a.action,a.actor_label,a.created_at,jsonb_build_object('target',a.target_id)
        from audit_events a join owned on owned.id=a.project_id`,
  };
  const [result] = await db.execute(sql`with owned as (${owned}), pending as (${inbox}),
    records as (${query.view === 'inbox' ? sql`select * from pending where ${query.bucket==='all' ? sql`true` : query.bucket==='attention'
      ? sql`info->>'bucket' in ('business','permission')` : sql`info->>'bucket'=${query.bucket}`}` : sources[query.view]}),
    filtered as (select r.*,p.title project, ${scope.repo ? sql`case when p.repo<>${scope.repo} then p.id end` : sql`null::uuid`} folder
      from records r join owned p on p.id=r.project_id
      where strpos(lower(concat_ws(' ',r.title,r.id,p.title,r.info->>'member',r.state)),lower(${query.q}::text))>0
        and (${query.state}='' or r.state=${query.state}))
    select (select count(*)::int from filtered) total,
      (select jsonb_agg(page order by at desc,id) from (select * from filtered order by at desc,id limit 25 offset ${(query.page-1)*25}) page) items,
      (select jsonb_agg(distinct state) from records) states,
      (select jsonb_object_agg(bucket,n) from (select info->>'bucket' bucket,count(*) n from pending group by 1) b) buckets,
      (select jsonb_agg(jsonb_build_object('id',p.id,'title',p.title,'active',p.state='active') order by p.title,p.id)
        from projects p where ${authorized(scope)} and p.trash_id is null) projects,
      jsonb_build_object('project',(select count(*) from owned where trash_id is null),
        'goal',(select count(*) from live_goals where project_id in (select id from owned)),
        'task',(select count(*) from live_changes where project_id in (select id from owned)),
        'inbox',(select count(*) from pending where info->>'bucket' in ('business','permission'))) counts`);
  return result;
}

export const editInput = z.object({
  op: z.literal('save'), kind: resourceKind, id: z.uuid().optional(), project: z.uuid().optional(),
  goal: z.uuid().optional(), version: z.number().int().positive().optional(), title: z.string().trim().min(1).max(200),
  description: z.string().trim().max(2000).optional(), state: z.string().max(30).optional(),
  acceptance: z.array(z.string().trim().min(1).max(500)).min(1).max(30).optional(), request: z.uuid(),
}).strict();
export const actionInput = z.discriminatedUnion('op', [editInput,
  z.object({ op: z.literal('clean'), project: z.uuid() }).strict(),
  z.object({ op: z.literal('resolve'), project: z.uuid(), id: z.uuid(), version: z.number().int().positive(),
    option: z.uuid(), answer: z.string().trim().min(1).max(2000), request: z.uuid() }).strict(),
]);

export async function adminAction(service: CollaborationService, scope: AdminScope, actor: Actor, d: z.infer<typeof actionInput>, clock: () => Date) {
  if (actor.role !== 'human' || (actor.account && actor.account.project_role !== 'owner')) missing();
  if (d.op === 'save' && d.kind === 'project') {
    if (actor.account || (scope.folder && scope.folder !== d.id)) throw new DomainError('FORBIDDEN','请使用项目管理接口',403);
    return service.execute(actor,'switchboard_manage_project',{request_id:d.request,operation:d.id?'update':'create',
      project_id:d.id,expected_version:d.version,title:d.title,description:d.description,state:d.state});
  }
  const pid = d.project;
  if (!pid || (scope.folder && pid !== scope.folder) || (actor.account && pid !== actor.account.project_id)) missing();
  const [p] = await service.db.execute(sql`select id from live_projects p where p.id=${pid} and ${authorized(scope)}`);
  if (!p) missing();
  if (d.op === 'clean') return service.db.transaction(async tx => {
    await lockProjects(tx,scope,[pid]);
    const counts = await new Reliability(tx,actor,clock).maintain(pid);
    await audit(tx,scope,pid,pid,'cleanup');
    return counts;
  });
  if (d.op === 'resolve') {
    if (!(await service.db.execute(sql`select id from live_decisions where id=${d.id} and project_id=${pid}`)).length) missing();
    return service.execute(actor,'resolve_decision',{request_id:d.request,decision_id:d.id,expected_version:d.version,option_id:d.option,resolution:d.answer});
  }
  const common = {request_id:d.request,title:d.title};
  if (d.id) {
    const table = sql.identifier(d.kind==='goal' ? 'live_goals' : 'live_changes');
    if (!(await service.db.execute(sql`select 1 from ${table} where id=${d.id} and project_id=${pid}`)).length) missing();
    if (d.kind==='goal') return service.execute(actor,'switchboard_manage_goal',{...common,goal_id:d.id,expected_version:d.version,
      objective:d.description,plan_state:d.state,acceptance:d.acceptance});
    return service.execute(actor,'switchboard_manage_work',{...common,change_id:d.id,expected_version:d.version,task_acceptance:d.acceptance});
  }
  if (d.kind==='goal') return service.execute(actor,'switchboard_register_goal',{...common,project_id:pid,objective:d.description,
    plan_state:d.state,acceptance:d.acceptance});
  if (!d.goal) missing();
  const [goal] = await service.db.execute<{acceptance:string[];restricted:boolean}>(sql`select acceptance,acceptance_contract is not null as restricted
    from live_goals where id=${d.goal} and project_id=${pid}`);
  if (!goal) missing();
  if (goal.restricted) conflict('受限需求请由原对话拆分任务');
  return service.execute(actor,'switchboard_start_work',{...common,goal_id:d.goal,agent_type:'admin',mode:'propose',
    task_acceptance:d.acceptance ?? goal.acceptance,goal_criteria_indices:goal.acceptance.map((_,i)=>i)});
}
