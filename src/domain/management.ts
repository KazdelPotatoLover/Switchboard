import { taskContract } from './acceptance.js';
import { passedTestEvidence, summarizeStages, verifiedParticipant, type BoardStep } from './board-stages.js';
import { publish } from './reliability.js';
import { randomUUID } from 'node:crypto';
import { and, desc, eq, gt, inArray, isNull, or, sql } from 'drizzle-orm';
import * as t from '../db/schema.js';
import type { QueryDatabase } from '../db/client.js';
import { DomainError, schemas, type Action, type Actor } from './contracts.js';
import { CLEARING_CLAIM_RELATIONS, evaluateRelations, relatedWork, type ActiveClaimSummary, type GoalSummary, type RelationSummary } from './related.js';

const closed = (status: string) => ['completed', 'abandoned'].includes(status);

export class Management {
  constructor(private db: QueryDatabase, private actor: Actor, private clock: () => Date) {}
  private time() { return this.clock().toISOString(); }
  private acctProjectId(): string | undefined { return this.actor.account?.project_id; }

  async event(action: string, aggregate_id: string, data: Record<string, unknown>) {
    await publish(this.db, this.actor, action, aggregate_id, data, this.clock);
  }

  async project(id: string) {
    if (this.actor.account && id !== this.actor.account.project_id) {
      throw new DomainError('PROJECT_NOT_FOUND', 'Project not found', 404);
    }
    const [p] = await this.db.select().from(t.projects).where(
      this.actor.account
        ? eq(t.projects.id, id)
        : and(eq(t.projects.id, id), eq(t.projects.repo, this.actor.repo)),
    );
    if (!p) throw new DomainError('PROJECT_NOT_FOUND', 'Project not found', 404);
    return p;
  }

  planning(p: typeof t.projects.$inferSelect) {
    if (this.actor.account) {
      if (!this.actor.account.can_plan) {
        throw new DomainError('FORBIDDEN', 'Project planning requires project owner or an explicitly authorized agent credential', 403);
      }
      return;
    }
    if (this.actor.role !== 'human' && !p.planning_agents.includes(this.actor.member)) {
      throw new DomainError('FORBIDDEN', 'Project planning requires a human or an explicitly authorized agent', 403);
    }
  }

  async defaultProject() {
    if (this.actor.account) {
      throw new DomainError('VALIDATION_ERROR', 'Explicit project_id is required in accounts mode', 400);
    }
    const [existing] = await this.db.select().from(t.projects).where(and(eq(t.projects.repo, this.actor.repo), eq(t.projects.is_default, true)));
    if (existing) return existing;
    const deleted = await this.db.execute(sql`select 1 from projects where repo=${this.actor.repo} and is_default and trash_id is not null`);
    if (deleted.length) throw new DomainError('PROJECT_DELETED', '默认项目已删除，请恢复或明确指定其他项目', 409);
    const [p] = await this.db.insert(t.projects).values({ id: randomUUID(), repo: this.actor.repo, title: '默认项目', is_default: true }).returning();
    return p!;
  }

  async goal(id: string) {
    const pid = this.acctProjectId();
    const [g] = await this.db.select().from(t.goals).where(
      pid ? and(eq(t.goals.id, id), eq(t.goals.project_id, pid)) : and(eq(t.goals.id, id), eq(t.goals.repo, this.actor.repo)),
    );
    if (!g) throw new DomainError('GOAL_NOT_FOUND', 'Goal not found', 404);
    return g;
  }

  async work(id: string) {
    const pid = this.acctProjectId();
    const [c] = await this.db.select().from(t.changes).where(
      pid ? and(eq(t.changes.id, id), eq(t.changes.project_id, pid)) : and(eq(t.changes.id, id), eq(t.changes.repo, this.actor.repo)),
    );
    if (!c) throw new DomainError('CHANGE_NOT_FOUND', 'Work not found', 404);
    return c;
  }

  async milestone(id: string, projectId: string) {
    if (this.actor.account && projectId !== this.actor.account.project_id) {
      throw new DomainError('MILESTONE_NOT_FOUND', 'Active milestone in this project not found', 404);
    }
    const [m] = await this.db.select().from(t.milestones).where(
      this.actor.account
        ? and(eq(t.milestones.id, id), eq(t.milestones.project_id, projectId))
        : and(eq(t.milestones.id, id), eq(t.milestones.repo, this.actor.repo), eq(t.milestones.project_id, projectId)),
    );
    if (!m || m.state !== 'planned') throw new DomainError('MILESTONE_NOT_FOUND', 'Active milestone in this project not found', 404);
    return m;
  }

  version(actual: number, expected?: number) {
    if (actual !== expected) throw new DomainError('STALE_VERSION', `Refresh state; current version is ${actual}`, 409);
  }

  async ready(g: typeof t.goals.$inferSelect) {
    const p = await this.project(g.project_id);
    if (p.state !== 'active' || g.plan_state !== 'ready') throw new DomainError('GOAL_NOT_READY', 'Goal is not ready for execution', 409);
  }

  criteria(indices: number[], g: typeof t.goals.$inferSelect) {
    if (!indices.length || new Set(indices).size !== indices.length || indices.some(i => i >= g.acceptance.length)) {
      throw new DomainError('VALIDATION_ERROR', 'Goal criteria mapping must be nonempty, unique and in range');
    }
  }

