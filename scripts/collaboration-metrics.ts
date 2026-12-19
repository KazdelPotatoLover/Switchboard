import { and, eq, inArray } from 'drizzle-orm';
import { connectDatabase } from '../src/db/client.js';
import * as t from '../src/db/schema.js';
import { redact } from '../src/domain/contracts.js';

/**
 * Read-only collaboration effectiveness report grouped by independent requirement (goal).
 * Counts only persisted evidence (confirmed relations, reuse records, feedback uses, escalations);
 * never counts raw candidate hits as savings.
 */
const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL is required');
const repoFilter = process.argv[2];
const projectFilter = process.argv[3];

const conn = connectDatabase(url);
try {
  const goalRows = await conn.db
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
    ? await conn.db.select().from(t.changes).where(inArray(t.changes.goal_id, goalIds))
    : [];
  const changeIds = changeRows.map(c => c.id);
  const [relations, feedbackUses, impacts] = changeIds.length
    ? await Promise.all([
      conn.db.select().from(t.workRelations).where(inArray(t.workRelations.from_change_id, changeIds)),
      conn.db.select().from(t.findingFeedbackUses).where(inArray(t.findingFeedbackUses.change_id, changeIds)),
      conn.db
        .select({ change_id: t.decisionImpacts.change_id, status: t.decisions.status })
        .from(t.decisionImpacts)
        .innerJoin(t.decisions, eq(t.decisions.id, t.decisionImpacts.decision_id))
        .where(inArray(t.decisionImpacts.change_id, changeIds)),
    ])
    : [[], [], []];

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
      feedback_uses: {
        adopted: gUses.filter(u => u.outcome === 'adopted').length,
        retest: gUses.filter(u => u.outcome === 'retest').length,
        refuted: gUses.filter(u => u.outcome === 'refuted').length,
        not_applicable: gUses.filter(u => u.outcome === 'not_applicable').length,
        not_applicable_reasons: gUses.filter(u => u.outcome === 'not_applicable').map(u => u.rationale),
      },
    };
  });

  const report = redact({
    generated_at: new Date().toISOString(),
    scope: { repo: repoFilter ?? 'all', project_id: projectFilter ?? 'all' },
    note: 'Counts persisted coordination/reuse/feedback records only; candidate matches are not counted as savings.',
    totals: {
      requirements: perRequirement.length,
      changes: changeRows.length,
      confirmed_same_work: perRequirement.reduce((s, r) => s + r.confirmed_same_work, 0),
      recorded_reuses: perRequirement.reduce((s, r) => s + r.recorded_reuses, 0),
      feedback_adopted: perRequirement.reduce((s, r) => s + r.feedback_uses.adopted, 0),
      feedback_not_applicable: perRequirement.reduce((s, r) => s + r.feedback_uses.not_applicable, 0),
    },
    requirements: perRequirement,
  });
  console.log(JSON.stringify(report, null, 2));
} finally {
  await conn.client.end();
}
