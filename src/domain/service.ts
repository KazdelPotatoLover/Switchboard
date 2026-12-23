import { defineAcceptance, taskContract } from './acceptance.js';
import { createHash, randomUUID } from 'node:crypto';
import { and, asc, eq, gt, inArray, desc, isNull, isNotNull, notInArray, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Database, QueryDatabase } from '../db/client.js';
import * as t from '../db/schema.js';
import { canonical, DomainError, redact, schemas, type Action, type Actor, type FeedbackMeta } from './contracts.js';
import { changeScopeHash, evaluateRelations, projectRelatedWork, relatedWork, type ActiveClaimSummary, type GoalSummary, type RelatedContext, type RelationSummary } from './related.js';
import { queryRankedProjectKnowledge } from './knowledge.js';
import { Reliability, publish } from './reliability.js';
import { Management } from './management.js';
import { OrchestrationDomain } from './orchestration.js';
import { recordCompletionIsolationAndReleaseLease, validateChangeCompletion } from './completion.js';

const now = () => new Date().toISOString();
const openDecisionStatuses = ['negotiating', 'deferred', 'needs_input'];

export class CollaborationService {
  constructor(public db: Database, private clock: () => Date = () => new Date()) {}

  private projectChanges(db: QueryDatabase, actor: Actor, projectId: string) {
    return db.select().from(t.changes).where(
      actor.account
        ? eq(t.changes.project_id, projectId)
        : and(eq(t.changes.repo, actor.repo), eq(t.changes.project_id, projectId)),
    );
  }

  private async buildRelatedContext(db: QueryDatabase, actor: Actor, current: t.Change, candidates: t.Change[]): Promise<{
    ctx: RelatedContext;
    evaluatedRelations: ReturnType<typeof evaluateRelations>;
  }> {
    const pid = actor.account?.project_id ?? current.project_id;
    const allChanges = candidates.some(c => c.id === current.id) ? candidates : [current, ...candidates];
    const changeIds = allChanges.map(c => c.id);
    const goalIds = [...new Set(allChanges.map(c => c.goal_id))];
    const [goalRows, rootRows, liveClaims, relRows] = await Promise.all([
      goalIds.length
        ? db.select().from(t.goals).where(and(eq(t.goals.project_id, pid), inArray(t.goals.id, goalIds)))
        : Promise.resolve([]),
      changeIds.length
        ? db.select({ change_id: t.findings.change_id, content: t.findings.content, detail: t.findings.detail })
          .from(t.findings)
          .where(and(eq(t.findings.project_id, pid), eq(t.findings.kind, 'root_cause'), inArray(t.findings.change_id, changeIds)))
        : Promise.resolve([]),
      changeIds.length
        ? db.select().from(t.claims).where(and(
          eq(t.claims.project_id, pid),
          inArray(t.claims.change_id, changeIds),
          isNull(t.claims.released_at),
          gt(t.claims.expires_at, this.clock().toISOString()),
        ))
        : Promise.resolve([]),
      db.select().from(t.workRelations).where(and(
        eq(t.workRelations.project_id, pid),
        or(eq(t.workRelations.from_change_id, current.id), eq(t.workRelations.to_change_id, current.id)),
      )).orderBy(desc(t.workRelations.created_at)),
    ]);
    const changesById = new Map(allChanges.map(c => [c.id, c]));
    const goalsById = new Map<string, GoalSummary>(goalRows.map(g => [g.id, g]));
    const rootCausesByChange = new Map<string, string[]>();
    for (const f of rootRows) {
      const list = rootCausesByChange.get(f.change_id) ?? [];
      list.push(f.detail ? `${f.content} ${f.detail}` : f.content);
      rootCausesByChange.set(f.change_id, list);
    }
    const activeClaimsByChange = new Map<string, ActiveClaimSummary>(
      liveClaims.map(c => [c.change_id, { change_id: c.change_id, member: c.member, session_id: c.session_id, expires_at: c.expires_at }]),
    );
    const evaluatedRelations = evaluateRelations(relRows, changesById, goalsById);
    const relationsByPeer = new Map<string, RelationSummary>();
    for (const r of evaluatedRelations) {
      const peerId = r.from_change_id === current.id ? r.to_change_id : r.from_change_id;
      const existing = relationsByPeer.get(peerId);
      if (!existing || (existing.stale && !r.stale)) {
        relationsByPeer.set(peerId, { relation: r.relation, status: r.status, stale: r.stale, stale_reasons: r.stale_reasons });
      }
    }
    return {
      ctx: { goalsById, rootCausesByChange, activeClaimsByChange, relationsByPeer },
      evaluatedRelations,
    };
  }

  private async change(db: QueryDatabase, actor: Actor, id: string) {
    const [change] = await db.select().from(t.changes).where(
      actor.account
        ? and(eq(t.changes.id, id), eq(t.changes.project_id, actor.account.project_id))
        : and(eq(t.changes.id, id), eq(t.changes.repo, actor.repo)),
    );
    if (!change) throw new DomainError('CHANGE_NOT_FOUND', 'Change was not found', 404);
    return change;
  }

  private async participant(db: QueryDatabase, actor: Actor, changeId: string, sessionId: string, allowWebRead = false) {
    const change = await this.change(db, actor, changeId);
    if (allowWebRead && actor.account?.principal_type === 'web_user') {
      const [session] = await db.select().from(t.sessions).where(and(eq(t.sessions.id, sessionId), eq(t.sessions.project_id, actor.account.project_id)));
      const [link] = await db.select().from(t.changeSessions).where(and(eq(t.changeSessions.change_id, changeId), eq(t.changeSessions.session_id, sessionId)));
      if (!session || !link) throw new DomainError('SESSION_NOT_FOUND', 'Session was not found in this change', 404);
      return change;
    }
    const [session] = await db.select().from(t.sessions).where(
      actor.account
        ? and(
          eq(t.sessions.id, sessionId),
          eq(t.sessions.project_id, actor.account.project_id),
          eq(t.sessions.user_id, actor.account.user_id),
          eq(t.sessions.membership_id, actor.account.membership_id),
          actor.account.credential_id ? eq(t.sessions.credential_id, actor.account.credential_id) : undefined,
        )
        : and(eq(t.sessions.id, sessionId), eq(t.sessions.repo, actor.repo), eq(t.sessions.member, actor.member)),
    );
    const [link] = await db.select().from(t.changeSessions).where(and(eq(t.changeSessions.change_id, changeId), eq(t.changeSessions.session_id, sessionId)));
    if (!session || !link) throw new DomainError('FORBIDDEN', 'Session is not your participant in this change', 403);
    return change;
  }

  private async validateFindingReferences(db: QueryDatabase, actor: Actor, projectId: string,
    data: { refutes_id?: string; supersedes_id?: string }) {
    for (const [label, refId] of [['refutes_id', data.refutes_id], ['supersedes_id', data.supersedes_id]] as const) {
      if (!refId) continue;
      const [refRow] = await db.select({
        project_id: t.findings.project_id,
        author: t.sessions.member,
        author_user_id: t.findings.author_user_id,
      })
        .from(t.findings)
        .innerJoin(t.sessions, eq(t.sessions.id, t.findings.session_id))
        .where(and(eq(t.findings.id, refId), eq(t.findings.project_id, projectId)));
      if (!refRow) {
        throw new DomainError('FINDING_NOT_FOUND', 'Referenced finding was not found in this project', 404);
      }
      if (label === 'supersedes_id') {
        const isAuthor = actor.account
          ? refRow.author_user_id === actor.account.user_id
          : refRow.author === actor.member;
        if (!isAuthor) {
          throw new DomainError('FORBIDDEN', 'Only the original author may supersede or retract their own finding; use refutes_id instead', 403);
        }
      }
    }
  }

  private async blocking(db: QueryDatabase, actor: Actor, change: t.Change) {
    return db.select({ decision: t.decisions }).from(t.decisionImpacts)
      .innerJoin(t.decisions, eq(t.decisionImpacts.decision_id, t.decisions.id))
      .where(and(
        eq(t.decisionImpacts.project_id, change.project_id),
        eq(t.decisionImpacts.change_id, change.id),
        actor.account ? eq(t.decisions.project_id, actor.account.project_id) : eq(t.decisions.repo, actor.repo),
        inArray(t.decisions.status, openDecisionStatuses),
        eq(t.decisions.urgency, 'blocking'),
      ));
  }

  private async decisionViews(db: QueryDatabase, actor: Actor, decisions: (typeof t.decisions.$inferSelect)[]) {
    if (!decisions.length) return [];
    const ids = decisions.map(d => d.id);
    const pid = actor.account?.project_id;
    const [impacts, reviews] = await Promise.all([
      db.select({ decision_id: t.decisionImpacts.decision_id, change_id: t.decisionImpacts.change_id })
        .from(t.decisionImpacts)
        .innerJoin(t.changes, and(
          eq(t.changes.id, t.decisionImpacts.change_id),
          pid ? eq(t.changes.project_id, pid) : eq(t.changes.repo, actor.repo),
        ))
        .where(inArray(t.decisionImpacts.decision_id, ids)),
      db.select().from(t.decisionReviews).where(and(
        pid ? eq(t.decisionReviews.project_id, pid) : eq(t.decisionReviews.repo, actor.repo),
        inArray(t.decisionReviews.decision_id, ids),
      )).orderBy(t.decisionReviews.created_at, t.decisionReviews.id),
    ]);
    const impactsByDecision = new Map<string, string[]>();
    for (const i of impacts) {
      const list = impactsByDecision.get(i.decision_id) ?? [];
      list.push(i.change_id);
      impactsByDecision.set(i.decision_id, list);
    }
    const reviewsByDecision = new Map<string, typeof reviews>();
    for (const r of reviews) {
      const list = reviewsByDecision.get(r.decision_id) ?? [];
      list.push(r);
      reviewsByDecision.set(r.decision_id, list);
    }
    return decisions.map(decision => {
      const required = (impactsByDecision.get(decision.id) ?? []).sort();
      const history = reviewsByDecision.get(decision.id) ?? [];
      const current = history.filter(r => r.review_epoch === decision.review_epoch && r.review_round === decision.review_round);
      const answered = new Set(current.map(r => r.change_id));
      return {
        ...decision,
        affected_change_ids: required,
        required_change_ids: required,
        current_reviews: current,
        review_history: history,
        missing_change_ids: required.filter(id => !answered.has(id)),
        round_limit: 3,
      };
    });
  }

  private async record(db: QueryDatabase, actor: Actor, action: string, aggregateId: string, data: Record<string, unknown>) {
    await publish(db, actor, action, aggregateId, data, this.clock);
  }

