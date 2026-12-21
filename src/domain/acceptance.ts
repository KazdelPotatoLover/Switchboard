import { z } from 'zod';

export const ruleId = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
const index = z.number().int().min(0).max(29);
const functional = z.object({ id: ruleId, kind: z.literal('functional'), criterion_index: index,
  command_ids: z.array(z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/)).max(30) }).strict();
const restriction = z.object({ id: ruleId, kind: z.literal('execution_policy'), criterion_index: index.nullable(),
  check: z.enum(['no_merge','no_push','write_scope']) }).strict();
export const contractSchema = z.object({
  acceptance_version: z.literal(2),
  rules: z.array(z.discriminatedUnion('kind',[functional,restriction])).min(1).max(128),
  execution_policy: z.object({ allow_merge: z.literal(false), allow_push: z.literal(false),
    allowed_write_paths: z.array(z.string().max(300).regex(/^(?!.*(?:^|\/)(?:\.|\.\.|\.env[^/]*|\.git|\.switchboard)(?:\/|$))[\w-][\w./-]*$/i)).max(100),
  }).strict(),
}).strict().refine(d => new Set(d.rules.map(r=>r.id)).size === d.rules.length, '规则编号重复');
export type AcceptanceContract = z.infer<typeof contractSchema>;
export type AcceptanceRule = AcceptanceContract['rules'][number];
const merge = /(?:不得|禁止|不要|不允许|不|no |do not |never )\s*(?:git )?(?:合并|merge)/ig;
const push = /(?:不得|禁止|不要|不允许|不|no |do not |never )\s*(?:git )?(?:推送|push)/ig;
const local = /本地候选|local candidate/i;
export function requiresPolicy(texts:string[]) {
  const all=texts.join(' ');
  return local.test(all) || !!all.match(merge) || !!all.match(push) || /(?:no_merge|no_push|禁止执行|禁止写入|禁止联网|禁止发布|不得联网|不得发布|只改|仅修改)/i.test(all);
}

/** Text checks are a restrictive floor, not a general natural-language parser. */
export function defineAcceptance(texts: string[], objective: string, supplied?: AcceptanceContract, paths: string[] = []) {
  const all = [objective,...texts].join(' ');
  if (!supplied && !requiresPolicy([all])) return null;
  const required: AcceptanceRule[] = [];
  for (const [criterion_index,text] of texts.entries()) {
    if (text.match(merge)) required.push({ id: 'merge-'+criterion_index, criterion_index, kind:'execution_policy', check:'no_merge' });
    if (text.match(push)) required.push({ id: 'push-'+criterion_index, criterion_index, kind:'execution_policy', check:'no_push' });
    const rest = text.replace(merge,'').replace(push,'').replace(/只交付本地候选|[，、。；,;\s]/g,'');
    if (rest || !required.some(r=>r.criterion_index===criterion_index)) required.push({ id:'functional-'+criterion_index, criterion_index, kind:'functional', command_ids:[] });
  }
  if (/禁止|不得|不允许|不准|不要|只改|仅修改|must not|do not |never |(?:必须|允许)(?:合并|推送)/i.test(all.replace(merge,'').replace(push,''))) throw new Error('无法分类或存在冲突的强制限制');
  for (const check of ['no_merge','no_push'] as const) {
    if (!required.some(r=>r.kind==='execution_policy' && r.check===check)) required.push({ id:check,kind:'execution_policy',criterion_index:null,check });
  }
  const contract = contractSchema.parse(supplied ?? { acceptance_version:2, rules:required,
    execution_policy:{ allow_merge:false, allow_push:false, allowed_write_paths:paths } });
  if (contract.rules.some(r=>r.criterion_index !== null && r.criterion_index >= texts.length) ||
    required.some(r=>!contract.rules.some(s=>s.criterion_index===r.criterion_index && (r.kind==='functional' ? s.kind==='functional' : s.kind==='execution_policy' && s.check===r.check))) ||
    contract.rules.some(r=>r.kind==='functional' && !required.some(s=>s.kind==='functional' && s.criterion_index===r.criterion_index))) throw new Error('规则与验收项不一致');
  return contract;
}

export function taskContract(parent: AcceptanceContract | null, texts: string[], indices: number[]) {
  if (!parent) return null;
  if (indices.length!==texts.length || new Set(indices).size!==indices.length) throw new Error('父子映射不唯一');
  const rules: AcceptanceRule[] = [];
  for (const r of parent.rules) {
    const i = r.criterion_index===null ? -1 : indices.indexOf(r.criterion_index);
    if (i>=0) rules.push({...r,criterion_index:i});
    else if (r.kind==='execution_policy') rules.push({...r,criterion_index:null});
  }
  if (texts.some((_,i)=>!rules.some(r=>r.criterion_index===i))) throw new Error('缺少父目标规则');
  return contractSchema.parse({...parent,rules});
}
