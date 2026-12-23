import assert from 'node:assert/strict';
import { randomUUID,randomBytes,createHash } from 'node:crypto';
import { mkdir,mkdtemp,rm,writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serve } from '@hono/node-server';
import { chromium } from 'playwright';
import { createApp } from '../src/app.js';
import { connectDatabase } from '../src/db/client.js';
import { migrate } from '../src/db/migrate.js';
import { CollaborationService } from '../src/domain/service.js';
import * as t from '../src/db/schema.js';
import { writeConnection } from '../src/client/connection.js';
import { receiveAdminControl } from '../src/client/admin-control.js';
import { defineAcceptance } from '../src/domain/acceptance.js';
import { markControlCommandOutcome } from '../src/orchestration/journal.js';
import { loadRunJournal, orchestrationRunJournalSchema, readPendingControlCommands, saveRunJournal } from '../src/orchestration/journal.js';
import { createDefaultOrchestrationConfig, resolveOrchestrationConfigPath } from '../src/orchestration/config.js';

const url=process.env.DATABASE_URL!;
if (!url) throw new Error('DATABASE_URL required');
const schema='admin_'+randomUUID().replaceAll('-','');
const {client,db}=connectDatabase(url,schema);
const service=new CollaborationService(db);
const secret=()=>randomBytes(32).toString('hex');
const admin=secret(), agent=secret(), other=secret();
const repo='test/'+randomUUID();
const actor={role:'agent' as const,repo,member:'agent'};
const root=await mkdtemp(join(tmpdir(),'admin-test-'));
const state=await mkdtemp(join(tmpdir(),'admin-state-'));
const app=createApp({service,soloRoot:root,soloState:state,credentials:()=>[admin,agent,other].map(token=>({
  repo, member:token===agent?'agent':'operator',role:token===agent?'agent':'human',local_admin:token===admin,
  expires_at:new Date(Date.now()+600000).toISOString(),token_hash:createHash('sha256').update(token).digest('hex'),
}))});
const server=serve({fetch:app.fetch,port:0,hostname:'127.0.0.1'});
const browser=await chromium.launch({executablePath:process.env.SWITCHBOARD_CHROMIUM_PATH});
try {
  await client.unsafe('create schema '+schema);
  await migrate(url,schema);
  await migrate(url,schema);
  const addr=server.address();
  assert(addr && typeof addr!=='string');
  const origin='http://127.0.0.1:'+addr.port;
  const context=await browser.newContext({viewport:{width:1440,height:860}});
  const page=await context.newPage();
  page.setDefaultTimeout(5000);
  const errors:string[]=[];
  page.on('pageerror',e=>errors.push(e.message));
  page.on('response',r=>{ if(r.status()>=500) errors.push(r.url()); });
  const api=origin+'/api/v1/local/admin';
  for (const route of ['/health','/ready']) assert.equal((await page.request.get(origin+route)).status(),200);
  assert.equal((await page.request.get(api)).status(),401);
  for (const token of [other,admin]) {
    assert.equal((await page.request.post(origin+'/auth/login',{data:{token}})).status(),200);
    assert.equal((await page.request.get(api,{headers:{origin}})).status(),403);
    if (token===other) assert.equal((await page.request.get(origin+'/api/v1/local/session',{headers:{origin}})).status(),403);
  }
  const csrf=(await (await page.request.get(origin+'/api/v1/local/session',{headers:{origin}})).json()).data.csrf_token;
  const headers={origin,'X-CSRF-Token':csrf};
  const post=async(path:string,data:unknown,status=200)=>{
    const res=await page.request.post(api+'/'+path,{headers,data});
    const json=await res.json();
    assert.equal(res.status(),status,JSON.stringify(json.error));
    return json.data;
  };
  await page.goto(origin+'/admin');
  const click=(name:string)=>page.getByRole('button',{name,exact:true}).first().click();
  const fill=(name:string,text:string)=>page.getByLabel(name,{exact:true}).fill(text);
  const save=async()=>{ await click('保存'); await page.locator('dialog').waitFor({state:'hidden'}); };
  await click('＋ 新建项目'); await fill('名称','支付网关'); await save();
  await click('新建需求'); await fill('名称','兼容旧版调用'); await fill('目标','平滑升级接口'); await fill('验收条件（每行一项）','旧客户端验证通过'); await save();
  await click('新建任务'); await fill('名称','接口测试'); await save();
  await click('编辑'); await fill('名称','验证新版退款接口的兼容性'); await save();
  await page.getByText('验证新版退款接口的兼容性',{exact:true}).waitFor();
  const [work]=await db.select().from(t.changes);
  assert(work);
  const task={kind:'task',ids:[work.id]};
  const preview=await post('lifecycle',{...task,op:'preview'});
  assert(!preview.blocked);
  const claim=await service.execute(actor,'switchboard_manage_claim',{request_id:randomUUID(),operation:'claim',change_id:work.id,
    expected_version:work.version,agent_type:'fixture'}) as {claim:typeof t.claims.$inferSelect};
  await post('lifecycle',{...task,op:'delete',signature:preview.signature},409);
  await client`update work_claims set expires_at=now()-interval '1 minute' where id=${claim.claim.id}`;
  assert.equal((await post('action',{op:'clean',project:work.project_id})).expired_claims,1);
  await post('lifecycle',{...task,op:'delete',signature:preview.signature},409);
  const cross=await service.execute({...actor,role:'human',repo:'other'},'switchboard_manage_project',{
    operation:'create',title:'不可访问',request_id:randomUUID()}) as {project:{id:string}};
  await post('lifecycle',{kind:'project',ids:[cross.project.id],op:'preview'},404);
  await mkdir('.switchboard/screenshots',{recursive:true});
  await click('删除');
  await page.getByText(/不会删除本地代码/).waitFor();
  await page.screenshot({path:'.switchboard/screenshots/admin-delete.png'});
  await click('移入回收站');
  await page.locator('dialog').waitFor({state:'hidden'});
  assert.equal((await db.select().from(t.changes)).length,0);
  await assert.rejects(service.execute(actor,'switchboard_manage_claim',{request_id:randomUUID(),operation:'claim',change_id:work.id,expected_version:work.version}));
  await click('回收站'); await click('恢复'); await click('确认恢复');
  await page.locator('dialog').waitFor({state:'hidden'});
  assert.equal((await db.select().from(t.changes)).length,1);
  await click('操作日志'); await page.getByText('admin.task.restored').waitFor();
  console.log('✓ 本机权限、跨仓隔离、CRUD、活动认领与过期清理、预览并发、回收恢复、审计');
  const project=work.project_id;
  const run={id:randomUUID(),repo,change_id:work.id,project_id:project,goal_id:work.goal_id,initiator_member:actor.member,task_definition_version:work.definition_version,
    state:'waiting_input',template:'standard',base_sha:'a'.repeat(40),waiting_reason:'是否保留旧接口？'};
  await db.insert(t.workflowRuns).values(run);
  await db.insert(t.workflowSteps).values({id:randomUUID(),run_id:run.id,project_id:project,phase:'code_review',attempt:1,
    role:'review',provider_id:'fixture',runtime_kind:'mock',requested_model:'mock',status:'completed',started_at:new Date().toISOString(),
    task_definition_version:work.definition_version,
    artifact_summary:{verdict:'needs_input',summary:'旧版客户端仍使用原接口，直接下线会影响退款。建议先留出迁移时间。',decision_options:[
      {kind:'minimal',label:'保留旧接口一个版本',impact:'避免中断旧客户端退款，短期需维护两套接口。'},
      {kind:'revise',label:'本次升级同步下线',impact:'减少维护成本，需要先完成客户端迁移。'}]}});
  const decision=randomUUID();
  await db.insert(t.decisions).values({id:decision,repo,project_id:project,question:'退款记录需要保留多久？',context:'需明确对账导出的时间范围。',
    category:'product_behavior',urgency:'blocking',status:'needs_input',authority:'goal_boundary',raised_by:actor.member,recommendation:'一年',
    options:['一年','三年'].map(label=>({id:randomUUID(),label,description:'可导出最近'+label+'记录',pros:[],cons:[]}))});
  await db.insert(t.decisionImpacts).values({decision_id:decision,project_id:project,change_id:work.id});
  await click('管理总览');
  await page.getByText('退款记录需要保留多久？').waitFor();
  await page.mouse.move(0,0);
  const theme=async (mode:string)=>{
    await page.locator('[data-theme-choice="'+mode+'"]').click();
    await page.locator('html[data-theme="'+mode+'"]').waitFor();
    await page.mouse.move(0,0);
  };
  await theme('dark');
  await page.setViewportSize({width:1440,height:900});
  await page.reload();
  await page.getByText('退款记录需要保留多久？').waitFor();
  assert.equal(await page.locator('html').getAttribute('data-theme'),'dark');
  await page.screenshot({path:'.switchboard/screenshots/admin-overview-dark.png',fullPage:true});
  for (const width of [980,768,390,320]) {
    await page.setViewportSize({width,height:844});
    assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth &&
      [...document.querySelectorAll('.admin-scroll,.topbar')].every(n=>n.scrollWidth<=n.clientWidth)),'管理总览溢出 '+width);
    await page.locator('#menu').click();
    await page.locator('nav [data-view=project]').waitFor();
    assert.equal(await page.locator('#admin-link').getAttribute('aria-current'),'page');
    assert.equal(await page.locator('nav [data-view=overview]').count(),0);
    await page.keyboard.press('Escape');
    assert(await page.locator('#menu').evaluate(e=>e===document.activeElement));
    if(width===390) {
      await page.locator('#menu').blur();
      await page.screenshot({path:'.switchboard/screenshots/admin-mobile-dark.png',fullPage:true});
      await theme('light');
      await page.screenshot({path:'.switchboard/screenshots/admin-mobile.png',fullPage:true});
    }
  }
  await page.setViewportSize({width:1440,height:900});
  await theme('light');
  await page.screenshot({path:'.switchboard/screenshots/admin-overview.png',fullPage:true});
  await page.locator('.distribution[data-status=business]').click();
  await page.locator('#decision-tabs [aria-pressed=true]').filter({hasText:'需要我决定'}).waitFor();
  await click('待我处理');
  await page.getByRole('button',{name:'查看问题',exact:true}).waitFor();
  await page.mouse.move(0,0);
  await page.screenshot({path:'.switchboard/screenshots/admin-inbox.png'});
  await click('处理决策');
  await page.getByLabel('选择方案').selectOption({label:'一年'});
  await click('提交决定');
  await page.locator('dialog').waitFor({state:'hidden'});
  assert.equal((await db.select().from(t.decisions))[0]?.status,'human_resolved');
  assert.equal((await db.select().from(t.workflowRuns))[0]!.state,'waiting_input');
  const observer=await page.context().newPage();
  await observer.goto(origin+'/admin?run='+run.id);
  await observer.getByRole('button',{name:'查看问题',exact:true}).waitFor();
  const target={project,run:run.id};
  const inspect=()=>post('decision',{...target,op:'inspect'});
  const first=await inspect();
  const staleDecision={...target,revision:first.revision,turn:first.turn};
  await post('decision',{...staleDecision,op:'answer',text:'继续',dispatch:true},409);
  await post('decision',{...staleDecision,project:cross.project.id,op:'inspect',revision:undefined,turn:undefined},404);
  await post('control',{...target,revision:first.revision,action:'resume',answer:'继续'},409);
  await click('查看问题');
  const card=page.locator('dialog.run-decision');
  const closeCard=async()=>{await card.getByRole('button',{name:'关闭'}).click();await card.waitFor({state:'detached'});};
  await card.getByText(/未检测到可接收/).waitFor();
  await click('稍后处理');
  await card.getByText(/已暂缓，未派发/).waitFor();await closeCard();
  await post('decision',{...staleDecision,op:'answer',text:'过期窗口',dispatch:false},409);
  await page.getByRole('button',{name:'已记录 1'}).click();
  await click('查看问题');
  await card.locator('.choice').first().click();
  assert.equal(await card.locator('textarea').first().inputValue(),'保留旧接口一个版本');
  await page.screenshot({path:'.switchboard/screenshots/admin-decision-offline.png'});
  await page.setViewportSize({width:390,height:844});
  assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth &&
    [...document.querySelectorAll('dialog')].every(d=>d.scrollWidth<=d.clientWidth)));
  await page.setViewportSize({width:1280,height:800});
  await card.locator('textarea').first().fill('保留旧接口，再复审');
  await click('只记录决定');await card.getByText(/已记录决定，未启动/).waitFor();await closeCard();
  assert.equal((await client`select * from admin_commands`).length,0);
  assert.equal((await db.select().from(t.workflowRuns))[0]!.state,'waiting_input');
  const conn={version:1 as const,project_id:project,server_url:origin+'/mcp',repo,member:actor.member,token_env_var:'SWITCHBOARD_FIXTURE_TOKEN'};
  writeConnection(root,conn);
  const at=new Date().toISOString();
  const journal=orchestrationRunJournalSchema.parse({member:conn.member,repo,project_id:project,server_url:conn.server_url,run_id:run.id,version:1,goal_id:run.goal_id,
    change_id:work.id,template:run.template,state:run.state,run_epoch:1,control_version:1,requirement_version:1,base_sha:run.base_sha,
    started_at:at,updated_at:at,server_registered:true,task_definition_version:work.definition_version});
  saveRunJournal(root,journal);
  assert.equal((await page.request.post(origin+'/executor/control',{headers:{authorization:'Bearer '+admin},data:{op:'poll',project}})).status(),403);
  assert.equal(await receiveAdminControl(root,agent,conn,false),undefined);
  const ready={id:run.id,epoch:1,cv:1,candidate:null,goal:1,task:work.definition_version,state:'waiting_input',ask:true};
  const exchange=async(data:object,status=200)=>{
    const res=await page.request.post(origin+'/executor/control',{headers:{authorization:'Bearer '+agent},data:{project,...data}});
    assert.equal(res.status(),status);return (await res.json()).data;
  };
  assert.equal((await inspect()).online,true);
  await exchange({op:'poll',ready:[ready]});
  await click('查看问题');await card.getByText('先问问 AI').click();
  await card.getByLabel('追问内容').fill('还有谁在使用？');await click('发送只读追问');
  await card.getByText(/只读追问，不恢复/).waitFor();
  const [ask]=await exchange({op:'poll',ready:[ready]});
  assert.equal((await exchange({op:'take',id:ask.id})).action,'ask');
  await exchange({op:'ack',id:ask.id,result:'delivered',reply:'旧版客户端还在使用，外部调用情况尚未核实。'});
  await exchange({op:'ack',id:ask.id,result:'delivered',reply:'旧回执'},409);
  await card.locator('.dc-pair').getByText(/旧版客户端还在使用/).waitFor();
  assert.equal((await inspect()).answer,'保留旧接口，再复审');
  assert.equal(readPendingControlCommands(root,run.id).length,0);
  await page.setViewportSize({width:1440,height:980});
  await page.screenshot({path:'.switchboard/screenshots/admin-reply.png'});
  await observer.getByRole('button',{name:'暗色',exact:true}).click();
  await page.locator('html[data-theme=dark]').waitFor();
  assert(await card.locator('.choice').first().evaluate(e=>getComputedStyle(e).backgroundColor===getComputedStyle(e.closest('dialog')!).backgroundColor));
  assert.equal(await card.locator('textarea').first().inputValue(),'保留旧接口，再复审');
  await page.screenshot({path:'.switchboard/screenshots/admin-reply-dark.png'});
  await observer.getByRole('button',{name:'亮色',exact:true}).click();
  await page.locator('html[data-theme=light]').waitFor();
  await click('交给原执行端复审');await card.getByText('撤回指令').waitFor();await closeCard();
  await observer.getByRole('button',{name:'刷新'}).click();
  await observer.getByRole('button',{name:'撤回',exact:true}).click();
  await observer.getByRole('button',{name:'确认撤回'}).click();await observer.locator('dialog').waitFor({state:'hidden'});
  await observer.close();
  const saved=await inspect();
  const send={...target,revision:saved.revision,turn:saved.turn,op:'send'};
  await post('decision',send);
  await client`update admin_commands set expires_at=now()-interval '1 second' where status='pending'`;
  const expired=await inspect();assert.equal(expired.answer,'保留旧接口，再复审');
  await post('decision',{...send,turn:expired.turn});
  await post('decision',{...send,turn:expired.turn},409);
  assert.equal(await receiveAdminControl(root,agent,conn,false),'delivered');
  assert.equal(await receiveAdminControl(root,agent,conn,false),undefined);
  assert.equal(readPendingControlCommands(root,run.id)[0]?.admin_reply,'保留旧接口，再复审');
  assert.equal((await inspect()).status,'delivered');
  assert.equal((await inspect()).answer,'保留旧接口，再复审');
  assert.equal((await db.select().from(t.workflowRuns))[0]!.state,'waiting_input');
  const projectTarget={kind:'project',ids:[project]};
  assert((await post('lifecycle',{...projectTarget,op:'preview'})).blocked);
  await client`update workflow_runs set state='cancelled' where id=${run.id}`;
  const drop=async(target:{kind:string;ids:string[]})=>{
    const {blocked,signature}=await post('lifecycle',{...target,op:'preview'});
    assert.equal(blocked,false);
    await post('lifecycle',{...target,op:'delete',signature});
  };
  await drop(task);
  await drop(projectTarget);
  const trash=(await (await page.request.get(api+'?view=trash',{headers})).json()).data.items as {id:string;info:{group:string}}[];
  const restore=(target:typeof task,status=200)=>post('lifecycle',{...target,op:'restore',
    groups:target.ids.map(id=>trash.find(r=>r.id===id)!.info.group)},status);
  await restore(task,409);
  await restore(projectTarget);
  assert.equal((await db.select().from(t.changes)).length,0);
  await restore(task);
  const batch=Array.from({length:26},(_,i)=>({...work,id:randomUUID(),title:'批量清理 '+i}));
  await db.insert(t.changes).values(batch);
  await click('任务管理');
  await page.getByLabel('搜索',{exact:true}).fill('批量清理'); await click('搜索');
  await page.getByText(/共 26 项/).waitFor(); await click('下一页');
  await page.getByText(/第 2 页/).waitFor();
  assert.equal(await page.locator('.row').count(),1);
  await click('上一页'); await page.getByText(/第 1 页/).waitFor();
  await page.getByLabel('全选本页').check(); await click('批量删除'); await click('移入回收站');
  await page.getByText(/共 1 项/).waitFor();
  console.log('✓ 统一待办、模型推荐、同身份执行端入队、防重放、嵌套恢复、分页和批量删除');
  const fixture=async(state:'implementing'|'failed'|'paused')=>{
    const item={...work,id:randomUUID(),title:'控制测试 '+state};
    const id=randomUUID();
    await db.insert(t.changes).values(item);
    await db.insert(t.workflowRuns).values({...run,id,state,change_id:item.id,waiting_reason:null});
    saveRunJournal(root,{...journal,run_id:id,change_id:item.id,state,allowed_write_paths:['src'],owner_pid:state==='implementing'?process.pid:0});
    const [row]=await client`select xmin::text revision from workflow_runs where id=${id}`;
    return {project,run:id,revision:row!.revision};
  };
  const pause=await fixture('implementing');
  await post('control',{...pause,action:'pause'},202);
  const [pending]=await client`select id from admin_commands where run_id=${pause.run}`;
  await post('control',{...pause,action:'withdraw',command:pending!.id},202);
  assert.equal(await receiveAdminControl(root,agent,conn,false),undefined);
  await post('control',{...pause,action:'pause'},202);
  await post('control',{...pause,action:'pause'},409);
  assert.equal(await receiveAdminControl(root,agent,conn,false),'delivered');
  assert.equal(readPendingControlCommands(root,pause.run)[0]?.action,'pause');
  const cancel=await fixture('paused');
  await post('control',{...cancel,action:'cancel'},202);
  await writeFile(resolveOrchestrationConfigPath(root),JSON.stringify({...createDefaultOrchestrationConfig(),enabled:true}));
  await promisify(execFile)(process.execPath,['--import','tsx','scripts/client-controls.ts','--once','--cwd',root,'--server',conn.server_url],
    {env:{...process.env,SWITCHBOARD_ORCH_NO_SPAWN:'1',SWITCHBOARD_AGENT_TOKEN:agent}});
  assert.equal(loadRunJournal(root,cancel.run)?.state,'cancelling');
  assert.equal((await client`select state from workflow_runs where id=${cancel.run}`)[0]!.state,'paused');
  const retry=await fixture('failed');
  await post('control',{...retry,action:'retry'},202);
  const failed=loadRunJournal(root,retry.run)!;
  assert((await post('lifecycle',{...task,ids:[failed.change_id],op:'preview'})).blocked);
  assert.equal(await receiveAdminControl(root,agent,conn,false),'delivered');
  const [retried]=await client`select replacement from admin_commands where run_id=${retry.run}`;
  const replacement=loadRunJournal(root,retried!.replacement)!;
  assert.equal(replacement.state,'queued');
  assert.equal(replacement.change_id,failed.change_id);
  assert.deepEqual(replacement.allowed_write_paths,['src']);
  assert.equal(loadRunJournal(root,retry.run)?.state,'failed');
  const stale=await fixture('paused');
  await post('control',{...stale,action:'resume'},202);
  await client`update workflow_runs set control_version=control_version+1 where id=${stale.run}`;
  assert.equal(await receiveAdminControl(root,agent,conn,false),undefined);
  assert.equal((await client`select status from admin_commands where run_id=${stale.run}`)[0]!.status,'expired');
  // Simulated cancellation report. No real worker or provider runs in this suite.
  const git=async(...args:string[])=>(await promisify(execFile)('git',args,{cwd:root})).stdout.trim();
  await git('init','-b','main');
  await writeFile(join(root,'.gitignore'),'.switchboard/\n');
  await git('add','.gitignore');
  await git('-c','user.name=fixture','-c','user.email=test@example.com','commit','-m','fixture');
  const baseSha=await git('rev-parse','HEAD');
  const item={...work,id:randomUUID(),title:'受控重做测试',acceptance_contract:defineAcceptance(['边界验证'],'仅交付本地候选',undefined,['src'])!};
  await db.insert(t.changes).values(item);
  const redoRun=randomUUID(),budget=createDefaultOrchestrationConfig().budgets;
  await db.insert(t.workflowRuns).values({...run,id:redoRun,change_id:item.id,base_sha:baseSha,waiting_reason:'缺少历史证据',budget});
  const original={...journal,run_id:redoRun,change_id:item.id,base_sha:baseSha,budget,allowed_write_paths:['src'],
    prohibited_changes:['no_push','no_merge'],acceptance_contract:item.acceptance_contract,waiting_reason:'缺少历史证据'};
  saveRunJournal(root,original);
  const redoTarget={project,run:redoRun};
  const redoInfo=()=>post('decision',{...redoTarget,op:'inspect'});
  const advance=async(op:string,status=200)=>{
    const {turn,revision}=await redoInfo();return post('decision',{...redoTarget,turn,revision,op},status);
  };
  await receiveAdminControl(root,agent,conn,false);
  const before=await redoInfo();assert.equal(before.issue,'history');
  await post('decision',{...redoTarget,turn:before.turn,revision:before.revision,op:'answer',text:'确认通过',dispatch:true},409);
  await advance('redo',409);
  const stopping=await advance('prepare_redo');
  assert.equal(await receiveAdminControl(root,agent,conn,false),'delivered');
  await advance('redo',409);
  const stopped=loadRunJournal(root,redoRun)!;
  assert.equal(stopped.state,'cancelling');
  markControlCommandOutcome(root,redoRun,stopping.command,'applied','模拟已确认停止');
  saveRunJournal(root,{...stopped,state:'cancelled',server_cancel_confirmed:true,pending_server_cancel:null});
  await client`update workflow_runs set state='cancelled',control_version=${stopped.control_version} where id=${redoRun}`;
  await advance('redo',409);
  await receiveAdminControl(root,agent,conn,false);
  await advance('redo');
  await writeFile(resolveOrchestrationConfigPath(root),JSON.stringify({...createDefaultOrchestrationConfig(),enabled:true,budgets:{...budget,max_minutes:99}}));
  assert.equal(await receiveAdminControl(root,agent,conn,false),'rejected');
  await writeFile(resolveOrchestrationConfigPath(root),JSON.stringify({...createDefaultOrchestrationConfig(),enabled:true}));
  await advance('redo');
  assert.equal(await receiveAdminControl(root,agent,conn,false),'delivered');
  const redo=await redoInfo();assert(redo.replacement);
  const replay=loadRunJournal(root,redo.replacement)!;
  assert.equal(replay.state,'queued');assert.deepEqual(replay.allowed_write_paths,['src']);
  assert.deepEqual(replay.redo_guard,{base:baseSha,task:item.definition_version});
  assert.equal(loadRunJournal(root,redoRun)?.state,'cancelled');
  await advance('redo',409);
  console.log('✓ 历史证据不可文字放行，停止前禁止重做；预算变化拒绝，原范围新建运行且不重放');
  console.log('✓ 撤回、暂停、独立接收端取消、失败重试限域、过期命令隔离、双标签刷新');
  const intent={request_id:randomUUID(),project_id:project,conversation_key:randomUUID(),intent_key:randomUUID(),
    title:'旧对话上报',objective:'删除后不可自动复活',acceptance:['保持删除']};
  const started=await service.execute(actor,'switchboard_begin_work',intent) as {change:t.Change;session_id:string};
  await drop({kind:'goal',ids:[started.change.goal_id]});
  await assert.rejects(service.execute(actor,'switchboard_begin_work',intent),{code:'DELETED'});
  await assert.rejects(service.execute(actor,'switchboard_begin_work',{...intent,request_id:randomUUID()}),{code:'DELETED'});
  await assert.rejects(service.execute(actor,'switchboard_report_progress',{request_id:randomUUID(),session_id:started.session_id,
    change_id:started.change.id,expected_version:started.change.version,status:'implementing',summary:'旧进度'}),{code:'CHANGE_NOT_FOUND'});
  assert(!(await service.project(actor,project)).changes.some(r=>r.id===started.change.id));
  console.log('✓ 同请求重放、新请求复用原意图、旧会话进度上报均不会复活已删除的工作');
  assert.deepEqual(errors,[]);
} finally {
  await browser.close(); server.close();
  await client.unsafe('drop schema if exists '+schema+' cascade');
  await client.end(); await rm(root,{recursive:true,force:true});
  await rm(state,{recursive:true,force:true});
}
