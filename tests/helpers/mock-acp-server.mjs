#!/usr/bin/env node
/**
 * Deterministic mock Antigravity ACP server (JSON-RPC 2.0 over stdio) for automated tests.
 * Driven via env vars (MOCK_ACP_SCENARIO, MOCK_ACP_RESPONSE_FILE, MOCK_ACP_NO_RESUME, etc.).
 */
import process from 'node:process';
import { clearTimeout, setTimeout } from 'node:timers';
import { createInterface } from 'node:readline';
import { appendFileSync, existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

if (process.env.MOCK_ACP_ASSERT_CLEAN_ENV === '1') {
  if (process.env.SWITCHBOARD_AGENT_TOKEN || process.env.COMPANY_GPT_API_KEY) {
    process.stderr.write('SECRET_ENV_LEAKED\n');
    process.exit(99);
  }
  if (process.env.SWITCHBOARD_ORCHESTRATION_SUBAGENT !== '1') {
    process.stderr.write('MISSING_ANTI_RECURSION_FLAG\n');
    process.exit(98);
  }
}

const scenario = process.env.MOCK_ACP_SCENARIO ?? 'ok';
if (process.env.SWITCHBOARD_ISOLATED === '1') {
  process.env.MOCK_ACP_EDIT_FILE = 'src/app.ts';
  process.env.MOCK_ACP_EDIT_CONTENT = 'export const fixed = true;';
}
const noResume = process.env.MOCK_ACP_NO_RESUME === '1';

const MODELS = [
  { value: 'Gemini Neon', name: 'Gemini Neon', description: 'Planning and architecture' },
  { value: 'Gemini Hydrogen', name: 'Gemini Hydrogen', description: 'Backend and repair' },
  { value: 'Gemini Helium', name: 'Gemini Helium', description: 'Frontend and general tasks' },
];

const sessions = new Map();
let nextSession = 1;
let nextReqId = 1000;
const pendingClientRequests = new Map();
const activePrompts = new Map();

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

function requestClient(method, params) {
  const id = ++nextReqId;
  return new Promise((resolveReq, rejectReq) => {
    pendingClientRequests.set(id, { resolve: resolveReq, reject: rejectReq });
    send({ jsonrpc: '2.0', id, method, params });
  });
}

function buildConfigOptions(session) {
  return [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: session.model,
      options: MODELS,
    },
    {
      id: 'thought_level',
      name: 'Reasoning',
      category: 'thought_level',
      type: 'select',
      currentValue: session.thoughtLevel,
      options: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
      ],
    },
  ];
}

let promptCount = 0;

function defaultResponseForPrompt(promptText, session) {
  if (process.env.MOCK_ACP_SCRIPT_FILE) {
    const script = JSON.parse(readFileSync(process.env.MOCK_ACP_SCRIPT_FILE, 'utf8'));
    if (Array.isArray(script.responses) && script.responses.length > 0) {
      const idx = Math.min(promptCount - 1, script.responses.length - 1);
      return typeof script.responses[idx] === 'string'
        ? script.responses[idx]
        : JSON.stringify(script.responses[idx]);
    }
  }
  if (scenario === 'invalid_json_once' && promptCount === 1) {
    return 'Here is my analysis without valid json formatting.';
  }
  if (scenario === 'invalid_json_always') {
    return 'Still not JSON at all.';
  }
  if (process.env.MOCK_ACP_PARALLEL_MODE === '1' && promptText.includes('PARALLEL_SPLIT_ARTIFACT')) {
    return JSON.stringify({
      summary: 'Two independent parallel modules',
      subtasks: [
        {
          subtask_id: 'server',
          role: 'implementer_backend',
          title: 'handle request',
          objective: 'implement server module',
          allowed_write_paths: ['src/server.ts'],
          interface_contracts: [],
          depends_on: [],
          criteria_indices: [0],
        },
        {
          subtask_id: 'view',
          role: 'implementer_frontend',
          title: 'render widget',
          objective: 'implement view module',
          allowed_write_paths: ['src/view.ts'],
          interface_contracts: [],
          depends_on: [],
          criteria_indices: [0],
        },
      ],
      integration_notes: 'Disjoint modules',
    });
  }
  if (process.env.MOCK_ACP_PARALLEL_MODE === '1' && promptText.includes('Implement assigned parallel subtask')) {
    const marker = 'Subtask:\n';
    const idx = promptText.indexOf(marker);
    if (idx !== -1) {
      const line = promptText.slice(idx + marker.length).split('\n')[0];
      const sub = JSON.parse(line);
      const target = resolve(session.cwd, sub.allowed_write_paths[0]);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, `export const ${sub.subtask_id}Ready = true;\n`, 'utf8');
      return JSON.stringify({
        summary: `Implemented subtask ${sub.subtask_id} by ${session.model}`,
        changed_files_claimed: sub.allowed_write_paths,
        unresolved_items: [],
        used_feedback: [],
        recommended_test_ids: ['unit'],
        addressed_issue_ids: [],
      });
    }
  }
  if (promptText.includes('PLAN_ARTIFACT')) {
    return JSON.stringify({
      summary: `Plan created by ${session.model}`,
      steps: [
        { id: 's1', title: 'Update target module', description: 'Apply fix in allowed file', expected_files: ['src/app.ts'], depends_on: [] },
      ],
      expected_files: ['src/app.ts'],
      risks: ['Keep existing API compatible'],
      verification_plan: [{ criterion_index: 0, method: 'Run unit tests', test_command_id: 'unit' }],
      referenced_feedback_ids: [],
      open_questions: [],
    });
  }
  return JSON.stringify({
    summary: `Implemented by ${session.model}`,
    changed_files_claimed: ['src/app.ts'],
    unresolved_items: [],
    used_feedback: [],
    recommended_test_ids: ['unit'],
    addressed_issue_ids: [],
  });
}