  async setDependencies(c: t.Change, ids: string[]) {
    if (new Set(ids).size !== ids.length || ids.includes(c.id)) {
      throw new DomainError('INVALID_DEPENDENCY', 'Dependencies must be unique and cannot include self');
    }
    const g = await this.goal(c.goal_id);
    for (const id of ids) {
      const other = await this.work(id);
      if (other.project_id !== g.project_id) {
        throw new DomainError('INVALID_DEPENDENCY', 'Dependencies must be in the same project');
      }
    }
    const edges = await this.db.select({ from: t.dependencies.change_id, to: t.dependencies.depends_on_id })
      .from(t.dependencies)
      .where(eq(t.dependencies.project_id, g.project_id));
    const graph = new Map<string, string[]>();
    for (const e of edges) if (e.from !== c.id) graph.set(e.from, [...(graph.get(e.from) ?? []), e.to]);
    graph.set(c.id, ids);
    const seen = new Set<string>(), pending = [...ids];
    while (pending.length) {
      const id = pending.pop()!;
      if (id === c.id) throw new DomainError('DEPENDENCY_CYCLE', 'Dependencies would form a cycle', 409);
      if (seen.has(id)) continue;
      seen.add(id);
      pending.push(...(graph.get(id) ?? []));
    }
    await this.db.delete(t.dependencies).where(eq(t.dependencies.change_id, c.id));
    if (ids.length) {
      await this.db.insert(t.dependencies).values(ids.map(depends_on_id => ({
        project_id: g.project_id,
        change_id: c.id,
        depends_on_id,
      })));
    }
  }

  async currentClaim(changeId: string, projectId?: string) {
    const pid = projectId ?? this.acctProjectId();
    const [claim] = await this.db.select().from(t.claims).where(
      pid
        ? and(eq(t.claims.project_id, pid), eq(t.claims.change_id, changeId), isNull(t.claims.released_at))
        : and(eq(t.claims.repo, this.actor.repo), eq(t.claims.change_id, changeId), isNull(t.claims.released_at)),
    );
    return claim;
  }

  async requireLease(c: t.Change, sessionId?: string, leaseId?: string, epoch?: number) {
    const claim = await this.currentClaim(c.id, c.project_id);
    const ownerMatches = this.actor.account
      ? claim?.user_id === this.actor.account.user_id
        && claim?.membership_id === this.actor.account.membership_id
        && (!this.actor.account.credential_id || claim?.credential_id === this.actor.account.credential_id)
      : claim?.member === this.actor.member;
    if (!claim || Date.parse(claim.expires_at) <= this.clock().getTime() || claim.id !== leaseId || claim.epoch !== epoch || claim.session_id !== sessionId || !ownerMatches) {
      throw new DomainError('LEASE_REQUIRED', 'Use your current unexpired responsibility lease; refresh or reclaim work', 409);
    }
    return claim;
  }

  async session(id?: string, agentType = 'coding-agent', projectId?: string) {
    const pid = projectId ?? this.acctProjectId();
    if (id) {
      const [s] = await this.db.select().from(t.sessions).where(
        this.actor.account
          ? and(
            eq(t.sessions.id, id),
            eq(t.sessions.project_id, this.actor.account.project_id),
            eq(t.sessions.user_id, this.actor.account.user_id),
            eq(t.sessions.membership_id, this.actor.account.membership_id),
            this.actor.account.credential_id ? eq(t.sessions.credential_id, this.actor.account.credential_id) : undefined,
          )
          : and(eq(t.sessions.id, id), eq(t.sessions.repo, this.actor.repo), eq(t.sessions.member, this.actor.member)),
      );
      if (!s) throw new DomainError('SESSION_NOT_FOUND', 'Your session was not found', 404);
      return s;
    }
    const [s] = await this.db.insert(t.sessions).values({
      id: randomUUID(),
      repo: this.actor.repo,
      project_id: pid ?? null,
      user_id: this.actor.account?.user_id ?? null,
      membership_id: this.actor.account?.membership_id ?? null,
      credential_id: this.actor.account?.credential_id ?? null,
      member: this.actor.member,
      agent_type: agentType,
      model_name: this.actor.model_name,
      last_seen_at: this.time(),
    }).returning();
    return s!;
  }

  private async claimedDuplicates(ids: string[], projectId?: string) {
    if (!ids.length) return [] as { id: string; peer: string }[];
    const pid = projectId ?? this.acctProjectId();
    const idSet = new Set(ids);
    const sameWorkRows = await this.db.select().from(t.workRelations).where(and(
      pid ? eq(t.workRelations.project_id, pid) : eq(t.workRelations.repo, this.actor.repo),
      eq(t.workRelations.relation, 'same_work'),
      eq(t.workRelations.status, 'confirmed'),
      or(inArray(t.workRelations.from_change_id, ids), inArray(t.workRelations.to_change_id, ids)),
    ));
    if (!sameWorkRows.length) return [];

    const involvedIds = [...new Set(sameWorkRows.flatMap(r => [r.from_change_id, r.to_change_id]))];
    const [allRelations, involvedChanges, liveClaims] = await Promise.all([
      this.db.select().from(t.workRelations).where(and(
        pid ? eq(t.workRelations.project_id, pid) : eq(t.workRelations.repo, this.actor.repo),
        or(inArray(t.workRelations.from_change_id, involvedIds), inArray(t.workRelations.to_change_id, involvedIds)),
      )),
      this.db.select().from(t.changes).where(and(
        pid ? eq(t.changes.project_id, pid) : eq(t.changes.repo, this.actor.repo),
        inArray(t.changes.id, involvedIds),
      )),
      this.db.select().from(t.claims).where(and(
        pid ? eq(t.claims.project_id, pid) : eq(t.claims.repo, this.actor.repo),
        inArray(t.claims.change_id, involvedIds),
        isNull(t.claims.released_at),
        gt(t.claims.expires_at, this.time()),
      )),
    ]);
    const liveClaimSet = new Set(liveClaims.map(c => c.change_id));
    if (!liveClaimSet.size) return [];

    const goalIds = [...new Set(involvedChanges.map(c => c.goal_id))];
    const goalRows = goalIds.length
      ? await this.db.select().from(t.goals).where(and(
        pid ? eq(t.goals.project_id, pid) : eq(t.goals.repo, this.actor.repo),
        inArray(t.goals.id, goalIds),
      ))
      : [];
    const changesById = new Map(involvedChanges.map(c => [c.id, c]));
    const goalsById = new Map<string, GoalSummary>(goalRows.map(g => [g.id, g]));
    const evaluated = evaluateRelations(allRelations, changesById, goalsById);

    const pairs = new Map<string, { id: string; peer: string }>();
    for (const r of evaluated) {
      if (r.relation !== 'same_work' || r.status !== 'confirmed' || r.stale) continue;
      if (idSet.has(r.from_change_id) && liveClaimSet.has(r.to_change_id)) {
        pairs.set(`${r.from_change_id}:${r.to_change_id}`, { id: r.from_change_id, peer: r.to_change_id });
      }
      if (idSet.has(r.to_change_id) && liveClaimSet.has(r.from_change_id)) {
        pairs.set(`${r.to_change_id}:${r.from_change_id}`, { id: r.to_change_id, peer: r.from_change_id });
      }
    }
    return [...pairs.values()];
  }

