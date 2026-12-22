import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { writeConnection } from '../src/client/connection.js';
import { SwitchboardStdioBridge } from '../src/client/bridge.js';
import { createDefaultOrchestrationConfig, ORCHESTRATION_CONFIG_RELATIVE_PATH } from '../src/orchestration/config.js';

function makeBridgeWorkspace(enabled: boolean): string {
  const dir = mkdtempSync(join(tmpdir(), 'switchboard-bridge-orch-'));
  mkdirSync(join(dir, '.switchboard'), { recursive: true, mode: 0o700 });
  writeConnection(dir, {
    version: 1,
    server_url: 'http://127.0.0.1:1/mcp', // offline / never called for local tools
    project_id: randomUUID(),
    repo: 'org/demo',
    member: 'alice',
    token_env_var: 'SWITCHBOARD_AGENT_TOKEN',
  });
  const cfg = createDefaultOrchestrationConfig();
  cfg.enabled = enabled;
  writeFileSync(join(dir, ORCHESTRATION_CONFIG_RELATIVE_PATH), JSON.stringify(cfg, null, 2), 'utf8');
  return dir;
}

describe('Bridge local orchestration tools (D1/D2/T06/T07/T10)', () => {
  it('B14/B15: an unsupported transport returns local facts once and never spawns a legacy worker',async()=>{
    const dir=makeBridgeWorkspace(true), config=createDefaultOrchestrationConfig();
    config.enabled=true;
    config.restricted_transport='online_proposal';
    writeFileSync(join(dir,ORCHESTRATION_CONFIG_RELATIVE_PATH),JSON.stringify(config));
    const bridge=new SwitchboardStdioBridge({cwd:dir,token:'test-tok'});
    const previous=process.env.SWITCHBOARD_ORCH_NO_SPAWN;
    process.env.SWITCHBOARD_ORCH_NO_SPAWN='1';
    try {
      const args={change_id:randomUUID(),request_id:randomUUID(),allowed_write_paths:['src/math.ts']};
      const start=async (input:Record<string,unknown>)=>bridge.handleCallTool('switchboard_run_start',input);
      const data=(await start(args)).structuredContent?.data as {run_id:string};
      expect(data).toMatchObject({status:'waiting_input',preflight:{model_requests:0,wrote:false,can_dispatch:false}});
      expect(JSON.stringify(data)).toContain('egress_policy_unavailable');
      expect(JSON.stringify(data)).not.toContain('src/math.ts');
      for (const retry of [args, {...args,request_id:randomUUID()}]) {
        expect((await start(retry)).structuredContent?.data).toMatchObject({...data,already_active:true});
      }
      expect((await start({...args,allowed_write_paths:['src']})).isError).toBe(true);
      for (const allowed_write_paths of [[],['../file'],['other'],['.env']]) {
        expect((await start({change_id:randomUUID(),allowed_write_paths})).isError).toBe(true);
      }
      const result=await bridge.handleCallTool('switchboard_run_status',{run_id:data.run_id});
      expect(result.structuredContent?.data).toMatchObject({sync_pending:false,change_id:args.change_id,
        restricted_transport:'online_proposal',preflight:{can_dispatch:false,model_requests:0,wrote:false}});
      const control={run_id:data.run_id,expected_control_version:1};
      expect((await bridge.handleCallTool('switchboard_run_control',{...control,action:'resume'})).isError).toBe(true);
      expect((await bridge.handleCallTool('switchboard_run_control',{...control,action:'cancel'})).structuredContent?.data).toMatchObject({state:'cancelled'});
      const cancelled=(await start(args)).structuredContent?.data;
      expect(cancelled).toMatchObject({run_id:data.run_id,status:'cancelled',already_active:false});
      expect(cancelled).not.toHaveProperty('preflight.can_dispatch');
    } finally {
      if (previous===undefined) delete process.env.SWITCHBOARD_ORCH_NO_SPAWN;
      else process.env.SWITCHBOARD_ORCH_NO_SPAWN=previous;
      await bridge.shutdown(); rmSync(dir,{recursive:true,force:true});
    }
  });
  it('hides local orchestration tools when orchestration is disabled (T10 regression guard)', async () => {
    const dir = makeBridgeWorkspace(false);
    const bridge = new SwitchboardStdioBridge({ cwd: dir, token: 'test-tok', clientId: randomUUID(), log: () => {} });
    try {
      const listed = await bridge.handleListTools();
      expect(listed.tools.some(t => t.name === 'switchboard_run_start')).toBe(false);
      expect(listed.tools.some(t => t.name === 'switchboard_run_status')).toBe(false);
      expect(listed.tools.some(t => t.name === 'switchboard_run_control')).toBe(false);
    } finally {
      await bridge.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('切换项目后不展示或接管前一身份的运行', { timeout: 20000 }, async () => {
    const dir = makeBridgeWorkspace(true);
    process.env.SWITCHBOARD_ORCH_NO_SPAWN = '1';
    const first = new SwitchboardStdioBridge({ cwd: dir, token: 'test-tok' });
    try {
      const start = await first.handleCallTool('switchboard_run_start', { change_id: randomUUID(), request_id: randomUUID() });
      const run_id = (start.structuredContent?.data as { run_id: string }).run_id;
      writeConnection(dir, { ...first.connection, project_id: randomUUID() }, { overwrite: true });
      const next = new SwitchboardStdioBridge({ cwd: dir, token: 'test-tok' });
      try {
        expect((await next.handleCallTool('switchboard_run_status', { run_id })).isError).toBe(true);
        expect(JSON.stringify(await next.handleCallTool('switchboard_run_status', {}))).not.toContain(run_id);
        expect((await next.handleCallTool('switchboard_run_control', { run_id, action: 'cancel', expected_control_version: 1 })).isError).toBe(true);
        const cli = (action: string, ...args: string[]) => spawnSync(process.execPath,
          ['--import', 'tsx', 'src/cli/orchestrate.ts', action, '--cwd', dir, ...args], { encoding: 'utf8' });
        const list = cli('list');
        expect(list.status).toBe(0);
        expect(list.stdout).not.toContain(run_id);
        for (const action of ['status', 'export', 'cancel', 'sync-cancel', 'sync-memory']) {
          const result = cli(action, '--run-id', run_id, '--control-version', '1');
          expect(result.status, action).not.toBe(0);
          expect(result.stderr + result.stdout).toMatch(/IDENTITY_MISMATCH/);
        }
      } finally { await next.shutdown(); }
    } finally {
      delete process.env.SWITCHBOARD_ORCH_NO_SPAWN;
      await first.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('exposes local tools when enabled, handles start/dedup/status/control, and blocks subagent recursion', async () => {
    const dir = makeBridgeWorkspace(true);
    process.env.SWITCHBOARD_ORCH_NO_SPAWN = '1';
    const bridge = new SwitchboardStdioBridge({ cwd: dir, token: 'test-tok', clientId: randomUUID(), log: () => {} });
    try {
      const listed = await bridge.handleListTools();
      expect(listed.tools.map(t => t.name)).toEqual(expect.arrayContaining([
        'switchboard_run_start',
        'switchboard_run_status',
        'switchboard_run_control',
      ]));

      const changeId = randomUUID();
      const started = await bridge.handleCallTool('switchboard_run_start', {
        change_id: changeId,
        template: 'standard',
        request_id: randomUUID(),
      });
      expect(started.isError).toBeFalsy();
      const data1 = (started.structuredContent as { data: { run_id: string; already_active: boolean } }).data;
      expect(data1.already_active).toBe(false);

      // Duplicate start for same change returns existing active run instead of launching a second writer (T07)
      const dup = await bridge.handleCallTool('switchboard_run_start', {
        change_id: changeId,
        template: 'standard',
        request_id: randomUUID(),
      });
      const data2 = (dup.structuredContent as { data: { run_id: string; already_active: boolean } }).data;
      expect(data2.run_id).toBe(data1.run_id);
      expect(data2.already_active).toBe(true);

      // Status inspection
      const status = await bridge.handleCallTool('switchboard_run_status', { run_id: data1.run_id });
      expect(status.isError).toBeFalsy();
      expect((status.structuredContent as { data: { state: string } }).data.state).toBe('queued');
      expect(status.structuredContent).toMatchObject({data:{legacy_diagnosis:{acceptance_version:1,history_verified:false,requires_confirmation:true}}});
      const upgrade=await bridge.handleCallTool('switchboard_run_control',{run_id:data1.run_id,action:'correct',expected_control_version:1,
        request_id:randomUUID(),correction:{acceptance_contract:{acceptance_version:2,rules:[],execution_policy:{}}}});
      expect(upgrade.isError).toBe(true);

      // Switch implementer role model ("换 Helium 实现")
      const sw = await bridge.handleCallTool('switchboard_run_control', {
        run_id: data1.run_id,
        action: 'switch_role_model',
        expected_control_version: 1,
        request_id: randomUUID(),
        role_override: { role: 'implementer_backend', model_profile: 'helium' },
      });
      expect(sw.isError).toBeFalsy();
      expect((sw.structuredContent as { data: { control_version: number } }).data.control_version).toBe(2);

      // Cancel run
      const cancelled = await bridge.handleCallTool('switchboard_run_control', {
        run_id: data1.run_id,
        action: 'cancel',
        expected_control_version: 2,
        request_id: randomUUID(),
        reason: 'User cancelled from chat',
      });
      expect(cancelled.isError).toBeFalsy();
      expect((cancelled.structuredContent as { data: { state: string } }).data.state).toBe('cancelled');

      // Subagent anti-recursion guard (T06)
      process.env.SWITCHBOARD_ORCHESTRATION_SUBAGENT = '1';
      const blockedList = await bridge.handleListTools();
      expect(blockedList.tools.some(t => t.name === 'switchboard_run_start')).toBe(false);
      const blockedCall = await bridge.handleCallTool('switchboard_run_start', { change_id: randomUUID(), request_id: randomUUID() });
      expect(blockedCall.isError).toBe(true);
      expect(blockedCall.content[0]?.text).toContain('POLICY_BLOCKED');
    } finally {
      delete process.env.SWITCHBOARD_ORCHESTRATION_SUBAGENT;
      delete process.env.SWITCHBOARD_ORCH_NO_SPAWN;
      await bridge.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
