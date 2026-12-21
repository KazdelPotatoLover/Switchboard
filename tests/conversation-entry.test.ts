import { describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { schemas } from '../src/domain/contracts.js';
import { projectRelatedWork } from '../src/domain/related.js';
import type { Change } from '../src/db/schema.js';

function makeChange(overrides: Partial<Change> = {}): Change {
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
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    likely_scope: ['src/auth/login.ts'],
    error_fingerprints: ['ETIMEDOUT'],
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

describe('conversation entry contracts', () => {
  it('validates switchboard_begin_work required UUIDs, scope paths and strict fields', () => {
    const valid = {
      request_id: randomUUID(),
      project_id: randomUUID(),
      conversation_key: randomUUID(),
      intent_key: randomUUID(),
      title: 'Fix login timeout',
      objective: 'Prevent pool exhaustion during login retries',
      acceptance: ['Login completes under 2s'],
      likely_scope: ['src/auth/login.ts'],
      error_fingerprints: ['ETIMEDOUT'],
    };
    const parsed = schemas.switchboard_begin_work.parse(valid);
    expect(parsed.agent_type).toBe('coding-agent');
    expect(parsed.likely_scope).toEqual(['src/auth/login.ts']);

    expect(schemas.switchboard_begin_work.safeParse({ ...valid, conversation_key: 'not-a-uuid' }).success).toBe(false);
    expect(schemas.switchboard_begin_work.safeParse({ ...valid, intent_key: 'chat-1' }).success).toBe(false);
    expect(schemas.switchboard_begin_work.safeParse({ ...valid, acceptance: [] }).success).toBe(false);
    expect(schemas.switchboard_begin_work.safeParse({ ...valid, likely_scope: ['../.env'] }).success).toBe(false);
    expect(schemas.switchboard_begin_work.safeParse({ ...valid, priority: 1 }).success).toBe(false);
    expect(schemas.switchboard_begin_work.safeParse({ ...valid, plan_state: 'ready' }).success).toBe(false);
  });

  it('restricts switchboard_update_intent to self-intent fields and rejects global planning fields', () => {
    const base = {
      request_id: randomUUID(),
      goal_id: randomUUID(),
      expected_version: 1,
    };
    expect(schemas.switchboard_update_intent.safeParse(base).success).toBe(false);
    expect(schemas.switchboard_update_intent.safeParse({ ...base, title: 'Updated title' }).success).toBe(true);
    expect(schemas.switchboard_update_intent.safeParse({ ...base, plan_state: 'paused' }).success).toBe(true);
    expect(schemas.switchboard_update_intent.safeParse({ ...base, plan_state: 'cancelled' }).success).toBe(true);
    expect(schemas.switchboard_update_intent.safeParse({ ...base, plan_state: 'backlog' }).success).toBe(false);
    expect(schemas.switchboard_update_intent.safeParse({ ...base, plan_state: 'archived' }).success).toBe(false);

    for (const forbidden of [
      { priority: 1 },
      { rank: 10 },
      { milestone_id: randomUUID() },
      { owner: 'lead' },
      { due_date: '2026-12-31' },
    ]) {
      expect(schemas.switchboard_update_intent.safeParse({ ...base, title: 'Ok', ...forbidden }).success).toBe(false);
    }
  });

  it('includes completed peer verification evidence in projectRelatedWork while excluding abandoned work', () => {
    const current = makeChange({ id: 'cur', created_by: 'bob' });
    const completed = makeChange({
      id: 'done',
      status: 'completed',
      verification: {
        head_sha: 'a'.repeat(40),
        command: 'npm test',
        result: 'passed',
        criteria: [{ index: 0, passed: true, evidence: 'Verified fix' }],
        source: 'agent_report',
      },
    });
    const abandoned = makeChange({ id: 'drop', status: 'abandoned' });
    const active = makeChange({ id: 'act', status: 'implementing', created_by: 'carol' });

    const related = projectRelatedWork(current, [completed, abandoned, active]);
    expect(related.map(r => r.change_id).sort()).toEqual(['act', 'done']);
    const doneEntry = related.find(r => r.change_id === 'done');
    expect(doneEntry?.status).toBe('completed');
    expect(doneEntry?.verification?.head_sha).toBe('a'.repeat(40));
    expect(related.find(r => r.change_id === 'act')?.verification).toBeNull();
  });
});