  private async activePeerClaimCheck(c: t.Change, g: typeof t.goals.$inferSelect) {
    const activeRows = await this.db.select({ claim: t.claims, work: t.changes })
      .from(t.claims)
      .innerJoin(t.changes, eq(t.changes.id, t.claims.change_id))
      .where(and(
        eq(t.claims.project_id, g.project_id),
        isNull(t.claims.released_at),
        gt(t.claims.expires_at, this.time()),
      ));
    const peerRows = activeRows.filter(r => {
      if (r.work.id === c.id || closed(r.work.status)) return false;
      if (this.actor.account) {
        return r.claim.user_id !== this.actor.account.user_id;
      }
      return r.claim.member !== this.actor.member;
    });
    if (!peerRows.length) return [];

    const peerChanges = peerRows.map(r => r.work);
    const allIds = [c.id, ...peerChanges.map(p => p.id)];
    const goalIds = [...new Set([g.id, ...peerChanges.map(p => p.goal_id)])];
    const [goalRows, rootFindings, relRows] = await Promise.all([
      this.db.select().from(t.goals).where(and(eq(t.goals.project_id, g.project_id), inArray(t.goals.id, goalIds))),
      this.db.select({ change_id: t.findings.change_id, content: t.findings.content, detail: t.findings.detail })
        .from(t.findings)
        .where(and(eq(t.findings.project_id, g.project_id), eq(t.findings.kind, 'root_cause'), inArray(t.findings.change_id, allIds))),
      this.db.select().from(t.workRelations).where(and(
        eq(t.workRelations.project_id, g.project_id),
        or(eq(t.workRelations.from_change_id, c.id), eq(t.workRelations.to_change_id, c.id)),
      )),
    ]);

    const changesById = new Map<string, t.Change>([[c.id, c], ...peerChanges.map(p => [p.id, p] as const)]);
    const goalsById = new Map<string, GoalSummary>(goalRows.map(row => [row.id, row]));
    const rootCausesByChange = new Map<string, string[]>();
    for (const f of rootFindings) {
      const list = rootCausesByChange.get(f.change_id) ?? [];
      list.push(f.detail ? `${f.content} ${f.detail}` : f.content);
      rootCausesByChange.set(f.change_id, list);
    }
    const activeClaimsByChange = new Map<string, ActiveClaimSummary>(
      peerRows.map(r => [r.work.id, { change_id: r.work.id, member: r.claim.member, session_id: r.claim.session_id, expires_at: r.claim.expires_at }]),
    );
    const evaluated = evaluateRelations(relRows, changesById, goalsById);
    const relationsByPeer = new Map<string, RelationSummary>();
    const clearedPeers = new Set<string>();
    for (const r of evaluated) {
      const peerId = r.from_change_id === c.id ? r.to_change_id : r.from_change_id;
      const isSelfRel = this.actor.account ? r.user_id === this.actor.account.user_id : r.member === this.actor.member;
      if (!r.stale && r.from_change_id === c.id && isSelfRel && CLEARING_CLAIM_RELATIONS.has(r.relation)) {
        clearedPeers.add(peerId);
      }
      if (!relationsByPeer.has(peerId) || (!r.stale && relationsByPeer.get(peerId)!.stale)) {
        relationsByPeer.set(peerId, { relation: r.relation, status: r.status, stale: r.stale, stale_reasons: r.stale_reasons });
      }
    }

    const matches = relatedWork(c, peerChanges, { goalsById, rootCausesByChange, activeClaimsByChange, relationsByPeer }, peerChanges.length);
    const blockingMatch = matches.find(m => m.high_confidence_duplicate && !clearedPeers.has(m.change_id));
    if (blockingMatch) {
      const owner = activeClaimsByChange.get(blockingMatch.change_id)?.member ?? blockingMatch.member;
      const reasons = blockingMatch.evidence.map(e => e.kind).join(', ');
      throw new DomainError(
        'COORDINATION_REQUIRED',
        `High-confidence duplicate candidate ${blockingMatch.change_id} is actively claimed by ${owner} (${reasons}). Read switchboard_get_context and record a relation via switchboard_record_relation before claiming.`,
        409,
      );
    }
    return matches.slice(0, 10);
  }

