// Explicit foreground companion for clients that only use HTTP MCP. It never
// accepts a workspace, credential name or destination from the remote queue.
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { receiveAdminControl } from '../src/client/admin-control.js';
import { readConnection } from '../src/client/connection.js';
import { canonical } from '../src/domain/contracts.js';
import { loadOrchestrationConfig } from '../src/orchestration/config.js';
import { isOrchestrationSubagentProcess } from '../src/orchestration/controller.js';

const { values } = parseArgs({ options: { cwd: { type: 'string' }, server: { type: 'string' }, once: { type: 'boolean' } } });
if (!values.cwd || !values.server || isOrchestrationSubagentProcess()) throw new Error('需要操作者指定 --cwd 和 --server');
const cwd = resolve(values.cwd);
const connection = readConnection(cwd);
const server = new URL(values.server);
if (server.href !== connection.server_url || server.username || server.password || server.search || server.hash ||
    !server.pathname.endsWith('/mcp') || (server.protocol !== 'https:' && !['localhost','127.0.0.1','[::1]'].includes(server.hostname))) {
  throw new Error('连接目标不匹配：仅允许明确指定的 HTTPS 或本机 MCP 地址');
}
const token = process.env.SWITCHBOARD_AGENT_TOKEN;
if (!token) throw new Error('请由启动器注入原执行端 SWITCHBOARD_AGENT_TOKEN');
do {
  if (!loadOrchestrationConfig(cwd).enabled || canonical(readConnection(cwd)) !== canonical(connection)) {
    throw new Error('本地编排已禁用或连接发生变化，停止接收');
  }
  try {
    const result = await receiveAdminControl(cwd, token, connection, process.env.SWITCHBOARD_ORCH_NO_SPAWN !== '1');
    if (result) console.error(JSON.stringify({ event:'admin.control', result }));
  } catch {
    console.error('后台交接暂不可用，请检查原执行身份和服务连接');
    if (values.once) process.exitCode = 1;
  }
  if (!values.once) await delay(10000);
} while (!values.once);
