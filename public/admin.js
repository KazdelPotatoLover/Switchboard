import { replyChoices } from '/graph.js';
import { icon, initAppearance } from '/canvas-renderer.js';
initAppearance();
const $ = id => document.getElementById(id);
const names = { overview:'管理总览', project:'项目', goal:'需求', task:'任务', inbox:'待我处理', run:'执行记录', trash:'回收站', audit:'操作日志' };
const labels = { dispatching:'客户端已领取，等待回执',withdraw:'撤回',active:'启用', archived:'已归档', backlog:'待办', ready:'就绪', paused:'已暂停', cancelled:'已取消',
  probable:'准备中', implementing:'执行中', verifying:'验证中', completed:'已完成', abandoned:'已放弃', failed:'失败',
  waiting_input:'等待回复', recovery_required:'需核查', needs_input:'需要决策', cancelling:'取消中', queued:'排队中',
  planning:'规划中', plan_review:'方案审查', testing:'测试中', code_review:'代码审计', repairing:'返修中', finalizing:'收尾中',
  pause:'暂停', resume:'继续', cancel:'取消运行', retry:'重试', pending:'等待客户端接收', delivered:'已交接，运行状态以执行器上报为准',
  rejected:'已拒绝', expired:'已过期', withdrawn:'已撤回', ...names };
