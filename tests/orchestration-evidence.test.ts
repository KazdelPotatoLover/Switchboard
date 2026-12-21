import { describe, expect, it } from 'vitest';
import { evidenceRecordSchema, validateEvidenceCoverage } from '../src/orchestration/types.js';

const record = (rule_id: string, judgment: 'verified' | 'unknown' = 'verified') => evidenceRecordSchema.parse({
  evidence_id: '11111111-2222-4333-8444-555555555555',
  rule_id,
  source: 'test_runner',
  judgment,
  summary: 'Observed ' + rule_id,
  collected_at: '2026-12-22T00:00:00.000Z',
  candidate_sha: 'abcdef1',
});

describe('orchestration evidence contract', () => {
  it('requires a stable identity and rejects unbounded evidence fields', () => {
    expect(() => evidenceRecordSchema.parse({ ...record('rule-a'), evidence_id: 'not-an-id' })).toThrow();
    expect(() => evidenceRecordSchema.parse({ ...record('rule-a'), summary: 'x'.repeat(2001) })).toThrow();
  });

  it('does not treat unknown or absent observations as verified', () => {
    expect(validateEvidenceCoverage([record('rule-a')], ['rule-a', 'rule-b'])).toEqual({
      ok: false,
      missing: ['rule-b'],
      unknown: [],
    });
    expect(validateEvidenceCoverage([record('rule-a', 'unknown')], ['rule-a'])).toEqual({
      ok: false,
      missing: [],
      unknown: ['rule-a'],
    });
  });
});
