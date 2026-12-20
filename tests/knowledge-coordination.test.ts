import { describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { schemas } from '../src/domain/contracts.js';

describe('knowledge & relation coordination contracts', () => {
  it('validates switchboard_record_feedback nullable reason and strict fields', () => {
    const valid = {
      request_id: randomUUID(),
      change_id: randomUUID(),
      session_id: randomUUID(),
      content: 'Do not cache OAuth tokens in localStorage',
      reason: null,
      conditions: 'Browser client auth flow',
      basis: 'user_feedback',
      disposition: 'rejected',
    };
    expect(schemas.switchboard_record_feedback.safeParse(valid).success).toBe(true);
    expect(schemas.switchboard_record_feedback.safeParse({ ...valid, reason: 'XSS risk' }).success).toBe(true);
    expect(schemas.switchboard_record_feedback.safeParse({ ...valid, basis: 'global_ban' }).success).toBe(false);
    expect(schemas.switchboard_record_feedback.safeParse({ ...valid, report_source: 'verified_human' }).success).toBe(false);
    expect(schemas.switchboard_publish_findings.safeParse({
      request_id: valid.request_id, change_id: valid.change_id, session_id: valid.session_id,
      findings: [{ kind: 'user_feedback', content: valid.content, confidence: 1 }],
    }).success).toBe(false);
    expect(schemas.switchboard_search_findings.safeParse({ kind: 'user_feedback' }).success).toBe(true);
  });

  it('validates switchboard_record_relation and switchboard_record_feedback_use', () => {
    const rel = {
      request_id: randomUUID(),
      change_id: randomUUID(),
      session_id: randomUUID(),
      other_change_id: randomUUID(),
      relation: 'collaborates',
      rationale: 'Splitting API schema and client caller',
    };
    expect(schemas.switchboard_record_relation.safeParse(rel).success).toBe(true);
    expect(schemas.switchboard_record_relation.safeParse({ ...rel, status: 'confirmed' }).success).toBe(false);

    const use = {
      request_id: randomUUID(),
      change_id: randomUUID(),
      session_id: randomUUID(),
      finding_id: randomUUID(),
      outcome: 'adopted',
      rationale: 'Switched to httpOnly cookies based on prior user rejection',
    };
    expect(schemas.switchboard_record_feedback_use.safeParse(use).success).toBe(true);
    expect(schemas.switchboard_record_feedback_use.safeParse({ ...use, outcome: 'ignored' }).success).toBe(false);
  });
});