let base, csrf, accounts, folder, data, view = 'overview', page = 1, serial = 0;
const selected = new Set();
let cards, bucket='attention';
const buckets={attention:'待我处理',business:'需要我决定',permission:'需要我授权',working:'AI 与交接进度',fault:'执行异常',saved:'已记录',all:'全部'};
function itemLabel(r) {
  if (!cards || !r.info.bucket) return labels[r.state]??r.state;
  if (r.info.bucket==='saved') return ({hold:'保留结果',defer:'已暂缓',answer:'已决定'})[r.info.choice];
  return r.info.bucket==='working' ? (r.info.command?.uncertain?'回执待核查':r.state==='waiting_input'?'交接中':labels[r.state]??r.state) : buckets[r.info.bucket];
}
const date = value => new Date(value).toLocaleString('zh-CN',{hour12:false});
function el(tag, text, cls) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (cls) node.className = cls;
  return node;
}
function button(text, action, cls='secondary') {
  const b = el('button',text,cls);
  b.type = 'button';
  b.onclick = async () => {
    b.disabled = true;
    try { await action(); } catch (e) { showError(e); } finally { b.disabled = false; }
  };
  return b;
}
function showError(error) {
  $('notice').className = 'problem';
  ($('sheet').open ? $('problem') : $('notice')).textContent = error.message;
}
async function api(path, body, method = body ? 'POST':'GET', targetFolder = folder) {
  const headers = {};
  if (csrf) headers['X-CSRF-Token'] = csrf;
  if (targetFolder) headers['X-Admin-Folder'] = targetFolder;
  if (body) headers['Content-Type'] = 'application/json';
  const response = await fetch(path,{method,headers,body:body ? JSON.stringify(body):undefined});
  if (response.status === 401 || response.status === 403 && !csrf) {
    $('sheet').close();
    $('workspace-admin').hidden = true;
    throw new Error('请返回协作看板登录，使用本机管理员或项目所有者身份进入。');
  }
  const result = await response.json();
  if (!response.ok) throw new Error(result.error?.message ?? '请求失败，请刷新后重试');
  return result.data;
}
const action = (d,row) => api(base + '/action',d,'POST',folder || row?.folder);
function options(node, entries, value) {
  node.replaceChildren(...entries.map(([key,label]) => new Option(label,key)));
  if (entries.some(([key]) => key === value)) node.value = value;
}
function navigate(target, category='attention') {
  view = target;
  bucket=category;
  if (view==='overview') $('project').value='';
  $('query').value = $('state').value = '';
  page = 1;
  return load();
}
async function load(quiet=false) {
  const seq = ++serial;
  const params = new URLSearchParams({view,page,q:$('query').value,state:$('state').value});
  if (cards && view==='inbox') params.set('bucket',bucket);
  if ($('project').value) params.set('project',$('project').value);
  if (!quiet) {
    $('notice').className = '';
    $('notice').textContent = '正在读取…';
    $('workspace-admin').hidden = true;
  }
  try {
    const result = await api(base + '?' + (view==='overview'?'view=inbox':params));
    if (seq !== serial || quiet && $('sheet').open) return;
    data = result;
    data.items ??= [];
    if (!data.items.length && page > 1) { page--; return load(); }
    $('notice').textContent = '';
    $('workspace-admin').hidden = false;
    render();
  } catch (error) { if (seq === serial) showError(error); }
}
function sheet(title, submit, saveText='保存') {
  const form = $('editor');
  const problem = el('div', '', 'problem');
  problem.id='problem';
  problem.setAttribute('role','alert');
  const heading = el('h2',title);
  heading.id='sheet-title';
  const body = el('div');
  body.className='fields';
  const area = el('div',undefined,'buttons');
  area.append(button('关闭',()=>$('sheet').close()));
  const save = el('button',saveText,'primary');
  save.type='submit';
  if (submit) area.append(save);
  form.replaceChildren(heading,body,problem,area);
  form.onsubmit = async e => {
    e.preventDefault();
    if (save.disabled || !submit) return;
    save.disabled = true;
    try {
      const note = await submit();
      $('sheet').close();
      await load();
      if (note) $('notice').textContent = note;
    } catch(error) { problem.textContent = error.message; } finally { save.disabled = false; }
  };
  $('sheet').showModal();
  return body;
}
function field(body,title,value='',type='input',required=true) {
  const label = el('label',title);
  const node = el(type);
  node.value=value;
  node.required=required;
  label.append(node);
  body.append(label);
  return node;
}
function select(body,title,entries,value) {
  const node = field(body,title,'','select');
  options(node,entries,value);
  return node;
}
function edit(row,parent) {
  const kind = parent ? (view==='project'?'goal':'task') : view==='overview'?'project':view;
  const info = row?.info;
  const project = row?.project_id ?? parent?.project_id;
  const request = crypto.randomUUID();
  const body = sheet((row?'编辑':'新建') + names[kind],async () => {
    const d = {op:'save',kind,request,project,goal:kind==='task'?parent?.id:undefined,id:row?.id,version:info?.version,
      title:title.value.trim(),state:state?.value,description:description?.value.trim(),
      acceptance:criteria?.value.split(/\n/).map(s=>s.trim()).filter(Boolean)};
    if (accounts && kind==='project') {
      const form = {title:d.title,description:d.description};
      if (row) await api('/api/v1/projects/'+row.id,{...form,expected_version:info.version},'PATCH');
      else await api('/api/v1/projects',form);
    } else await action(d,row??parent);
    if (parent || view==='overview') { view=kind; page=1; $('query').value=$('state').value=''; }
  });
  if (parent) body.append(el('p','所属'+names[view]+'：'+parent.title,'muted'));
  const title = field(body,'名称',row?.title);
  title.maxLength=200;
  let state, description, criteria;
  if (kind==='project') {
    description=field(body,'简介',info?.description,'textarea',false);
    if (!accounts) state=select(body,'状态',[['active','启用'],['archived','归档']],row?.state);
  } else {
    if (kind==='goal') {
      if (!info?.restricted) description=field(body,'目标',info?.objective,'textarea');
      const states = row ? ['ready','backlog','paused','cancelled','archived'] : ['ready','backlog'];
      state=select(body,'状态',states.map(s=>[s,labels[s]]),row?.state);
    }
    if (!info?.restricted) criteria=field(body,'验收条件（每行一项）',(info?.acceptance ?? parent?.info.acceptance ?? []).join('\n'),'textarea');
    else body.append(el('p','受限任务的验收条件须由原对话纠正。','muted'));
    if (parent && kind==='task') body.append(el('p','新任务覆盖该需求的所有验收项，创建后等待认领。','muted'));
  }
  title.focus();
}
async function recycle(rows) {
  const kind = view==='trash' ? rows[0].state : view;
  const ids = rows.map(r=>r.id);
  if (rows.some(r=>r.folder!==rows[0].folder)) throw new Error('请按授权目录分别操作。');
  const path = base + '/lifecycle';
  const request = payload => api(path,payload,'POST',folder || (kind==='project' && payload.op==='restore' ? null : rows[0].folder));
  if (view==='trash') {
    if (rows.some(r=>r.state!==kind)) throw new Error('请分类型恢复，先恢复所属项目与需求。');
    const b=sheet('恢复 '+ids.length+' 项'+names[kind],async()=>{ await request({kind,ids,groups:rows.map(r=>r.info.group),op:'restore'}); },'确认恢复');
    b.append(el('p',rows.map(r=>r.title).join('、')+'\n仅恢复同批移除的子项，不恢复已撤销凭据。'));
    return;
  }
  const preview = await request({kind,ids,op:'preview'});
  const body = sheet('删除影响预览 · '+ids.length+' 项'+names[kind],preview.blocked ? null : async()=>{
    await request({op:'delete',ids,kind,signature:preview.signature});
  },'移入回收站');
  for (const item of preview.effects) {
    body.append(el('strong',item.title),el('p',item.goals+' 个需求 · '+item.tasks+' 个任务 · '+item.runs+' 次运行'+
      (kind==='project'?' · '+item.credentials+' 个账号凭据':'')));
    const reasons = [['leases','有效认领'],['active','未结束执行'],['runtime','在线会话'],['dependencies','外部依赖或并行分支'],['decisions','待处理协商']]
      .filter(([key])=>item[key]).map(([key,label])=>label+' '+item[key]);
    if (reasons.length) body.append(el('p','暂不能删除：'+reasons.join('、'),'problem'));
  }
  body.append(el('p','至少保留 '+preview.days+' 天。不会删除本地代码或 Git 仓库。'+(kind==='project'?'项目凭据将失效，恢复后需重新签发。':''),'muted'));
}
function statusTag(r) {
  const state = view==='audit' ? r.state : ['inbox','overview'].includes(view) ? itemLabel(r) : labels[r.state]??r.state;
  const tag=el('span',state,'tag');
  tag.dataset.status=r.info.bucket || r.state;
  return tag;
}
function breakdown() {
  const box=el('section',undefined,'breakdown');
  const head=el('header');
  const groups=['business','permission','working','fault','saved'];
  const total=groups.reduce((sum,key)=>sum+Number(data.buckets?.[key]??0),0);
  head.append(el('h2','事项分布'),el('span','共 '+total+' 项','muted'));
  box.append(head);
  for (const key of groups) {
    const n=Number(data.buckets?.[key]??0);
    const bar=el('meter');
    bar.max=total||1;
    bar.value=n;
    bar.setAttribute('aria-hidden','true');
    const line=button(buckets[key],()=>navigate('inbox',key),'distribution');
    line.dataset.status=key;
    line.append(bar,el('strong',n));
    box.append(line);
  }
  return box;
}
function renderOverview() {
  const panel=$('overview');
  const pending=Number(data.counts.inbox);
  const summary=el('div');
  summary.append(el('strong',pending?'有 '+pending+' 项待办需要你处理':'当前没有待办'),
    el('span',cards?'决定和授权计入待办，交接进度与执行异常单独列出。':'在待办中查看等待回复、暂停或异常的运行。'));
  $('summary').replaceChildren(icon('info'),summary);
  const head=el('header');
  head.append(el('h2','待我处理'),button('全部待办 →',()=>navigate('inbox'),'ghost'));
  const inbox=el('section',undefined,'inbox-list');
  inbox.append(head);
  if (data.items.length) {
    const columns=el('div',undefined,'row-columns');
    columns.append(el('span','事项 / 项目'),el('span','状态'),el('span','操作'));
    inbox.append(columns);
  }
  for (const r of data.items.slice(0,5)) {
    const row=el('article',undefined,'row');
    const item=el('div',undefined,'record');
    item.append(el('strong',r.title),el('small',r.project+' · '+date(r.at)));
    if (r.info.reason) item.append(el('small',r.info.reason));
    const actions=el('div',undefined,'buttons');
    runActions(r,item,(title,callback,cls)=>actions.append(button(title,callback,cls)));
    row.append(item,statusTag(r),actions);
    inbox.append(row);
  }
  if (!data.items.length) inbox.append(el('div','没有需要你确认的事项','empty'));
  const projects=el('section',undefined,'projects-list');
  const bar=el('header');
  bar.append(el('h2','项目快捷入口'));
  if (!folder) bar.append(button('＋ 新建项目',()=>edit(),'primary'));
  projects.append(bar);
  for (const p of (data.projects??[]).slice(0,6)) {
    const go=button('',()=>{ $('project').value=p.id; return navigate('project'); },'ghost shortcut');
    const state=el('span',p.active?'启用':'已归档','tag');
    state.dataset.status=p.active?'active':'archived';
    go.append(icon('project'),el('strong',p.title),state);
    projects.append(go);
  }
  if (!data.projects?.length) projects.append(el('div','暂无可管理项目','empty'));
  projects.append(button('查看全部项目 →',()=>navigate('project'),'ghost more'));
  panel.replaceChildren(...(cards?[breakdown()]:[]),projects,inbox);
}
function render() {
  selected.clear();
  const home=view==='overview';
  const title=names[view]+(['project','goal','task'].includes(view)?'管理':'');
  document.querySelector('h1').textContent=$('current-view').textContent=title;
  document.querySelector('.page-symbol').toggleAttribute('hidden',!home);
  $('page-meta').hidden=false;
  $('scope').textContent=folder?'当前授权目录':accounts?'我管理的项目':'本机工作区';
  $('updated').textContent='刷新于 '+new Date().toLocaleTimeString('zh-CN',{hour12:false});
  $('summary').hidden=!home;
  $('metrics').hidden=!home;
  document.querySelectorAll('[data-view]').forEach(b=>b.setAttribute('aria-current',b.dataset.view===view?'page':'false'));
  $('metrics').replaceChildren(...Object.entries(data.counts).sort(([a],[b])=>Object.keys(names).indexOf(a)-Object.keys(names).indexOf(b)).map(([key,count])=>{
    const b=button('',()=>navigate(key),'');
    const label=el('span',names[key]);
    label.prepend(icon(key));
    b.append(label,el('strong',count));
    return b;
  }));
  options($('project'),[['','全部项目'],...(data.projects??[]).map(p=>[p.id,p.title])],$('project').value);
  if (cards) {
    const tabs=$('decision-tabs');
    tabs.hidden=view!=='inbox';
    tabs.replaceChildren();
    if (view==='inbox') for (const [key,label] of Object.entries(buckets)) {
      const count=key==='all'?'':key==='attention'?data.counts.inbox:data.buckets?.[key]??0;
      const b=button(label+(count===''?'':' '+count),()=>{bucket=key;page=1;$('state').value='';return load();},key===bucket?'primary':'secondary');
      b.setAttribute('aria-pressed',String(key===bucket));tabs.append(b);
    }
  }
  $('overview').hidden=!home;
  for(const block of [$('filters'),$('hint'),$('records'),document.querySelector('footer')]) block.hidden=home;
  if(home) { $('records').replaceChildren(); $('actions').replaceChildren(); renderOverview(); return; }
  $('overview').replaceChildren();
  options($('state'),[['',view==='audit'?'全部操作者':'全部状态'],...(data.states??[]).map(s=>[s,labels[s]??s])],$('state').value);
  const actions=$('actions');
  actions.replaceChildren();
  if (view==='project' && !folder) actions.append(button('＋ 新建项目',()=>edit(),'primary'));
  const batch=['project','goal','task','trash'].includes(view);
  const batchButton=button(view==='trash'?'批量恢复':'批量删除',()=>recycle([...selected]),view==='trash'?'secondary':'danger');
  const all=el('input');
  all.type='checkbox';
  all.setAttribute('aria-label','全选本页');
  if (batch && data.items.length) {
    actions.append(all,batchButton);
    batchButton.disabled=true;
    all.onchange=()=>document.querySelectorAll('.row input').forEach(box=>{box.checked=all.checked;box.onchange();});
  }
  $('hint').textContent=({project:'从项目行新建需求。清理仅释放已过期认领、标记失联会话并处理超时协商。',goal:'从需求行新建任务。修改目标或验收条件后需同步任务定义。',task:'仅可编辑开放的托管任务；进行中的执行需先停止。',trash:'先恢复上级，再恢复单独删除的子项。不会恢复已撤销的凭据。',inbox:'集中处理等待回复、暂停和异常运行。每 15 秒更新。',run:'实际状态由执行端上报，提交命令不代表执行成功。',audit:'按时间倒序，只读显示操作类型、操作者和对象编号。'})[view];
  if (view==='inbox' && cards) $('hint').textContent='仅需要决定或授权的事项计入待办。暂缓和未交接的决定可在「已记录」中查看。';
  const records=$('records');
  records.replaceChildren();
  for (const r of data.items) {
    const row=el('article',undefined,'row');
    const info=r.info;
    if (batch) {
      const box=el('input');
      box.type='checkbox'; box.setAttribute('aria-label','选择 '+r.title);
      box.onchange=()=>{
        if (box.checked) selected.add(r); else selected.delete(r);
        batchButton.disabled=!selected.size;
        all.indeterminate=selected.size>0 && selected.size<data.items.length;
        if (!all.indeterminate) all.checked=!!selected.size;
      };
      row.append(box);
    }
    const item=el('div',undefined,'record');
    const meta=[view==='project'?info.goals+' 个需求 · '+info.tasks+' 个任务':r.project,info.goal,info.member,date(r.at)];
    item.append(el('strong',r.title),el('small',meta.filter(Boolean).join(' · ')));
    if (info.reason || info.target || info.until) item.append(el('small',info.reason || info.target || '保留至 '+date(info.until)));
    const buttons=el('div',undefined,'buttons');
    const add=(title,action,cls)=>buttons.append(button(title,action,cls));
    if (view==='project') {
      if (r.state==='active') add('新建需求',()=>edit(null,r));
      add('清理',()=>sheet('清理过期记录',async()=>{
        const counts=await action({op:'clean',project:r.id},r);
        return '释放 '+counts.expired_claims+' 个认领，标记 '+counts.unresponsive_runtimes+' 个失联会话，处理 '+counts.overdue_decisions+' 项超时协商。';
      },'执行清理').append(el('p','项目：'+r.title+'。不终止活跃运行，不删除历史记录。')));
      if (accounts) add(r.state==='active'?'归档':'启用',async()=>{
        await api('/api/v1/projects/'+r.id+'/archive',{state:r.state==='active'?'archived':'active',expected_version:info.version}); await load();
      });
    }
    if (view==='goal' && !info.restricted && ['ready','backlog'].includes(r.state)) add('新建任务',()=>edit(null,r));
    if (batch) {
      if (view!=='trash' && (view!=='task' || info.managed && !['completed','abandoned'].includes(r.state))) add('编辑',()=>edit(r));
      if (view==='task'||view==='goal') add('详情',()=>sheet(r.title).append(el('p',[r.id,info.objective||info.summary,...info.acceptance].filter(Boolean).join('\n'))));
      add(view==='trash'?'恢复':'删除',()=>recycle([r]),view==='trash'?'secondary':'danger');
    }
    if (info.kind) runActions(r,item,add);
    row.append(item,statusTag(r),buttons);
    records.append(row);
  }
  if (!data.items.length) records.append(el('div',view==='inbox'?'当前没有需要处理的事项':'没有匹配的记录','empty'));
  $('count').textContent='共 '+data.total+' 项 · 第 '+page+' 页';
  $('prev').disabled=page===1;
  $('next').disabled=page*25>=data.total;
}

