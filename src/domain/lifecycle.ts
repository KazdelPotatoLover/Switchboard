import { createHash, randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Database, QueryDatabase, Transaction } from '../db/client.js';
import * as t from '../db/schema.js';
import { DomainError } from './contracts.js';

export type AdminScope = { member: string; userId?: string; repo?: string; folder?: string;
  additional?: { id: string; repo: string; recoveryOnly: boolean }[] };
export function authorized(scope: AdminScope) {
  if (scope.userId) return sql`exists (select 1 from project_memberships m join users u on u.id=m.user_id
    where m.project_id=p.id and m.role='owner' and m.left_at is null and u.status='active' and u.id=${scope.userId})`;
  if (!scope.repo) throw new DomainError('FORBIDDEN', '缺少管理范围', 403);
  const primary = sql`p.repo=${scope.repo} and ${scope.folder ? sql`p.id=${scope.folder}` : sql`true`}`;
  if (!scope.additional?.length) return primary;
  const extra = scope.additional.map(g => sql`(p.id=${g.id} and p.repo=${g.repo} and ${g.recoveryOnly ? sql`p.trash_id is not null` : sql`true`})`);
  return sql`((${primary}) or ${sql.join(extra, sql` or `)})`;
}

export const resourceKind = z.enum(['project','goal','task']);
export const lifecycleInput = z.object({
  op: z.enum(['preview','delete','restore']), kind: resourceKind,
  ids: z.array(z.uuid()).min(1).max(50).refine(ids => new Set(ids).size === ids.length),
  signature: z.string().length(64).optional(),
  groups: z.array(z.uuid()).min(1).max(50).optional(),
}).strict();
const tables = { project: 'projects', goal: 'goals', task: 'changes' };
export function conflict(message: string): never { throw new DomainError('ADMIN_CONFLICT', message, 409); }
export function missing(): never { throw new DomainError('NOT_FOUND', '记录不存在或没有管理权限', 404); }
export async function audit(db: QueryDatabase, scope: AdminScope, project: string, id: string, action: string) {
  await db.insert(t.events).values({ id: randomUUID(), project_id: project, repo: scope.repo ?? '', actor: scope.member,
    actor_user_id: scope.userId, action: 'admin.' + action, aggregate_id: id, data: {} });
}

