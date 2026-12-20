import { readFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolve } from 'node:path';
import { AgentRuntime } from '../src/adapter/runtime.js';
import { applyLegacyEnv } from '../src/legacy.js';

applyLegacyEnv();

const projectId = process.env.SWITCHBOARD_PROJECT_ID;
const member = process.env.SWITCHBOARD_MEMBER ?? 'agent';
if (!projectId) throw new Error('Set SWITCHBOARD_PROJECT_ID');

let token = process.env.SWITCHBOARD_AGENT_TOKEN?.trim() ?? '';
if (!token) {
  if (!process.env.SWITCHBOARD_MEMBER) {
    throw new Error('Set SWITCHBOARD_AGENT_TOKEN (recommended for accounts mode) or SWITCHBOARD_MEMBER with local client-tokens.json');
  }
  const tokens = JSON.parse(await readFile(process.env.SWITCHBOARD_CLIENT_TOKENS_FILE ?? '.switchboard/client-tokens.json', 'utf8')) as {
    clients: { member: string; role: string; token: string }[];
  };
  const credential = tokens.clients.find(c => c.member === member && c.role === 'agent');
  if (!credential) throw new Error('No agent credential for this member');
  token = credential.token;
}

const cwd = resolve(process.env.SWITCHBOARD_AGENT_CWD ?? `.switchboard/workspaces/${member.replace(/[^a-zA-Z0-9_-]/g, '_')}-${projectId}`);
const git = promisify(execFile);
let root: string | undefined;
try { root = (await git('git', ['rev-parse', '--show-toplevel'], { cwd })).stdout.trim(); } catch { /* A fresh default worktree is created below. */ }
if (process.env.SWITCHBOARD_AGENT_CWD) {
  if (root !== cwd) throw new Error('SWITCHBOARD_AGENT_CWD must be the root of an independent Git worktree');
} else if (root !== cwd) {
  await git('git', ['worktree', 'add', '-b', `codex/agent-${member.replace(/[^a-zA-Z0-9_-]/g, '_')}-${projectId.slice(0, 8)}`, cwd, 'HEAD']);
}
const adapter = new AgentRuntime({
  url: process.env.SWITCHBOARD_MCP_URL ?? 'http://127.0.0.1:3000/mcp',
  token,
  projectId,
  cwd,
  journal: resolve(process.env.SWITCHBOARD_RUNTIME_JOURNAL ?? `.switchboard/runtimes/${member}-${projectId}.json`),
  maxTurns: Number(process.env.SWITCHBOARD_MAX_TURNS ?? 12),
  maxMinutes: Number(process.env.SWITCHBOARD_MAX_MINUTES ?? 30),
});
process.once('SIGINT', () => adapter.stop());
process.once('SIGTERM', () => adapter.stop());
console.log(await adapter.run());