  async claim(c: t.Change, sessionId: string) {
    if (this.actor.role !== 'agent') throw new DomainError('FORBIDDEN', 'Only an agent can claim execution responsibility', 403);
    if (c.lifecycle !== 'managed' || closed(c.status)) throw new DomainError('CLAIM_NOT_ALLOWED', 'Only active managed tasks can be claimed', 409);
    const g = await this.goal(c.goal_id);
    await this.ready(g);
    if (c.goal_definition_version !== g.definition_version) throw new DomainError('REPLAN_REQUIRED', 'Task must be updated against the current goal definition', 409);
    const [duplicate] = await this.claimedDuplicates([c.id], g.project_id);
    if (duplicate) throw new DomainError('SAME_WORK_CLAIMED', `Confirmed duplicate ${duplicate.peer} already has an active lease`, 409);
    const coordination_hints = await this.activePeerClaimCheck(c, g);
    const deps = await this.db.select({ work: t.changes, goal_definition_version: t.goals.definition_version })
      .from(t.dependencies)
      .innerJoin(t.changes, eq(t.changes.id, t.dependencies.depends_on_id))
      .innerJoin(t.goals, eq(t.goals.id, t.changes.goal_id))
      .where(and(eq(t.dependencies.project_id, g.project_id), eq(t.dependencies.change_id, c.id)));
    if (deps.some(d => d.work.status !== 'completed' || d.work.goal_definition_version !== d.goal_definition_version)) {
      throw new DomainError('DEPENDENCY_PENDING', 'Dependencies must report completion against the current goal definition before this task can be claimed', 409);
    }
    const [runtime] = await this.db.select().from(t.runtimes).where(and(eq(t.runtimes.session_id, sessionId), eq(t.runtimes.project_id, g.project_id)));
    if (runtime) {
      const active = await this.db.select({ claim: t.claims })
        .from(t.claims)
        .where(and(eq(t.claims.project_id, g.project_id), isNull(t.claims.released_at)));
      const current = active.filter(r => Date.parse(r.claim.expires_at) > this.clock().getTime());
      if (current.some(r => r.claim.session_id === sessionId)) throw new DomainError('SESSION_CAPACITY', 'Session may own one primary task at a time', 409);
      if (current.length >= 2) throw new DomainError('PROJECT_CAPACITY', 'Project currently permits two primary tasks', 409);
    }
    const old = await this.currentClaim(c.id, g.project_id);
    if (old && Date.parse(old.expires_at) > this.clock().getTime()) throw new DomainError('ALREADY_CLAIMED', 'Task already has a current responsibility lease', 409);
    if (old) {
      await this.db.update(t.claims).set({ released_at: this.time(), release_reason: 'expired' }).where(eq(t.claims.id, old.id));
      await this.event('claim.expired', c.id, { lease_id: old.id, epoch: old.epoch });
    }
    const [lease] = await this.db.insert(t.claims).values({
      id: randomUUID(),
      repo: this.actor.repo,
      project_id: g.project_id,
      change_id: c.id,
      session_id: sessionId,
      member: this.actor.member,
      user_id: this.actor.account?.user_id ?? null,
      membership_id: this.actor.account?.membership_id ?? null,
      credential_id: this.actor.account?.credential_id ?? null,
      epoch: c.claim_epoch + 1,
      expires_at: new Date(this.clock().getTime() + 600000).toISOString(),
    }).returning();
    const [change] = await this.db.update(t.changes)
      .set({ model_name: this.actor.model_name ?? null, claim_epoch: c.claim_epoch + 1, version: c.version + 1, updated_at: this.time() })
      .where(eq(t.changes.id, c.id))
      .returning();
    await this.db.insert(t.changeSessions).values({ project_id: g.project_id, change_id: c.id, session_id: sessionId }).onConflictDoNothing();
    if (c.claim_epoch > 0) {
      const affected = await this.db.select({ decision: t.decisions })
        .from(t.decisionImpacts)
        .innerJoin(t.decisions, eq(t.decisions.id, t.decisionImpacts.decision_id))
        .where(and(eq(t.decisionImpacts.project_id, g.project_id), eq(t.decisionImpacts.change_id, c.id), eq(t.decisions.status, 'negotiating')));
      for (const { decision: d } of affected) {
        await this.db.update(t.decisions).set({ review_epoch: d.review_epoch + 1, version: d.version + 1 }).where(eq(t.decisions.id, d.id));
        await this.event('decision.owner_changed', d.id, { review_epoch: d.review_epoch + 1, version: d.version + 1, session_id: sessionId });
      }
    }
    await this.event('claim.created', c.id, { lease_id: lease!.id, epoch: lease!.epoch, session_id: sessionId });
    return { change: change!, claim: lease!, session_id: sessionId, coordination_hints };
  }