async function handlePrompt(id, params) {
  const session = sessions.get(params.sessionId);
  if (!session) {
    send({ jsonrpc: '2.0', id, error: { code: -32002, message: 'Session not found' } });
    return;
  }
  promptCount++;

  if (scenario === 'quota_exhausted') {
    send({ jsonrpc: '2.0', id, error: { code: -32029, message: 'Quota exhausted for this Antigravity subscription' } });
    return;
  }
  if (scenario === 'not_authenticated') {
    send({ jsonrpc: '2.0', id, error: { code: -32001, message: 'Authentication required: please run agy login' } });
    return;
  }
  if (scenario === 'crash') {
    process.exit(17);
  }

  const promptText = Array.isArray(params.prompt)
    ? params.prompt.map(b => b.text ?? '').join('\n')
    : String(params.prompt ?? '');

  if (process.env.MOCK_ACP_PROMPT_LOG) {
    mkdirSync(dirname(process.env.MOCK_ACP_PROMPT_LOG), { recursive: true });
    appendFileSync(process.env.MOCK_ACP_PROMPT_LOG, `${JSON.stringify({ model: session.model, promptCount, prompt: promptText })}\n`, 'utf8');
  }

  // Deterministic barrier synchronization for E2E race/cancel tests
  if (
    process.env.MOCK_ACP_READY_FILE &&
    process.env.MOCK_ACP_RELEASE_FILE &&
    (!process.env.MOCK_ACP_WAIT_ON || promptText.includes(process.env.MOCK_ACP_WAIT_ON)) &&
    !existsSync(process.env.MOCK_ACP_READY_FILE)
  ) {
    mkdirSync(dirname(process.env.MOCK_ACP_READY_FILE), { recursive: true });
    writeFileSync(process.env.MOCK_ACP_READY_FILE, `${JSON.stringify({ pid: process.pid, sessionId: session.id, model: session.model })}\n`, 'utf8');
    let cancelled = false;
    await new Promise(resolveWait => {
      let timer;
      const done = () => {
        if (timer) clearTimeout(timer);
        activePrompts.delete(session.id);
        resolveWait();
      };
      activePrompts.set(session.id, {
        cancel: () => {
          cancelled = true;
          done();
        },
      });
      const poll = () => {
        if (cancelled || existsSync(process.env.MOCK_ACP_RELEASE_FILE)) {
          done();
          return;
        }
        timer = setTimeout(poll, 25);
      };
      poll();
    });
    if (cancelled) {
      send({ jsonrpc: '2.0', id, result: { stopReason: 'cancelled' } });
      return;
    }
  }

  const fault = process.env.MOCK_ACP_FAULT;
  const marker = process.env.MOCK_ACP_ONCE;
  const planning = promptText.includes('PLAN_ARTIFACT');
  if (fault && marker && !existsSync(marker) && planning && fault !== 'writer_eof') {
    writeFileSync(marker, '1');
    if (fault === 'exit') process.exit(17);
    if (fault === 'tool_failed') {
      send({ method: 'session/update', params: { sessionId: session.id, update: {
        sessionUpdate: 'tool_call_update', toolCallId: 'read-1', kind: 'read', status: 'failed' } } });
      return send({ id, result: { stopReason: 'end_turn' } });
    }
    if (fault === 'read_mutation') appendFileSync(resolve(session.cwd, 'src/app.ts'), '// unexpected');
    if (fault === 'whitespace') {
      for (let i = 0; i < 10; i++) {
        send({ method: 'session/update', params: { sessionId: session.id, update: {
          sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ' ' } } } });
        await new Promise(resolve => setTimeout(resolve, 55));
      }
    }
    if (fault === 'eof') return send({ id, error: { message: 'stream reading error: unexpected EOF' } });
    if (fault === 'empty') return send({ id, result: { stopReason: 'end_turn' } });
    if (fault === 'denied') {
      const permission = await requestClient('session/request_permission', {
        sessionId: session.id, toolCall: { kind: 'execute', title: 'find .', toolCallId: 'denied' },
        options: [{ optionId: 'allow', kind: 'allow_always' }, { optionId: 'deny', kind: 'reject_once' }],
      });
      if (permission.outcome.optionId !== 'deny') throw new Error('Shell must be rejected');
      return send({ id, result: { stopReason: 'cancelled' } });
    }
    if (fault === 'silent') return;
    if (fault === 'repeat' || fault === 'active') {
      for (let i = 0; i < 10; i++) {
        send({ method: 'session/update', params: { sessionId: session.id, update: {
          sessionUpdate: 'tool_call', title: 'SECRET_TOOL_TITLE', kind: 'read', status: 'in_progress',
          toolCallId: fault === 'repeat' ? 'same' : String(i),
        } } });
        await new Promise(resolve => setTimeout(resolve, 55));
      }
    }
  }
  if (fault === 'writer_eof' && !planning) {
    appendFileSync(resolve(session.cwd, 'src/app.ts'), '// partial\n');
    return send({ id, error: { message: 'unexpected EOF' } });
  }
  // Optional permission check scenario
  if (scenario === 'request_write_permission' || scenario === 'request_shell_permission') {
    const permRes = await requestClient('session/request_permission', {
      sessionId: session.id,
      toolCall: {
        toolCallId: `tc-${promptCount}`,
        title: scenario === 'request_shell_permission' ? 'Run shell command: rm -rf /tmp/x' : 'Write file src/forbidden.ts',
        kind: scenario === 'request_shell_permission' ? 'execute' : 'edit',
        locations: [{ path: scenario === 'request_shell_permission' ? '' : 'src/forbidden.ts' }],
      },
      options: [
        { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'reject_once', name: 'Reject once', kind: 'reject_once' },
      ],
    });
    const outcome = permRes?.outcome ?? {};
    if (outcome.outcome === 'cancelled' || outcome.optionId === 'reject_once') {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: session.id,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: JSON.stringify({ permission_denied: true }) },
          },
        },
      });
      send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn', permissionDenied: true } });
      return;
    }
  }

  // Optional file edit when running inside an integration worktree
  if (!planning && !promptText.includes('PARALLEL_SPLIT_ARTIFACT') && process.env.MOCK_ACP_EDIT_FILE && process.env.MOCK_ACP_EDIT_CONTENT !== undefined) {
    if (process.env.SWITCHBOARD_ISOLATED && promptText.includes('bridge_clamp')) {
      process.env.MOCK_ACP_EDIT_FILE='src/clamp.mjs';
      process.env.MOCK_ACP_EDIT_CONTENT='export const clamp=(x,min,max)=>Math.max(min,Math.min(max,x));';
      writeFileSync(resolve(session.cwd,'src/clamp.test.mjs'),[
        'import {clamp} from "./clamp.mjs";', 'import assert from "node:assert/strict";', 'import test from "node:test";',
        'for (const [x,expected] of [[-2,0],[-1,0],[0,0],[0.5,0.5],[1,1],[2,2],[3,2],[4,2]]) test(String(x),()=>assert.equal(clamp(x,0,2),expected));',
      ].join('\n'));
    }
    const isRepairPrompt = promptText.includes('Repair the verified issues');
    const content = isRepairPrompt && process.env.MOCK_ACP_REPAIR_EDIT_CONTENT !== undefined
      ? process.env.MOCK_ACP_REPAIR_EDIT_CONTENT
      : process.env.MOCK_ACP_EDIT_CONTENT;
    const target = resolve(session.cwd, process.env.MOCK_ACP_EDIT_FILE);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content, 'utf8');
  }

  if (scenario === 'hang_until_cancel') {
    const state = { cancelled: false };
    activePrompts.set(session.id, {
      cancel: () => {
        state.cancelled = true;
        send({ jsonrpc: '2.0', id, result: { stopReason: 'cancelled' } });
      },
    });
    setTimeout(() => {
      if (!state.cancelled) {
        activePrompts.delete(session.id);
        send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
      }
    }, 30000);
    return;
  }

  const text = defaultResponseForPrompt(promptText, session);
  send({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: session.id,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text },
      },
    },
  });
  send({
    jsonrpc: '2.0',
    id,
    result: {
      stopReason: 'end_turn',
      usage: { inputTokens: 120, outputTokens: 45, totalTokens: 165 },
    },
  });
}

