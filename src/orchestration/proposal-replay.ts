// Offline rehearsal for a clean synthetic repository only. Never exported as a provider
// or used for server completion. Caller-supplied fences are not online attestations.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { atomicWritePrivateFile } from '../client/connection.js';
import { canonical } from '../domain/contracts.js';
import { testCommandSchema, type TestCommandSpec } from './config.js';
import { applyInCopy } from './isolation.js';
import { lockRunJournal, replayCheckpointSchema, type ReplayCheckpoint } from './journal.js';
import { prepareMaterials, readProposal, type Materials } from './proposals.js';
import { reconcileReplay } from './state-reconstruct.js';
import { computeWorktreeFingerprint, runApprovedTestCommands } from './workspace.js';

const version = z.number().int().positive();
const fenceSchema = z.object({
  project_id:z.uuid(), change_id:z.uuid(), run_id:z.uuid(), step_id:z.uuid(), session_id:z.uuid(), lease_id:z.uuid(),
  lease_epoch:version, run_epoch:version, control_version:version, requirement_version:version,
  task_definition_version:version, policy_version:version, snapshot_id:z.string().regex(/^[a-f0-9]{64}$/),
  stopped:z.boolean(), continuous:z.boolean(), cancelled:z.boolean(), allowed_write_paths:z.array(z.string()).min(1).max(2),
}).strict();
type Fence=z.infer<typeof fenceSchema>;
type Input={cwd:string; ctx:Materials; fence:Fence; live:()=>Fence; proposal:unknown; signal:AbortSignal};

function replay(input:Input) {
  const {cwd,signal,live}=input;
  const ctx=structuredClone(input.ctx), fence=fenceSchema.parse(input.fence);
  const ref='refs/heads/codex/rehearsal-'+fence.run_id;
  const git=(args:string[],data?:Buffer,index?:string)=>execFileSync('/usr/bin/git',
    ['-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false',...args],{
      cwd,input:data,timeout:10000,stdio:['pipe','pipe','pipe'],encoding:'utf8',
      env:{PATH:'/usr/bin',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_NO_REPLACE_OBJECTS:'1',GIT_INDEX_FILE:index},
    }).trim();
  function check() {
    if (!isDeepStrictEqual(fence,live()) || signal.aborted || !fence.stopped || !fence.continuous || fence.cancelled ||
        fence.snapshot_id!==ctx.payload.snapshot_id || !isDeepStrictEqual(fence.allowed_write_paths,ctx.grant.write) ||
        !isDeepStrictEqual(prepareMaterials(cwd,ctx.grant),ctx) || git(['status','--porcelain','-uno'])) throw new Error('stale_fence');
  }
  check();
  const gitDir=join(cwd,'.git');
  if (!lstatSync(gitDir).isDirectory() || git(['rev-parse','--show-toplevel'])!==cwd) throw new Error('not_a_standalone_fixture');
  const dir=join(gitDir,'switchboard-rehearsal');
  if (existsSync(dir) && !lstatSync(dir).isDirectory()) throw new Error('unsafe_checkpoint_directory');
  const path=join(dir,fence.run_id+'.json');
  const load=()=>existsSync(path) ? replayCheckpointSchema.parse(JSON.parse(readFileSync(path,'utf8'))) : null;
  const save=(record:ReplayCheckpoint)=>atomicWritePrivateFile(path,JSON.stringify(replayCheckpointSchema.parse(record)));
  const current=()=>git(['for-each-ref','--format=%(objectname)',ref]) || null;
  const key=createHash('sha256').update(canonical({fence,proposal:input.proposal})).digest('hex');
  return {ctx,ref,git,check,load,save,current,key};
}

export async function stageProposal(input:Input) {
  const unlock=lockRunJournal(input.cwd,'proposal-'+fenceSchema.parse(input.fence).run_id);
  try { return await stageLocked(input); } finally { unlock(); }
}