  async editWork(c: t.Change, d: ReturnType<typeof schemas.switchboard_manage_work.parse>) {
    const g = await this.goal(c.goal_id), p = await this.project(g.project_id);
    if (c.lifecycle !== 'managed' || closed(c.status)) throw new DomainError('WORK_NOT_EDITABLE', 'Only active managed task definitions can be edited', 409);
    this.version(c.version, d.expected_version);
    const current = await this.currentClaim(c.id, c.project_id);
    const isCreator = this.actor.account
      ? c.created_by_user_id === this.actor.account.user_id
      : c.created_by === this.actor.member;
    if (d.lease_id || d.lease_epoch || (current && Date.parse(current.expires_at) > this.clock().getTime())) {
      await this.requireLease(c, d.session_id, d.lease_id, d.lease_epoch);
    } else if (this.actor.role === 'human') {
      this.planning(p);
    } else if (!isCreator) {
      if (!d.session_id) throw new DomainError('FORBIDDEN', 'Join task participation before editing', 403);
      await this.session(d.session_id, 'coding-agent', c.project_id);
      const [participation] = await this.db.select().from(t.changeSessions)
        .where(and(eq(t.changeSessions.change_id, c.id), eq(t.changeSessions.session_id, d.session_id)));
      if (!participation) throw new DomainError('FORBIDDEN', 'You are not participating in this task', 403);
    }
    const indices = d.goal_criteria_indices ?? c.goal_criteria_indices;
    if ((c.acceptance_contract || g.acceptance_contract) && (!isCreator || !g.acceptance_contract || indices.some((idx,i)=>g.acceptance[idx] !== (d.task_acceptance ?? c.task_acceptance)[i]))) {
      throw new DomainError('FORBIDDEN', '受限任务须由原创建者按目标索引同步',403);
    }
    this.criteria(indices, g);
    if (d.depends_on_change_ids) await this.setDependencies(c, d.depends_on_change_ids);
    const [change] = await this.db.update(t.changes).set({
      title: d.title ?? c.title,
      task_acceptance: d.task_acceptance ?? c.task_acceptance,
      acceptance_contract: taskContract(g.acceptance_contract, d.task_acceptance ?? c.task_acceptance, indices),
      goal_criteria_indices: indices,
      definition_version: c.definition_version + 1,
      goal_definition_version: g.definition_version,
      verification: null,
      version: c.version + 1,
      updated_at: this.time(),
    }).where(eq(t.changes.id, c.id)).returning();
    await this.event('task.updated', c.id, { before: c, after: change, depends_on_change_ids: d.depends_on_change_ids, session_id: d.session_id });
    return change!;
  }

  async execute(action: Action, raw: unknown): Promise<Record<string, unknown>> {
    switch (action) {
      case 'switchboard_manage_project': {
        if (this.actor.account) {
          throw new DomainError('FORBIDDEN', 'Use /api/v1/projects endpoints to manage projects in accounts mode', 403);
        }
        const d = schemas.switchboard_manage_project.parse(raw);
        if (this.actor.role !== 'human') throw new DomainError('FORBIDDEN', 'Only a human manages projects and planning delegation', 403);
        if (d.operation === 'create') {
          if (!d.title || d.project_id || d.expected_version) throw new DomainError('VALIDATION_ERROR', 'Create requires title and no existing identity');
          const [project] = await this.db.insert(t.projects).values({ id: randomUUID(), repo: this.actor.repo, title: d.title, description: d.description, planning_agents: d.planning_agents, state: d.state }).returning();
          await this.event('project.created', project!.id, { title: d.title });
          return { project };
        }
        if (!d.project_id) throw new DomainError('VALIDATION_ERROR', 'Update requires project_id');
        const p = await this.project(d.project_id);
        this.version(p.version, d.expected_version);
        const [project] = await this.db.update(t.projects).set({ title: d.title ?? p.title, description: d.description ?? p.description, state: d.state ?? p.state, planning_agents: d.planning_agents ?? p.planning_agents, version: p.version + 1 }).where(eq(t.projects.id, p.id)).returning();
        await this.event('project.updated', p.id, { before: p, after: project });
        return { project };
      }
      case 'switchboard_manage_milestone': {
        const d = schemas.switchboard_manage_milestone.parse(raw);
        const p = await this.project(d.project_id);
        this.planning(p);
        if (p.state !== 'active') throw new DomainError('PROJECT_ARCHIVED', 'Project is archived', 409);
        if (d.operation === 'create') {
          if (!d.title || d.milestone_id || d.expected_version) throw new DomainError('VALIDATION_ERROR', 'Create requires title');
          const [milestone] = await this.db.insert(t.milestones).values({ id: randomUUID(), repo: this.actor.repo, project_id: p.id, title: d.title, due_date: d.due_date, state: d.state }).returning();
          await this.event('milestone.created', milestone!.id, { title: d.title });
          return { milestone };
        }
        if (!d.milestone_id) throw new DomainError('VALIDATION_ERROR', 'Update requires milestone_id');
        const [m] = await this.db.select().from(t.milestones).where(
          this.actor.account
            ? and(eq(t.milestones.id, d.milestone_id), eq(t.milestones.project_id, p.id))
            : and(eq(t.milestones.id, d.milestone_id), eq(t.milestones.repo, this.actor.repo), eq(t.milestones.project_id, p.id)),
        );
        if (!m) throw new DomainError('MILESTONE_NOT_FOUND', 'Milestone not found', 404);
        this.version(m.version, d.expected_version);
        const [milestone] = await this.db.update(t.milestones).set({ title: d.title ?? m.title, due_date: d.due_date === undefined ? m.due_date : d.due_date, state: d.state ?? m.state, version: m.version + 1 }).where(eq(t.milestones.id, m.id)).returning();
        await this.event('milestone.updated', m.id, { before: m, after: milestone });
        return { milestone };
      }
      case 'switchboard_manage_goal': {
        const d = schemas.switchboard_manage_goal.parse(raw);
        const g = await this.goal(d.goal_id);
        const p = await this.project(g.project_id);
        this.planning(p);
        this.version(g.version, d.expected_version);
        if (d.milestone_id && d.milestone_id !== g.milestone_id) await this.milestone(d.milestone_id, g.project_id);
        const updates = { title: d.title, objective: d.objective, acceptance: d.acceptance, plan_state: d.plan_state, priority: d.priority, rank: d.rank, milestone_id: d.milestone_id, owner: d.owner, due_date: d.due_date };
        if (g.acceptance_contract && (d.acceptance || d.objective)) throw new DomainError('FORBIDDEN','受限目标须由原对话纠正',403);
        const definitionChanged = (d.acceptance !== undefined && JSON.stringify(d.acceptance) !== JSON.stringify(g.acceptance)) || (d.objective !== undefined && d.objective !== g.objective);
        const [goal] = await this.db.update(t.goals).set({ ...updates, version: g.version + 1, definition_version: g.definition_version + (definitionChanged ? 1 : 0) }).where(eq(t.goals.id, g.id)).returning();
        await this.event('goal.updated', g.id, { before: g, after: goal });
        return { goal };
      }
      case 'switchboard_manage_work': {
        const d = schemas.switchboard_manage_work.parse(raw);
        return { change: await this.editWork(await this.work(d.change_id), d) };
      }
      case 'switchboard_manage_claim': {
        const d = schemas.switchboard_manage_claim.parse(raw);
        const c = await this.work(d.change_id);
        if (this.actor.role !== 'agent' || c.lifecycle !== 'managed') throw new DomainError('FORBIDDEN', 'Agent lease management applies only to managed tasks', 403);
        if (d.operation === 'claim') {
          this.version(c.version, d.expected_version);
          const s = await this.session(d.session_id, d.agent_type, c.project_id);
          return this.claim(c, s.id);
        }
        const lease = await this.requireLease(c, d.session_id, d.lease_id, d.lease_epoch);
        if (d.operation === 'renew') {
          if (closed(c.status)) throw new DomainError('CLAIM_NOT_ALLOWED', 'Closed task cannot renew a lease', 409);
          const [claim] = await this.db.update(t.claims).set({ expires_at: new Date(this.clock().getTime() + 600000).toISOString() }).where(eq(t.claims.id, lease.id)).returning();
          await this.db.update(t.sessions).set({ last_seen_at: this.time() }).where(eq(t.sessions.id, lease.session_id));
          await this.event('claim.renewed', c.id, { lease_id: lease.id, epoch: lease.epoch, session_id: lease.session_id });
          return { claim, change: c };
        }
        await this.db.update(t.claims).set({ released_at: this.time(), release_reason: 'released' }).where(eq(t.claims.id, lease.id));
        const [change] = await this.db.update(t.changes).set({ version: c.version + 1, updated_at: this.time() }).where(eq(t.changes.id, c.id)).returning();
        await this.event('claim.released', c.id, { lease_id: lease.id, epoch: lease.epoch, session_id: lease.session_id });
        return { change };
      }
      default: throw new DomainError('VALIDATION_ERROR', 'Unknown management action');
    }
  }

