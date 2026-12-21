import { describe, expect, it } from 'vitest';
import { defineAcceptance, taskContract } from '../src/domain/acceptance.js';
import { summarizeAuditEffects } from '../src/domain/audit-effects.js';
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
  it('A02：单列本地交付与未识别的强制限制不得降级为功能测试',()=>{
    for (const label of ['只交付本地候选','local candidate','no_push','no_merge','禁止合并和推送']) {
      const ruleSet=defineAcceptance(['功能',label],'')!.rules;
      expect(ruleSet.filter(r=>r.kind==='functional').map(r=>r.criterion_index),label).toEqual([0]);
      expect(ruleSet.some(r=>r.kind==='execution_policy' && r.criterion_index===1)).toBe(true);
    }
    expect(()=>defineAcceptance(['禁止上传数据'],'')).toThrow();
  });
  it('T24：控制取消结束等待，重复控制不重复计入人工介入',()=>{
    const events=['run.waiting_input','control.cancel','control.cancel'].map((event_type,i)=>({run_id:'a',event_type,category:null,created_at:new Date(i*1000).toISOString()}));
    const {total}=summarizeAuditEffects([{id:'a',template:'standard',state:'cancelled'}],[],events,5000);
    expect(total).toMatchObject({human_interventions:1,wait_ms:1000,open_waits:0,first_audit_pass_rate:null,collection_success_rate:null});
  });
  it('T24：按运行去重，重审不是首次通过，模型怀疑不计真实违规',()=>{
    const run={id:'a',template:'standard',state:'completed'};
    const audit={run_id:'a',phase:'code_review',status:'completed',verdict:'missing_evidence',actual_model:'private-request',model_verified:false,usage:{requests:1}};
    const events=['evidence.collecting','evidence.added','run.waiting_input','run.resumed'].map((event_type,i)=>({run_id:'a',event_type,category:null,created_at:new Date(i*1000).toISOString()}));
    const data=summarizeAuditEffects([run,run,{...run,id:'b',state:'waiting_input'},{...run,id:'c',state:'failed'}],
      [audit,{...audit,verdict:'pass'},{...audit,run_id:'b',verdict:'policy_violation'}],
      [...events,{...events[0]!,run_id:'b'},{...events[0]!,run_id:'c'}],5000);
    expect(data.total).toMatchObject({runs:3,first_audit_pass_rate:0,collection_runs:3,resolved:1,waiting:1,terminated:1,
      collection_success_rate:0.333,extra_audit_calls:1,wait_ms:1000,confirmed_violations:0});
    expect(JSON.stringify(data)).not.toContain('private-request');
  });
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