// Serialize with both the legacy repo lock and the project/maintenance locks.
export async function lockProjects(tx: Transaction, scope: AdminScope, projects: string[]) {
  const ordered = [...new Set(projects)].sort();
  if (scope.repo) await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${scope.repo},0))`);
  for (const id of ordered) {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${id},0))`);
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${'project:' + id},0))`);
    if (!(await tx.execute(sql`select 1 from projects p where p.id=${id} and ${authorized(scope)} for update`)).length) missing();
  }
}

type Root = { id: string; project: string; title: string; version: number; group_id: string | null };
async function impact(tx: Transaction, kind: z.infer<typeof resourceKind>, root: Root) {
  const selected = kind === 'project' ? sql`true` : kind === 'goal' ? sql`goal_id=${root.id}` : sql`id=${root.id}`;
  const [row] = await tx.execute<{ goals: number; tasks: number; runs: number; credentials: number; leases: number;
    active: number; runtime: number; dependencies: number; decisions: number; fingerprint: string }>(sql`
    with work as (select * from live_changes where project_id=${root.project} and ${selected}),
    requirements as (select * from live_goals where project_id=${root.project} and ${kind === 'project' ? sql`true` : kind === 'goal' ? sql`id=${root.id}` : sql`false`}),
    runs as (select * from workflow_runs where change_id in (select id from work)),
    credentials as (select id from agent_credentials where project_id=${root.project} and revoked_at is null and ${kind === 'project'})
    select (select count(*)::int from requirements) goals, (select count(*)::int from work) tasks,
      (select count(*)::int from runs) runs, (select count(*)::int from credentials) credentials,
      (select count(*)::int from work_claims where change_id in (select id from work) and released_at is null and expires_at>now()) leases,
      (select count(*)::int from runs where state not in ('completed','failed','cancelled')) +
      (select count(*)::int from admin_commands where run_id in (select id from runs) and action in ('retry','redo')
        and status in ('pending','dispatching','delivered') and expires_at>now()) +
      (select count(*)::int from work where lifecycle='legacy' and status in ('implementing','verifying')
        and not exists(select 1 from runs where change_id=work.id)) active,
      (select count(*)::int from session_runtimes r where project_id=${root.project} and expires_at>now() and state in ('waiting','running')
        and (${kind === 'project'} or (state='running' and session_id in (select session_id from change_sessions where change_id in (select id from work))))) runtime,
      (select count(*)::int from change_dependencies where depends_on_id in (select id from work) and change_id not in (select id from work)) +
      (select count(*)::int from work_relations where relation='depends_on' and to_change_id in (select id from work) and from_change_id not in (select id from work)) +
      (select count(*)::int from workflow_run_subtasks where (run_id in (select id from runs)) <> (change_id in (select id from work))) dependencies,
      (select count(*)::int from decision_impacts i join decisions d on d.id=i.decision_id where i.change_id in (select id from work)
        and d.status in ('negotiating','needs_input','deferred')) decisions,
      concat((select string_agg(id::text||version,',' order by id) from work),
        (select string_agg(id::text||version,',' order by id) from requirements),
        (select string_agg(id::text,',' order by id) from credentials)) fingerprint`);
  return row!;
}

export async function lifecycle(db: Database, scope: AdminScope, input: z.infer<typeof lifecycleInput>, days: number) {
  const { kind, op, ids } = input;
  const table = sql.identifier(tables[kind]);
  const list = sql.join(ids.map(id => sql`${id}::uuid`), sql`,`);
  return db.transaction(async tx => {
    const load = () => tx.execute<Root>(sql`select x.id,p.id as project,x.title,x.version,x.trash_id as group_id
      from ${table} x join projects p on p.id=${kind === 'project' ? sql`x.id` : sql`x.project_id`}
      where x.id in (${list}) and ${authorized(scope)} order by x.id`);
    const before = await load();
    if (before.length !== ids.length) missing();
    await lockProjects(tx, scope, before.map(r => r.project));
    const roots = await load();
    if (roots.length !== ids.length) missing();
    if (op === 'restore') {
      for (const row of roots) {
        const [entry] = await tx.execute(sql`select id from admin_trash where id=${row.group_id} and kind=${kind} and target=${row.id} and restored_at is null`);
        if (!entry || !row.group_id || input.groups?.[ids.indexOf(row.id)] !== row.group_id) conflict('回收站已更新，请刷新');
        if (kind !== 'project' && !(await tx.execute(sql`select 1 from live_projects where id=${row.project}`)).length) conflict('请先恢复所属项目');
        if (kind === 'task' && !(await tx.execute(sql`select 1 from changes c join live_goals g on g.id=c.goal_id where c.id=${row.id}`)).length) conflict('请先恢复所属需求');
        for (const name of Object.values(tables)) {
          await tx.execute(sql`update ${sql.identifier(name)} set trash_id=null,version=version+1 where trash_id=${row.group_id}`);
        }
        await tx.execute(sql`update admin_trash set restored_at=now() where id=${row.group_id}`);
        await audit(tx, scope, row.project, row.id, kind + '.restored');
      }
      return { count: roots.length };
    }
    if (roots.some(row => row.group_id)) conflict('记录已删除，请刷新');
    const effects = await Promise.all(roots.map(row => impact(tx, kind, row)));
    const blocked = effects.some(r => r.active || r.leases || r.dependencies || r.decisions || r.runtime);
    const signature = createHash('sha256').update(JSON.stringify([kind,roots,effects,days])).digest('hex');
    if (op === 'preview') return { signature, blocked, days, effects: effects.map(({ fingerprint: _unused,...counts },i) => ({title:roots[i]!.title,...counts})) };
    if (blocked || signature !== input.signature) conflict('范围已变化或存在阻塞，请重新预览');
    for (const row of roots) {
      const group = randomUUID();
      await tx.execute(sql`insert into admin_trash(id,project_id,kind,target,title,actor,retain_until)
        values(${group},${row.project},${kind},${row.id},${row.title},${scope.member},now()+${days}::int * interval '1 day')`);
      if (kind === 'project') {
        await tx.execute(sql`update agent_credentials set revoked_at=now(),revoke_reason='project_deleted',revoked_by_user_id=${scope.userId ?? null}
          where project_id=${row.id} and revoked_at is null`);
        await tx.execute(sql`update projects set trash_id=${group},version=version+1,authz_version=authz_version+1,
          pending_transfer_to_user_id=null,pending_transfer_initiated_at=null where id=${row.id}`);
      }
      if (kind !== 'task') await tx.execute(sql`update goals set trash_id=${group},version=version+1 where trash_id is null and project_id=${row.project}
        and ${kind === 'goal' ? sql`id=${row.id}` : sql`true`}`);
      await tx.execute(sql`update changes set trash_id=${group},version=version+1 where trash_id is null and project_id=${row.project}
        and ${kind === 'project' ? sql`true` : kind === 'goal' ? sql`goal_id=${row.id}` : sql`id=${row.id}`}`);
      await audit(tx, scope, row.project, row.id, kind + '.deleted');
    }
    return { count: roots.length };
  });
}
