// Both surfaces use the same private conversation and action contract.
const titles={business:'需要我决定',permission:'需要我授权',history:'验收受阻',restricted:'受限问题',
  repeat:'需要核查',fault:'执行异常',other:'处理记录'};
const eventNames={ask:'我的追问',reply:'审查模型',answer:'我的决定',defer:'稍后处理',hold:'保留结果，暂不验收',
  send:'再次交接',prepare_redo:'申请停止旧运行，准备重做',redo:'申请受控重做'};
const results={pending:'等待领取',dispatching:'已领取，等待回执',delivered:'已交接',expired:'已过期',withdrawn:'已撤回',rejected:'被拒绝'};
const phases={plan_review:'方案审查',code_review:'代码审查',testing:'测试',implementing:'实现'};
function node(tag,text,cls) {
  const el=document.createElement(tag);
  if (text) el.textContent=text;
  if (cls) el.className=cls;
  return el;
}
function button(text,action,cls='secondary') {
  const b=node('button',text,cls);
  b.type='button'; b.onclick=action;
  return b;
}
export async function openDecision({project,run,request,changed}) {
  if (document.querySelector('dialog.run-decision')) return;
  const dialog=node('dialog',null,'run-decision');
  dialog.setAttribute('aria-label','处理事项');
  const close=button('关闭',()=>dialog.close(),'ghost');
  const tag=node('strong'),heading=node('div',null,'dc-head');
  heading.append(tag,close);
  const panel=node('div',null,'dc-body');
  const notice=node('div','正在读取…','dc-note');
  notice.setAttribute('role','status');
  dialog.append(heading,panel,notice);
  document.body.append(dialog);
  dialog.showModal();
  let busy=false,version=0,timer,dirty=false,draft;
  dialog.onclose=()=>{clearTimeout(timer);dialog.remove();};
  const inspect=()=>request('/decision',{project,run,op:'inspect'});
  const fail=e=>{notice.className='dc-note dc-error';notice.textContent=e.message||'连接失败，请关闭后重新打开核对。';};
  function draw(c,note='') {
    if (!dialog.open) return;
    clearTimeout(timer);
    const seq=++version;
    dirty=false;
    panel.replaceChildren();
    notice.className='dc-note';notice.textContent=note;
    tag.textContent=(c.choice==='answer'?'已记录决定':c.choice==='defer'?'已暂缓':titles[c.issue]??'处理记录')+'  /  '+(phases[c.phase]??'执行记录');
    const waiting=c.state==='waiting_input', redo=c.state==='cancelled' && c.prepared && !c.replacement;
    const locked=['pending','dispatching'].includes(c.status) || c.awaiting;
    const send=async(op,extra={})=>{
      if (busy || seq!==version) return;
      busy=true;
      clearTimeout(timer);
      panel.inert=true;
      notice.textContent='正在提交…';
      try {
        const common={project,run,revision:c.revision};
        const response=op==='cancel' || op==='withdraw' ? await request('/control',{...common,action:op,command:c.command??undefined})
          : await request('/decision',{...common,op,turn:c.turn,...extra});
        if (op!=='ask' && op!=='withdraw') draft=undefined;
        const message=op==='withdraw'?'已撤回未领取的指令。':response.status==='pending'?'已提交，等待原执行端领取。':
          op==='answer'?'已记录决定，未启动执行。可在「已记录」中修改或交接。':'已记录。任务仍在等待，可在「已记录」中重新处理。';
        void changed?.();
        draw(await inspect(),message);
      } catch(e) {fail(e);} finally {busy=false;panel.inert=false;}
    };
    const actions=node('div',null,'dc-actions');
    const add=(...args)=>actions.append(button(...args));
    const text=(s,cls='')=>panel.append(node('p',s,cls));
    const confirm=(label,detail,op,cls='danger')=>{
      actions.replaceChildren(node('p',detail));
      add('返回',()=>draw(c));add(label,()=>send(op),cls);
      actions.scrollIntoView({block:'nearest'});
    };
    text(c.title,'dc-title');
    const headline={history:'要在完整记录下重新执行吗？',restricted:'请在原编程对话核对问题',repeat:'审查再次提出了相同的问题',
      permission:'这一步超出了原授权或预算',fault:'需要先排查执行问题'};
    panel.append(node('h2',redo?'旧运行已停止，是否开始新运行？':waiting?headline[c.issue]||c.reason:'本轮已不再等待决定'));
    if (c.issue==='history') text('缺少历史证据，无法确认执行过程。事后补一句“通过”或重跑测试都不能替代当时的记录。');
    else if (c.issue==='business') {
      if (c.summary && c.summary!==c.reason) text(c.summary);
    } else if (c.issue==='restricted') text('此运行只同步问题类别，网页没有完整问题和方案。请在原对话核查，不能在这里盲选。');
    else if (c.issue==='repeat') text('之前的决定已保留。任务没有通过验收，请在原执行端核查为什么未能应用决定。');
    else if (waiting) {
      text(c.reason||'原执行端尚未提供可用的诊断。');
      text(c.issue==='permission'?'请在原执行端核对权限、费用和范围。文字回复不会增加权限或额度。':'请在原执行端核查日志和执行条件。这里没有需要回答的业务问题。');
    }
    if (c.replacement) text('关联的新运行：'+c.replacement);
    if ((waiting || redo) && !locked) text(c.online?'原执行端近期可接收 · 实际进度以运行报告为准':'未检测到可接收的原执行端。不会自动启动模型或补发请求。','dc-connection');
    if (c.history.length) {
      const log=node('details',null,'dc-log');
      const last=c.history.at(-1);
      log.open=c.issue==='repeat';
      if (last.kind==='reply' && last.current) {
        const pair=node('div',null,'dc-pair');
        pair.append(node('small','我的追问 · '+c.history.at(-2)?.body),node('p',last.body));
        panel.append(pair);
      }
      log.append(node('summary','处理记录 · '+c.history.length));
      for (const e of c.history) {
        const line=node('div');
        line.append(node('small',[eventNames[e.kind],!e.current?'之前的版本':'',new Date(e.created_at).toLocaleString('zh-CN',{hour12:false}),results[e.status]].filter(Boolean).join(' · ')));
        if(e.body) line.append(node('p',e.body));
        log.append(line);
      }
      panel.append(log);
    }
    if (c.stale) text('任务已关闭、需求已变更或项目不可执行，请核对最新版。','dc-error');
    else if (c.uncertain) text('指令已领取但回执超时。请核对本地运行记录，不要重复执行。','dc-error');
    else if (locked) {
      text((c.action==='ask'?'只读追问，不恢复运行。':'')+results[c.status]+(c.awaiting?'，尚无新的执行报告。':'。未领取指令 10 分钟后过期。'));
      if (c.status==='pending') add('撤回指令',()=>send('withdraw'));
    } else if (waiting || redo) {
      if (c.status==='rejected' || c.status==='expired') text(c.detail||'上一条指令已过期，未自动重发。','dc-error');
      if (c.choice==='defer') text('已暂缓，未派发任何指令。');
      if (c.choice==='hold') text('已保留当前结果，未验收、未重新执行。');
      if (c.issue==='business') {
        const answer=node('textarea');
        answer.rows=2;answer.maxLength=1600;answer.value=draft?.revision===c.revision ? draft.value : c.answer||'';
        answer.placeholder='选择上方方案，或直接写下你的决定。请勿填写凭据。';
        const options=node('div',null,'dc-options');
        const paint=()=>{
          dirty=true;
          for (const b of options.children) b.setAttribute('aria-pressed',String(b.value===answer.value));
          save.disabled=!answer.value.trim() || answer.value.trim()===c.answer;
          submit.disabled=!answer.value.trim();
        };
        for (const [i,o] of c.options.entries()) {
          if (!['minimal','revise'].includes(o.kind)) continue;
          const b=button(o.label,()=>{answer.value=o.label;paint();},'choice');
          b.value=o.label;
          if (!i) b.prepend(node('strong','推荐'));
          b.append(node('span',o.impact));options.append(b);
        }
        if (options.childElementCount) panel.append(options);
        const label=node('label',c.answer?'已记录的决定':'我的决定');
        label.append(answer);panel.append(label);
        const save=button(c.answer?'保存修改':'只记录决定',()=>send('answer',{text:answer.value,dispatch:false}),c.online?'secondary':'primary');
        const submit=button(c.answer?'交给原执行端复审':'提交决定并请求复审',()=>answer.value.trim()===c.answer ? send('send') : send('answer',{text:answer.value,dispatch:true}),'primary');
        answer.oninput=paint;paint();dirty=false;
        if (c.canAsk) {
          const ask=node('details',null,'dc-ask');
          const input=node('textarea');input.rows=2;input.maxLength=800;input.placeholder='例如：有哪些客户端仍在使用旧接口？';
          input.setAttribute('aria-label','追问内容');
          const go=button('发送只读追问',()=>{draft={revision:c.revision,value:answer.value};return send('ask',{text:input.value});});go.disabled=true;
          input.oninput=()=>{go.disabled=!input.value.trim();dirty=true;};
          ask.append(node('summary','先问问 AI'),node('p','仅提问，不提交决定。占用原预算内 1 次模型调用，可能产生费用。'),input,go);
          panel.append(ask);
        } else text('原执行端暂不支持只读追问，或剩余预算不足。','dc-meta');
        if (c.online) text('复审可能在原预算内调用模型。决定不代表授权或验收通过。','dc-meta');
        if (draft && c.answer===draft.value) draft=undefined;
        actions.append(save);if(c.online) actions.append(submit);
      }
      if (c.issue==='history' || redo) {
        const details=node('details',null,'dc-log');
        details.open=redo;
        details.append(node('summary','查看重做范围与预算'),node('p','保留旧代码和审查记录。在新运行中从原基线重新执行本任务，写入范围不扩大，重新采集证据。'),
          node('p',c.models && c.minutes?'新预算上限：'+c.models+' 次模型调用，'+c.minutes+' 分钟。实际费用取决于原模型。':'预算未核实，需在原执行端确认。'));
        if (c.online && c.models && c.minutes) details.append(redo ? button('确认新预算并重做',()=>confirm('确认重做','将创建关联新运行，可能产生模型费用。','redo','primary'),'primary'):
          button('准备受控重做',()=>confirm('确认停止旧运行','先请求停止本轮，不能撤销已执行的操作。收到停止报告后，再由你确认新预算。','prepare_redo')));
        else details.append(node('p','原执行端可用且预算明确后，才能申请重做。'));
        panel.append(details);
        if (!redo && c.choice!=='hold') add('保留结果，暂不验收',()=>send('hold'),'primary');
      }
      if (waiting && ['business','history','permission','restricted'].includes(c.issue) && !c.choice) add('稍后处理',()=>send('defer'),'ghost');
      if (waiting && c.online && c.issue!=='business') add('停止本轮',()=>confirm('确认停止','仅请求停止本轮。不删除代码，不会自动重做。','cancel'));
    }
    panel.append(actions);
    if (locked || waiting || redo) {
      const refresh=async()=>{
        if (busy || seq!==version || !dialog.open) return;
        try {
          const next=await inspect();
          if (busy || seq!==version || !dialog.open) return;
          if (['revision','turn','status','online','canAsk','stale','uncertain','awaiting','prepared','replacement'].some(k=>next[k]!==c[k])) {
            if (dirty) {notice.textContent='状态已变化。请保留草稿，重新打开核对后提交。';return;}
            draw(next);void changed?.();return;
          }
        } catch(e) {fail(e);return;}
        timer=setTimeout(refresh,locked?2500:15000);
      };
      timer=setTimeout(refresh,locked?2500:15000);
    }
  }
  try {draw(await inspect());} catch(e){fail(e);}
}
