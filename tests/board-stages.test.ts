import { describe, expect, it } from 'vitest';
import { summarizeStages, type BoardStep } from '../src/domain/board-stages.js';

const run = { epoch: 2, state: 'implementing', candidate: 'b', requirement: 1, taskVersion: 1 };
function step(id: string, patch: Partial<BoardStep> = {}): BoardStep {
  return { id, project_id: 'p', run_id: 'r', run_epoch: 2, subtask_id: '', phase: 'implementing', status: 'completed',
    provider_id: 'a', actual_model: 'm', model_verified: true, runtime_kind: 'codex_app_server', candidate_sha: 'b',
    input_version: 1, task_definition_version: 1, verdict: null, passed: false, reconnecting: false, ...patch };
}

describe('画板阶段摘要', () => {
  it('排队时不推测阶段；未核实身份不计入模型', () => {
    expect(summarizeStages([], run, false).stages).toEqual([]);
    const s = summarizeStages([step('1', { model_verified: false })], run, false);
    expect(s.verified_model_count).toBe(0);
    expect(s.stages[0]?.last_verified_model).toBeNull();
  });

  it('区分同名供应商、换模、并行分支与返修，保留实际参与者', () => {
    const s = summarizeStages([
      step('1', { subtask_id: 'left', status: 'interrupted' }), step('2', { subtask_id: 'right', provider_id: 'b' }),
      step('3', { subtask_id: 'left', actual_model: 'n' }), step('4', { subtask_id: 'left', model_verified: false }),
      step('5', { phase: 'repairing' }),
    ], run, true);
    expect(s.verified_model_count).toBe(3);
    expect(s.stages).toHaveLength(3);
    expect(s.stages[0]).toMatchObject({ attempts: 3, failures: 1, step_id: '4', last_verified_model: null });
    expect(s.stages[0]?.participants.map(p => p.model)).toEqual(['m', 'n']);
    expect(s.stages[1]?.subtask_id).toBe('right');
  });

  it('过期、暂停、无租约和重连步骤不能冒充活动步骤', () => {
    const live = step('1', { status: 'running' });
    expect(summarizeStages([live], run, true).stages[0]?.result).toBe('running');
    expect(summarizeStages([live], run, false).stages[0]?.result).toBe('inactive');
    expect(summarizeStages([live], { ...run, state: 'paused' }, true).stages[0]?.result).toBe('inactive');
    expect(summarizeStages([{ ...live, run_epoch: 1 }], run, true).stages[0]?.result).toBe('inactive');
    expect(summarizeStages([{ ...live, reconnecting: true }], run, true).stages[0]?.result).toBe('reconnecting');
  });

  it('只接受绑定同代候选与需求的本地测试，不转发任意审计内容', () => {
    const test = step('1', { phase: 'testing', runtime_kind: 'deterministic_process', passed: true });
    expect(summarizeStages([test], run, true).verified_model_count).toBe(0);
    for (const patch of [{ candidate_sha: 'x' }, { input_version: 2 }, { task_definition_version: 2 }, { run_epoch: 1 }]) {
      expect(summarizeStages([{ ...test, ...patch }], run, true).stages[0]?.result).toBe('outdated');
    }
    const audit = step('2', { phase: 'code_review', verdict: 'private' });
    expect(summarizeStages([audit], run, true).stages[0]?.result).toBe('unconfirmed');
  });
});