  // Keep the board a projection, not a second source of execution truth. No private
  // step artifacts, provider configuration, raw prompts or requested models are selected.
  private async boardRuns(changes: t.Change[], pid?: string) {
    const r = t.workflowRuns;
    const s = t.workflowSteps;
    const b = t.workflowRunSubtasks;
    const ids = changes.map(c => c.id);
    const children = changes.filter(c => c.parent_run_id).map(c => c.id);
    const scope = pid ? eq(r.project_id, pid) : eq(r.repo, this.actor.repo);
    // In a single-table selection Drizzle can strip column qualifiers. Keep the outer
    // run explicit so the subquery never compares e.run_id to the event's own id.
    const phaseInfo={revision:sql<string>`${r}.xmin::text`,wait:r.waiting_reason,failure:r.failure_reason,
      candidate: r.candidate_sha, requirement: r.requirement_version, taskVersion: r.task_definition_version,
      collection:sql<string | null>`case when ${r}.state='code_review' then (
        select e.event_type from ${t.workflowEvents} e
        where e.run_id=${r}.id and e.project_id=${r}.project_id and e.run_epoch=${r}.run_epoch and e.event_type like 'evidence.%'
        order by e.run_epoch desc,e.seq desc limit 1) end`};
    const [parents, bindings] = await Promise.all([this.db.selectDistinctOn([r.change_id], {
      ...phaseInfo,
      id: r.id, project: r.project_id, change: r.change_id, epoch: r.run_epoch,
      state: r.state, executor: r.executor_session_id, updated: r.updated_at,
    }).from(r).where(and(scope, inArray(r.change_id, ids))).orderBy(r.change_id, desc(r.started_at), desc(r.id)),
    children.length ? this.db.select({
      ...phaseInfo,
      id: r.id, project: r.project_id, change: b.change_id, epoch: r.run_epoch, subtask: b.subtask_id,
      integrated: sql<boolean>`${b.status} = 'integrated' and ${b.integrated_sha} = ${r.candidate_sha}`,
      state: r.state, executor: b.worker_session_id, updated: r.updated_at,
    }).from(b).innerJoin(r, and(eq(r.id, b.run_id), eq(r.project_id, b.project_id)))
      .where(and(scope, inArray(b.change_id, children))) : []]);
    const runs = [...parents.map(row => ({ ...row, subtask: '', integrated: false })), ...bindings];
    const runIds = [...new Set(runs.map(run => run.id))];
    const projectIds = [...new Set(runs.map(run => run.project))];
    const e = t.workflowEvents;
    // Events are unique by run/epoch/seq; transport retries are not new attempts.
    const stepId = sql<string>`${e.payload}->>'step_id'`;
    const counts = runs.length && this.actor.role === 'human' ? await this.db.select({
      run: e.run_id, epoch: e.run_epoch, step: stepId, count: sql<number>`count(*)::int`,
    }).from(e).where(and(eq(e.event_type, 'step.retry'), inArray(e.run_id, runIds), inArray(e.project_id, projectIds)))
      .groupBy(e.run_id, e.run_epoch, stepId) : [];
    const retries = new Map(counts.map(c => [c.run + ':' + c.epoch + ':' + c.step, c.count]));
    const steps = runs.length ? await this.db.select({
      id: s.id, run_id: s.run_id, project_id: s.project_id, run_epoch: s.run_epoch, subtask_id: s.subtask_id,
      phase: s.phase, status: s.status, runtime_kind: s.runtime_kind, provider_id: s.provider_id,
      actual_model: s.actual_model, model_verified: s.model_verified, candidate_sha: s.candidate_sha,
      input_version: s.input_version, task_definition_version: s.task_definition_version,
      reconnecting: sql<boolean>`coalesce(${s.artifact_summary}->>'reconnecting' = 'true', false)`,
      verdict: sql<string | null>`case when ${s.phase} <> 'code_review' or ${s.artifact_summary}->>'verdict' <> 'pass'
        or ${s.artifact_summary}->>'reviewed_sha' = ${s.candidate_sha} then ${s.artifact_summary}->>'verdict' end`,
      passed: passedTestEvidence,
    }).from(s).where(and(inArray(s.run_id, runIds), inArray(s.project_id, projectIds),
      bindings.length ? undefined : eq(s.subtask_id, '')))
      .orderBy(s.run_id, s.run_epoch, s.started_at, s.id) : [];
    const byWorker = new Map<string, BoardStep[]>();
    for (const step of steps) {
      const key = step.project_id + ':' + step.run_id + ':' + step.subtask_id;
      const history = byWorker.get(key) ?? [];
      history.push(step);
      byWorker.set(key, history);
    }
    return new Map(runs.map(run => {
      const history = byWorker.get(run.project + ':' + run.id + ':' + run.subtask) ?? [];
      const model = history.reduce<BoardStep | undefined>((last, step) => verifiedParticipant(step) ? step : last, undefined);
      return [run.change, { ...run, model, history, retries }];
    }));
  }

