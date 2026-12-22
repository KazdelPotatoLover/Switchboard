import { describe, expect, it } from 'vitest';
import {
  buildCollaborationGraph,
  computeCollisions,
  fitGraph,
  layoutCollaborationGraph,
  wrapLines,
} from '../public/graph.js';

describe('collaboration flow canvas graph layout', () => {
  it('任意参与者命中同一项工作，阶段标识不随重试改变', () => {
    const orchestration = { id: 'run', verified_model_count: 3, model_source: 'last_verified',
      participants: ['Neon', 'GPT', 'Hydrogen'].map(model => ({ model, provider_id: 'fixture' })),
      stages: ['planning', 'plan_review', 'implementing', 'testing', 'code_review', 'repairing'].map(phase =>
        ({ phase, subtask_id: 'api', attempts: 1, step_id: 'v1' })) };
    const changes = [{ id: 'clamp', title: '单元测试', model_name: 'GPT', orchestration }];
    const graph = (filterModel: string) => buildCollaborationGraph({ changes }, [], { filterModel });
    const work = graph('Neon').nodes[0];
    expect(work?.headerLeft).toContain('3 个模型');
    expect(work?.stages?.at(-1)?.relation).toBe('repair');
    orchestration.stages[0]!.step_id = 'v2';
    const next = graph('Hydrogen');
    expect(next.nodes).toHaveLength(1);
    expect(next.nodes[0]?.stages?.map(s => s.id)).toEqual(work?.stages?.map(s => s.id));
    expect(new Set(work?.stages?.map(s => s.id)).size).toBe(6);
    expect(graph('request-only').nodes).toHaveLength(0);
  });

  it('shows model names independently of harness, owner, and other sessions', () => {
    const changes = [
      { id: 'a', title: 'One', model_name: 'Model X', created_by: 'codex', claim: { member: 'alice' }, lifecycle: 'managed' },
      { id: 'b', title: 'Two', model_name: 'Model Y', created_by: 'codex' },
      { id: 'c', title: 'Three', agent_type: 'harness', created_by: 'codex' },
    ];
    const graph = buildCollaborationGraph({ changes });
    expect(graph.nodes.map(n => n.headerLeft)).toEqual(['Model X 负责', 'Model Y', '模型未上报']);
    const matched = buildCollaborationGraph({ changes }, [], { filterModel: 'Model Y' });
    expect(matched.nodes.map(n => n.entityId)).toEqual(['b']);
  });

  it('编排失败并释放租约后保留最近核实的模型，不显示为正在负责或准备中', () => {
    const snapshot = { changes: [
      { id: 'a', title: '新增 clamp 和单元测试', lifecycle: 'managed', status: 'probable', claim: null,
        model_name: 'gemini-4-neon', orchestration: { state: 'waiting_input', model_source: 'last_verified' } },
      { id: 'b', title: '审查', lifecycle: 'managed', status: 'probable', model_name: 'gpt-5',
        orchestration: { state: 'plan_review', model_source: 'current_verified' } },
      { id: 'c', title: '建会话', lifecycle: 'managed', status: 'probable', model_name: null,
        orchestration: { state: 'planning', model_source: 'unconfirmed' } },
    ] };
    const cards = buildCollaborationGraph(snapshot).nodes;
    expect(cards.map(n => [n.headerLeft, n.headerRight])).toEqual([
      ['最近 · gemini-4-neon', 'waiting_input'], ['gpt-5', 'plan_review'], ['模型待确认', 'planning'],
    ]);
    expect(buildCollaborationGraph(snapshot, [], { filterModel: 'gemini-4-neon' }).nodes).toHaveLength(1);
  });

  it('同代重连只展示历史模型和重连状态', () => {
    const graph = buildCollaborationGraph({ changes: [{ id: 'retry', title: '规划', model_name: 'Neon',
      orchestration: { state: 'planning', reconnecting: true, model_source: 'last_verified' } }] });
    expect(graph.nodes[0]).toMatchObject({ headerLeft: '最近 · Neon', headerRight: 'reconnecting' });
  });

  it('fits all 100 shared-file tasks inside desktop and phone viewports', () => {
    const changes = Array.from({ length: 100 }, (_, i) => ({
      id: String(i), goal_id: 'g' + i, title: 'Task ' + i, created_by: 'm' + i,
      status: 'implementing', likely_scope: ['src/shared.ts'], dependencies: [],
    }));
    const graph = layoutCollaborationGraph(buildCollaborationGraph({ changes }));
    for (const [width, height] of [[390, 844], [1440, 900]] as const) {
      const { zoom, tx, ty } = fitGraph(graph, width, height);
      expect(zoom).toBeLessThan(0.25);
      expect(tx).toBeGreaterThanOrEqual(0);
      expect(ty).toBeGreaterThanOrEqual(0);
      for (const node of graph.placed) {
        expect(tx + (node.x + graph.nodeW) * zoom).toBeLessThanOrEqual(width);
        expect(ty + (node.y + node.height) * zoom).toBeLessThanOrEqual(height);
      }
    }
  });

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
    expect(laidOut.edges.some(e => e.kind === 'overlap' && e.deescalated === true)).toBe(true);
    expect(laidOut.edges.filter(e => e.kind === 'rel_collaborates')).toHaveLength(1);
    expect(laidOut.edges.some(e => e.kind === 'pitfall_link' && e.from === 'work:c1' && e.to === 'pitfall:f1')).toBe(true);
    expect(laidOut.edges.some(e => e.kind === 'feedback_use' && e.from === 'pitfall:f1' && e.to === 'work:c2')).toBe(true);
  });

  it('aggregates hotspot file overlaps linearly and keeps all endpoints, control points, and labels in bounds for 3..100 works', () => {
    for (const count of [3, 5, 10, 30, 100]) {
      const changes = Array.from({ length: count }, (_, i) => ({
        id: String(i),
        title: `Task ${i}`,
        goal_id: `g${i}`,
        created_by: `m${i % 4}`,
        status: 'implementing',
        likely_scope: ['src/shared.ts'],
        dependencies: [],
      }));
      const built = buildCollaborationGraph({ changes });
      const graph = layoutCollaborationGraph(built);
      const overlapEdges = graph.edges.filter(e => e.kind === 'overlap');
      const hubs = graph.placed.filter(n => n.kind === 'hub');

      expect(hubs).toHaveLength(1);
      expect(overlapEdges).toHaveLength(count);

      const nodeMap = new Map(graph.placed.map(n => [n.id, n]));
      for (const e of graph.edges) {
        expect(e.x1).toBeGreaterThanOrEqual(0);
        expect(e.x1).toBeLessThanOrEqual(graph.width);
        expect(e.x2).toBeGreaterThanOrEqual(0);
        expect(e.x2).toBeLessThanOrEqual(graph.width);
        expect(e.c1x).toBeGreaterThanOrEqual(0);
        expect(e.c1x).toBeLessThanOrEqual(graph.width);
        expect(e.c2x).toBeGreaterThanOrEqual(0);
        expect(e.c2x).toBeLessThanOrEqual(graph.width);
        expect(e.labelX).toBeGreaterThanOrEqual(0);
        expect(e.labelX).toBeLessThanOrEqual(graph.width);
        expect(e.y1).toBeGreaterThanOrEqual(0);
        expect(e.y1).toBeLessThanOrEqual(graph.height);
        expect(e.y2).toBeGreaterThanOrEqual(0);
        expect(e.y2).toBeLessThanOrEqual(graph.height);

        const fromNode = nodeMap.get(e.from)!;
        const toNode = nodeMap.get(e.to)!;
        expect(e.x1).toBeGreaterThanOrEqual(fromNode.x - 1);
        expect(e.x1).toBeLessThanOrEqual(fromNode.x + graph.nodeW + 1);
        expect(e.x2).toBeGreaterThanOrEqual(toNode.x - 1);
        expect(e.x2).toBeLessThanOrEqual(toNode.x + graph.nodeW + 1);
      }
    }
  });

  it('grades overlap alerts by coordination state, respects stale relations, and supports member/module filters', () => {
    const baseChanges = [
      { id: 'a', goal_id: 'ga', title: 'Auth PKCE', created_by: 'alice', status: 'implementing', likely_scope: ['src/auth/login.ts'], dependencies: [] },
      { id: 'b', goal_id: 'gb', title: 'Cookie SameSite', created_by: 'bob', status: 'implementing', likely_scope: ['src/auth/login.ts'], dependencies: [] },
      { id: 'c', goal_id: 'gc', title: 'Billing invoice', created_by: 'carol', status: 'implementing', likely_scope: ['src/billing/invoice.ts'], dependencies: [] },
    ];

    // Uncoordinated: loud warning tone & non-deescalated overlap edge.
    const uncoord = buildCollaborationGraph({ changes: baseChanges });
    expect(uncoord.edges.find(e => e.kind === 'overlap')?.coordState).toBe('uncoordinated');
    expect(uncoord.edges.find(e => e.kind === 'overlap')?.deescalated).toBe(false);
    expect(uncoord.nodes.find(n => n.id === 'work:a')?.tone).toBe('warn');

    // Stale related_but_distinct must NOT de-escalate overlap warning.
    const staleRel = buildCollaborationGraph({
      changes: baseChanges,
      collaboration: {
        relations: [{ from_change_id: 'a', to_change_id: 'b', relation: 'related_but_distinct', status: 'declared', stale: true }],
      },
    });
    expect(staleRel.edges.find(e => e.kind === 'overlap')?.deescalated).toBe(false);

    // Fresh intentional_parallel preserves objective overlap while de-escalating warning tone.
    const parallel = buildCollaborationGraph({
      changes: baseChanges,
      collaboration: {
        relations: [{ from_change_id: 'a', to_change_id: 'b', relation: 'intentional_parallel', status: 'declared', stale: false }],
      },
    });
    expect(parallel.edges.find(e => e.kind === 'overlap')?.deescalated).toBe(true);
    expect(parallel.nodes.find(n => n.id === 'work:a')?.tone).toBe('active');

    // Member & module filters narrow visible works cleanly.
    const filteredMod = buildCollaborationGraph({ changes: baseChanges }, [], { filterModule: 'src/billing' });
    expect(filteredMod.nodes.map(n => n.id)).toEqual(['work:c']);
    const filteredMem = buildCollaborationGraph({ changes: baseChanges }, [], { filterMember: 'alice' });
    expect(filteredMem.nodes.map(n => n.id)).toEqual(['work:a']);
  });
});
