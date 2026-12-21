import { describe, expect, it } from 'vitest';
import { defineAcceptance, taskContract } from '../src/domain/acceptance.js';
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
  it('A01/A10：混合项不能被重分类或因父子索引变化失去限制', () => {
    const texts = ['新增 clamp','补充测试','不合并、不推送'];
    const spec = defineAcceptance(texts, '本地候选', undefined, ['src'])!;
    expect(spec.rules.map(r => r.criterion_index)).toEqual([0,1,2,2]);
    expect(taskContract(spec,[texts[1]!,texts[0]!],[1,0])?.rules.map(r => r.criterion_index)).toEqual([1,0,null,null]);
    expect(() => defineAcceptance(texts, '', { ...spec, rules: spec.rules.slice(0,3) })).toThrow();
    expect(() => defineAcceptance(texts, '', { ...spec, rules: [...spec.rules, spec.rules[0]!] })).toThrow();
    expect(() => defineAcceptance(['禁止上传数据'], '本地候选')).toThrow();
    expect(defineAcceptance(['新增 clamp，但不推送'], '')?.rules).toHaveLength(3);
  });
  it('A08：违规、模型自报、空规则都不能证明合规', () => {
    expect(validateEvidenceCoverage([], []).ok).toBe(false);
    expect(validateEvidenceCoverage([{ ...record('x'), judgment: 'violated' }], ['x']).ok).toBe(false);
    expect(validateEvidenceCoverage([{ ...record('x'), source: 'model_report' }], ['x']).ok).toBe(false);
  });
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
