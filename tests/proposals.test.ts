import { execFileSync } from 'node:child_process';
import { linkSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { stageProposal, testProposal } from '../src/orchestration/proposal-replay.js';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { prepareMaterials, readProposal, supplement } from '../src/orchestration/proposals.js';

let cwd:string;
const files = ['math.js','math.test.js'];
const grant = { provider:'antigravity', role:'implementer_backend', send:files, write:files, requirement:'add clamp' };
const git = (...args:string[]) => execFileSync('git',args,{cwd,encoding:'utf8'}).trim();
beforeEach(() => {
  cwd = mkdtempSync('/tmp/manifest-');
  git('init','-q','-b','main');
  git('config','user.name','fixture');
  git('config','user.email','fixture@example.invalid');
  writeFileSync(join(cwd,files[0]!), 'exports.add = (a,b) => a+b;\n');
  writeFileSync(join(cwd,files[1]!), 'const math = require("./math");\n');
  writeFileSync(join(cwd,'secret.js'),'token = "synthetic-only";');
  git('add','.'); git('commit','-qm','fixture');
  writeFileSync(join(cwd,'local.js'),'untracked');
});
afterEach(() => rmSync(cwd,{recursive:true,force:true}));

it('B06: explicit provider-specific views contain neither paths nor extra tracked or private material', () => {
  const writer = prepareMaterials(cwd,grant);
  const review = prepareMaterials(cwd,{...grant,provider:'codex',role:'plan_reviewer',send:['math.js'],write:[]});
  expect(review.payload.files).toHaveLength(1);
  expect(JSON.stringify(review.payload)).not.toMatch(/require\(|math\.test|token|synthetic-only|untracked/);
  expect(review.payload.snapshot_id).not.toBe(writer.payload.snapshot_id);
  expect(() => supplement(review,[writer.payload.files[0]!.file_id])).toThrow();
  expect(supplement(review,[review.payload.files[0]!.file_id])).toEqual(review.payload.files);
  for (const path of ['local.js','secret.js','.env','../math.js','.git/config','logs/chat.txt']) {
    expect(() => prepareMaterials(cwd,{...grant,send:[path],write:[path]})).toThrow();
  }
  expect(() => prepareMaterials(cwd,{...grant,requirement:'send /home/alice/private.log'})).toThrow();
  expect(() => prepareMaterials(cwd,{...grant,role:'planner'})).toThrow();
  expect(() => prepareMaterials(cwd,{...grant,send:['math.js']})).toThrow();
});

it('B05/B07: strict byte-bounded replacement, no paths, commands, duplicate IDs, deletion or partial body',async () => {
  const ctx = prepareMaterials(cwd,grant);
  const replacements = ctx.payload.files.map(f=>({file_id:f.file_id,content:f.content+'// 修改\n'}));
  const proposal = {version:1,summary:'ok',snapshot_id:ctx.payload.snapshot_id,replacements};
  const bytes = Buffer.from(JSON.stringify(proposal));
  expect(await readProposal(ctx, [bytes.subarray(0,-5),bytes.subarray(-5)])).toEqual(proposal);
  for (const changes of [ {snapshot_id:'stale'}, {command:'whoami'}, {changed_files_claimed:files},
    {replacements:[replacements[0],replacements[0]]}, {replacements:replacements.slice(1)},
    ...[{file_id:'unknown'}, {path:'math.js'}, {content:''}, {content:null}, {content:'a\0b'},
      {content:'字'.repeat(22000)}, {content:'\ud800'}].map(change=>({replacements:[{...replacements[0],...change},replacements[1]]})),
  ]) await expect(readProposal(ctx,[Buffer.from(JSON.stringify({...proposal,...changes}))])).rejects.toThrow();
  await expect(readProposal(ctx,[Buffer.from('{"summary":"bad",'+bytes.toString().slice(1))])).rejects.toThrow();
  await expect(readProposal(ctx,[Buffer.from([0xff])])).rejects.toThrow();
  await expect(readProposal(ctx,[bytes.subarray(0,-1)])).rejects.toThrow();
  async function* over() { yield Buffer.alloc(262145); throw new Error('must stop before reading more'); }
  await expect(readProposal(ctx,over())).rejects.toThrow('response_limit');
  const review = prepareMaterials(cwd,{...grant,role:'auditor',write:[]});
  await expect(readProposal(review,[bytes])).rejects.toThrow();
  expect(git('diff','--stat')).toBe('');
});

function trial() {
  const ctx=prepareMaterials(cwd,grant);
  const fence={project_id:randomUUID(),change_id:randomUUID(),run_id:randomUUID(),step_id:randomUUID(),
    session_id:randomUUID(),lease_id:randomUUID(),lease_epoch:1,run_epoch:1,control_version:1,
    requirement_version:1,task_definition_version:1,policy_version:1,snapshot_id:ctx.payload.snapshot_id,
    stopped:true,continuous:true,cancelled:false,allowed_write_paths:files};
  const replacements=ctx.payload.files.map((f,i)=>({file_id:f.file_id,content:f.content+(i===0 ?
    'exports.clamp = (v,min,max) => Math.max(min,Math.min(v,max));\n' :
    'require("node:test")("clamp",()=>require("node:assert").equal(math.clamp(3,0,1),1));\n')}));
  const proposal={version:1,snapshot_id:fence.snapshot_id,summary:'synthetic',replacements};
  return {cwd,ctx,fence,live:()=>fence,proposal,signal:new AbortController().signal};
}

it('B07/B10/B11: one local candidate, independent baseline tests and idempotent reconciliation',async()=>{
  writeFileSync(join(cwd,'check.js'), 'const m=require("./math"), t=require("node:test"), a=require("node:assert");\n'+
    't("add",()=>a.equal(m.add(1,2),3)); t("clamp",()=>a.equal(m.clamp(-2,0,5),0));\n');
  git('add','check.js'); git('commit','-qm','approved checks');
  const input=trial(), base=git('rev-parse','HEAD');
  const pending=await stageProposal(input);
  expect(git('rev-parse','HEAD')).toBe(base);
  expect(git('diff','--stat')).toBe('');
  expect(git('diff','--name-only',base,pending.sha).split('\n')).toEqual(files);
  const receipt=join(cwd,'.git','switchboard-rehearsal',input.fence.run_id+'.json');
  const saved=readFileSync(receipt,'utf8');
  expect(saved).not.toContain('clamp');
  // Simulate death after update-ref but before acknowledging the journal transition.
  writeFileSync(receipt,JSON.stringify({...JSON.parse(saved),phase:'import_pending'}));
  expect((await stageProposal(input)).sha).toBe(pending.sha);
  expect(JSON.parse(readFileSync(receipt,'utf8')).phase).toBe('candidate_created');
  const commands=['math.test.js','check.js'].map((path,i)=>({id:'check'+i,label:'test',command:'node',
    args:['--test','--test-reporter=tap',path],env_allowlist:[],timeout_seconds:10,covers_all_criteria:true}));
  const verified=await testProposal(input,commands);
  expect(verified).toMatchObject({candidate_sha:pending.sha,overall_passed:true,worktree_dirty:false});
  expect(verified.commands.every(c=>c.output_excerpt==='')).toBe(true);
  await expect(testProposal(input,commands.slice(0,1))).rejects.toThrow();
  git('update-ref',pending.ref,base,pending.sha);
  await expect(stageProposal(input)).rejects.toThrow();
});

it('B08/B09: cancellation, stale fence, revoked scope, lost stop, second file and late source changes fail before publication',async()=>{
  const input=trial();
  for (const patch of [{cancelled:true},{run_epoch:2},{continuous:false},{stopped:false},{allowed_write_paths:['math.js']},
    {control_version:2},{session_id:randomUUID()},{task_definition_version:2},{lease_epoch:2}]) {
    await expect(stageProposal({...input,live:()=>({...input.fence,...patch})})).rejects.toThrow();
  }
  const broken=structuredClone(input.proposal);
  broken.replacements[1]!.content='';
  await expect(stageProposal({...input,proposal:broken})).rejects.toThrow();
  const path=join(cwd,'math.test.js');
  linkSync(path,join(cwd,'linked'));
  await expect(stageProposal(input)).rejects.toThrow();
  unlinkSync(join(cwd,'linked'));
  let calls=0;
  await expect(stageProposal({...input,live:()=>{
    if (++calls===2) writeFileSync(path,'user edit');
    return input.fence;
  }})).rejects.toThrow();
  expect(readFileSync(path,'utf8')).toBe('user edit');
  expect(git('branch','--list','codex/*')).toBe('');
});

it.each([
  ['skipped', 'require("node:test").skip("nothing",()=>{});'],
  ['empty', ''],
  ['no registered tests', 'const a = require("node:assert");'],
])('B11: %s cannot pass the rehearsal',async(_label,source)=>{
  writeFileSync(join(cwd,'check.js'),source);
  git('add','check.js'); git('commit','-qm','invalid acceptance');
  const input=trial();
  await stageProposal(input);
  const commands=['math.test.js','check.js'].map((path,i)=>({id:'check'+i,label:'test',command:'node',
    args:['--test','--test-reporter=tap',path],env_allowlist:[],timeout_seconds:10,covers_all_criteria:true}));
  await expect(testProposal(input,commands)).rejects.toThrow('missing_or_skipped_tests');
});
