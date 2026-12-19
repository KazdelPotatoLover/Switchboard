import { describe, expect, it } from 'vitest';
import {
  buildCollaborationGraph,
  computeCollisions,
  layoutCollaborationGraph,
  wrapLines,
} from '../public/graph.js';

describe('collaboration flow canvas graph layout', () => {
  it('does not redraw removed dependencies from the relation history', () => {
    const graph = buildCollaborationGraph({
      changes: ['a', 'b'].map(id => ({ id, title: id, status: 'probable', dependencies: [] })),
      collaboration: { relations: [{ from_change_id: 'a', to_change_id: 'b', relation: 'depends_on' }] },
    });
    expect(layoutCollaborationGraph(graph).edges.filter(e => e.kind === 'depends_on')).toHaveLength(0);
  });

  it('wraps CJK and Latin titles cleanly without overflowing max lines', () => {
    const lines = wrapLines('修复多 Agent 并行修改登录鉴权模块时的数据库连接泄漏与超时问题', 16, 2);
    expect(lines.length).toBeLessThanOrEqual(2);
    expect(lines[1]?.endsWith('…')).toBe(true);
  });

  it('places goals in col 1, dependent works left-to-right, and attaches pitfall + adoption edges', () => {
    const atlas = {
      goals: [
        { id: 'g1', title: 'Auth refactor', plan_state: 'ready', progress: 'active', created_by: 'alice', origin_source: 'agent_report', origin_member: 'alice', acceptance: ['A'], task_count: 2 },
      ],
      changes: [
        { id: 'c1', goal_id: 'g1', title: 'Update token store', status: 'implementing', created_by: 'alice', lifecycle: 'managed', likely_scope: ['src/auth.ts'], dependencies: [], claim: { member: 'alice' } },
        { id: 'c2', goal_id: 'g1', title: 'Update SSO caller', status: 'probable', created_by: 'bob', lifecycle: 'managed', likely_scope: ['src/auth.ts', 'src/sso.ts'], dependencies: [{ change_id: 'c1' }], claim: null },
      ],
      collaboration: {
        relations: [
          { from_change_id: 'c1', to_change_id: 'c2', relation: 'collaborates', status: 'confirmed', rationale: 'API + caller' },
          { from_change_id: 'c2', to_change_id: 'c1', relation: 'collaborates', status: 'confirmed', rationale: 'Agreed' },
        ],
        feedback_uses: [
          { finding_id: 'f1', change_id: 'c2', outcome: 'adopted', member: 'bob', rationale: 'Used cookie' },
        ],
      },
      decisions: [],
    };
    const findings = [
      { id: 'f1', change_id: 'c1', kind: 'user_feedback', member: 'alice', content: 'No localStorage tokens', feedback: { basis: 'user_feedback', disposition: 'rejected', conditions: 'Browser auth' } },
    ];

    expect(computeCollisions(atlas.changes)).toHaveLength(1);
    const built = buildCollaborationGraph(atlas, findings);
    const laidOut = layoutCollaborationGraph(built);

    const byId = new Map(laidOut.placed.map(n => [n.id, n]));
    expect(byId.get('goal:g1')?.col).toBe(1);
    expect(byId.get('work:c1')?.col).toBe(2);
    expect(byId.get('work:c2')?.col).toBe(3);
    expect(byId.get('pitfall:f1')?.col).toBe(3);

    expect(laidOut.edges.some(e => e.kind === 'depends_on' && e.from === 'work:c1' && e.to === 'work:c2')).toBe(true);
    expect(laidOut.edges.some(e => e.kind === 'overlap')).toBe(true);
    expect(laidOut.edges.filter(e => e.kind === 'rel_collaborates')).toHaveLength(1);
    expect(laidOut.edges.some(e => e.kind === 'pitfall_link' && e.from === 'work:c1' && e.to === 'pitfall:f1')).toBe(true);
    expect(laidOut.edges.some(e => e.kind === 'feedback_use' && e.from === 'pitfall:f1' && e.to === 'work:c2')).toBe(true);
  });
});