  async execute(actor: Actor, action: Action, raw: unknown): Promise<unknown> {
    const parsed = schemas[action].parse(raw);
    if (action === 'switchboard_get_project') {
      const requestedProjectId = schemas.switchboard_get_project.parse(parsed).project_id;
      if (actor.account) {
        if (requestedProjectId && requestedProjectId !== actor.account.project_id) {
          throw new DomainError('PROJECT_NOT_FOUND', 'Project was not found', 404);
        }
        return this.project(actor, actor.account.project_id);
      }
      return this.project(actor, requestedProjectId);
    }
    if (action === 'switchboard_get_updates') {
      return this.db.transaction(db => new Reliability(db, actor, this.clock).updates(parsed), { isolationLevel: 'repeatable read', accessMode: 'read only' });
    }
    if (action === 'switchboard_search_findings') {
      return this.db.transaction(db => new Management(db, actor, this.clock).search(parsed), { isolationLevel: 'repeatable read', accessMode: 'read only' });
    }
    if (action === 'switchboard_get_context') {
      const input = schemas.switchboard_get_context.parse(parsed);
      if (input.goal_id) {
        return this.db.transaction(async db => {
          const management = new Management(db, actor, this.clock), goal = await management.goal(input.goal_id!);
          const candidates = await db.select().from(t.changes).where(and(eq(t.changes.project_id, goal.project_id), eq(t.changes.goal_id, goal.id)));
          return {
            goal,
            project: await management.project(goal.project_id),
            current_change: null,
            tasks: await management.workViews(candidates),
            knowledge: await management.search({ project_id: goal.project_id, goal_id: goal.id, limit: 20 }),
            warnings: ['Progress and evidence are agent reports.'],
          };
        }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
      }
      return this.context(actor, input.change_id!, input.session_id!);
    }

    const requestId = (parsed as { request_id: string }).request_id;
    const businessInput = Object.fromEntries(Object.entries(parsed).filter(([key]) => !['runtime_id', 'runtime_epoch'].includes(key)));
    const hash = createHash('sha256').update(canonical(businessInput)).digest('hex');
    const actorKey = actor.account
      ? `acct:${actor.account.project_id}:${actor.account.membership_id}:${actor.account.principal_type}:${actor.account.credential_id ?? actor.account.user_id}`
      : `${actor.role}:${actor.member}`;
    const lockKey = actor.account ? `project:${actor.account.project_id}` : actor.repo;

    return this.db.transaction(async db => {
      // Lock per project in accounts mode (and per repository in legacy local mode).
      await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);

      // In accounts mode, re-verify active user, membership, and credential inside the write transaction!
      if (actor.account) {
        const nowIso = this.clock().toISOString();
        const [mem] = await db.select({ role: t.projectMemberships.role, left_at: t.projectMemberships.left_at, user_status: t.users.status })
          .from(t.projectMemberships)
          .innerJoin(t.users, eq(t.users.id, t.projectMemberships.user_id))
          .where(eq(t.projectMemberships.id, actor.account.membership_id));
        if (!mem || mem.left_at !== null || mem.user_status !== 'active' || mem.role !== actor.account.project_role) {
          throw new DomainError('UNAUTHORIZED', 'Project membership is no longer active', 401);
        }
        if (actor.account.credential_id) {
          const [cred] = await db.select({
            revoked_at: t.agentCredentials.revoked_at,
            expires_at: t.agentCredentials.expires_at,
            repo_binding_version: t.agentCredentials.repo_binding_version,
            proj_binding_version: t.projects.repo_binding_version,
          })
            .from(t.agentCredentials)
            .innerJoin(t.projects, eq(t.projects.id, t.agentCredentials.project_id))
            .where(eq(t.agentCredentials.id, actor.account.credential_id));
          if (!cred || cred.revoked_at !== null || Date.parse(cred.expires_at) <= Date.parse(nowIso) || cred.repo_binding_version !== cred.proj_binding_version) {
            throw new DomainError('UNAUTHORIZED', 'Agent credential has been revoked or expired', 401);
          }
        }
      }

      const reliability = new Reliability(db, actor, this.clock);
      if (action !== 'switchboard_manage_session' || !['open', 'recover'].includes((parsed as { operation: string }).operation)) {
        await reliability.guard(parsed, action === 'switchboard_manage_session' && (parsed as { operation: string }).operation === 'close');
      }
      await reliability.maintain(actor.account?.project_id);

      const [existing] = await db.select().from(t.mutations).where(
        actor.account
          ? and(
            eq(t.mutations.project_id, actor.account.project_id),
            eq(t.mutations.membership_id, actor.account.membership_id),
            eq(t.mutations.actor, actorKey),
            eq(t.mutations.action, action),
            eq(t.mutations.request_id, requestId),
          )
          : and(
            eq(t.mutations.repo, actor.repo),
            eq(t.mutations.actor, actorKey),
            eq(t.mutations.action, action),
            eq(t.mutations.request_id, requestId),
          ),
      );
      if (existing) {
        if (existing.request_hash !== hash) {
          throw new DomainError('IDEMPOTENCY_CONFLICT', 'Request ID was already used with different input', 409);
        }
        const saved = existing.response as Record<string, { id?: string } | undefined>;
        const ids = [saved.project?.id, saved.goal?.id, saved.change?.id].filter(Boolean);
        if (ids.length && (await db.execute(sql`select 1 from admin_trash a where restored_at is null and (
          a.target in (${sql.join(ids.map(id => sql`${id}::uuid`), sql`,`)}) or
          exists (select 1 from changes where trash_id=a.id and id=${saved.change?.id ?? null}) or
          exists (select 1 from goals where trash_id=a.id and id=${saved.goal?.id ?? null})) limit 1`)).length) {
          throw new DomainError('DELETED', '该记录已移入回收站', 409);
        }
        return existing.response;
      }

      const input = redact(parsed);
      let model = actor.role === 'agent' && 'model_name' in input ? input.model_name : undefined;
      const inputSessionId = 'session_id' in input && typeof input.session_id === 'string' ? input.session_id : undefined;
      if (actor.role === 'agent' && inputSessionId) {
        const owned = actor.account
          ? and(
            eq(t.sessions.id, inputSessionId),
            eq(t.sessions.project_id, actor.account.project_id),
            eq(t.sessions.user_id, actor.account.user_id),
            eq(t.sessions.membership_id, actor.account.membership_id),
            actor.account.credential_id ? eq(t.sessions.credential_id, actor.account.credential_id) : undefined,
          )
          : and(eq(t.sessions.id, inputSessionId), eq(t.sessions.repo, actor.repo), eq(t.sessions.member, actor.member));
        if (model) {
          await db.update(t.sessions).set({ model_name: model }).where(owned);
        } else {
          const [session] = await db.select({ model: t.sessions.model_name }).from(t.sessions).where(owned);
          model = session?.model ?? undefined;
        }
      }
      const enrichedActor: Actor = {
        ...actor,
        model_name: model,
        ...(actor.account ? { account: { ...actor.account, session_id: inputSessionId } } : {}),
      };
      const result = await this.perform(db, enrichedActor, action, input);
      await db.insert(t.mutations).values({
        id: randomUUID(),
        repo: actor.repo,
        actor: actorKey,
        action,
        request_id: requestId,
        request_hash: hash,
        response: result,
        project_id: actor.account?.project_id ?? null,
        membership_id: actor.account?.membership_id ?? null,
        user_id: actor.account?.user_id ?? null,
        credential_id: actor.account?.credential_id ?? null,
      });
      return result;
    });
  }

