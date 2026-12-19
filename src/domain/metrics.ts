import { and, eq, inArray, sql } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import * as t from '../db/schema.js';
import { collaborationEffectSchema, redact } from './contracts.js';

/**
 * Read-only collaboration effectiveness report grouped by independent requirement (goal).
 * Counts only persisted evidence (confirmed relations, reuse records, feedback uses, escalations);
 * never counts raw candidate hits as savings.
 */
export async function collaborationMetrics(db: Database, repoFilter?: string, projectFilter?: string) {
  const goalRows = await db
    .select()
    .from(t.goals)
    .where(
      and(
        repoFilter ? eq(t.goals.repo, repoFilter) : undefined,
        projectFilter ? eq(t.goals.project_id, projectFilter) : undefined,
      ),
    );
  const goalIds = goalRows.map(g => g.id);
  const changeRows = goalIds.length
    ? await db.select().from(t.changes).where(and(
      inArray(t.changes.goal_id, goalIds),
      projectFilter ? eq(t.changes.project_id, projectFilter) : undefined,
    ))
    : [];
  const changeIds = changeRows.map(c => c.id);
  const [relations, feedbackUses, impacts, events] = changeIds.length
    ? await Promise.all([
      db.select().from(t.workRelations).where(and(
        inArray(t.workRelations.from_change_id, changeIds),
        projectFilter ? eq(t.workRelations.project_id, projectFilter) : undefined,
      )),
      db.select().from(t.findingFeedbackUses).where(and(
        inArray(t.findingFeedbackUses.change_id, changeIds),
        projectFilter ? eq(t.findingFeedbackUses.project_id, projectFilter) : undefined,
      )),
      db
        .select({ change_id: t.decisionImpacts.change_id, status: t.decisions.status })
        .from(t.decisionImpacts)
        .innerJoin(t.decisions, eq(t.decisions.id, t.decisionImpacts.decision_id))
        .where(and(
          inArray(t.decisionImpacts.change_id, changeIds),
          projectFilter ? eq(t.decisionImpacts.project_id, projectFilter) : undefined,
        )),
      db.select().from(t.events).where(and(
        eq(t.events.action, 'change.updated'),
        inArray(t.events.aggregate_id, changeIds),
        projectFilter ? eq(t.events.project_id, projectFilter) : undefined,
        sql`${t.events.data} ? 'collaboration_effect'`,
      )),
    ])
    : [[], [], [], []];

  const changesByGoal = new Map<string, t.Change[]>();
  for (const c of changeRows) {
    const list = changesByGoal.get(c.goal_id) ?? [];
    list.push(c);
    changesByGoal.set(c.goal_id, list);
  }

  const perRequirement = goalRows.map(g => {
    const gChanges = changesByGoal.get(g.id) ?? [];
    const gChangeIds = new Set(gChanges.map(c => c.id));
    const gRels = relations.filter(r => gChangeIds.has(r.from_change_id));
    const gUses = feedbackUses.filter(u => gChangeIds.has(u.change_id));
    const observations = events.filter(e => e.aggregate_id && gChangeIds.has(e.aggregate_id)).map(e => ({
      event_id: e.id, change_id: e.aggregate_id, ...collaborationEffectSchema.parse(e.data.collaboration_effect),
    }));
    const actions = observations.flatMap(o => o.extra_user_actions === undefined ? [] : [o.extra_user_actions]);
    const gNeedsInput = impacts.filter(i => gChangeIds.has(i.change_id) && i.status === 'needs_input').length;

    return {
      goal_id: g.id,
      project_id: g.project_id,
      origin_source: g.origin_source ?? 'legacy',
      change_count: gChanges.length,
      confirmed_same_work: gRels.filter(r => r.relation === 'same_work' && r.status === 'confirmed').length,
      confirmed_collaborations: gRels.filter(r => r.relation === 'collaborates' && r.status === 'confirmed').length,
      recorded_reuses: gRels.filter(r => r.relation === 'reuses').length,
      relation_corrections: gRels.filter(r => Boolean(r.supersedes_id)).length,
      user_clarifications_needed: gNeedsInput,
      reported_extra_user_actions: actions.length ? actions.reduce((a, b) => a + b, 0) : null,
      reported_avoided_work: observations.flatMap(o => (o.avoided_work ?? []).map(step => ({
        ...step, event_id: o.event_id, change_id: o.change_id,
      }))),
      reuse_records: gRels.filter(r => r.relation === 'reuses').map(r => ({
        from_change_id: r.from_change_id, source_change_id: r.to_change_id, rationale: r.rationale, evidence: r.evidence,
      })),
      feedback_uses: {
        adopted: gUses.filter(u => u.outcome === 'adopted').length,
        retest: gUses.filter(u => u.outcome === 'retest').length,
        refuted: gUses.filter(u => u.outcome === 'refuted').length,
        not_applicable: gUses.filter(u => u.outcome === 'not_applicable').length,
        not_applicable_reasons: gUses.filter(u => u.outcome === 'not_applicable').map(u => u.rationale),
      },
    };
  });

  const observed = perRequirement.filter(r => r.reported_extra_user_actions !== null);
  return redact({
    generated_at: new Date().toISOString(),
    scope: { repo: repoFilter ?? 'all', project_id: projectFilter ?? 'all' },
    note: 'Agent reports only. Missing action counts are unknown. Candidate matches and reuse records do not imply savings.',
    totals: {
      requirements: perRequirement.length,
      changes: changeRows.length,
      requirements_with_action_counts: observed.length,
      reported_extra_user_actions: observed.length ? observed.reduce((n, r) => n + (r.reported_extra_user_actions ?? 0), 0) : null,
      reported_avoided_steps: perRequirement.reduce((n, r) => n + r.reported_avoided_work.length, 0),
      confirmed_same_work: perRequirement.reduce((s, r) => s + r.confirmed_same_work, 0),
      recorded_reuses: perRequirement.reduce((s, r) => s + r.recorded_reuses, 0),
      feedback_adopted: perRequirement.reduce((s, r) => s + r.feedback_uses.adopted, 0),
      feedback_not_applicable: perRequirement.reduce((s, r) => s + r.feedback_uses.not_applicable, 0),
    },
    requirements: perRequirement,
  });
}