function runActions(r,item,add) {
  const info=r.info;
  if (info.kind==='decision') {
    add('处理决策',()=>{
      const request=crypto.randomUUID();
      const body=sheet('处理决策',async()=>{
        await action({op:'resolve',project:r.project_id,id:r.id,version:info.version,answer:answer.value,option:choice.value,request},r);
      },'提交决定');
      body.append(el('strong',r.title),el('p',info.reason));
      if (info.recommendation) body.append(el('p','建议：'+info.recommendation));
      for (const o of info.options) body.append(el('p',o.label+'：'+o.description));
      const choice=select(body,'选择方案',[['','请选择'],...info.options.map(o=>[o.id,o.label])]);
      const answer=field(body,'决定与补充说明','','textarea');
      choice.onchange=()=>{answer.value=info.options.find(o=>o.id===choice.value)?.label??'';};
      answer.maxLength=2000;
    },'primary');
    return;
  }
  const cmd=info.command;
  if (cards && (r.state==='waiting_input' || info.prepared || info.turn!=='0')) {
    const label=r.state==='waiting_input'?({business:'查看问题',history:'查看处理方式',permission:'查看授权范围'})[info.issue]||'查看原因':
      r.state==='cancelled' && info.prepared && !cmd?.replacement?'确认重做':'处理记录';
    add(label,()=>cards.openDecision({project:r.project_id,run:r.id,changed:()=>load(true),
      request:(path,body)=>api(base+path,body,'POST',folder||r.folder)}),'primary');
    if (r.state==='waiting_input') item.append(el('small',info.online?'原执行端近期可接收':'原执行端暂不可用'));
  }
  if (cmd) item.append(el('small',labels[cmd.action]+' · '+labels[cmd.status]+(cmd.detail?' · '+cmd.detail:'')+(cmd.replacement?' · 新运行 '+cmd.replacement:'')));
  const url=(folder || r.folder?'/api/v1/local':'/api/v1')+'/projects/'+r.project_id+'/runs/'+r.id;
  const send=async(action,answer)=>{
    await api(base+'/control',{run:r.id,project:r.project_id,revision:info.version,action,answer,command:cmd?.id},'POST',folder || r.folder);
    return action==='withdraw'?'已撤回未领取命令。':'已提交，等待原执行端接收。10 分钟内未领取将过期。';
  };
  const confirmAction=action=>{
    const body=sheet(labels[action],()=>send(action),action==='retry'?'确认新建运行':'确认'+labels[action]);
    body.append(el('strong',r.title),el('p','运行 '+r.id+' · 第 '+info.epoch+' 轮'),el('p',{
      pause:'请求执行端在安全位置暂停，未确认前仍可能有写入。',
      resume:'仅在已核实本地状态安全后继续，可能在原有预算内调用模型。',
      retry:'保留失败记录。按本地配置重新分配预算，可能产生模型费用；不能安全复用原范围时会拒绝。',
      cancel:'请求执行端停止本轮。不会回滚代码，未确认停止前不能清理任务。',
      withdraw:'仅能撤回尚未被执行器领取的请求。',
    }[action]));
  };
  const detail=async reply=>{
    const report=await api(url);
    if (report.run.revision!==info.version) { await load(); throw new Error('运行有更新，请重新打开。'); }
    const steps=report.steps.filter(s=>s.run_epoch===info.epoch && !s.subtask_id);
    let answer;
    const body=sheet(reply?'回复等待事项':'运行详情',reply ? ()=>send('resume',answer.value):null,'确认并继续');
    body.append(el('strong',r.title),el('p',r.id+' · 第 '+info.epoch+' 轮 · '+(labels[r.state]??r.state),'muted'));
    if (info.reason) body.append(el('p',info.reason));
    if (!reply) {
      for (const s of report.steps) body.append(el('p','第 '+s.run_epoch+' 轮 · '+(labels[s.phase]??s.phase)+' · '+
        (s.actual_model??s.role)+' · '+(labels[s.status]??s.status)+(s.failure_code?' · '+s.failure_code:'')));
      if (!report.steps.length) body.append(el('p','暂无步骤记录'));
      return;
    }
    const {choices,suggested}=replyChoices(steps.at(-1),info.reason);
    body.append(el('p',suggested?'模型建议':'通用建议（本轮未提供可用选项）','muted'));
    let save;
    for (const [i,o] of choices.entries()) {
      const defer=['defer','clarify'].includes(o.kind);
      const pick=button((suggested&&!i?'推荐 · ':'')+o.label+(o.impact?'\n'+o.impact:''),()=>{
        for (const node of body.querySelectorAll('.choice')) node.setAttribute('aria-pressed',String(node===pick));
        answer.value=o.label;
        save.disabled=defer;
        $('problem').textContent=defer?'保持等待，无需发送。可关闭窗口稍后处理，或改写回复后继续。':'';
        answer.focus();
      },'secondary choice');
      body.append(pick);
    }
    answer=field(body,'自定义回复','','textarea');
    answer.maxLength=1600;
    save=$('editor').querySelector('button[type=submit]');
    answer.oninput=()=>{
      for (const node of body.querySelectorAll('.choice')) node.setAttribute('aria-pressed','false');
      save.disabled=false;$('problem').textContent='';
    };
    body.append(el('p','确认后会交给已启用后台控制的原执行端，可能在原预算内调用模型。请勿填写凭据。回复不是通过验收的证据。','muted'));
  };
  add('详情',()=>detail(false));
  if (cmd?.status==='pending') { add('撤回',()=>confirmAction('withdraw')); return; }
  if (cmd?.status==='dispatching' || cmd?.awaiting) return;
  if (r.state==='waiting_input' && !cards) add('回复',()=>detail(true),'primary');
  if (r.state==='failed' && !cmd?.replacement) add('重试',()=>confirmAction('retry'));
  if (['failed','completed','cancelled','cancelling'].includes(r.state) || (cards && r.state==='waiting_input' && (!info.online || cmd?.uncertain))) return;
  if (['paused','recovery_required'].includes(r.state)) add('继续',()=>confirmAction('resume'));
  else if (r.state!=='waiting_input') add('暂停',()=>confirmAction('pause'));
  add('取消运行',()=>confirmAction('cancel'),'danger');
}