  private async perform(db: QueryDatabase, actor: Actor, action: Action, input: unknown): Promise<Record<string, unknown>> {
    const management = new Management(db, actor, this.clock);
    if (action === 'switchboard_manage_session') return new Reliability(db, actor, this.clock).manage(input);
    if (action === 'switchboard_ack_updates') return new Reliability(db, actor, this.clock).ack(input);
    if (['switchboard_manage_project', 'switchboard_manage_milestone', 'switchboard_manage_goal', 'switchboard_manage_work', 'switchboard_manage_claim'].includes(action)) {
      return management.execute(action, input);
    }

    switch (action) {
      case 'switchboard_begin_work': {
        if (actor.role !== 'agent') throw new DomainError('FORBIDDEN', 'Conversation work entry requires an agent credential', 403);
        const data = schemas.switchboard_begin_work.parse(input);
        const project = await management.project(data.project_id);
        if (project.state !== 'active') throw new DomainError('PROJECT_ARCHIVED', 'Cannot register work in an archived project', 409);
        const taskTitle = data.task_title ?? data.title;
        let requestedSession: typeof t.sessions.$inferSelect | undefined;
        if (data.session_id) {
          requestedSession = await management.session(data.session_id, data.agent_type, project.id);
        }
        const [existingGoal] = await db.select().from(t.goals).where(
          actor.account
            ? and(
              eq(t.goals.project_id, project.id),
              eq(t.goals.origin_user_id, actor.account.user_id),
              eq(t.goals.conversation_key, data.conversation_key),
              eq(t.goals.intent_key, data.intent_key),
            )
            : and(
              eq(t.goals.repo, actor.repo),
              eq(t.goals.project_id, project.id),
              eq(t.goals.origin_member, actor.member),
              eq(t.goals.conversation_key, data.conversation_key),
              eq(t.goals.intent_key, data.intent_key),
            ),
        );
        let contract;
        try { contract = defineAcceptance(data.acceptance, data.objective, data.acceptance_contract); }
        catch { throw new DomainError('INVALID_ACCEPTANCE','验收规则缺失、冲突或无法分类'); }
        let goal: typeof t.goals.$inferSelect;
        let change: t.Change;
        let sessionId: string;
        if (!existingGoal && (await db.execute(sql`select 1 from goals where project_id=${project.id} and trash_id is not null
          and conversation_key=${data.conversation_key} and intent_key=${data.intent_key}
          and ${actor.account ? sql`origin_user_id=${actor.account.user_id}` : sql`origin_member=${actor.member}`}`)).length) {
          throw new DomainError('DELETED', '该需求已移入回收站', 409);
        }
        if (existingGoal) {
          const [initialChange] = await db.select().from(t.changes)
            .where(and(eq(t.changes.project_id, project.id), eq(t.changes.goal_id, existingGoal.id)))
            .orderBy(asc(t.changes.created_at), asc(t.changes.id))
            .limit(1);
          const sameGoal = existingGoal.title === data.title && existingGoal.objective === data.objective && canonical(existingGoal.acceptance) === canonical(data.acceptance);
          const sameChange = Boolean(initialChange) && initialChange!.title === taskTitle && canonical(initialChange!.likely_scope) === canonical(data.likely_scope) && canonical(initialChange!.error_fingerprints) === canonical(data.error_fingerprints);
          if (!sameGoal || !sameChange || canonical(existingGoal.acceptance_contract) !== canonical(contract)) {
            throw new DomainError('INTENT_CONFLICT', 'This conversation intent is already registered with different content; use switchboard_update_intent to update your goal or supply a new intent_key', 409);
          }
          goal = existingGoal;
          change = initialChange!;
          if (requestedSession) {
            sessionId = requestedSession.id;
            await db.insert(t.changeSessions).values({ project_id: project.id, change_id: change.id, session_id: sessionId }).onConflictDoNothing();
            await db.update(t.sessions).set({ last_seen_at: this.clock().toISOString() }).where(eq(t.sessions.id, sessionId));
          } else {
            const [participant] = await db.select({ session_id: t.changeSessions.session_id }).from(t.changeSessions)
              .innerJoin(t.sessions, eq(t.sessions.id, t.changeSessions.session_id))
              .where(
                actor.account
                  ? and(
                    eq(t.changeSessions.change_id, change.id),
                    eq(t.sessions.project_id, project.id),
                    eq(t.sessions.user_id, actor.account.user_id),
                    eq(t.sessions.membership_id, actor.account.membership_id),
                    actor.account.credential_id ? eq(t.sessions.credential_id, actor.account.credential_id) : undefined,
                  )
                  : and(eq(t.changeSessions.change_id, change.id), eq(t.sessions.repo, actor.repo), eq(t.sessions.member, actor.member)),
              )
              .orderBy(asc(t.sessions.created_at), asc(t.sessions.id))
              .limit(1);
            if (participant) {
              sessionId = participant.session_id;
            } else {
              const created = await management.session(undefined, data.agent_type, project.id);
              sessionId = created.id;
              await db.insert(t.changeSessions).values({ project_id: project.id, change_id: change.id, session_id: sessionId }).onConflictDoNothing();
            }
          }
          if (actor.model_name) {
            await db.update(t.sessions).set({ model_name: actor.model_name }).where(eq(t.sessions.id, sessionId));
            if (change.claim_epoch === 0 && change.model_name !== actor.model_name) {
              const [updated] = await db.update(t.changes).set({ model_name: actor.model_name }).where(eq(t.changes.id, change.id)).returning();
              change = updated!;
              await this.record(db, actor, 'change.model_updated', change.id, { session_id: sessionId });
            }
          }
        } else {
          const timestamp = this.clock().toISOString();
          const session = requestedSession ?? await management.session(undefined, data.agent_type, project.id);
          sessionId = session.id;
          const [createdGoal] = await db.insert(t.goals).values({
            id: randomUUID(),
            repo: actor.repo,
            project_id: project.id,
            plan_state: 'ready',
            title: data.title,
            objective: data.objective,
            acceptance: data.acceptance,
            acceptance_contract: contract,
            created_by: actor.member,
            created_by_user_id: actor.account?.user_id ?? null,
            model_name: actor.model_name,
            origin_source: 'agent_report',
            origin_member: actor.member,
            origin_user_id: actor.account?.user_id ?? null,
            conversation_key: data.conversation_key,
            intent_key: data.intent_key,
          }).returning();
          if (!createdGoal) throw new Error('Missing inserted goal');
          goal = createdGoal;
          const [createdChange] = await db.insert(t.changes).values({
            id: randomUUID(),
            repo: actor.repo,
            project_id: project.id,
            goal_id: goal.id,
            title: taskTitle,
            created_by: actor.member,
            created_by_user_id: actor.account?.user_id ?? null,
            model_name: actor.model_name,
            status: 'probable',
            likely_scope: data.likely_scope,
            error_fingerprints: data.error_fingerprints,
            summary: taskTitle,
            lifecycle: 'managed',
            task_acceptance: data.acceptance,
            acceptance_contract: contract,
            goal_criteria_indices: data.acceptance.map((_, i) => i),
            goal_definition_version: goal.definition_version,
            updated_at: timestamp,
          }).returning();
          if (!createdChange) throw new Error('Missing inserted change');
          change = createdChange;
          await db.insert(t.changeSessions).values({ project_id: project.id, change_id: change.id, session_id: sessionId }).onConflictDoNothing();
          await db.update(t.sessions).set({ last_seen_at: timestamp }).where(eq(t.sessions.id, sessionId));
          await this.record(db, actor, 'goal.created', goal.id, { title: goal.title, origin_source: 'agent_report', conversation_key: data.conversation_key, intent_key: data.intent_key, session_id: sessionId });
          await this.record(db, actor, 'change.created', change.id, { goal_id: goal.id, session_id: sessionId, origin_source: 'agent_report' });
        }
        const candidates = await this.projectChanges(db, actor, project.id);
        const { ctx } = await this.buildRelatedContext(db, actor, change, candidates);
        const related = projectRelatedWork(change, candidates, ctx);
        const knowledge = await queryRankedProjectKnowledge(db, actor, { change, goal, now: this.clock() }, 20);
        return { goal, change, session_id: sessionId, claim: null, related_work: related, knowledge, next_action: 'review_context' };
      }
      case 'switchboard_update_intent': {
        if (actor.role !== 'agent') throw new DomainError('FORBIDDEN', 'Intent updates require an agent credential', 403);
        const data = schemas.switchboard_update_intent.parse(input);
        const g = await management.goal(data.goal_id);
        const isOriginOwner = actor.account
          ? g.origin_user_id === actor.account.user_id
          : g.origin_member === actor.member;
        if (g.origin_source !== 'agent_report' || !isOriginOwner || !g.conversation_key || !g.intent_key) {
          throw new DomainError('FORBIDDEN', 'You may only update your own conversation-origin goals', 403);
        }
        const project = await management.project(g.project_id);
        if (project.state !== 'active') throw new DomainError('PROJECT_ARCHIVED', 'Cannot update intent in an archived project', 409);
        management.version(g.version, data.expected_version);
        let contract;
        try { contract = defineAcceptance(data.acceptance ?? g.acceptance, data.objective ?? g.objective, data.acceptance_contract ?? g.acceptance_contract ?? undefined); }
        catch { throw new DomainError('INVALID_ACCEPTANCE','纠正后需要完整一致的规则'); }
        if (contract && (data.conversation_key !== g.conversation_key || !data.correction_reason)) throw new DomainError('FORBIDDEN','需要原会话及纠正理由',403);
        if (!g.acceptance_contract && contract && !data.confirm_upgrade) throw new DomainError('FORBIDDEN','旧定义升级须明确确认',403);
        if (g.acceptance_contract && contract?.execution_policy.allowed_write_paths.some(p => !g.acceptance_contract!.execution_policy.allowed_write_paths.some(base => p===base || p.startsWith(base+'/')))) throw new DomainError('FORBIDDEN','不能扩大原始写入授权',403);
        const definitionChanged = canonical(contract)!==canonical(g.acceptance_contract) || (data.acceptance !== undefined && JSON.stringify(data.acceptance) !== JSON.stringify(g.acceptance)) || (data.objective !== undefined && data.objective !== g.objective);
        const [goal] = await db.update(t.goals).set({
          title: data.title ?? g.title,
          objective: data.objective ?? g.objective,
          acceptance: data.acceptance ?? g.acceptance,
          acceptance_contract: contract,
          plan_state: data.plan_state ?? g.plan_state,
          version: g.version + 1,
          definition_version: g.definition_version + (definitionChanged ? 1 : 0),
        }).where(eq(t.goals.id, g.id)).returning();
        if (!goal) throw new Error('Missing updated goal');
        await this.record(db, actor, 'goal.updated', g.id, { before: g, after: goal, origin_source: 'agent_report', reason: data.correction_reason });
        return { goal };
      }
      case 'switchboard_register_goal': {
        const data = schemas.switchboard_register_goal.parse(input);
        const targetProjectId = data.project_id ?? actor.account?.project_id;
        const project = targetProjectId ? await management.project(targetProjectId) : await management.defaultProject();
        if (project.state !== 'active') throw new DomainError('PROJECT_ARCHIVED', 'Cannot add goals to an archived project', 409);
        if (actor.role === 'agent' && (data.plan_state || data.priority || data.milestone_id || data.owner || data.due_date)) management.planning(project);
        if (data.milestone_id) await management.milestone(data.milestone_id, project.id);
        const [goal] = await db.insert(t.goals).values({
          id: randomUUID(),
          repo: actor.repo,
          project_id: project.id,
          milestone_id: data.milestone_id,
          plan_state: data.plan_state ?? (targetProjectId ? 'backlog' : 'ready'),
          priority: data.priority,
          owner: data.owner,
          due_date: data.due_date,
          kind: data.kind,
          title: data.title,
          objective: data.objective,
          acceptance: data.acceptance,
          created_by: actor.member,
          created_by_user_id: actor.account?.user_id ?? null,
          model_name: actor.model_name,
        }).returning();
        if (!goal) throw new Error('Missing inserted goal');
        await this.record(db, actor, 'goal.created', goal.id, { title: goal.title });
        return { goal };
      }
      case 'switchboard_start_work': {
        const data = schemas.switchboard_start_work.parse(input);
        const goal = await management.goal(data.goal_id);
        const project = await management.project(goal.project_id);
        if (project.state !== 'active' || ['paused', 'cancelled', 'archived'].includes(goal.plan_state)) {
          throw new DomainError('GOAL_NOT_READY', 'Goal is not available for new work', 409);
        }
        if (data.mode && !data.existing_change_id && (!data.task_acceptance || !data.goal_criteria_indices)) {
          throw new DomainError('VALIDATION_ERROR', 'Managed tasks require task acceptance and goal criteria mapping');
        }
        if (!data.mode && !data.existing_change_id && (!project.is_default || actor.account)) {
          throw new DomainError('VALIDATION_ERROR', 'Use managed task mode');
        }
        const session = await management.session(data.session_id, data.agent_type, project.id);
        let boundRunId: string | null = null;
        if (data.workflow_run_id !== undefined || data.subtask_id !== undefined) {
          if (!data.workflow_run_id || !data.subtask_id) {
            throw new DomainError('VALIDATION_ERROR', 'Subtask provenance requires both workflow_run_id and subtask_id');
          }
          if (data.existing_change_id || !data.mode) {
            throw new DomainError('VALIDATION_ERROR', 'Subtask provenance can only be established when creating a new managed subtask');
          }
          const [parentRun] = await db.select().from(t.workflowRuns).where(and(
            eq(t.workflowRuns.id, data.workflow_run_id),
            eq(t.workflowRuns.project_id, project.id),
          ));
          if (!parentRun) {
            throw new DomainError('RUN_NOT_FOUND', 'Parent workflow run was not found in this project', 404);
          }
          if (parentRun.goal_id !== goal.id) {
            throw new DomainError('FORBIDDEN', 'Parent workflow run does not belong to this goal', 403);
          }
          if (parentRun.template !== 'parallel_split') {
            throw new DomainError('FORBIDDEN', 'Only parallel_split workflow runs may create bound subtasks', 403);
          }
          if (['completed', 'cancelled', 'failed'].includes(parentRun.state)) {
            throw new DomainError('RUN_TERMINAL', `Parent workflow run is already in terminal state "${parentRun.state}"`, 409);
          }
          const isRunInitiator = actor.account
            ? (!parentRun.initiator_user_id || parentRun.initiator_user_id === actor.account.user_id)
            : parentRun.initiator_member === actor.member;
          if (!isRunInitiator) {
            throw new DomainError('FORBIDDEN', 'Only the parent workflow run initiator may create bound subtasks', 403);
          }
          const [existingSub] = await db.select().from(t.workflowRunSubtasks).where(and(
            eq(t.workflowRunSubtasks.run_id, parentRun.id),
            eq(t.workflowRunSubtasks.subtask_id, data.subtask_id),
          ));
          if (existingSub && existingSub.status !== 'abandoned') {
            throw new DomainError('CONFLICT', `Subtask "${data.subtask_id}" is already bound to workflow run ${parentRun.id}`, 409);
          }
          boundRunId = parentRun.id;
        }
        let change: t.Change;
        if (data.existing_change_id) {
          if (data.mode === 'propose') throw new DomainError('VALIDATION_ERROR', 'Propose creates a new task');
          change = await this.change(db, actor, data.existing_change_id);
          if (change.goal_id !== goal.id || ['completed', 'abandoned'].includes(change.status)) {
            throw new DomainError('CONFLICT', 'Can only join active work under this goal', 409);
          }
        } else {
          const [created] = await db.insert(t.changes).values({
            id: randomUUID(),
            repo: actor.repo,
            project_id: project.id,
            goal_id: goal.id,
            title: data.title,
            created_by: actor.member,
            created_by_user_id: actor.account?.user_id ?? null,
            model_name: actor.model_name,
            status: 'probable',
            likely_scope: data.likely_scope,
            error_fingerprints: data.error_fingerprints,
            branch: data.branch,
            summary: data.title,
            lifecycle: data.mode ? 'managed' : 'legacy',
            task_acceptance: data.task_acceptance ?? [],
            acceptance_contract: taskContract(goal.acceptance_contract, data.task_acceptance ?? [], data.goal_criteria_indices ?? []),
            goal_criteria_indices: data.goal_criteria_indices ?? [],
            goal_definition_version: goal.definition_version,
            parent_run_id: boundRunId,
          }).returning();
          if (!created) throw new Error('Missing change');
          change = created;
          if (boundRunId && data.subtask_id) {
            const ts = now();
            await db.insert(t.workflowRunSubtasks).values({
              id: randomUUID(),
              project_id: project.id,
              run_id: boundRunId,
              change_id: change.id,
              subtask_id: data.subtask_id,
              worker_session_id: session.id,
              status: 'bound',
              subtask_sha: null,
              integrated_sha: null,
              created_at: ts,
              updated_at: ts,
            }).onConflictDoUpdate({
              target: [t.workflowRunSubtasks.run_id, t.workflowRunSubtasks.subtask_id],
              set: {
                change_id: change.id,
                worker_session_id: session.id,
                status: 'bound',
                subtask_sha: null,
                integrated_sha: null,
                updated_at: ts,
              },
            });
          }
        }
        if (change.lifecycle === 'managed') {
          management.criteria(change.goal_criteria_indices, goal);
          if (!data.existing_change_id) await management.setDependencies(change, data.depends_on_change_ids);
        }
        await db.insert(t.changeSessions).values({ project_id: project.id, change_id: change.id, session_id: session.id }).onConflictDoNothing();
        await db.update(t.sessions).set({ last_seen_at: now() }).where(eq(t.sessions.id, session.id));
        await this.record(db, actor, data.existing_change_id ? 'change.joined' : 'change.created', change.id, { goal_id: goal.id, session_id: session.id });
        const claimed = data.mode === 'claim' ? await management.claim(change, session.id) : null;
        if (claimed) change = claimed.change;
        const candidates = await this.projectChanges(db, actor, project.id);
        const { ctx } = await this.buildRelatedContext(db, actor, change, candidates);
        return {
          ...(claimed ? { claim: claimed.claim, coordination_hints: claimed.coordination_hints } : {}),
          session_id: session.id,
          change,
          related_work: relatedWork(change, candidates, ctx),
          blocking: (await this.blocking(db, actor, change)).length > 0,
        };
      }
      case 'switchboard_report_progress': {
        const data = schemas.switchboard_report_progress.parse(input);
        const change = await this.participant(db, actor, data.change_id, data.session_id);
        const goal = await management.goal(change.goal_id);
        if (data.status !== 'abandoned') await management.ready(goal);
        if (change.lifecycle === 'managed') {
          await management.requireLease(change, data.session_id, data.lease_id, data.lease_epoch);
          if (data.status !== 'abandoned') {
            await management.ready(goal);
            const [view] = await management.workViews([change]);
            if (view!.blocked_reasons.length) throw new DomainError('WORK_BLOCKED', view!.blocked_reasons.join(', '), 409);
          }
        }
        if (data.expected_version !== change.version) {
          throw new DomainError('STALE_VERSION', `Refresh context; current version is ${change.version}`, 409);
        }
        const transitions: Record<string, string[]> = {
          probable: ['probable', 'implementing', 'abandoned'],
          implementing: ['implementing', 'verifying', 'abandoned'],
          verifying: ['verifying', 'implementing', 'completed', 'abandoned'],
          completed: [],
          abandoned: [],
        };
        if (!transitions[change.status]?.includes(data.status)) {
          throw new DomainError('INVALID_TRANSITION', `Cannot change ${change.status} to ${data.status}`, 409);
        }
        if (data.status === 'completed') {
          const [activeRun] = await db.select().from(t.workflowRuns).where(and(
            eq(t.workflowRuns.project_id, change.project_id),
            eq(t.workflowRuns.change_id, change.id),
            notInArray(t.workflowRuns.state, ['completed', 'cancelled', 'failed']),
          ));
          if (activeRun) {
            throw new DomainError(
              'ORCHESTRATION_ACTIVE',
              `Change ${change.id} is governed by active workflow run ${activeRun.id}; complete via switchboard_report_run(operation="complete") after verified tests and audit`,
              409,
            );
          }
          const { verified, isolation } = await validateChangeCompletion({
            db,
            actor,
            management,
            clock: this.clock,
            change,
            goal,
            sessionId: data.session_id,
            expectedVersion: data.expected_version,
            leaseId: data.lease_id,
            leaseEpoch: data.lease_epoch,
            verification: data.verification,
          });
          await recordCompletionIsolationAndReleaseLease({
            db,
            actor,
            clock: this.clock,
            change,
            sessionId: data.session_id,
            verified,
            isolation,
            releaseReason: 'completed',
          });
        }
        if (data.feedback) {
          if (data.feedback.change_id === change.id) throw new DomainError('VALIDATION_ERROR', 'Cannot relate work to itself');
          const fbTarget = await this.change(db, actor, data.feedback.change_id);
          if (fbTarget.project_id !== change.project_id) {
            throw new DomainError('CHANGE_NOT_FOUND', 'Change was not found', 404);
          }
          await db.insert(t.feedback).values({
            id: randomUUID(),
            repo: actor.repo,
            project_id: change.project_id,
            from_change_id: change.id,
            to_change_id: fbTarget.id,
            member: actor.member,
            user_id: actor.account?.user_id ?? null,
            relation: data.feedback.relation,
          });
        }
        const [updated] = await db.update(t.changes).set({
          status: data.status,
          summary: data.summary,
          model_name: actor.model_name,
          likely_scope: data.likely_scope ?? change.likely_scope,
          error_fingerprints: data.error_fingerprints ?? change.error_fingerprints,
          verification: data.verification ? { ...data.verification, source: 'agent_report' as const } : null,
          pr_url: data.pr_url ?? change.pr_url,
          version: change.version + 1,
          updated_at: now(),
        }).where(eq(t.changes.id, change.id)).returning();
        if (change.lifecycle === 'managed' && data.status === 'abandoned') {
          await db.update(t.claims)
            .set({ released_at: this.clock().toISOString(), release_reason: data.status })
            .where(and(eq(t.claims.project_id, change.project_id), eq(t.claims.change_id, change.id), isNull(t.claims.released_at)));
        }
        await db.update(t.sessions).set({ last_seen_at: now() }).where(eq(t.sessions.id, data.session_id));
        await this.record(db, actor, 'change.updated', change.id, {
          status: data.status,
          source: 'agent_report',
          version: change.version + 1,
          session_id: data.session_id,
          ...(data.collaboration_effect ? { collaboration_effect: data.collaboration_effect } : {}),
        });
        return { change: updated, status_source: 'agent_report' };
      }
      case 'switchboard_publish_findings': {
        const data = schemas.switchboard_publish_findings.parse(input);
        const change = await this.participant(db, actor, data.change_id, data.session_id);
        const note=data.findings.length===1 ? data.findings[0] : undefined;
        if (note?.conditions?.startsWith('workflow:v2:') && change.acceptance_contract && ['hypothesis','observation'].includes(note.kind)) {
          await db.select({id:t.changes.id}).from(t.changes).where(eq(t.changes.id,change.id)).for('update');
          const existing=await db.select().from(t.findings).where(and(eq(t.findings.project_id,change.project_id),eq(t.findings.change_id,change.id),
            eq(t.findings.conditions,note.conditions),eq(t.findings.content,note.content),eq(t.findings.kind,note.kind))).limit(1);
          if (existing.length) return {findings:existing};
        }
        for (const f of data.findings) {
          if (f.kind === 'failed_attempt' && (!f.conditions || !f.evidence.length)) {
            throw new DomainError('VALIDATION_ERROR', 'Failed attempts require conditions and evidence');
          }
          await this.validateFindingReferences(db, actor, change.project_id, f);
        }
        const findings = await db.insert(t.findings).values(data.findings.map(f => ({
          ...f,
          model_name: actor.model_name,
          id: randomUUID(),
          repo: actor.repo,
          project_id: change.project_id,
          change_id: data.change_id,
          session_id: data.session_id,
          author_user_id: actor.account?.user_id ?? null,
        }))).returning();
        await db.update(t.sessions).set({ last_seen_at: now() }).where(eq(t.sessions.id, data.session_id));
        await this.record(db, actor, 'findings.published', data.change_id, { count: findings.length, session_id: data.session_id });
        return { findings };
      }
      case 'switchboard_record_feedback': {
        const data = schemas.switchboard_record_feedback.parse(input);
        const change = await this.participant(db, actor, data.change_id, data.session_id);
        if (data.basis === 'test_failure' && !data.evidence.length) {
          throw new DomainError('VALIDATION_ERROR', 'Test failure feedback requires evidence (command, result, or description)');
        }
        await this.validateFindingReferences(db, actor, change.project_id, data);
        const kind = data.basis === 'user_feedback' ? 'user_feedback' : data.basis === 'test_failure' ? 'failed_attempt' : 'hypothesis';
        const confidence = data.basis === 'test_failure' ? 0.95 : data.basis === 'user_feedback' ? 0.9 : 0.6;
        const feedbackMeta: FeedbackMeta = {
          basis: data.basis,
          disposition: data.disposition,
          reason: data.reason,
          conditions: data.conditions,
          head_sha: data.head_sha ?? null,
          report_source: 'agent_report',
          reported_by: actor.member,
        };
        const [finding] = await db.insert(t.findings).values({
          model_name: actor.model_name,
          id: randomUUID(),
          repo: actor.repo,
          project_id: change.project_id,
          change_id: data.change_id,
          session_id: data.session_id,
          author_user_id: actor.account?.user_id ?? null,
          kind,
          content: data.content,
          confidence,
          detail: data.reason,
          conditions: data.conditions,
          evidence: data.evidence,
          refutes_id: data.refutes_id,
          supersedes_id: data.supersedes_id,
          feedback: feedbackMeta,
        }).returning();
        if (!finding) throw new Error('Missing inserted feedback finding');
        await db.update(t.sessions).set({ last_seen_at: this.clock().toISOString() }).where(eq(t.sessions.id, data.session_id));
        await this.record(db, actor, 'findings.published', data.change_id, { count: 1, kind, basis: data.basis, disposition: data.disposition, session_id: data.session_id });
        return { finding };
      }
      case 'switchboard_record_feedback_use': {
        const data = schemas.switchboard_record_feedback_use.parse(input);
        const change = await this.participant(db, actor, data.change_id, data.session_id);
        const [refRow] = await db.select({ id: t.findings.id, project_id: t.findings.project_id })
          .from(t.findings)
          .where(and(eq(t.findings.id, data.finding_id), eq(t.findings.project_id, change.project_id)));
        if (!refRow) {
          throw new DomainError('FINDING_NOT_FOUND', 'Finding was not found in this project', 404);
        }
        const [feedback_use] = await db.insert(t.findingFeedbackUses).values({
          model_name: actor.model_name,
          id: randomUUID(),
          repo: actor.repo,
          project_id: change.project_id,
          change_id: data.change_id,
          session_id: data.session_id,
          finding_id: data.finding_id,
          member: actor.member,
          user_id: actor.account?.user_id ?? null,
          outcome: data.outcome,
          rationale: data.rationale,
          evidence: data.evidence,
          report_source: 'agent_report',
        }).returning();
        if (!feedback_use) throw new Error('Missing inserted feedback use');
        await db.update(t.sessions).set({ last_seen_at: this.clock().toISOString() }).where(eq(t.sessions.id, data.session_id));
        await this.record(db, actor, 'feedback.used', data.change_id, { finding_id: data.finding_id, outcome: data.outcome, session_id: data.session_id });
        return { feedback_use };
      }
      case 'switchboard_record_relation': {
        const data = schemas.switchboard_record_relation.parse(input);
        const change = await this.participant(db, actor, data.change_id, data.session_id);
        if (data.other_change_id === change.id) throw new DomainError('VALIDATION_ERROR', 'Cannot relate work to itself');
        const other = await this.change(db, actor, data.other_change_id);
        if (change.project_id !== other.project_id) {
          throw new DomainError('INVALID_RELATION', 'Related work must belong to the same project');
        }
        const [changeGoal, otherGoal] = await Promise.all([management.goal(change.goal_id), management.goal(other.goal_id)]);
        if (data.supersedes_id) {
          const [prior] = await db.select().from(t.workRelations).where(and(
            eq(t.workRelations.id, data.supersedes_id),
            eq(t.workRelations.project_id, change.project_id),
          ));
          if (!prior) throw new DomainError('RELATION_NOT_FOUND', 'Superseded relation was not found', 404);
          const samePair =
            (prior.from_change_id === change.id && prior.to_change_id === other.id) ||
            (prior.from_change_id === other.id && prior.to_change_id === change.id);
          if (!samePair) throw new DomainError('VALIDATION_ERROR', 'Superseded relation must reference the same pair of changes');
          const isSameAuthor = actor.account ? prior.user_id === actor.account.user_id : prior.member === actor.member;
          if (!isSameAuthor) {
            throw new DomainError('FORBIDDEN', 'Only the original author may supersede their own relation record', 403);
          }
        }
        let updated: t.Change | undefined;
        if (data.relation === 'depends_on') {
          if ((data.lease_id || data.lease_epoch) && data.expected_version === undefined) {
            throw new DomainError('VALIDATION_ERROR', 'Include expected_version when editing dependencies with a lease');
          }
          if (change.goal_definition_version !== changeGoal.definition_version) {
            throw new DomainError('REPLAN_REQUIRED', 'Update the task against the current goal before adding dependencies', 409);
          }
          const existingDeps = await db.select({ id: t.dependencies.depends_on_id })
            .from(t.dependencies)
            .where(and(eq(t.dependencies.project_id, change.project_id), eq(t.dependencies.change_id, change.id)));
          const merged = [...new Set([...existingDeps.map(d => d.id), other.id])];
          updated = await management.editWork(change, schemas.switchboard_manage_work.parse({
            request_id: data.request_id,
            change_id: change.id,
            session_id: data.session_id,
            expected_version: data.expected_version ?? change.version,
            depends_on_change_ids: merged,
            lease_id: data.lease_id,
            lease_epoch: data.lease_epoch,
          }));
        }
        const effectiveFrom = updated ?? change;
        const fromScopeHash = changeScopeHash(effectiveFrom, changeGoal);
        const toScopeHash = changeScopeHash(other, otherGoal);
        let status: 'proposed' | 'confirmed' | 'declared' = 'declared';
        if (data.relation === 'collaborates' || data.relation === 'same_work') {
          const pairRelations = await db.select().from(t.workRelations).where(and(
            eq(t.workRelations.project_id, change.project_id),
            or(
              and(eq(t.workRelations.from_change_id, other.id), eq(t.workRelations.to_change_id, change.id)),
              and(eq(t.workRelations.from_change_id, change.id), eq(t.workRelations.to_change_id, other.id)),
            ),
          ));
          const pairChanges = new Map([[effectiveFrom.id, effectiveFrom], [other.id, other]]);
          const pairGoals = new Map<string, GoalSummary>([[changeGoal.id, changeGoal], [otherGoal.id, otherGoal]]);
          const evaluatedPair = evaluateRelations(pairRelations, pairChanges, pairGoals);
          const freshPeers = evaluatedPair.filter(r =>
            !r.stale &&
            r.from_change_id === other.id &&
            r.to_change_id === change.id &&
            r.relation === data.relation &&
            (actor.account ? r.user_id !== actor.account.user_id : r.member !== actor.member),
          );
          if (freshPeers.length) {
            status = 'confirmed';
            const toPromote = freshPeers.filter(r => r.status === 'proposed').map(r => r.id);
            if (toPromote.length) {
              await db.update(t.workRelations).set({ status: 'confirmed' }).where(inArray(t.workRelations.id, toPromote));
            }
          } else {
            status = 'proposed';
          }
        }
        const [relation] = await db.insert(t.workRelations).values({
          model_name: actor.model_name,
          id: randomUUID(),
          repo: actor.repo,
          project_id: change.project_id,
          from_change_id: change.id,
          to_change_id: other.id,
          member: actor.member,
          user_id: actor.account?.user_id ?? null,
          relation: data.relation,
          rationale: data.rationale,
          evidence: data.evidence,
          status,
          report_source: 'agent_report',
          from_version: effectiveFrom.definition_version,
          to_version: other.definition_version,
          from_scope_hash: fromScopeHash,
          to_scope_hash: toScopeHash,
          supersedes_id: data.supersedes_id ?? null,
        }).returning();
        if (!relation) throw new Error('Missing inserted relation');
        if (['same_work', 'related_but_distinct', 'not_related', 'intentional_parallel'].includes(data.relation)) {
          await db.insert(t.feedback).values({
            id: randomUUID(),
            repo: actor.repo,
            project_id: change.project_id,
            from_change_id: change.id,
            to_change_id: other.id,
            member: actor.member,
            user_id: actor.account?.user_id ?? null,
            relation: data.relation,
          });
        }
        await db.update(t.sessions).set({ last_seen_at: this.clock().toISOString() }).where(eq(t.sessions.id, data.session_id));
        await this.record(db, actor, 'relation.recorded', change.id, { other_change_id: other.id, relation: data.relation, status, supersedes_id: data.supersedes_id ?? null, session_id: data.session_id });
        return updated ? { relation, change: updated } : { relation };
      }
      case 'switchboard_propose_decision': {
        const data = schemas.switchboard_propose_decision.parse(input);
        const sourceChange = await this.participant(db, actor, data.change_id, data.session_id);
        const projectId = sourceChange.project_id;
        const affected = [...new Set([data.change_id, ...data.affected_change_ids])];
        for (const id of affected) {
          const ch = await this.change(db, actor, id);
          if (ch.project_id !== projectId) {
            throw new DomainError('CHANGE_NOT_FOUND', 'Affected change was not found in this project', 404);
          }
        }
        if (data.recommendation && !data.options.some(o => o.label === data.recommendation)) {
          throw new DomainError('VALIDATION_ERROR', 'Recommendation must be one of the option labels');
        }
        const candidates = await db.select({ decision: t.decisions }).from(t.decisions)
          .innerJoin(t.decisionImpacts, eq(t.decisionImpacts.decision_id, t.decisions.id))
          .where(and(
            eq(t.decisions.project_id, projectId),
            eq(t.decisionImpacts.project_id, projectId),
            inArray(t.decisions.status, openDecisionStatuses),
            eq(t.decisions.authority, data.authority),
            eq(t.decisions.question, data.question),
            eq(t.decisions.context, data.context),
            eq(t.decisions.category, data.category),
            inArray(t.decisionImpacts.change_id, affected),
          ));
        const existing = candidates.map(c => c.decision).find(d =>
          canonical(d.options.map(({ id: _id, ...o }) => o)) === canonical(data.options) &&
          (d.recommendation ?? undefined) === data.recommendation);
        const identicalOptions = Boolean(existing);
        let decision = identicalOptions ? existing : undefined;
        if (!decision) {
          [decision] = await db.insert(t.decisions).values({
            id: randomUUID(),
            repo: actor.repo,
            project_id: projectId,
            question: data.question,
            context: data.context,
            category: data.category,
            urgency: data.urgency,
            authority: data.authority,
            status: data.authority === 'within_goal' ? 'negotiating' : 'needs_input',
            round_deadline_at: data.authority === 'within_goal' ? new Date(this.clock().getTime() + 600000).toISOString() : null,
            options: data.options.map(o => ({ id: randomUUID(), ...o })),
            recommendation: data.recommendation,
            raised_by: actor.member,
            raised_by_user_id: actor.account?.user_id ?? null,
          }).returning();
        } else {
          const impacts = await db.select().from(t.decisionImpacts).where(and(eq(t.decisionImpacts.project_id, projectId), eq(t.decisionImpacts.decision_id, decision.id)));
          const newImpact = affected.some(id => !impacts.some(i => i.change_id === id));
          const escalating = data.urgency === 'blocking' && decision.urgency !== 'blocking';
          if (newImpact || escalating) {
            [decision] = await db.update(t.decisions).set({
              urgency: escalating ? 'blocking' : decision.urgency,
              version: decision.version + 1,
              ...(newImpact ? {
                review_epoch: decision.review_epoch + 1,
                review_round: 1,
                status: decision.authority === 'within_goal' ? 'negotiating' : 'needs_input',
                deferred_reason: null,
                round_deadline_at: decision.authority === 'within_goal' ? decision.round_deadline_at ?? new Date(this.clock().getTime() + 600000).toISOString() : null,
              } : {}),
            }).where(eq(t.decisions.id, decision.id)).returning();
          }
          if (newImpact && decision) {
            await this.record(db, actor, 'decision.review_scope_changed', decision.id, {
              affected_change_ids: affected,
              review_epoch: decision.review_epoch,
              review_round: decision.review_round,
              version: decision.version,
              session_id: data.session_id,
            });
          }
        }
        if (!decision) throw new Error('Missing decision');
        await db.insert(t.decisionImpacts).values(affected.map(change_id => ({
          project_id: projectId,
          decision_id: decision.id,
          change_id,
        }))).onConflictDoNothing();
        await this.record(db, actor, identicalOptions ? 'decision.attached' : 'decision.created', decision.id, {
          affected_change_ids: affected,
          context: data.context,
          authority: decision.authority,
          status: decision.status,
          urgency: decision.urgency,
          version: decision.version,
          session_id: data.session_id,
        });
        return { decision: (await this.decisionViews(db, actor, [decision]))[0], attached: Boolean(identicalOptions), affected_change_ids: affected };
      }
      case 'switchboard_review_decision': {
        if (actor.role !== 'agent') throw new DomainError('FORBIDDEN', 'Only agents may review coordination decisions', 403);
        const data = schemas.switchboard_review_decision.parse(input);
        const reviewing = await this.participant(db, actor, data.change_id, data.session_id);
        if (reviewing.lifecycle === 'managed') await management.requireLease(reviewing, data.session_id, data.lease_id, data.lease_epoch);
        const [decision] = await db.select().from(t.decisions).where(and(
          eq(t.decisions.id, data.decision_id),
          eq(t.decisions.project_id, reviewing.project_id),
        ));
        if (!decision) throw new DomainError('DECISION_NOT_FOUND', 'Decision was not found', 404);
        const impacts = await db.select({ change_id: t.decisionImpacts.change_id }).from(t.decisionImpacts)
          .where(and(eq(t.decisionImpacts.project_id, reviewing.project_id), eq(t.decisionImpacts.decision_id, decision.id)));
        const required = impacts.map(i => i.change_id);
        if (!required.includes(data.change_id)) throw new DomainError('FORBIDDEN', 'Only an affected change may review', 403);
        if (decision.version !== data.expected_version) throw new DomainError('STALE_VERSION', 'Decision changed; refresh context before reviewing', 409);
        if (decision.status !== 'negotiating' || decision.authority !== 'within_goal') {
          throw new DomainError('REVIEW_NOT_ALLOWED', 'Only within-goal negotiating decisions accept reviews', 409);
        }
        if (data.option_id && !decision.options.some(o => o.id === data.option_id)) {
          throw new DomainError('VALIDATION_ERROR', 'Option does not belong to this decision');
        }
        const reviews = await db.select().from(t.decisionReviews).where(and(
          eq(t.decisionReviews.project_id, reviewing.project_id),
          eq(t.decisionReviews.decision_id, decision.id),
          eq(t.decisionReviews.review_epoch, decision.review_epoch),
          eq(t.decisionReviews.review_round, decision.review_round),
        ));
        if (reviews.some(r => r.change_id === data.change_id)) {
          throw new DomainError('REVIEW_ALREADY_RECORDED', 'This change already reviewed the current round', 409);
        }
        const [review] = await db.insert(t.decisionReviews).values({
          model_name: actor.model_name,
          id: randomUUID(),
          repo: actor.repo,
          project_id: reviewing.project_id,
          decision_id: decision.id,
          review_epoch: decision.review_epoch,
          review_round: decision.review_round,
          change_id: data.change_id,
          session_id: data.session_id,
          member: actor.member,
          user_id: actor.account?.user_id ?? null,
          stance: data.stance,
          option_id: data.option_id,
          rationale: data.rationale,
          evidence: data.evidence,
        }).returning();
        if (!review) throw new Error('Missing review');
        const all = [...reviews, review];
        const allAnswered = required.every(id => all.some(r => r.change_id === id));
        const agreed = allAnswered && all.every(r => r.stance === 'accept' && r.option_id === all[0]!.option_id);
        const nextRound = allAnswered && !agreed && decision.review_round < 3;
        const [updated] = await db.update(t.decisions).set({
          version: decision.version + 1,
          ...(agreed
            ? { status: 'agent_resolved', option_id: all[0]!.option_id, resolution: 'All affected changes accepted the same option with evidence', resolved_by: 'agent_consensus', resolved_at: now(), round_deadline_at: null, deferred_reason: null }
            : nextRound
              ? { review_round: decision.review_round + 1, round_deadline_at: new Date(this.clock().getTime() + 600000).toISOString() }
              : allAnswered ? { status: 'deferred', deferred_reason: 'disagreement_limit', round_deadline_at: null } : {}),
        }).where(eq(t.decisions.id, decision.id)).returning();
        if (!updated) throw new Error('Missing updated decision');
        await this.record(db, actor, 'decision.reviewed', decision.id, {
          change_id: data.change_id,
          session_id: data.session_id,
          review_epoch: decision.review_epoch,
          review_round: decision.review_round,
          stance: data.stance,
          option_id: data.option_id,
          rationale: data.rationale,
          evidence: data.evidence,
        });
        if (allAnswered) {
          await this.record(db, actor, agreed ? 'decision.agent_resolved' : nextRound ? 'decision.round_advanced' : 'decision.deferred', decision.id, {
            review_epoch: updated.review_epoch,
            review_round: updated.review_round,
            option_id: updated.option_id,
            review_ids: all.map(r => r.id),
            session_id: data.session_id,
          });
        }
        return { decision: (await this.decisionViews(db, actor, [updated]))[0], review };
      }
      case 'resolve_decision': {
        if (actor.role !== 'human') throw new DomainError('FORBIDDEN', 'Only a human credential may resolve decisions', 403);
        if (actor.account && actor.account.project_role !== 'owner') {
          throw new DomainError('FORBIDDEN', 'Only the project owner may resolve exception decisions', 403);
        }
        const data = schemas.resolve_decision.parse(input);
        const [decision] = await db.select().from(t.decisions).where(
          actor.account
            ? and(eq(t.decisions.id, data.decision_id), eq(t.decisions.project_id, actor.account.project_id))
            : and(eq(t.decisions.id, data.decision_id), eq(t.decisions.repo, actor.repo)),
        );
        if (!decision) throw new DomainError('DECISION_NOT_FOUND', 'Decision was not found', 404);
        if (decision.status === 'human_resolved') {
          if (decision.option_id === data.option_id) return { decision: (await this.decisionViews(db, actor, [decision]))[0], already_resolved: true };
          throw new DomainError('DECISION_ALREADY_RESOLVED', 'Another choice already resolved this decision', 409);
        }
        if (decision.status !== 'needs_input') throw new DomainError('HUMAN_RESOLUTION_NOT_ALLOWED', 'Human input is limited to goal boundaries or missing information', 409);
        if (decision.version !== data.expected_version) throw new DomainError('STALE_VERSION', 'Decision changed; refresh before resolving', 409);
        if (!decision.options.some(o => o.id === data.option_id)) throw new DomainError('VALIDATION_ERROR', 'Option does not belong to this decision');
        const [resolved] = await db.update(t.decisions).set({
          status: 'human_resolved',
          option_id: data.option_id,
          resolution: data.resolution,
          resolved_by: actor.member,
          resolved_by_user_id: actor.account?.user_id ?? null,
          resolved_at: now(),
          version: decision.version + 1,
        }).where(eq(t.decisions.id, decision.id)).returning();
        await this.record(db, actor, 'decision.resolved', decision.id, { option_id: data.option_id, resolution: data.resolution });
        if (!resolved) throw new Error('Missing resolved decision');
        return { decision: (await this.decisionViews(db, actor, [resolved]))[0] };
      }
      case 'switchboard_report_run': {
        return new OrchestrationDomain(db, actor, this.clock).reportRun(schemas.switchboard_report_run.parse(input));
      }
      default: throw new DomainError('VALIDATION_ERROR', 'Unsupported mutation');
    }
  }

