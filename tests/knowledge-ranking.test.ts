import { describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { KNOWLEDGE_RANKING_WEIGHTS, rankProjectKnowledge, type CandidateFindingRow } from '../src/domain/knowledge.js';
import type * as t from '../src/db/schema.js';

function makeGoal(overrides: Partial<typeof t.goals.$inferSelect> = {}): typeof t.goals.$inferSelect {
  return {
    acceptance_contract: null,
    id: randomUUID(),
    repo: 'test/repo',
    created_at: '2026-01-01T00:00:00.000Z',
    title: 'Fix login timeout',
    objective: 'Prevent auth connection pool exhaustion on login',
    acceptance: ['Login succeeds within 2s'],
    created_by: 'alice',
    created_by_user_id: null,
    project_id: 'proj-1',
    milestone_id: null,
    plan_state: 'ready',
    priority: 2,
    rank: 0,
    due_date: null,
    owner: null,
    kind: 'requirement',
    version: 1,
    definition_version: 1,
    origin_source: 'agent_report',
    model_name: null,
    origin_member: 'alice',
    origin_user_id: null,
    conversation_key: null,
    intent_key: null,
    ...overrides,
  };
}

function makeChange(goalId: string, overrides: Partial<t.Change> = {}): t.Change {
  return {
    acceptance_contract: null,
    id: randomUUID(),
    repo: 'test/repo',
    project_id: 'proj-1',
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    goal_id: goalId,
    title: 'Fix login timeout',
    status: 'completed',
    created_by: 'alice',
    created_by_user_id: null,
    version: 1,
    likely_scope: ['src/auth/login.ts'],
    error_fingerprints: ['ETIMEDOUT_POOL'],
    branch: null,
    summary: 'Done',
    verification: null,
    pr_url: null,
    lifecycle: 'managed',
    task_acceptance: ['Login succeeds within 2s'],
    goal_criteria_indices: [0],
    definition_version: 1,
    goal_definition_version: 1,
    model_name: null, claim_epoch: 0, parent_run_id: null,
    ...overrides,
  };
}

function makeCandidate(
  findingOverrides: Partial<typeof t.findings.$inferSelect>,
  changeOverrides: Partial<t.Change> = {},
  goalOverrides: Partial<typeof t.goals.$inferSelect> = {},
): CandidateFindingRow {
  const goal = makeGoal(goalOverrides);
  const change = makeChange(goal.id, changeOverrides);
  return {
    goal,
    change,
    member: 'alice',
    agent_type: 'coding-agent',
    finding: {
      id: randomUUID(),
      repo: 'test/repo',
      project_id: 'proj-1',
      created_at: '2026-01-01T00:00:00.000Z',
      change_id: change.id,
      session_id: randomUUID(),
      author_user_id: null,
      kind: 'observation',
      content: 'Unrelated observation',
      confidence: 0.7,
      detail: null,
      conditions: null,
      evidence: [],
      refutes_id: null,
      supersedes_id: null,
      model_name: null, feedback: null,
      ...findingOverrides,
    },
  };
}

describe('B2 relevance-ranked knowledge', () => {
  it('weights sum to 1.0 and missing features score 0 instead of matching', () => {
    const sum = Object.values(KNOWLEDGE_RANKING_WEIGHTS).reduce((a, b) => a + b, 0);
    expect(sum).toBeCloseTo(1.0, 5);

    const targetGoal = makeGoal({ title: 'New task', objective: 'Completely different domain', acceptance: ['Done'] });
    const targetChange = makeChange(targetGoal.id, { title: 'New task', likely_scope: [], error_fingerprints: [], task_acceptance: ['Done'] });
    const cand = makeCandidate(
      { content: 'Auth pool note', created_at: '2026-02-01T00:00:00.000Z' },
      { likely_scope: [], error_fingerprints: [], title: 'Other' },
      { objective: 'Other objective', acceptance: ['Other'] },
    );

    const [ranked] = rankProjectKnowledge({ change: targetChange, goal: targetGoal, now: new Date('2026-02-02T00:00:00.000Z') }, [cand], [], 10);
    expect(ranked?.relevance_reasons.some(r => r.feature === 'scope_module')).toBe(false);
    expect(ranked?.relevance_reasons.some(r => r.feature === 'error_fingerprint')).toBe(false);
    expect(ranked?.relevance_reasons.some(r => r.feature === 'feedback_evidence')).toBe(false);
  });

  it('ranks strongly relevant old feedback and its correction ahead of 30+ unrelated newer findings', () => {
    const targetGoal = makeGoal();
    const targetChange = makeChange(targetGoal.id, { status: 'probable' });

    const oldFeedback = makeCandidate(
      {
        id: 'old-fb',
        kind: 'user_feedback',
        content: 'Do not increase global postgres max_connections for login timeout',
        conditions: 'Applies to production auth pool under burst load',
        created_at: '2026-01-01T00:00:00.000Z',
        feedback: {
          basis: 'user_feedback',
          disposition: 'rejected',
          reason: null,
          conditions: 'Applies to production auth pool under burst load',
          head_sha: 'a'.repeat(40),
          report_source: 'agent_report',
          reported_by: 'alice',
        },
      },
      { status: 'completed', likely_scope: ['src/auth/login.ts'], error_fingerprints: ['ETIMEDOUT_POOL'] },
    );

    const correction = makeCandidate(
      {
        id: 'corr-fb',
        kind: 'user_feedback',
        content: 'Correction: only applies to primary RDS cluster, local dev pool size is fine',
        conditions: 'Production primary RDS only',
        supersedes_id: 'old-fb',
        created_at: '2026-01-02T00:00:00.000Z',
        feedback: {
          basis: 'user_feedback',
          disposition: 'superseded',
          reason: 'Clarified scope with user',
          conditions: 'Production primary RDS only',
          head_sha: null,
          report_source: 'agent_report',
          reported_by: 'alice',
        },
      },
      { title: 'Clarify note', likely_scope: [], error_fingerprints: [] },
      { title: 'Clarify', objective: 'Clarify', acceptance: ['Noted'] },
    );

    const noise: CandidateFindingRow[] = Array.from({ length: 32 }, (_, i) =>
      makeCandidate(
        {
          id: `noise-${i}`,
          content: `CSS spacing tweak number ${i} on footer widget`,
          created_at: new Date(Date.parse('2026-02-01T00:00:00.000Z') + i * 60_000).toISOString(),
        },
        { title: `Footer tweak ${i}`, likely_scope: [`public/footer-${i}.css`], error_fingerprints: [] },
        { title: `Footer ${i}`, objective: `Adjust margins ${i}`, acceptance: [`Visual check ${i}`] },
      ),
    );

    const top5 = rankProjectKnowledge(
      { change: targetChange, goal: targetGoal, now: new Date('2026-02-05T00:00:00.000Z') },
      [...noise, correction, oldFeedback],
      [],
      5,
    );

    const top5Ids = top5.map(f => f.id);
    expect(top5Ids).toContain('old-fb');
    expect(top5Ids).toContain('corr-fb');

    const rankedOld = top5.find(f => f.id === 'old-fb')!;
    expect(rankedOld.feedback?.reason).toBeNull();
    expect(rankedOld.correction_status).toBe('superseded');
    expect(rankedOld.correction_chain).toHaveLength(1);
    expect(rankedOld.correction_chain[0]?.id).toBe('corr-fb');
    expect(rankedOld.correction_chain[0]?.relation).toBe('superseded');
    expect(rankedOld.origin.change_status).toBe('completed');
    expect(rankedOld.advisory_scope).toBe('conditional_evidence');
  });

  it('keeps only the newest replacement active and exposes the complete correction path', () => {
    const goal = makeGoal();
    const rows = ['a', 'b', 'c'].map((id, i) => makeCandidate({
      id, kind: 'user_feedback', content: id, supersedes_id: [null, 'a', 'b'][i],
      feedback: { basis: 'user_feedback', disposition: i ? 'superseded' : 'rejected', reason: null, conditions: 'Local', head_sha: null, report_source: 'agent_report', reported_by: 'alice' },
    }));
    const ranked = rankProjectKnowledge({ change: makeChange(goal.id), goal, now: new Date() }, rows, [], 10);
    expect(ranked.find(f => f.id === 'a')?.correction_chain.map(c => c.id)).toEqual(['b', 'c']);
    expect(ranked.find(f => f.id === 'b')?.correction_status).toBe('superseded');
    expect(ranked.find(f => f.id === 'c')?.correction_status).toBe('active');
  });

  it('distinguishes retracted, superseded, and refuted statuses', () => {
    const targetGoal = makeGoal();
    const targetChange = makeChange(targetGoal.id);
    const base = makeCandidate({ id: 'base-1', kind: 'user_feedback', content: 'Avoid cache' });
    const retract = makeCandidate({
      id: 'ret-1', kind: 'user_feedback', content: 'Retracted', supersedes_id: 'base-1',
      feedback: { basis: 'user_feedback', disposition: 'retracted', reason: null, conditions: 'All', head_sha: null, report_source: 'agent_report', reported_by: 'alice' },
    });
    const base2 = makeCandidate({ id: 'base-2', kind: 'hypothesis', content: 'Maybe race' });
    const refute = makeCandidate({ id: 'ref-2', kind: 'test_result', content: 'Not a race', refutes_id: 'base-2' });

    const ranked = rankProjectKnowledge({ change: targetChange, goal: targetGoal, now: new Date('2026-02-01T00:00:00.000Z') }, [base, retract, base2, refute], [], 10);
    expect(ranked.find(f => f.id === 'base-1')?.correction_status).toBe('retracted');
    expect(ranked.find(f => f.id === 'base-2')?.correction_status).toBe('refuted');
  });
});