async function init() {
  const mode=await api('/auth/mode');
  accounts=mode.auth_mode==='accounts';
  if (mode.decision_cards) {
    cards=await import('/decision-card.js');
    Object.assign(labels,{ask:'只读追问',redo:'受控重做',waiting_input:'已阻塞'});
    const tabs=el('div',null,'buttons');tabs.id='decision-tabs';$('filters').before(tabs);
  }
  base=accounts?'/api/v1/admin':'/api/v1/local/admin';
  csrf=(await api(accounts?'/api/v1/me':'/api/v1/local/session')).csrf_token;
  const params=new URLSearchParams(location.search);
  folder=!accounts && params.get('folder');
  if (params.has('run')) { view='run'; $('query').value=params.get('run'); }
  if (cards && params.has('decision')) { view='inbox'; $('query').value=params.get('decision'); }
  if (folder) {
    const all=el('a','查看全部已授权项目');
    all.href='/admin';
    all.className='all-projects';
    document.querySelector('aside').append(all);
  }
  $('admin-link').onclick=()=>navigate('overview');
  for (const [key,name] of Object.entries(names)) {
    if (key==='overview') continue;
    const group={project:'项目与需求',inbox:'协作与执行',trash:'工作区维护'}[key];
    if (group) document.querySelector('nav').append(el('div',group,'side-label'));
    const b=button(name+(['project','goal','task'].includes(key)?'管理':''),()=>navigate(key),'side-item');
    b.prepend(icon(key));
    b.dataset.view=key;
    document.querySelector('nav').append(b);
  }
  $('filters').onsubmit=e=>{ e.preventDefault(); page=1; void load(); };
  $('state').onchange=$('project').onchange=()=>{page=1;void load();};
  $('refresh').onclick=()=>load();
  $('prev').onclick=()=>{page--;void load();};
  $('next').onclick=()=>{page++;void load();};
  await load();
  setInterval(()=>{if (!document.hidden && !$('sheet').open && ['overview','run','inbox'].includes(view)) void load(true);},15000);
}
init().catch(showError);