  async maintain() {
    await this.db.execute(sql`update admin_commands set status='expired', answer=null
      where status in ('pending','dispatching') and expires_at<=now()`);
    const activeProjects = await this.db.select({ id: t.projects.id, repo: t.projects.repo }).from(t.projects).where(eq(t.projects.state, 'active'));
    for (const p of activeProjects) {
      await this.db.transaction(async db => {
        await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`project:${p.id}`}, 0))`);
        await new Reliability(db, { repo: p.repo, member: 'switchboard-worker', role: 'agent' }, this.clock).maintain(p.id);
      });
    }
    // Mark expired pending project invitations as expired (safe in both modes; empty table in local mode).
    const nowIso = this.clock().toISOString();
    await this.db.update(t.projectInvitations)
      .set({ status: 'expired', responded_at: nowIso })
      .where(and(eq(t.projectInvitations.status, 'pending'), sql`${t.projectInvitations.expires_at} <= ${nowIso}::timestamptz`));
  }

  async context(actor: Actor, changeId: string, sessionId: string) {
    return this.db.transaction(async db => {
      const change = await this.participant(db, actor, changeId, sessionId, true);
      const management = new Management(db, actor, this.clock);
      const goal = await management.goal(change.goal_id);
      const candidates = await this.projectChanges(db, actor, change.project_id);
      const { ctx, evaluatedRelations } = await this.buildRelatedContext(db, actor, change, candidates);
      const feedback = await db.select().from(t.feedback)
        .where(and(eq(t.feedback.project_id, change.project_id), eq(t.feedback.from_change_id, change.id)))
        .orderBy(desc(t.feedback.created_at));
      const latestFeedback = new Map<string, string>();
      for (const f of feedback) if (!latestFeedback.has(f.to_change_id)) latestFeedback.set(f.to_change_id, f.relation);
      const explicitPeerRelations = new Map<string, ReturnType<typeof evaluateRelations>[number]>();
      for (const r of evaluatedRelations) {
        const isMine = actor.account ? r.user_id === actor.account.user_id : r.member === actor.member;
        if (r.from_change_id !== change.id || !isMine) continue;
        const existing = explicitPeerRelations.get(r.to_change_id);
        if (!existing || (existing.stale && !r.stale)) explicitPeerRelations.set(r.to_change_id, r);
      }
      const isSuppressedNotRelated = (peerId: string): boolean => {
        const explicit = explicitPeerRelations.get(peerId);
        if (explicit) return !explicit.stale && explicit.relation === 'not_related';
        return latestFeedback.get(peerId) === 'not_related';
      };
      const related = projectRelatedWork(change, candidates.filter(c => !isSuppressedNotRelated(c.id)), ctx)
        .map(r => {
          const explicit = explicitPeerRelations.get(r.change_id);
          const fb = explicit ? (explicit.stale ? null : explicit.relation) : (latestFeedback.get(r.change_id) ?? null);
          return { ...r, feedback: fb };
        });
      const relevantIds = [change.id, ...related.map(r => r.change_id)];
      const findings = await db.select().from(t.findings)
        .where(and(eq(t.findings.project_id, change.project_id), inArray(t.findings.change_id, relevantIds)))
        .orderBy(desc(t.findings.created_at))
        .limit(30);
      const impacted = await db.select({ decision: t.decisions }).from(t.decisionImpacts)
        .innerJoin(t.decisions, eq(t.decisionImpacts.decision_id, t.decisions.id))
        .where(and(eq(t.decisionImpacts.project_id, change.project_id), eq(t.decisionImpacts.change_id, change.id)))
        .orderBy(desc(t.decisions.created_at));
      const views = await this.decisionViews(db, actor, impacted.map(r => r.decision));
      const pending = views.filter(d => openDecisionStatuses.includes(d.status));
      const blocking = pending.filter(d => d.urgency === 'blocking');
      const terminal = ['completed', 'abandoned'].includes(change.status);
      const [work] = await management.workViews([change]);
      const feedbackUses = await db.select().from(t.findingFeedbackUses)
        .where(and(eq(t.findingFeedbackUses.project_id, change.project_id), eq(t.findingFeedbackUses.change_id, change.id)))
        .orderBy(desc(t.findingFeedbackUses.created_at))
        .limit(50);
      const relations = evaluatedRelations.slice(0, 50);
      const knowledge = await queryRankedProjectKnowledge(db, actor, { change, goal, now: this.clock() }, 20);
      return {
        task: work,
        knowledge,
        relations,
        feedback_uses: feedbackUses,
        version: '1',
        generated_at: now(),
        repo: actor.repo,
        goal,
        current_change: change,
        related_work: related,
        findings,
        pending_decisions: pending,
        resolved_decisions: views.filter(d => ['agent_resolved', 'human_resolved'].includes(d.status)).slice(0, 20),
        blocking: !terminal && blocking.length > 0,
        recommended_action: terminal ? 'continue' : pending.some(d => d.status === 'needs_input') ? 'clarify_goal'
          : pending.some(d => d.status === 'deferred') ? 'isolate_disputed_scope' : pending.some(d => d.status === 'negotiating') ? 'coordinate' : 'continue',
        policies: [],
        capabilities: { git_observer: false, semantic_matching: false, policy_reuse: false },
        warnings: ['Scope, progress and verification are agent reports; no Git facts have been verified.'],
      };
    }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
  }

  private projectEventScope(db: QueryDatabase, projectId: string) {
    const projectGoals = db.select({ id: t.goals.id }).from(t.goals).where(eq(t.goals.project_id, projectId));
    const projectWork = db.select({ id: t.changes.id }).from(t.changes).where(eq(t.changes.project_id, projectId));
    return or(
      eq(t.events.project_id, projectId),
      eq(t.events.aggregate_id, projectId),
      inArray(t.events.aggregate_id, projectGoals),
      inArray(t.events.aggregate_id, projectWork),
      inArray(t.events.aggregate_id, db.select({ id: t.milestones.id }).from(t.milestones).where(eq(t.milestones.project_id, projectId))),
      inArray(t.events.aggregate_id, db.select({ id: t.runtimes.session_id }).from(t.runtimes).where(eq(t.runtimes.project_id, projectId))),
      inArray(t.events.aggregate_id, db.select({ id: t.decisionImpacts.decision_id }).from(t.decisionImpacts).where(eq(t.decisionImpacts.project_id, projectId))),
    );
  }

  async project(actor: Actor, projectId?: string) {
    return this.db.transaction(async db => {
      const management = new Management(db, actor, this.clock);
      const effectiveProjectId = actor.account ? actor.account.project_id : projectId;
      if (effectiveProjectId) await management.project(effectiveProjectId);
      const pid = effectiveProjectId;

      const projectSessionScope = pid
        ? or(
          eq(t.sessions.project_id, pid),
          inArray(t.sessions.id, db.select({ id: t.changeSessions.session_id }).from(t.changeSessions).where(eq(t.changeSessions.project_id, pid))),
          inArray(t.sessions.id, db.select({ id: t.runtimes.session_id }).from(t.runtimes).where(eq(t.runtimes.project_id, pid))),
        )
        : undefined;

      const [rawGoals, rawChanges, rawSessions, rawDecisions, rawEvents, projects, milestones] = await Promise.all([
        db.select().from(t.goals).where(
          pid ? eq(t.goals.project_id, pid) : eq(t.goals.repo, actor.repo),
        ).orderBy(t.goals.priority, t.goals.rank, t.goals.created_at, t.goals.id).limit(201),
        db.select().from(t.changes).where(
          pid ? eq(t.changes.project_id, pid) : eq(t.changes.repo, actor.repo),
        ).orderBy(desc(t.changes.updated_at), desc(t.changes.id)).limit(501),
        db.select().from(t.sessions).where(
          pid ? projectSessionScope : eq(t.sessions.repo, actor.repo),
        ).limit(501),
        db.select().from(t.decisions).where(
          pid ? eq(t.decisions.project_id, pid) : eq(t.decisions.repo, actor.repo),
        ).orderBy(desc(t.decisions.created_at), desc(t.decisions.id)).limit(201),
        db.select().from(t.events).where(
          actor.account && pid
            ? eq(t.events.project_id, pid)
            : and(eq(t.events.repo, actor.repo), pid ? this.projectEventScope(db, pid) : undefined),
        ).orderBy(desc(t.events.created_at), desc(t.events.id)).limit(31),
        db.select().from(t.projects).where(
          actor.account ? eq(t.projects.id, actor.account.project_id) : eq(t.projects.repo, actor.repo),
        ).orderBy(t.projects.created_at),
        db.select().from(t.milestones).where(
          actor.account ? eq(t.milestones.project_id, actor.account.project_id) : eq(t.milestones.repo, actor.repo),
        ).orderBy(t.milestones.created_at),
      ]);

      const goalsTruncated = rawGoals.length > 200;
      const changesTruncated = rawChanges.length > 500;
      const sessionsTruncated = rawSessions.length > 500;
      const decisionsTruncated = rawDecisions.length > 200;
      const eventsTruncated = rawEvents.length > 30;
      const truncated = {
        goals: goalsTruncated,
        changes: changesTruncated,
        sessions: sessionsTruncated,
        decisions: decisionsTruncated,
        events: eventsTruncated,
        any: goalsTruncated || changesTruncated || sessionsTruncated || decisionsTruncated || eventsTruncated,
      };

      const goals = rawGoals.slice(0, 200).sort((a, b) => a.priority - b.priority || a.rank - b.rank || a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
      const changes = rawChanges.slice(0, 500);
      const sessions = rawSessions.slice(0, 500);
      const decisions = rawDecisions.slice(0, 200);
      const events = rawEvents.slice(0, 30);

      const changeIdList = changes.map(c => c.id);
      const visibleGoalIds = new Set(goals.map(g => g.id));
      const [views, milestoneGoals, decisionFacts] = await Promise.all([
        this.decisionViews(db, actor, decisions),
        goalsTruncated && milestones.length ? db.select().from(t.goals).where(and(
          pid ? eq(t.goals.project_id, pid) : eq(t.goals.repo, actor.repo),
          isNotNull(t.goals.milestone_id),
        )) : [],
        db.select({ change_id: t.decisionImpacts.change_id, status: t.decisions.status, urgency: t.decisions.urgency })
          .from(t.decisionImpacts)
          .innerJoin(t.decisions, eq(t.decisions.id, t.decisionImpacts.decision_id))
          .where(and(
            pid ? eq(t.decisionImpacts.project_id, pid) : eq(t.decisions.repo, actor.repo),
            inArray(t.decisions.status, openDecisionStatuses),
          )),
      ]);
      const rollupGoals = [...goals, ...milestoneGoals.filter(g => !visibleGoalIds.has(g.id))];
      const blockers = new Set(decisionFacts.filter(d => d.urgency === 'blocking').map(d => d.change_id));
      const pendingDecisionChanges = new Set(decisionFacts.filter(d => ['deferred', 'needs_input'].includes(d.status)).map(d => d.change_id));
      const projectWork = async (rows: t.Change[]) => (await management.workViews(rows)).map(c => {
        const waiting = !['completed', 'abandoned'].includes(c.status) && blockers.has(c.id);
        return { ...c, waiting_for_coordination: waiting, waiting_for_decision: waiting, status_source: 'agent_report' };
      });
      const work = await projectWork(changes);
      const rollupWork = [...work];
      if (changesTruncated) {
        for (let offset = changes.length; ; offset += 500) {
          const page = await db.select().from(t.changes).where(
            pid ? eq(t.changes.project_id, pid) : eq(t.changes.repo, actor.repo),
          ).orderBy(desc(t.changes.updated_at), desc(t.changes.id)).offset(offset).limit(500);
          rollupWork.push(...await projectWork(page));
          if (page.length < 500) break;
        }
      }
      const goalWorkByGoal = new Map<string, typeof work>();
      for (const c of rollupWork) {
        const list = goalWorkByGoal.get(c.goal_id) ?? [];
        list.push(c);
        goalWorkByGoal.set(c.goal_id, list);
      }
      const goalViews = rollupGoals.map(g => {
        const children = goalWorkByGoal.get(g.id) ?? [];
        const covered = new Set(children.filter(c => c.status !== 'abandoned' && c.goal_definition_version === g.definition_version).flatMap(c => c.lifecycle === 'managed' ? c.goal_criteria_indices : g.acceptance.map((_, i) => i)));
        return {
          ...g,
          uncovered_criteria: g.acceptance.map((_, i) => i).filter(i => !covered.has(i)),
          completed_tasks: children.filter(c => c.status === 'completed').length,
          task_count: children.length,
          progress: g.plan_state !== 'ready' ? g.plan_state : !children.length ? 'planned' : children.every(c => c.status === 'completed' && !c.blocked_reasons.length) && covered.size === g.acceptance.length ? 'reported_completed' : children.some(c => c.waiting_for_coordination) ? 'coordinating' : 'active',
        };
      });

      const [runtimeRows, pendingStats, controls, exactSummary] = await Promise.all([
        db.select().from(t.runtimes).where(pid ? eq(t.runtimes.project_id, pid) : eq(t.runtimes.repo, actor.repo)),
        db.select({ session_id: t.deliveries.session_id, count: sql<number>`count(*)::int`, oldest: sql<string | null>`min(${t.deliveries.created_at})::text` })
          .from(t.deliveries)
          .where(and(pid ? eq(t.deliveries.project_id, pid) : eq(t.deliveries.repo, actor.repo), isNull(t.deliveries.acked_at)))
          .groupBy(t.deliveries.session_id),
        db.select({ delivery: t.deliveries, event: t.coordinationEvents })
          .from(t.deliveries)
          .innerJoin(t.coordinationEvents, eq(t.coordinationEvents.id, t.deliveries.event_id))
          .leftJoin(t.goals, eq(t.goals.id, t.coordinationEvents.aggregate_id))
          .leftJoin(t.projects, eq(t.projects.id, t.coordinationEvents.aggregate_id))
          .where(and(
            pid ? eq(t.deliveries.project_id, pid) : eq(t.deliveries.repo, actor.repo),
            sql`((${t.coordinationEvents.action}='goal.updated' AND ${t.coordinationEvents.entity_version}=${t.goals.version} AND ${t.goals.plan_state} IN ('paused','cancelled','archived')) OR (${t.coordinationEvents.action}='project.updated' AND ${t.coordinationEvents.entity_version}=${t.projects.version} AND ${t.projects.state}='archived'))`,
          ))
          .orderBy(desc(t.deliveries.created_at), t.deliveries.id)
          .limit(201),
        truncated.any
          ? Promise.all([
            db.select({ count: sql<number>`count(*)::int` }).from(t.goals).where(pid ? eq(t.goals.project_id, pid) : eq(t.goals.repo, actor.repo)),
            db.select({
              active: sql<number>`count(*) filter (where ${t.changes.status} not in ('completed', 'abandoned'))::int`,
              completed: sql<number>`count(*) filter (where ${t.changes.status} = 'completed')::int`,
            }).from(t.changes).where(pid ? eq(t.changes.project_id, pid) : eq(t.changes.repo, actor.repo)),
            db.select({
              pending: sql<number>`count(*) filter (where ${t.decisions.status} in ('negotiating', 'deferred', 'needs_input'))::int`,
              negotiating: sql<number>`count(*) filter (where ${t.decisions.status} = 'negotiating')::int`,
              deferred: sql<number>`count(*) filter (where ${t.decisions.status} = 'deferred')::int`,
              needs_input: sql<number>`count(*) filter (where ${t.decisions.status} = 'needs_input')::int`,
              resolved: sql<number>`count(*) filter (where ${t.decisions.status} in ('agent_resolved', 'human_resolved'))::int`,
            }).from(t.decisions).where(pid ? eq(t.decisions.project_id, pid) : eq(t.decisions.repo, actor.repo)),
          ])
          : Promise.resolve(null),
      ]);

      const pendingBySession = new Map(pendingStats.map(u => [u.session_id, u.count]));
      const nowMs = this.clock().getTime();
      const runtimeViews = runtimeRows.map(r => ({ ...r, unresponsive: ['waiting', 'running'].includes(r.state) && Date.parse(r.expires_at) <= nowMs, source: 'adapter_report', pending_updates: pendingBySession.get(r.session_id) ?? 0 }));
      const runtimeBySession = new Map(runtimeViews.map(r => [r.session_id, r]));
      const stopControls = controls.slice(0, 200).map(r => ({ session_id: r.delivery.session_id, aggregate_id: r.event.aggregate_id, version: r.event.entity_version, requested_at: r.event.created_at, observed_at: r.delivery.acked_at, outcome: r.delivery.outcome, source: 'adapter_report' }));
      const risks = rollupWork.flatMap(c => {
        const rt = c.claim?.session_id ? runtimeBySession.get(c.claim.session_id) : undefined;
        return [
          ...c.blocked_reasons.map(code => ({ code, goal_id: c.goal_id, change_id: c.id, observed_at: c.updated_at, source: 'project_state' })),
          ...(c.claim_state === 'expired' ? [{ code: 'responsibility_expired', goal_id: c.goal_id, change_id: c.id, observed_at: c.updated_at, source: 'lease_record' }] : []),
          ...(rt?.unresponsive ? [{ code: 'executor_unresponsive', goal_id: c.goal_id, change_id: c.id, observed_at: rt.heartbeat_at, source: 'runtime_heartbeat' }] : []),
          ...(pendingDecisionChanges.has(c.id) ? [{ code: 'coordination_pending', goal_id: c.goal_id, change_id: c.id, observed_at: c.updated_at, source: 'decision_record' }] : []),
        ];
      });
      const risksByGoal = new Map<string, typeof risks>();
      for (const r of risks) {
        const list = risksByGoal.get(r.goal_id) ?? [];
        list.push(r);
        risksByGoal.set(r.goal_id, list);
      }
      const stopByAggregate = new Map<string, typeof stopControls>();
      for (const s of stopControls) {
        const list = stopByAggregate.get(s.aggregate_id) ?? [];
        list.push(s);
        stopByAggregate.set(s.aggregate_id, list);
      }
      const riskGoals = goalViews.map(g => ({
        ...g,
        risks: [
          ...(risksByGoal.get(g.id) ?? []),
          ...(stopByAggregate.get(g.id) ?? [])
            .filter(s => s.version === g.version && s.outcome !== 'stopped' && s.outcome !== 'superseded')
            .map(s => ({ code: 'execution_stop_unknown', goal_id: g.id, change_id: null, observed_at: s.requested_at, source: 'unacked_plan_control' })),
        ],
      }));
      const reliability = {
        risks,
        runtimes: runtimeViews,
        pending_updates: pendingStats.reduce((count, s) => count + s.count, 0),
        oldest_unacked_at: pendingStats.flatMap(s => s.oldest ? [s.oldest] : []).sort()[0] ?? null,
        stop_controls: stopControls,
        stop_controls_truncated: controls.length > 200,
      };
      const [rawRelations, feedbackUses] = changeIdList.length
        ? await Promise.all([
          db.select().from(t.workRelations).where(and(
            pid ? eq(t.workRelations.project_id, pid) : eq(t.workRelations.repo, actor.repo),
            or(inArray(t.workRelations.from_change_id, changeIdList), inArray(t.workRelations.to_change_id, changeIdList)),
          )).orderBy(desc(t.workRelations.created_at)).limit(200),
          db.select().from(t.findingFeedbackUses).where(and(
            pid ? eq(t.findingFeedbackUses.project_id, pid) : eq(t.findingFeedbackUses.repo, actor.repo),
            inArray(t.findingFeedbackUses.change_id, changeIdList),
          )).orderBy(desc(t.findingFeedbackUses.created_at)).limit(200),
        ])
        : [[], []];
      const relations = evaluateRelations(
        rawRelations,
        new Map(rollupWork.map(c => [c.id, c])),
        new Map<string, GoalSummary>(rollupGoals.map(g => [g.id, g])),
      );
      const goalOrder = new Map(goals.map((g, idx) => [g.id, idx]));
      const summary = exactSummary
        ? {
          goals: exactSummary[0][0]?.count ?? goals.length,
          active_changes: exactSummary[1][0]?.active ?? 0,
          pending_decisions: exactSummary[2][0]?.pending ?? 0,
          negotiating_decisions: exactSummary[2][0]?.negotiating ?? 0,
          deferred_decisions: exactSummary[2][0]?.deferred ?? 0,
          needs_input_decisions: exactSummary[2][0]?.needs_input ?? 0,
          resolved_decisions: exactSummary[2][0]?.resolved ?? 0,
          completed_changes: exactSummary[1][0]?.completed ?? 0,
        }
        : {
          goals: goals.length,
          active_changes: changes.filter(c => !['completed', 'abandoned'].includes(c.status)).length,
          pending_decisions: views.filter(d => openDecisionStatuses.includes(d.status)).length,
          negotiating_decisions: views.filter(d => d.status === 'negotiating').length,
          deferred_decisions: views.filter(d => d.status === 'deferred').length,
          needs_input_decisions: views.filter(d => d.status === 'needs_input').length,
          resolved_decisions: views.filter(d => ['agent_resolved', 'human_resolved'].includes(d.status)).length,
          completed_changes: changes.filter(c => c.status === 'completed').length,
        };
      return {
        reliability,
        collaboration: { relations, feedback_uses: feedbackUses },
        projects,
        selected_project_id: pid ?? null,
        milestones: milestones.filter(m => !pid || m.project_id === pid).map(m => {
          const items = riskGoals.filter(g => g.milestone_id === m.id);
          return { ...m, risks: items.flatMap(g => g.risks), goal_count: items.length, reported_completed_goals: items.filter(g => g.progress === 'reported_completed').length, delivery_state: 'not_independently_verified' };
        }),
        repo: actor.repo,
        actor: actor.account
          ? {
            member: actor.member,
            role: actor.role,
            user_id: actor.account.user_id,
            username: actor.account.username,
            display_name: actor.account.display_name,
            project_id: actor.account.project_id,
            membership_id: actor.account.membership_id,
            project_role: actor.account.project_role,
            credential_id: actor.account.credential_id ?? null,
            can_plan: actor.account.can_plan,
            repo_binding_version: actor.account.repo_binding_version,
            instance_id: actor.account.instance_id,
          }
          : { member: actor.member, role: actor.role },
        goals: riskGoals.slice(0, goals.length),
        changes: work,
        sessions,
        decisions: views,
        events,
        available_work: work.filter(c => c.available_to_claim).sort((a, b) => (goalOrder.get(a.goal_id) ?? 999999) - (goalOrder.get(b.goal_id) ?? 999999)),
        summary,
        limits: { goals: 200, changes: 500, sessions: 500, decisions: 200, events: 30 },
        truncated,
        continuation: {
          goals_hint: goalsTruncated ? 'Snapshot truncated at 200 goals; call switchboard_get_context(goal_id) for specific goals.' : null,
          changes_hint: changesTruncated ? 'Snapshot truncated at 500 changes; call switchboard_get_context(change_id, session_id) for specific tasks.' : null,
          decisions_hint: decisionsTruncated ? 'Snapshot truncated at 200 decisions; call switchboard_get_context(change_id, session_id) for task-specific blockers.' : null,
        },
      };
    }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
  }

  async atlasFingerprint(actor: Actor, projectId?: string): Promise<string> {
    const nowIso = this.clock().toISOString();
    return this.db.transaction(async db => {
      const effectiveProjectId = actor.account ? actor.account.project_id : projectId;
      if (actor.account && projectId && projectId !== actor.account.project_id) {
        throw new DomainError('PROJECT_NOT_FOUND', 'Project not found', 404);
      }
      if (effectiveProjectId) await new Management(db, actor, this.clock).project(effectiveProjectId);
      const [workflow]=await db.select({revision:sql<string>`coalesce(sum(xmin::text::bigint),0)::text`})
        .from(t.workflowRuns).where(actor.account && effectiveProjectId ? eq(t.workflowRuns.project_id,effectiveProjectId) : eq(t.workflowRuns.repo,actor.repo));
      if (actor.account && effectiveProjectId) {
        const [ev, proj, del, cl, rt] = await Promise.all([
          db.select({
            count: sql<number>`count(*)::int`,
            last: sql<string | null>`max(${t.events.created_at})::text`,
          }).from(t.events).where(eq(t.events.project_id, effectiveProjectId)),
          db.select({
            version: t.projects.version,
            authz: t.projects.authz_version,
            state: t.projects.state,
          }).from(t.projects).where(eq(t.projects.id, effectiveProjectId)),
          db.select({
            unacked: sql<number>`count(*) filter (where ${t.deliveries.acked_at} is null)::int`,
            lastAck: sql<string | null>`max(${t.deliveries.acked_at})::text`,
          }).from(t.deliveries).where(eq(t.deliveries.project_id, effectiveProjectId)),
          db.select({
            active: sql<number>`count(*) filter (where ${t.claims.released_at} is null and ${t.claims.expires_at} > ${nowIso}::timestamptz)::int`,
            expired: sql<number>`count(*) filter (where ${t.claims.released_at} is null and ${t.claims.expires_at} <= ${nowIso}::timestamptz)::int`,
          }).from(t.claims).where(eq(t.claims.project_id, effectiveProjectId)),
          db.select({
            unresponsive: sql<number>`count(*) filter (where ${t.runtimes.state} in ('waiting', 'running') and ${t.runtimes.expires_at} <= ${nowIso}::timestamptz)::int`,
            sumVer: sql<number>`coalesce(sum(${t.runtimes.version}), 0)::int`,
          }).from(t.runtimes).where(eq(t.runtimes.project_id, effectiveProjectId)),
        ]);
        const raw = JSON.stringify({
          p: effectiveProjectId,
          workflow,
          u: actor.account.user_id,
          m: actor.account.membership_id,
          r: actor.account.project_role,
          av: proj[0]?.authz ?? actor.account.authz_version,
          ev: ev[0],
          proj: proj[0],
          del: del[0],
          cl: cl[0],
          rt: rt[0],
        });
        return `W/"${createHash('sha256').update(raw).digest('hex').slice(0, 20)}"`;
      }
      const [ev, proj, del, cl, rt] = await Promise.all([
        db.select({
          count: sql<number>`count(*)::int`,
          last: sql<string | null>`max(${t.events.created_at})::text`,
        }).from(t.events).where(eq(t.events.repo, actor.repo)),
        db.select({
          count: sql<number>`count(*)::int`,
          sumVer: sql<number>`coalesce(sum(${t.projects.version}), 0)::int`,
        }).from(t.projects).where(eq(t.projects.repo, actor.repo)),
        db.select({
          unacked: sql<number>`count(*) filter (where ${t.deliveries.acked_at} is null)::int`,
          lastAck: sql<string | null>`max(${t.deliveries.acked_at})::text`,
        }).from(t.deliveries).where(eq(t.deliveries.repo, actor.repo)),
        db.select({
          active: sql<number>`count(*) filter (where ${t.claims.released_at} is null and ${t.claims.expires_at} > ${nowIso}::timestamptz)::int`,
          expired: sql<number>`count(*) filter (where ${t.claims.released_at} is null and ${t.claims.expires_at} <= ${nowIso}::timestamptz)::int`,
        }).from(t.claims).where(eq(t.claims.repo, actor.repo)),
        db.select({
          unresponsive: sql<number>`count(*) filter (where ${t.runtimes.state} in ('waiting', 'running') and ${t.runtimes.expires_at} <= ${nowIso}::timestamptz)::int`,
          sumVer: sql<number>`coalesce(sum(${t.runtimes.version}), 0)::int`,
        }).from(t.runtimes).where(eq(t.runtimes.repo, actor.repo)),
      ]);
      const raw = JSON.stringify({
        p: projectId ?? null,
        workflow,
        r: actor.member,
        ev: ev[0],
        proj: proj[0],
        del: del[0],
        cl: cl[0],
        rt: rt[0],
      });
      return `W/"${createHash('sha256').update(raw).digest('hex').slice(0, 20)}"`;
    }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
  }

  async readFindings(actor: Actor, raw: unknown) {
    const query = z.discriminatedUnion('scope', [
      z.object({ scope: z.literal('repo') }).strict(),
      z.object({ scope: z.literal('project'), project_id: z.uuid() }).strict(),
      z.object({ scope: z.literal('change'), change_id: z.uuid() }).strict(),
    ]).parse(raw);
    if (actor.account && query.scope === 'repo') {
      throw new DomainError('VALIDATION_ERROR', 'scope=repo is not allowed in accounts mode', 400);
    }
    return this.db.transaction(async db => {
      const management = new Management(db, actor, this.clock);
      if (query.scope === 'change') await this.change(db, actor, query.change_id);
      if (query.scope === 'project') await management.project(query.project_id);
      const pid = actor.account?.project_id ?? (query.scope === 'project' ? query.project_id : undefined);
      const rows = await db.select({
        finding: t.findings,
        change_title: t.changes.title,
        member: t.sessions.member,
        agent_type: t.sessions.agent_type,
        project_id: t.findings.project_id,
      }).from(t.findings)
        .innerJoin(t.changes, eq(t.findings.change_id, t.changes.id))
        .innerJoin(t.sessions, eq(t.findings.session_id, t.sessions.id))
        .where(and(
          pid ? eq(t.findings.project_id, pid) : eq(t.findings.repo, actor.repo),
          query.scope === 'change' ? eq(t.findings.change_id, query.change_id) : undefined,
        ))
        .orderBy(desc(t.findings.created_at), desc(t.findings.id))
        .limit(101);
      const page = rows.slice(0, 100);
      const ids = page.map(r => r.finding.id);
      const [amendments, uses] = ids.length
        ? await Promise.all([
          db.select({ id: t.findings.id, refutes_id: t.findings.refutes_id, supersedes_id: t.findings.supersedes_id }).from(t.findings)
            .where(and(
              pid ? eq(t.findings.project_id, pid) : eq(t.findings.repo, actor.repo),
              or(inArray(t.findings.refutes_id, ids), inArray(t.findings.supersedes_id, ids)),
            )),
          db.select().from(t.findingFeedbackUses)
            .where(and(
              pid ? eq(t.findingFeedbackUses.project_id, pid) : eq(t.findingFeedbackUses.repo, actor.repo),
              inArray(t.findingFeedbackUses.finding_id, ids),
            )),
        ])
        : [[], []];
      return {
        findings: page.map(({ finding, ...source }) => ({
          ...finding,
          ...source,
          amended_by: amendments.filter(a => a.refutes_id === finding.id || a.supersedes_id === finding.id),
          uses: uses.filter(u => u.finding_id === finding.id),
        })),
        scope: query.scope,
        change_id: query.scope === 'change' ? query.change_id : null,
        ...(query.scope === 'project' ? { project_id: query.project_id } : {}),
        limit: 100,
        truncated: rows.length > 100,
      };
    }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
  }
}
