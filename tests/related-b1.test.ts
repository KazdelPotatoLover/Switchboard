import { describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { changeScopeHash, evaluateRelations, projectRelatedWork, relatedWork, type GoalSummary } from '../src/domain/related.js';
import type * as t from '../src/db/schema.js';

function makeChange(overrides: Partial<t.Change> = {}): t.Change {
  return {
    acceptance_contract: null,
    id: randomUUID(),
    repo: 'test/repo',
    project_id: 'proj-1',
    goal_id: randomUUID(),
    title: 'Fix login timeout',
    status: 'implementing',
    created_by: 'alice',
    created_by_user_id: null,
    version: 1,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    likely_scope: [],
    error_fingerprints: [],
    branch: null,
    summary: 'Fix login timeout',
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

describe('B1 duplicate detection and relation validity', () => {
  it('allows independent investigation for disjoint descriptions until shared fingerprint or root_cause appears', () => {
    const g1: GoalSummary = {
      id: randomUUID(),
      title: '登录偶发 500',
      objective: '排查线上登录偶发 500 报错',
      acceptance: ['登录接口不再偶发 500'],
    };
    const g2: GoalSummary = {
      id: randomUUID(),
      title: '连接池耗尽导致认证失败',
      objective: '解决数据库连接池耗尽引发的认证异常',
      acceptance: ['高并发下认证正常'],
    };
    const c1 = makeChange({ id: 'c1', goal_id: g1.id, title: g1.title, created_by: 'alice', task_acceptance: g1.acceptance });
    const c2 = makeChange({ id: 'c2', goal_id: g2.id, title: g2.title, created_by: 'bob', task_acceptance: g2.acceptance });
    const goalsById = new Map([[g1.id, g1], [g2.id, g2]]);

    // Initially no shared evidence -> independent investigation allowed.
    expect(projectRelatedWork(c1, [c2], { goalsById })).toEqual([]);

    // Once root_cause findings converge, relation surfaces with explainable evidence.
    const rootCausesByChange = new Map([
      ['c1', ['认证登录查询耗尽数据库连接池 max_connections=10']],
      ['c2', ['数据库连接池耗尽导致认证登录查询超时 max_connections=10']],
    ]);
    const afterRoot = projectRelatedWork(c1, [c2], { goalsById, rootCausesByChange });
    expect(afterRoot).toHaveLength(1);
    expect(afterRoot[0]?.evidence.some(e => e.kind === 'shared_root_cause' && e.source === 'agent_findings')).toBe(true);

    // Once both share an error fingerprint + module, classified as high_confidence_duplicate.
    const c1Fp = { ...c1, likely_scope: ['src/auth/login.ts'], error_fingerprints: ['PG_POOL_EXHAUSTED'] };
    const c2Fp = { ...c2, likely_scope: ['src/auth/pool.ts'], error_fingerprints: ['PG_POOL_EXHAUSTED'] };
    const afterFp = projectRelatedWork(c1Fp, [c2Fp], { goalsById, rootCausesByChange });
    expect(afterFp[0]?.high_confidence_duplicate).toBe(true);
    expect(afterFp[0]?.relation).toBe('possible_duplicate');
    expect(afterFp[0]?.shared_modules).toEqual(['src/auth']);
  });

  it('never classifies same-file distinct requirements as high_confidence_duplicate', () => {
    const g1: GoalSummary = {
      id: randomUUID(),
      title: 'Add OAuth PKCE support',
      objective: 'Implement PKCE code challenge validation during OAuth callback',
      acceptance: ['PKCE S256 verifier succeeds'],
    };
    const g2: GoalSummary = {
      id: randomUUID(),
      title: 'Set SameSite cookie attribute',
      objective: 'Ensure session cookie header sets SameSite=Lax in production',
      acceptance: ['Set-Cookie includes SameSite=Lax'],
    };
    const c1 = makeChange({ id: 'c1', goal_id: g1.id, title: g1.title, likely_scope: ['src/auth/login.ts'], task_acceptance: g1.acceptance });
    const c2 = makeChange({ id: 'c2', goal_id: g2.id, title: g2.title, created_by: 'bob', likely_scope: ['src/auth/login.ts'], task_acceptance: g2.acceptance });
    const matches = relatedWork(c1, [c2], { goalsById: new Map([[g1.id, g1], [g2.id, g2]]) });
    expect(matches).toHaveLength(1);
    expect(matches[0]?.declared_scope_overlap).toEqual(['src/auth/login.ts']);
    expect(matches[0]?.high_confidence_duplicate).toBe(false);
    expect(matches[0]?.relation).toBe('related_to');
  });

  it('provides reuse_guidance with source provenance and remaining verification for completed peer work', () => {
    const c1 = makeChange({
      id: 'cur',
      title: 'Fix login timeout',
      likely_scope: ['src/auth/login.ts'],
      error_fingerprints: ['ETIMEDOUT'],
      task_acceptance: ['Browser login under 2s', 'Mobile login under 2s'],
    });
    const done = makeChange({
      id: 'done',
      title: 'Fix login timeout',
      status: 'completed',
      created_by: 'alice',
      likely_scope: ['src/auth/login.ts'],
      error_fingerprints: ['ETIMEDOUT'],
      verification: {
        head_sha: 'a'.repeat(40),
        command: 'npm test',
        result: 'passed',
        criteria: [{ index: 0, passed: true, evidence: 'Passed locally' }],
        source: 'agent_report',
      },
    });
    const [match] = projectRelatedWork(c1, [done]);
    expect(match?.candidate_kind).toBe('completed_result');
    expect(match?.recommended_action).toBe('reuse_completed');
    expect(match?.reuse_guidance).toEqual({
      source_change_id: 'done',
      source_goal_id: done.goal_id,
      source_member: 'alice',
      head_sha: 'a'.repeat(40),
      verification_command: 'npm test',
      verification_source: 'agent_report',
      remaining_to_verify: ['Browser login under 2s', 'Mobile login under 2s'],
    });
  });

  it('marks relations stale when scope/definition changes or superseded, while preserving progress updates', () => {
    const g1: GoalSummary = { id: 'g1', title: 'G1', objective: 'Obj 1', acceptance: ['A1'], definition_version: 1 };
    const g2: GoalSummary = { id: 'g2', title: 'G2', objective: 'Obj 2', acceptance: ['A2'], definition_version: 1 };
    const c1 = makeChange({ id: 'c1', goal_id: 'g1', likely_scope: ['src/a.ts'] });
    const c2 = makeChange({ id: 'c2', goal_id: 'g2', likely_scope: ['src/a.ts'], created_by: 'bob' });

    const h1 = changeScopeHash(c1, g1);
    const h2 = changeScopeHash(c2, g2);

    // Routine version/status/summary change must NOT alter scope hash.
    const progressed: t.Change = { ...c1, version: 5, status: 'verifying', summary: 'Updated progress' };
    expect(changeScopeHash(progressed, g1)).toBe(h1);
    // Scope change MUST alter scope hash.
    expect(changeScopeHash({ ...c1, likely_scope: ['src/b.ts'] }, g1)).not.toBe(h1);

    const rel1: typeof t.workRelations.$inferSelect = {
      model_name: null, id: 'r1', repo: 'test/repo', project_id: 'proj-1', created_at: '2026-01-01T00:00:00.000Z',
      from_change_id: 'c1', to_change_id: 'c2', member: 'alice', user_id: null,
      relation: 'not_related', rationale: 'Different scope', evidence: [],
      status: 'declared', report_source: 'agent_report',
      from_version: 1, to_version: 1, from_scope_hash: h1, to_scope_hash: h2, supersedes_id: null,
    };

    const fresh = evaluateRelations([rel1], new Map([['c1', c1], ['c2', c2]]), new Map([['g1', g1], ['g2', g2]]));
    expect(fresh[0]?.stale).toBe(false);

    // Scope change marks relation stale.
    const c2Updated = { ...c2, likely_scope: ['src/a.ts', 'src/shared.ts'] };
    const staleScope = evaluateRelations([rel1], new Map([['c1', c1], ['c2', c2Updated]]), new Map([['g1', g1], ['g2', g2]]));
    expect(staleScope[0]?.stale).toBe(true);
    expect(staleScope[0]?.stale_reasons).toContain('to_scope_changed');

    // Explicit supersedes_id marks prior relation stale while keeping history.
    const rel2: typeof t.workRelations.$inferSelect = {
      ...rel1, id: 'r2', created_at: '2026-01-01T00:05:00.000Z',
      relation: 'collaborates', status: 'proposed', supersedes_id: 'r1',
    };
    const superseded = evaluateRelations([rel2, rel1], new Map([['c1', c1], ['c2', c2]]), new Map([['g1', g1], ['g2', g2]]));
    const oldEval = superseded.find(r => r.id === 'r1');
    const newEval = superseded.find(r => r.id === 'r2');
    expect(oldEval?.stale).toBe(true);
    expect(oldEval?.superseded_by).toBe('r2');
    expect(newEval?.stale).toBe(false);
  });
});
