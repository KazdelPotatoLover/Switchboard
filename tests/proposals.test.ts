import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
