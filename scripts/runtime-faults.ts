import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, writeFile, readFile, chmod, unlink } from 'node:fs/promises';
import { resolve } from 'node:path';
import postgres from 'postgres';
import { serve } from '@hono/node-server';
import { createApp } from '../src/app.js';
import { connectDatabase } from '../src/db/client.js';
import { migrate } from '../src/db/migrate.js';
import { CollaborationService } from '../src/domain/service.js';
import { AgentRuntime } from '../src/adapter/runtime.js';
import type * as t from '../src/db/schema.js';
const url=process.env.DATABASE_URL;if(!url)throw new Error('DATABASE_URL required');
const schema=`faults_${randomUUID().replaceAll('-','')}`,repo=`faults/${randomUUID()}`,root=resolve(`.switchboard/runtime-faults/${randomUUID()}`);
const admin=postgres(url,{max:1,onnotice:()=>{}});await admin.unsafe(`CREATE SCHEMA "${schema}"`);await migrate(url,schema);
const connection=connectDatabase(url,schema),service=new CollaborationService(connection.db),lead={member:'lead',role:'human' as const,repo};
const token=randomBytes(32).toString('hex');
const server=serve({fetch:createApp({service,credentials:()=>[{member:'fault-client',role:'agent',repo,token_hash:createHash('sha256').update(token).digest('hex'),expires_at:new Date(Date.now()+3600000).toISOString()}]}).fetch,hostname:'127.0.0.1',port:0});if(!server.listening)await new Promise<void>(r=>server.once('listening',r));const address=server.address();assert(address&&typeof address!=='string');
const fake=resolve(root,'fault-client.mjs');await mkdir(root,{recursive:true});
// Deterministic transport peer for fault injection only. This is not model acceptance.
await writeFile(fake,`#!/usr/bin/env node
import {createInterface} from 'node:readline';
import {existsSync} from 'node:fs';
const send=x=>process.stdout.write(JSON.stringify(x)+'\\n');let serial=0,active,thread='fault-thread';
createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line);
 if(m.method==='initialize')send({id:m.id,result:{}});
 if(m.method==='thread/start'||m.method==='thread/resume')send({id:m.id,result:{thread:{id:thread},model:"fixture-model"}});
 if(m.method==='turn/start'){
  const id='turn-'+(++serial);active=id;send({id:m.id,result:{turn:{id,status:'inProgress'}}});
  const text=m.params.input[0].text,board=JSON.parse(text.split('Snapshot:\\n')[1].split('\\nPending updates')[0]);
  if(existsSync(${JSON.stringify(resolve(root,'checkpoint-mode'))})){send({method:'turn/completed',params:{threadId:thread,turn:{id,status:'completed',items:[{type:'agentMessage',text:'Conversation compacted. Continue from the encrypted checkpoint.\\n\\n[checkpoint-ref:test]'}]}}});active=undefined;return;}
  if(existsSync(${JSON.stringify(resolve(root,'empty-mode'))})){send({method:'turn/completed',params:{threadId:thread,turn:{id,status:'completed',items:[]}}});active=undefined;return;}
  const work=board.available_work[0];
  if(work)send({id:'tool-'+serial,method:'item/tool/call',params:{threadId:thread,turnId:id,callId:'claim-'+serial,tool:'switchboard_manage_claim',arguments:{request_id:'00000000-0000-4000-8000-000000000001',operation:'claim',change_id:work.id,expected_version:work.version}}});
  else {send({method:'turn/completed',params:{threadId:thread,turn:{id,status:'completed',items:[]}}});active=undefined;}
 }
 if(m.id==='tool-1' && m.result?.success && existsSync(${JSON.stringify(resolve(root,'finish-claim'))})){
  send({method:'turn/completed',params:{threadId:thread,turn:{id:active,status:'completed',items:[]}}});active=undefined;
 }
 if(m.method==='turn/interrupt'){send({id:m.id,result:{}});if(active){send({method:'turn/completed',params:{threadId:thread,turn:{id:active,status:'interrupted',items:[]}}});active=undefined;}}
});process.stdin.on('end',()=>process.exit());
`,{mode:0o700});await chmod(fake,0o700);
let adapter: AgentRuntime|undefined, running: Promise<unknown>|undefined;
const wait=async(predicate:()=>Promise<boolean>)=>{const deadline=Date.now()+15000;while(Date.now()<deadline){if(await predicate())return;await new Promise(r=>setTimeout(r,100));}throw new Error('Fault assertion timed out');};
try {
  const write=async<T>(action:Parameters<CollaborationService['execute']>[1],args:Record<string,unknown>)=>service.execute(lead,action,{request_id:randomUUID(),...args}) as Promise<T>;
  const {project:p}=await write<{project:typeof t.projects.$inferSelect}>('switchboard_manage_project',{operation:'create',title:'Fault fixture'});
  let {goal:g}=await write<{goal:typeof t.goals.$inferSelect}>('switchboard_register_goal',{project_id:p.id,title:'Long task',objective:'Transport fault fixture',acceptance:['Remain unfinished'],plan_state:'ready'});
  await write('switchboard_start_work',{goal_id:g.id,title:'Long task',agent_type:'fixture',mode:'propose',task_acceptance:['Remain unfinished'],goal_criteria_indices:[0]});
  const config={url:`http://127.0.0.1:${address.port}/mcp`,token,projectId:p.id,cwd:root,journal:resolve(root,'journal.json'),binary:fake,pollMs:100,heartbeatMs:300,maxTurns:5,maxMinutes:1};
  adapter=new AgentRuntime(config);running=adapter.run();
  await wait(async()=>Boolean((await service.project(lead,p.id)).changes[0]?.claim));
  let board=await service.project(lead,p.id);const sessionId=board.changes[0]!.claim!.session_id,leaseId=board.changes[0]!.claim!.id;
  assert.equal(board.changes[0]?.model_name, 'fixture-model');
  await connection.client`UPDATE work_claims SET expires_at=now()+interval '2 seconds' WHERE id=${leaseId}`;
  await wait(async()=>Date.parse((await service.project(lead,p.id)).changes[0]!.claim?.expires_at??'0')>Date.now()+300000);
  console.log('✓ Simulated long inference does not block real SDK heartbeat and lease renewal');
  await assert.rejects(new AgentRuntime(config).run(),/Another process owns/);
  ({goal:g}=await write<{goal:typeof g}>('switchboard_manage_goal',{goal_id:g.id,expected_version:g.version,plan_state:'paused'}));
  await wait(async()=>(await service.project(lead,p.id)).reliability.stop_controls.some(s=>s.version===g.version&&s.outcome==='stopped'));
  await wait(async()=>!(await service.project(lead,p.id)).changes[0]!.claim);
  board=await service.project(lead,p.id);assert.equal(board.changes[0]!.status,'probable');
  assert.equal(board.reliability.runtimes.find(r=>r.session_id===sessionId)!.state,'waiting');
  adapter.stop();await running;
  const previous=JSON.parse(await readFile(config.journal,'utf8'));assert(previous.thread_id);assert.equal(previous.owner_pid,0);
  adapter=new AgentRuntime(config);running=adapter.run();
  await wait(async()=>(await service.project(lead,p.id)).reliability.runtimes.some(r=>r.session_id===sessionId&&r.epoch===2));
  adapter.stop();await running;
  const recovered=JSON.parse(await readFile(config.journal,'utf8'));assert.equal(recovered.thread_id,previous.thread_id);
  console.log('✓ Plan pause interrupts the controlled transport turn, records separate stop feedback, releases responsibility and preserves unfinished work');
  console.log('✓ Duplicate local owner rejected; restart resumes same thread/session with new server epoch and kernel lock recovery');
  ({goal:g}=await write<{goal:typeof g}>('switchboard_manage_goal',{goal_id:g.id,expected_version:g.version,plan_state:'ready'}));
  const lossConfig={...config,journal:resolve(root,'loss-journal.json')};
  adapter=new AgentRuntime(lossConfig);running=adapter.run();void running.catch(()=>{});
  await wait(async()=>{try{return Boolean(JSON.parse(await readFile(lossConfig.journal,'utf8')).lease);}catch{return false;}});
  const loss=JSON.parse(await readFile(lossConfig.journal,'utf8'));
  await connection.client`UPDATE work_claims SET expires_at=now()-interval '1 second' WHERE id=${loss.lease.id}`;await service.maintain();
  await assert.rejects(running,/Responsibility lease lost/);
  assert.equal((await service.project(lead,p.id)).reliability.runtimes.find(r=>r.session_id===loss.session_id)!.state,'error');
  console.log('✓ Responsibility loss interrupts inference and closes runtime as error instead of silently continuing');

  // After a claim: post-turn heartbeat and initial verification succeed.
  // Fail only at the last heartbeat before turn 2, and keep the network down.
  const finishClaim = resolve(root, 'finish-claim');
  await writeFile(finishClaim, 'enabled');
  const originalContext = service.context.bind(service);
  let probes = 0;
  service.context = async (...args) => {
    if (++probes >= 3) throw new Error('Injected lease verification outage');
    return originalContext(...args);
  };
  const outageConfig = { ...config, heartbeatMs: 30000, journal: resolve(root, 'outage-journal.json') };
  adapter = new AgentRuntime(outageConfig);
  running = adapter.run();
  await wait(async () => probes >= 4);
  adapter.stop();
  await running;
  service.context = originalContext;
  await unlink(finishClaim);
  assert.equal(JSON.parse(await readFile(outageConfig.journal, 'utf8')).turns, 1);
  console.log('✓ A failed pre-turn lease check prevents the second inference turn');

  await writeFile(resolve(root,'checkpoint-mode'),'enabled');
  const checkpointConfig={...config,journal:resolve(root,'checkpoint-journal.json')};
  adapter=new AgentRuntime(checkpointConfig);running=adapter.run();
  await assert.rejects(running,/external compaction checkpoint/);
  const checkpoint=JSON.parse(await readFile(checkpointConfig.journal,'utf8'));
  assert.equal(checkpoint.turns,1,'Checkpoint-only replies must not trigger another inference turn');
  assert.equal(checkpoint.runtime.state,'error');assert.equal(checkpoint.owner_pid,0);
  console.log('✓ Checkpoint-only model reply closes as error after one turn instead of repeatedly consuming inference');

  await unlink(resolve(root,'checkpoint-mode'));
  await writeFile(resolve(root,'empty-mode'),'enabled');
  const emptyConfig={...config,journal:resolve(root,'empty-journal.json')};
  adapter=new AgentRuntime(emptyConfig);running=adapter.run();
  await assert.rejects(running,/No Switchboard tool calls in two consecutive turns/);
  const empty=JSON.parse(await readFile(emptyConfig.journal,'utf8'));
  assert.equal(empty.turns,2);assert.equal(empty.runtime.state,'error');
  console.log('✓ Eligible work with two tool-free turns stops instead of silently exhausting the full budget');

}finally{
  adapter?.stop();await running?.catch(()=>{});await new Promise<void>(r=>server.close(()=>r()));await connection.client.end({timeout:2});await admin.unsafe(`DROP SCHEMA "${schema}" CASCADE`);await admin.end({timeout:2});
}