async function stageLocked(input:Input) {
  const {ctx,ref,git,check,load,save,current,key}=replay(input);
  const proposal=await readProposal(ctx,[Buffer.from(JSON.stringify(input.proposal))]);
  const edits=ctx.targets.filter(t=>t.writable).map(t=>({path:t.path,before:t.content,
    after:proposal.replacements.find(r=>r.file_id===t.file_id)!.content}));
  if (edits.some(e=>e.before===e.after || (/\.test\./.test(e.path) && !e.after.startsWith(e.before)))) throw new Error('unchanged_or_removed_tests');
  let record=load();
  if (!record) {
    if (current()) throw new Error('candidate_conflict');
    save({key,phase:'validated'});
    const bytes=applyInCopy(edits);
    check();
    const tmp=mkdtempSync('/tmp/sb-index-');
    const index=join(tmp,'index');
    try {
      git(['read-tree',ctx.base],undefined,index);
      for (const [i,e] of edits.entries()) {
        const oid=git(['hash-object','-w','--stdin'],bytes[i]);
        git(['update-index','--cacheinfo','100644',oid,e.path],undefined,index);
      }
      const tree=git(['write-tree'],undefined,index);
      const sha=git(['commit-tree',tree,'-p',ctx.base,'-m','test: isolated proposal rehearsal']);
      record={key,phase:'import_pending',sha};
      save(record);
    } finally { rmSync(tmp,{recursive:true,force:true}); }
  }
  const action=reconcileReplay(record,key,current());
  const sha=record.sha!;
  const changed=git(['diff-tree','--no-renames','--name-only','-r',ctx.base,sha]).split('\n');
  if (git(['show','-s','--format=%P',sha])!==ctx.base || !isDeepStrictEqual(changed,edits.map(e=>e.path).sort()) ||
      edits.some(e=>git(['ls-tree',sha,'--',e.path])!=='100644 blob '+git(['hash-object','--stdin'],Buffer.from(e.after))+'\t'+e.path)) {
    throw new Error('candidate_conflict');
  }
  check();
  // CAS only a new rehearsal ref. Never update a checked-out branch, user index or source file.
  if (action==='publish_pending') git(['update-ref','--no-deref',ref,sha,'0'.repeat(40)]);
  if (current()!==sha) throw new Error('candidate_conflict');
  if (record.phase==='import_pending') save({key,phase:'candidate_created',sha});
  return {ref,sha};
}

export async function testProposal(input:Input, approved:TestCommandSpec[]) {
  const unlock=lockRunJournal(input.cwd,'proposal-'+fenceSchema.parse(input.fence).run_id);
  try { return await testLocked(input,approved); } finally { unlock(); }
}

async function testLocked(input:Input, approved:TestCommandSpec[]) {
  const {ctx,git,check,load,save,current,key}=replay(input);
  const record=load();
  if (!record || reconcileReplay(record,key,current())!=='already_applied') throw new Error('missing_candidate');
  const commands=z.array(testCommandSchema).length(2).parse(approved);
  const paths=commands.map(cmd=>{
    const [flag,reporter,path]=cmd.args;
    if (cmd.command!=='node' || cmd.args.length!==3 || flag!=='--test' || reporter!=='--test-reporter=tap' ||
        !path || !/^[a-zA-Z0-9_][a-zA-Z0-9_./-]*\.[cm]?js$/.test(path) || path.includes('..') ||
        !git(['ls-tree',ctx.base,'--',path]).startsWith('100644 blob ')) throw new Error('invalid_approved_command');
    return path;
  });
  if (commands[0]!.id===commands[1]!.id || !ctx.grant.write.includes(paths[0]!) || !/\.test\./.test(paths[0]!) ||
      ctx.grant.write.includes(paths[1]!) || git(['diff','--name-only',ctx.base,record.sha!,'--',paths[1]!])) throw new Error('unprotected_acceptance');
  const tmp=mkdtempSync('/tmp/sb-replay-'), worktreePath=join(tmp,'candidate');
  try {
    git(['worktree','add','--detach',worktreePath,record.sha!]);
    try {
      const report=await runApprovedTestCommands({worktreePath,commands,criteriaIndices:[0,1],isolatedDeny:[],
        signal:input.signal,requireTapTests:true});
      const after=await computeWorktreeFingerprint(worktreePath);
      check();
      if (!report.overall_passed || report.worktree_dirty || after.dirty || current()!==record.sha || report.candidate_sha!==record.sha ||
          after.fingerprint!==report.worktree_fingerprint || (record.fingerprint && record.fingerprint!==after.fingerprint)) throw new Error('test_conflict');
      save({...record,phase:'tests_confirmed',fingerprint:after.fingerprint});
      return report;
    } finally { git(['worktree','remove',worktreePath]); }
  } finally { rmSync(tmp,{recursive:true,force:true}); }
}
