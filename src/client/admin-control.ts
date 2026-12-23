import { z } from 'zod';
import { canonical, redact } from '../domain/contracts.js';
import { readConnection, type ConnectionConfig } from './connection.js';
import { applyLocalRunControl, isOrchestrationSubagentProcess, launchLocalOrchestrationRun } from '../orchestration/controller.js';
import { hasUnconfirmedStop, isPidAlive, listLocalRunJournals, loadRunJournal, matchesRunConnection, readPendingControlCommands } from '../orchestration/journal.js';
import { canAsk, reviewQuestion, transcript } from './review-question.js';
import { inspectRepoBaseline } from '../orchestration/workspace.js';
import { assertGitBoundary } from '../orchestration/isolation.js';
import { loadOrchestrationConfig, startWritePathsSchema } from '../orchestration/config.js';

const reference = z.object({id:z.uuid(),run_id:z.uuid()});
const command = reference.extend({action:z.enum(['pause','resume','cancel','retry','ask','redo']),state:z.string(),change_id:z.uuid(),
  conversation:transcript.optional(),budget:z.record(z.string(),z.unknown()).optional(),
  epoch:z.number().int(),control_version:z.number().int(),answer:z.string().max(1600).nullable(),
  candidate_sha:z.string().nullable(),requirement_version:z.number().int(),task_definition_version:z.number().int()});

// Explicit opt-in at the bridge, never on the server. Use the already pinned
// connection; neither a remote path nor a token may be supplied by the queue.
export async function receiveAdminControl(cwd:string, token:string, connection:ConnectionConfig, spawnWorker=true) {
  if (isOrchestrationSubagentProcess() || !token || canonical(readConnection(cwd))!==canonical(connection)) return;
  const endpoint=new URL(connection.server_url);
  if (endpoint.protocol!=='https:' && !['localhost','127.0.0.1','[::1]'].includes(endpoint.hostname)) return;
  if (!endpoint.pathname.endsWith('/mcp') || endpoint.search || endpoint.hash) return;
  endpoint.pathname=endpoint.pathname.slice(0,-4)+'/executor/control';
  const send=async(body:Record<string,unknown>)=>{
    const response=await fetch(endpoint,{method:'POST',redirect:'error',signal:AbortSignal.timeout(4000),
      headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify({...body,project:connection.project_id})});
    if(!response.ok) throw new Error('控制交接失败：HTTP '+response.status);
    return (await response.json() as {data:unknown}).data;
  };
  const ready=listLocalRunJournals(cwd).filter(j=>['waiting_input','cancelled'].includes(j.state) && matchesRunConnection(j,connection)
    && !hasUnconfirmedStop(j) && !isPidAlive(j.owner_pid) && !j.pending_server_cancel && !readPendingControlCommands(cwd,j.run_id).length)
    .slice(0,50).map(j=>({id:j.run_id,state:j.state,epoch:j.run_epoch,cv:j.control_version,candidate:j.candidate_sha,
      goal:j.requirement_version,task:j.task_definition_version,ask:spawnWorker && canAsk(cwd,j)}));
  const pending=z.array(reference).max(50).parse(await send({op:'poll',ready}));
  for (const ref of pending) {
    const local=loadRunJournal(cwd,ref.run_id);
    if (!local || local.run_id!==ref.run_id || !matchesRunConnection(local,connection)) continue;
    const payload=await send({op:'take',id:ref.id});
    if (!payload) continue;
    let replacement:string|undefined;
    let reply:string|undefined;
    let result:'delivered'|'rejected'='rejected';
    try {
      const cmd=command.parse(payload);
      const run=loadRunJournal(cwd,ref.run_id);
      if (!run || !matchesRunConnection(run,connection) || canonical(readConnection(cwd))!==canonical(connection) ||
          cmd.id!==ref.id || cmd.run_id!==ref.run_id || run.run_id!==ref.run_id || run.change_id!==cmd.change_id ||
          run.run_epoch!==cmd.epoch || run.control_version!==cmd.control_version || run.state!==cmd.state ||
          run.candidate_sha!==cmd.candidate_sha || run.requirement_version!==cmd.requirement_version ||
          run.task_definition_version!==cmd.task_definition_version || hasUnconfirmedStop(run) ||
          readPendingControlCommands(cwd,ref.run_id).length) throw new Error('运行快照不一致');
      if (cmd.action==='ask') {
        if (!spawnWorker || !cmd.answer || !canAsk(cwd,run)) throw new Error('未启用只读追问');
        reply=await reviewQuestion(cwd,run,cmd.answer,cmd.conversation??[]);
      } else if (cmd.action==='retry' || cmd.action==='redo') {
        // New budget, same goal and a scope no broader than the failed attempt.
        const unsupported=run.prohibited_changes.some(rule=>cmd.action!=='redo' || !['no_push','no_merge'].includes(rule));
        if (run.state!==(cmd.action==='redo'?'cancelled':'failed') || isPidAlive(run.owner_pid) || unsupported ||
            run.restricted_transport==='online_proposal' || run.scope_policy?.effective_empty || run.pending_server_cancel) throw new Error('无法安全重试');
        const config=loadOrchestrationConfig(cwd,run.config_path);
        if (cmd.action==='redo') {
          assertGitBoundary(cwd);
          const base=await inspectRepoBaseline(cwd);
          if (!run.server_cancel_confirmed || !run.acceptance_contract || base.dirty || base.head_sha!==run.base_sha ||
              canonical(config.budgets)!==canonical(run.budget) || canonical(config.budgets)!==canonical(cmd.budget)) throw new Error('无法安全重做');
        }
        if ((config.restricted_transport??'offline_module')!==(run.restricted_transport??'offline_module')) throw new Error('执行模式已变化');
        const next=launchLocalOrchestrationRun({cwd,change_id:run.change_id,template:run.template,request_id:cmd.id,
          allowed_write_paths:startWritePathsSchema.parse(run.scope_policy?.effective_paths ?? run.allowed_write_paths),role_overrides:run.role_overrides,
          expected_requirement_version:run.requirement_version,config_path:run.config_path,
          ...(cmd.action==='redo'?{redo_guard:{task:run.task_definition_version,base:run.base_sha}}:{})},{token,spawnWorker});
        if (next.already_active) throw new Error('已有活跃运行');
        replacement=next.run_id;
      } else {
        const alive=isPidAlive(run.owner_pid);
        if ((cmd.action==='resume' && (alive || !['waiting_input','paused','recovery_required'].includes(run.state))) ||
            (cmd.action==='pause' && !alive) || (cmd.action==='cancel' && !alive && !['queued','paused','waiting_input','recovery_required','cancelling','finalizing'].includes(run.state))) {
          throw new Error('执行器未处于可控制状态');
        }
        const accepted=applyLocalRunControl({cwd,run_id:run.run_id,action:cmd.action,expected_control_version:cmd.control_version,
          admin_snapshot:{epoch:cmd.epoch,goal:cmd.requirement_version,task:cmd.task_definition_version,state:cmd.state,candidate:cmd.candidate_sha},
          request_id:cmd.id,admin_reply:cmd.answer?redact(cmd.answer):undefined,token,spawnWorker});
        if (accepted.control_status==='rejected') throw new Error('命令被拒绝');
      }
      result='delivered';
    } catch { /* Never send local paths, process errors or CLI arguments upstream. */ }
    await send({op:'ack',id:ref.id,result,replacement,reply});
    return result;
  }
}
