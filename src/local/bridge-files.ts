import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, fsyncSync, linkSync, lstatSync, mkdirSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MANAGED_END, MANAGED_START } from '../client/setup.js';
import { DomainError } from '../domain/contracts.js';
import { directoryId, optionalStat, stale, withDirectory, type Directory } from './directories.js';
import { metadata } from './git-preview.js';

const instructions = [MANAGED_START, '## Switchboard 本机协作',
  '- 仅处理当前用户的需求。调查或改代码前，用 switchboard_get_project({}) 取得 selected_project_id，调用 switchboard_begin_work 登记工作并查看相关工作与历史经验。',
  '- 每个对话保留稳定的 conversation_key，每个独立需求使用一个 intent_key，每次写入提供 request_id，均用 UUID；重试复用原值。纠正要求用 switchboard_update_intent 更新原目标。',
  '- 开工前用 switchboard_manage_claim 认领，按阶段用 switchboard_report_progress 汇报，记录真实验证结果。仅在已知时上报 model_name。仅发送脱敏摘要，不上传源码、密钥或原始对话。',
  '- 客户端未加载工具时说明未同步，不把本机登记当作模型派发，不自行启动模型、合并或推送。', MANAGED_END].join('\n');
const start = '# SWITCHBOARD:STDIO:START';
const end = '# SWITCHBOARD:STDIO:END';
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const conflict = () => new DomainError('LOCAL_BRIDGE_CONFLICT', '请检查 .codex/config.toml 和 AGENTS.md 的内容、权限与同名配置。不会强制覆盖。', 409);
const base = fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? '../../' : '../../../', import.meta.url));

export function bridgeTarget(state: string, root: string, key: string) {
  const socket = join(state, 'mcp-' + hash(key).slice(0, 24) + '.sock');
  const script = resolve(base, 'scripts/solo-stdio.mjs');
  if (Buffer.byteLength(socket) > 107) throw conflict();
  for (const path of [script, process.execPath, '/usr/bin/env', '/usr/bin/python3']) {
    const real = realpathSync(path);
    const info = lstatSync(real);
    if (real.startsWith(root + '/') || (path === script && real !== script) || !info.isFile() ||
        (info.mode & 0o022) || (info.uid !== 0 && info.uid !== process.getuid!())) throw conflict();
  }
  // Start with an empty environment, even when Codex has inherited Node flags.
  const launch = { command: '/usr/bin/env', args: ['-i', process.execPath, script, socket, hash(root)] };
  const block = [start, '[mcp_servers.switchboard]', 'command = ' + JSON.stringify(launch.command),
    'args = ' + JSON.stringify(launch.args), end].join('\n');
  return { socket, launch, block, journal: join(state, 'clients', hash(key)) };
}
export type BridgeTarget = ReturnType<typeof bridgeTarget>;

// Parse the entire proposed file, including quoted/dotted keys and implicit
// tables. No config, values, or parser diagnostics leave this process tree.
function verifyToml(source: string, target: BridgeTarget) {
  const code = [
    'import json,sys,tomllib',
    'source,expected=json.load(sys.stdin)',
    'actual=tomllib.loads(source)["mcp_servers"]["switchboard"]',
    'sys.exit(0 if actual==expected else 1)',
  ].join('\n');
  const result = spawnSync('/usr/bin/python3', ['-I', '-S', '-c', code], {
    cwd: '/', env: { LC_ALL: 'C.UTF-8' }, timeout: 2000, maxBuffer: 4096,
    input: JSON.stringify([source, target.launch]),
  });
  if (result.status !== 0) throw conflict();
}

function merge(source: string, first: string, last: string, block: string) {
  if (source.includes('\uFFFD') || source.includes('\0')) throw conflict();
  if (source.includes(first) || source.includes(last)) {
    if (source.split(first).length !== 2 || source.split(last).length !== 2 ||
        !('\n' + source + '\n').includes('\n' + block + '\n')) throw conflict();
    return source;
  }
  return source + (source ? (source.endsWith('\n') ? '\n' : '\n\n') : '') + block + '\n';
}

function stamp(dir: Directory, name: string) {
  if (realpathSync(dir.fdPath) !== dir.path) throw stale();
  const parent = lstatSync(dir.path, { bigint: true });
  if (directoryId(parent) !== dir.id || (parent.mode & 0o022n)) throw conflict();
  const info = lstatSync(join(dir.fdPath, name), { bigint: true, throwIfNoEntry: false });
  if (!info) return null;
  if (!info.isFile() || info.uid !== BigInt(process.getuid!()) || info.nlink !== 1n ||
      (info.mode & 0o600n) !== 0o600n || (info.mode & 0o7022n)) throw conflict();
  return [info.dev, info.ino, info.ctimeNs, info.mode].join(':');
}

function publish(dir: Directory, name: string, before: string | null, data: string) {
  const file = join(dir.fdPath, name);
  const temp = join(dir.fdPath, '.' + randomUUID() + '.tmp');
  writeFileSync(temp, data, { mode: 0o600, flag: 'wx', flush: true });
  let renamed = false;
  try {
    if (before) chmodSync(temp, lstatSync(file).mode & 0o777);
    if (stamp(dir, name) !== before) throw stale();
    if (before) { renameSync(temp, file); renamed = true; }
    else linkSync(temp, file);
    fsyncSync(dir.handle.fd);
  } finally { if (!renamed) unlinkSync(temp); }
}

export async function bridgeFiles(root: Directory, target: BridgeTarget, write?: { snapshot: string; authorize: () => void }) {
  const path = join(root.fdPath, '.codex');
  const inspect = async (codex?: Directory) => {
    const a = stamp(root, 'AGENTS.md');
    const b = codex ? stamp(codex, 'config.toml') : null;
    const agents = await metadata(root, 'AGENTS.md', 32768, conflict) ?? '';
    const toml = codex ? await metadata(codex, 'config.toml', 131072, conflict) ?? '' : '';
    const nextAgents = merge(agents, MANAGED_START, MANAGED_END, instructions);
    const nextToml = merge(toml, start, end, target.block);
    if (Buffer.byteLength(nextAgents) > 32768 || Buffer.byteLength(nextToml) > 131072) throw conflict();
    verifyToml(nextToml, target);
    const snapshot = hash(JSON.stringify([root.id, codex?.id, a, b, agents, toml, target.block]));
    const files = [...(agents === nextAgents ? [] : ['AGENTS.md']), ...(toml === nextToml ? [] : ['.codex/config.toml'])];
    if (write) {
      if (snapshot !== write.snapshot || stamp(root, 'AGENTS.md') !== a ||
          (codex ? stamp(codex, 'config.toml') !== b : lstatSync(path, { throwIfNoEntry: false }))) throw stale();
      write.authorize();
      if (agents !== nextAgents) publish(root, 'AGENTS.md', a, nextAgents);
      if (toml !== nextToml) {
        if (codex) publish(codex, 'config.toml', b, nextToml);
        else {
          mkdirSync(path, { mode: 0o700 });
          await withDirectory(root, '.codex', async d => { write.authorize(); publish(d, 'config.toml', null, nextToml); });
        }
      }
    }
    return { snapshot, files };
  };
  try {
    return await optionalStat(path) ? await withDirectory(root, '.codex', inspect) : await inspect();
  } catch (error) {
    if (error instanceof DomainError && error.code === 'LOCAL_PROJECT_DENIED') throw error;
    throw conflict();
  }
}