  async workViews(changes: t.Change[]) {
    if (!changes.length) return [];
    const ids = changes.map(c => c.id);
    const pid = this.acctProjectId();
    const [latestLeases, edges, duplicates, boardRuns] = await Promise.all([
      this.db.selectDistinctOn([t.claims.change_id]).from(t.claims)
        .where(and(pid ? eq(t.claims.project_id, pid) : eq(t.claims.repo, this.actor.repo), inArray(t.claims.change_id, ids)))
        .orderBy(t.claims.change_id, desc(t.claims.epoch)),
      this.db.select({ change_id: t.dependencies.change_id, work: t.changes }).from(t.dependencies)
        .innerJoin(t.changes, eq(t.changes.id, t.dependencies.depends_on_id))
        .where(and(pid ? eq(t.dependencies.project_id, pid) : undefined, inArray(t.dependencies.change_id, ids))),
      this.claimedDuplicates(ids, pid),
      this.boardRuns(changes, pid),
    ]);
    const goalIds = [...new Set([...changes.map(c => c.goal_id), ...edges.map(e => e.work.goal_id)])];
    const goalRows = goalIds.length
      ? await this.db.select({ goal: t.goals, project: t.projects }).from(t.goals)
        .innerJoin(t.projects, eq(t.projects.id, t.goals.project_id))
        .where(and(pid ? eq(t.goals.project_id, pid) : eq(t.goals.repo, this.actor.repo), inArray(t.goals.id, goalIds)))
      : [];

    const goalById = new Map(goalRows.map(row => [row.goal.id, row]));
    const leaseByChange = new Map(latestLeases.map(l => [l.change_id, l]));
    const edgesByChange = new Map<string, typeof edges>();
    for (const e of edges) {
      const list = edgesByChange.get(e.change_id) ?? [];
      list.push(e);
      edgesByChange.set(e.change_id, list);
    }
    const dupsByChange = new Map<string, string[]>();
    for (const d of duplicates) {
      const list = dupsByChange.get(d.id) ?? [];
      list.push(`same_work:${d.peer}`);
      dupsByChange.set(d.id, list);
    }

    const nowMs = this.clock().getTime();
    return changes.map(c => {
      const g = goalById.get(c.goal_id)!;
      const lease = leaseByChange.get(c.id);
      const active = Boolean(lease && !lease.released_at && Date.parse(lease.expires_at) > nowMs && !closed(c.status));
      const run = boardRuns.get(c.id);
      const attached = run && run.project === c.project_id && c.status !== 'abandoned' &&
        (!run.subtask || c.parent_run_id === run.id) &&
        (!active || lease?.session_id === run.executor) &&
        (!['failed', 'cancelled'].includes(run.state) || Date.parse(c.updated_at) <= Date.parse(run.updated));
      const model = run?.model?.project_id === c.project_id ? run.model : undefined;
      const running = active && run && model && model === run.history.at(-1) && model.run_epoch === run.epoch && model.status === 'running' &&
        (model.phase === run.state || (model.phase === 'repairing' && run.state === 'implementing'));
      const reconnecting = !!(running && model?.reconnecting);
      const current = running && !reconnecting;
      const dependencies = (edgesByChange.get(c.id) ?? []).map(e => ({
        change_id: e.work.id,
        title: e.work.title,
        status: e.work.status,
        definition_current: e.work.goal_definition_version === goalById.get(e.work.goal_id)?.goal.definition_version,
      }));
      const blocked_reasons = [
        ...(!active && !closed(c.status) ? (dupsByChange.get(c.id) ?? []) : []),
        ...(g.project.state !== 'active' ? ['project_archived'] : []),
        ...(g.goal.plan_state !== 'ready' ? [`goal_${g.goal.plan_state}`] : []),
        ...(c.lifecycle === 'managed' && c.goal_definition_version !== g.goal.definition_version ? ['replan_required'] : []),
        ...dependencies.filter(d => d.status !== 'completed' || !d.definition_current).map(d => `dependency:${d.change_id}`),
      ];
      return {
        ...c,
        ...(attached ? {
          model_name: model?.actual_model ?? null,
          orchestration: {
            id:run.id, revision:run.revision,
            ...(this.actor.role === 'human' ? {
              ...summarizeStages(run.history, run, active, run.retries), subtask_id: run.subtask, updated_at: run.updated,
              candidate_sha: run.subtask ? null : run.candidate, integrated: !!run.integrated,
            } : {}),
            notice:run.state==='code_review' && run.collection==='evidence.collecting' ? '正在补证' :
              run.state==='finalizing' ? '等待同步' : run.state==='failed' && run.failure==='已确认违反限制' ? run.failure :
              run.state==='waiting_input' && run.wait && ['缺少历史证据','需要业务决定','补证未解决','缺少隔离能力','等待本地核查'].includes(run.wait) ? run.wait : null,
            state: run.subtask && (closed(c.status) || c.status === 'verifying') ? c.status : run.state,
            reconnecting, model_phase: model?.phase ?? null,
            model_source: !model ? 'unconfirmed' : current ? 'current_verified' : 'last_verified',
          },
        } : {}),
        project_id: g.goal.project_id,
        dependencies,
        blocked_reasons,
        claim: active ? lease! : null,
        claim_state: closed(c.status) ? 'closed' : c.lifecycle === 'legacy' ? 'legacy' : active ? 'claimed' : lease && (!lease.released_at || lease.release_reason === 'expired') ? 'expired' : 'unclaimed',
        available_to_claim: c.lifecycle === 'managed' && !closed(c.status) && !active && !blocked_reasons.length,
      };
    });
  }