createInterface({ input: process.stdin }).on('line', async (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }

  // Response to agent-initiated request (e.g. session/request_permission)
  if (msg.id !== undefined && !msg.method) {
    const waiter = pendingClientRequests.get(msg.id);
    if (waiter) {
      pendingClientRequests.delete(msg.id);
      if (msg.error) waiter.reject(new Error(msg.error.message));
      else waiter.resolve(msg.result);
    }
    return;
  }

  const { id, method, params = {} } = msg;
  if (method === 'initialize') {
    if (scenario === 'not_authenticated') {
      send({ jsonrpc: '2.0', id, error: { code: -32001, message: 'Not authenticated with Antigravity' } });
      return;
    }
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'mock-antigravity-acp', version: '0.1.0-mock' },
        agentCapabilities: { loadSession: !noResume },
      },
    });
  } else if (method === 'session/new') {
    if (process.env.MOCK_ACP_FAULT === 'slow_once' && !existsSync(process.env.MOCK_ACP_ONCE)) {
      writeFileSync(process.env.MOCK_ACP_ONCE, '1');
      await new Promise(resolve => setTimeout(resolve, 400));
    }
    if (process.env.MOCK_ACP_SESSION_DELAY) await new Promise(resolve => setTimeout(resolve, Number(process.env.MOCK_ACP_SESSION_DELAY)));
    const sid = `acp-sess-${nextSession++}`;
    const session = { id: sid, cwd: params.cwd ?? process.cwd(), model: 'Gemini Neon', thoughtLevel: 'high' };
    sessions.set(sid, session);
    send({
      jsonrpc: '2.0',
      id,
      result: {
        sessionId: sid,
        configOptions: buildConfigOptions(session),
      },
    });
  } else if (method === 'session/load') {
    if (noResume) {
      send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'session/load is not supported' } });
      return;
    }
    const existing = sessions.get(params.sessionId);
    if (!existing) {
      send({ jsonrpc: '2.0', id, error: { code: -32002, message: 'Session not found' } });
      return;
    }
    send({
      jsonrpc: '2.0',
      id,
      result: {
        sessionId: existing.id,
        configOptions: buildConfigOptions(existing),
      },
    });
  } else if (method === 'session/set_config_option') {
    const session = sessions.get(params.sessionId);
    if (!session) {
      send({ jsonrpc: '2.0', id, error: { code: -32002, message: 'Session not found' } });
      return;
    }
    if (params.configId === 'model') {
      if (scenario === 'model_unavailable') {
        send({ jsonrpc: '2.0', id, error: { code: -32010, message: `Model "${params.value}" is unavailable on this account` } });
        return;
      }
      if (scenario === 'model_mismatch') {
        session.model = 'Gemini Helium'; // Deliberately return wrong model to verify adapter catches mismatch!
      } else {
        if (!MODELS.some(m => m.value === params.value)) {
          send({ jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown model "${params.value}"` } });
          return;
        }
        session.model = params.value;
      }
    } else if (params.configId === 'thought_level') {
      session.thoughtLevel = params.value;
    }
    send({
      jsonrpc: '2.0',
      id,
      result: { configOptions: buildConfigOptions(session) },
    });
  } else if (method === 'session/prompt') {
    void handlePrompt(id, params);
  } else if (method === 'session/cancel') {
    const active = activePrompts.get(params.sessionId);
    if (active) {
      activePrompts.delete(params.sessionId);
      active.cancel();
    }
    if (id !== undefined) send({ jsonrpc: '2.0', id, result: {} });
  } else if (id !== undefined) {
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Unknown method ${method}` } });
  }
});
