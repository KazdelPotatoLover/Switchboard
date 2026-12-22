// Local protocol inventory only. Never issue login, account, session or inference requests.
import { execFileSync, spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { release } from 'node:os';
import { offlineProbe } from '../src/orchestration/isolation.js';

async function initialize(client:string, argv:string[], acp:boolean) {
  const box = offlineProbe(client, ['/client', ...argv]);
  const proc = spawn(box.binary, box.args, {env:{},stdio:['pipe','pipe','ignore'],timeout:8000,killSignal:'SIGKILL'});
  const clientInfo = {name:'switchboard',version:'0.1.0'};
  const params = acp ? {clientInfo, protocolVersion:1, clientCapabilities:{
    fs:{readTextFile:false,writeTextFile:false},terminal:false,
  }} : {clientInfo,capabilities:{experimentalApi:true}};
  let status = 'no_reply', bytes = 0, pending = '';
  let capabilityKeys:string[] = [];
  const closed = new Promise<void>((done,reject) => {
    proc.once('error',reject);
    proc.once('close',() => done());
  });
  proc.stdin.on('error',() => { status = 'pipe_closed'; });
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data',(chunk:string) => {
    bytes += Buffer.byteLength(chunk);
    if (bytes > 262144) { status='oversize'; proc.kill('SIGKILL'); return; }
    pending += chunk;
    const lines = pending.split('\n');
    pending = lines.pop()!;
    for (const line of lines) {
      if (status !== 'no_reply') break;
      try {
        const msg = JSON.parse(line);
        if (msg.method && msg.id !== undefined) status = 'unexpected_request';
        else if (msg.id !== 1) continue;
        else if (msg.result && !msg.error) {
          status = 'initialized';
          const caps = acp ? msg.result.agentCapabilities : msg.result;
          capabilityKeys = Object.keys(caps ?? {}).filter(k => /^[a-zA-Z]{1,40}$/.test(k));
        } else status = 'rejected';
      } catch { status = 'invalid_reply'; }
      proc.stdin.end();
    }
  });
  proc.stdin.write(JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize',params})+'\n');
  await closed;
  return {status,capabilityKeys,exit:proc.exitCode,signal:proc.signalCode};
}

const [codex,agy] = process.argv.slice(2);
if (!codex || !agy) throw new Error('Pass absolute paths to trusted Codex and agy binaries');
for (const [id, path, argv, roles] of [
  ['codex',codex,['app-server','--listen','stdio://'],['plan_reviewer','auditor']],
  ['antigravity',agy,['acp','--stdio','--process-per-session','--disable-telemetry','--sandbox',
    '--include-default-customizations=false'],['planner','implementer_backend']],
] as const) {
  const client = realpathSync(path);
  const v = offlineProbe(client,['/client','--version']);
  const version = execFileSync(v.binary,v.args,{env:{},timeout:5000,maxBuffer:4096,encoding:'utf8'}).trim();
  if (!/^(codex-cli )?[0-9.]+$/.test(version)) throw new Error('Unexpected version format');
  const report = {id,version,roles,argv,kernel:release(),at:new Date().toISOString(),
    bwrap:execFileSync('/usr/bin/bwrap',['--version'],{encoding:'utf8'}).trim(),
    network:'none',profile:'ephemeral',inference_requests:0,can_dispatch:false,
    initialize:await initialize(client,[...argv],id==='antigravity')};
  console.log(JSON.stringify(report));
}