  async search(raw: unknown) {
    const d = schemas.switchboard_search_findings.parse(raw);
    const pid = this.acctProjectId();
    const effectiveProjectId = pid ?? d.project_id;
    if (pid && d.project_id && d.project_id !== pid) {
      throw new DomainError('PROJECT_NOT_FOUND', 'Project not found', 404);
    }
    if (effectiveProjectId) await this.project(effectiveProjectId);
    if (d.goal_id) await this.goal(d.goal_id);
    if (d.change_id) await this.work(d.change_id);

    const filters = pid
      ? [eq(t.findings.project_id, pid), eq(t.changes.project_id, pid), eq(t.goals.project_id, pid)]
      : [eq(t.findings.repo, this.actor.repo), eq(t.changes.repo, this.actor.repo), eq(t.sessions.repo, this.actor.repo), eq(t.goals.repo, this.actor.repo)];

    if (effectiveProjectId) filters.push(eq(t.findings.project_id, effectiveProjectId));
    if (d.goal_id) filters.push(eq(t.goals.id, d.goal_id));
    if (d.change_id) filters.push(eq(t.findings.change_id, d.change_id));
    if (d.finding_id) filters.push(eq(t.findings.id, d.finding_id));
    if (d.kind) filters.push(eq(t.findings.kind, d.kind));
    if (d.query) filters.push(sql`strpos(lower(${t.findings.content} || ' ' || coalesce(${t.findings.detail}, '') || ' ' || coalesce(${t.findings.conditions}, '')), lower(${d.query})) > 0`);
    if (d.cursor) {
      try {
        const { at, id } = JSON.parse(Buffer.from(d.cursor, 'base64url').toString()) as { at: string; id: string };
        if (typeof at !== 'string' || !/^\d{4}-\d{2}-\d{2}[ T]/.test(at) || !Number.isFinite(Date.parse(at)) || typeof id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) throw new Error('Invalid cursor');
        filters.push(sql`(${t.findings.created_at}, ${t.findings.id}) < (${at}::timestamptz, ${id}::uuid)`);
      } catch { throw new DomainError('VALIDATION_ERROR', 'Invalid findings cursor'); }
    }
    const rows = await this.db.select({ finding: t.findings, change_title: t.changes.title, member: t.sessions.member, agent_type: t.sessions.agent_type })
      .from(t.findings)
      .innerJoin(t.changes, eq(t.changes.id, t.findings.change_id))
      .innerJoin(t.goals, eq(t.goals.id, t.changes.goal_id))
      .innerJoin(t.sessions, eq(t.sessions.id, t.findings.session_id))
      .where(and(...filters))
      .orderBy(desc(t.findings.created_at), desc(t.findings.id))
      .limit(d.limit + 1);
    const page = rows.slice(0, d.limit), last = page.at(-1);
    const ids = page.map(r => r.finding.id);
    const amendments = ids.length
      ? await this.db.select({ id: t.findings.id, refutes_id: t.findings.refutes_id, supersedes_id: t.findings.supersedes_id })
        .from(t.findings)
        .where(and(
          effectiveProjectId ? eq(t.findings.project_id, effectiveProjectId) : eq(t.findings.repo, this.actor.repo),
          or(inArray(t.findings.refutes_id, ids), inArray(t.findings.supersedes_id, ids)),
        ))
      : [];
    return {
      findings: page.map(({ finding, ...source }) => ({
        ...finding,
        ...source,
        source: 'agent_report',
        amended_by: amendments.filter(a => a.refutes_id === finding.id || a.supersedes_id === finding.id),
      })),
      next_cursor: rows.length > d.limit && last ? Buffer.from(JSON.stringify({ at: last.finding.created_at, id: last.finding.id })).toString('base64url') : null,
      limit: d.limit,
    };
  }
}
