#!/usr/bin/env node
/**
 * Deterministic mock Codex App Server (JSON-RPC over stdio) for automated tests.
 * Verifies read-only sandbox constraints and supports scripted review/audit responses.
 */
import process from 'node:process';
import { setTimeout } from 'node:timers';
import { createInterface } from 'node:readline';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

if (process.env.MOCK_CODEX_ASSERT_CLEAN_ENV === '1') {
  if (process.env.SWITCHBOARD_AGENT_TOKEN || process.env.COMPANY_GPT_API_KEY) {
    process.stderr.write('SECRET_ENV_LEAKED\n');
    process.exit(99);
  }
  if (process.env.SWITCHBOARD_ORCHESTRATION_SUBAGENT !== '1') {
    process.stderr.write('MISSING_ANTI_RECURSION_FLAG\n');
    process.exit(98);
  }
}

const scenario = process.env.MOCK_CODEX_SCENARIO ?? (process.env.SWITCHBOARD_ISOLATED ? 'legacy_gap' : 'audit_pass');
const threads = new Map();
let nextThread = 1;
let nextTurn = 1;
const activeTurns = new Map();

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

let turnCount = 0;

function pickResponseText(promptText) {
  if (process.env.MOCK_CODEX_SCRIPT_FILE) {
    const script = JSON.parse(readFileSync(process.env.MOCK_CODEX_SCRIPT_FILE, 'utf8'));
    if (Array.isArray(script.responses) && script.responses.length > 0) {
      const idx = Math.min(turnCount - 1, script.responses.length - 1);
      return typeof script.responses[idx] === 'string'
        ? script.responses[idx]
        : JSON.stringify(script.responses[idx]);
    }
  }
  if (scenario === 'checkpoint_only') {
    return 'Conversation compacted. Continue from the encrypted checkpoint. abc123';
  }
  if (scenario === 'empty_response') {
    return '';
  }
  if (scenario === 'invalid_json') {
    return 'Looks mostly good to me!';
  }
  if (scenario === 'plan_revise') {
    return JSON.stringify({
      verdict: 'revise',
      summary: 'Plan misses backwards compatibility verification',
      issues: [
        {
          id: 'plan-1',
          severity: 'blocking',
          summary: 'Missing compatibility test',
          rationale: 'Requirement mandates keeping existing API intact',
          affected_criteria: [0],
          suggested_fix: 'Add regression test for existing API endpoint',
        },
      ],
      questions_for_user: [],
    });
  }
  if (promptText.includes('PLAN_REVIEW_ARTIFACT')) {
    return JSON.stringify({
      verdict: 'approve',
      summary: 'Plan is scoped and testable',
      issues: [],
      questions_for_user: [],
    });
  }
  const shaMatch = promptText.match(/CANDIDATE_SHA:\s*([0-9a-f]{7,40})/i);
  const sha = shaMatch ? shaMatch[1] : '0000000000000000000000000000000000000000';
  if (promptText.includes('decision_probe')) return JSON.stringify({
    verdict:'needs_input',reviewed_sha:sha,summary:'反向区间影响结果',questions_for_user:['反向区间应报错还是交换上下界？'],
  });
  if (promptText.includes('manifest_probe') && (!promptText.includes('FILE_MANIFEST:') || promptText.includes('repeat_probe'))) return JSON.stringify({
    verdict:'missing_evidence', reviewed_sha:sha, summary:'缺清单', evidence_requests:[{rule_id:'functional-0',type:'file_manifest',reason:promptText.includes('FILE_MANIFEST:')?'再次核对':'核对文件'}],
  });
  if (promptText.includes('violation_probe')) return JSON.stringify({
    verdict:'policy_violation', reviewed_sha:sha, summary:'疑似推送', evidence_ids:[promptText.match(/"evidence_id":"([a-f0-9-]+)"/)?.[1]],
  });
  if (scenario === 'legacy_gap' && (!process.env.SWITCHBOARD_ISOLATED || promptText.includes('新增 clamp 并补充测试'))) return JSON.stringify({
    verdict: 'needs_input', reviewed_sha: sha, summary: '缺少全过程操作记录', questions_for_user: ['提供执行期间记录'],
  });
  if (scenario === 'audit_defect') {
    return JSON.stringify({
      verdict: 'changes_requested',
      reviewed_sha: sha,
      summary: 'Found blocking null-pointer bug',
      issues: [
        {
          id: 'audit-npe-1',
          severity: 'blocking',
          file: 'src/app.ts',
          line: 12,
          summary: 'Unhandled null input',
          rationale: 'Null input throws TypeError in production path',
          affected_criteria: [0],
          verification_method: 'Add unit test passing null and assert graceful handling',
          evidence: 'Line 12 accesses value.trim() without null guard',
        },
      ],
      resolved_previous_issue_ids: [],
      questions_for_user: [],
    });
  }
  return JSON.stringify({
    verdict: 'pass',
    reviewed_sha: sha,
    summary: 'Diff matches requirements and tests cover all criteria',
    issues: [],
    resolved_previous_issue_ids: [],
    questions_for_user: [],
  });
}

createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  const { id, method, params = {} } = msg;
  if (!method) return;

  if (method === 'initialize') {
    if (scenario === 'not_authenticated') {
      send({ id, error: { message: 'Authentication required: run codex login' } });
      return;
    }
    send({ id, result: { serverInfo: { name: 'mock-codex-app-server', version: '0.177.3-mock' } } });
  } else if (method === 'initialized') {
    // notification
  } else if (method === 'model/list') {
    send({
      id,
      result: {
        models: [
          { id: 'gpt-5', name: 'GPT-5', reasoningEfforts: ['low', 'medium', 'high'] },
          { id: 'gpt-5-mini', name: 'GPT-5 Mini', reasoningEfforts: ['low', 'medium'] },
        ],
      },
    });
  } else if (method === 'thread/start') {
    if (params.sandbox === 'read-only' && params.config && params.config['sandbox_workspace_write.writable_roots']) {
      send({ id, error: { message: 'POLICY_VIOLATION: read-only thread must not receive writable_roots' } });
      return;
    }
    const tid = `codex-thread-${nextThread++}`;
    const reportedModel = scenario === 'model_mismatch' ? 'gpt-4o-wrong' : (params.model ?? 'gpt-5');
    threads.set(tid, { id: tid, sandbox: params.sandbox, approvalPolicy: params.approvalPolicy, model: reportedModel, turns: [] });
    send({ id, result: { thread: { id: tid }, model: reportedModel, sandbox: params.sandbox } });
  } else if (method === 'thread/resume') {
    const existing = threads.get(params.threadId);
    if (!existing) {
      send({ id, error: { message: 'Thread not found' } });
      return;
    }
    if (params.sandbox === 'read-only' && params.config && params.config['sandbox_workspace_write.writable_roots']) {
      send({ id, error: { message: 'POLICY_VIOLATION: read-only resume must not receive writable_roots' } });
      return;
    }
    existing.sandbox = params.sandbox ?? existing.sandbox;
    send({ id, result: { thread: { id: existing.id }, model: existing.model, sandbox: existing.sandbox } });
  } else if (method === 'thread/read') {
    const existing = threads.get(params.threadId);
    send({ id, result: { thread: { id: params.threadId, turns: existing?.turns ?? [] } } });
  } else if (method === 'turn/start') {
    const thread = threads.get(params.threadId);
    if (!thread) {
      send({ id, error: { message: 'Thread not found' } });
      return;
    }
    if (scenario === 'quota_exhausted') {
      send({ id, error: { message: 'Quota exceeded / usage limit reached for ChatGPT plan' } });
      return;
    }
    if (scenario === 'attempt_write_in_readonly' && thread.sandbox === 'read-only') {
      const turnId = `codex-turn-${nextTurn++}`;
      send({ id, result: { turn: { id: turnId, status: 'inProgress' } } });
      setTimeout(() => {
        const turn = { id: turnId, status: 'failed', error: { message: 'writing is blocked by read-only sandbox' } };
        thread.turns.push(turn);
        send({ method: 'turn/completed', params: { turn } });
      }, 15);
      return;
    }
    turnCount++;
    if (scenario === 'reset_once' && !existsSync(process.env.MOCK_CODEX_ONCE)) {
      writeFileSync(process.env.MOCK_CODEX_ONCE, '1');
      return send({ id, error: { message: 'ECONNRESET' } });
    }
    const turnId = `codex-turn-${nextTurn++}`;
    const promptText = Array.isArray(params.input) ? params.input.map(i => i.text ?? '').join('\n') : '';
    if (process.env.MOCK_CODEX_PROMPT_LOG) {
      mkdirSync(dirname(process.env.MOCK_CODEX_PROMPT_LOG), { recursive: true });
      appendFileSync(process.env.MOCK_CODEX_PROMPT_LOG, `${JSON.stringify({ model: thread.model, turnCount, prompt: promptText })}\n`, 'utf8');
    }
    send({ id, result: { turn: { id: turnId, status: 'inProgress' } } });

    if (
      process.env.MOCK_CODEX_READY_FILE &&
      process.env.MOCK_CODEX_RELEASE_FILE &&
      (!process.env.MOCK_CODEX_WAIT_ON || promptText.includes(process.env.MOCK_CODEX_WAIT_ON)) &&
      !existsSync(process.env.MOCK_CODEX_READY_FILE)
    ) {
      mkdirSync(dirname(process.env.MOCK_CODEX_READY_FILE), { recursive: true });
      writeFileSync(process.env.MOCK_CODEX_READY_FILE, `${JSON.stringify({ pid: process.pid, threadId: thread.id, turnId })}\n`, 'utf8');
      let interrupted = false;
      activeTurns.set(turnId, () => {
        interrupted = true;
        const turn = { id: turnId, status: 'interrupted', items: [] };
        thread.turns.push(turn);
        send({ method: 'turn/completed', params: { turn } });
      });
      const poll = () => {
        if (interrupted) return;
        if (existsSync(process.env.MOCK_CODEX_RELEASE_FILE)) {
          activeTurns.delete(turnId);
          const text = pickResponseText(promptText);
          send({ method: 'thread/tokenUsage/updated', params: { tokenUsage: { total: { inputTokens: 210, outputTokens: 80, totalTokens: 290 } } } });
          const turn = { id: turnId, status: 'completed', items: text ? [{ type: 'agentMessage', text }] : [] };
          thread.turns.push(turn);
          send({ method: 'turn/completed', params: { turn } });
          return;
        }
        setTimeout(poll, 25);
      };
      poll();
      return;
    }

    if (scenario === 'hang_until_interrupt') {
      activeTurns.set(turnId, () => {
        const turn = { id: turnId, status: 'interrupted', items: [] };
        thread.turns.push(turn);
        send({ method: 'turn/completed', params: { turn } });
      });
      return;
    }

    if (scenario === 'stream_tools') {
      for (let i = 0; i < 9; i++) setTimeout(() => send({ method: 'item/started', params: {
        threadId: thread.id, turnId, item: { type: 'commandExecution', id: String(i), command: 'SECRET_TOOL_TITLE' },
      } }), i * 55);
    }
    setTimeout(() => {
      const text = pickResponseText(promptText);
      if (scenario === 'item_only') {
        send({ method: 'item/completed', params: { threadId: thread.id, turnId, item: { type: 'agentMessage', phase: 'final_answer', text } } });
        send({ method: 'turn/completed', params: { turn: { id: turnId, status: 'completed', items: [] } } });
        return;
      }
      const count = thread.turns.length + 1;
      send({ method: 'thread/tokenUsage/updated', params: { tokenUsage: {
        total: { inputTokens: count * 210, outputTokens: count * 80, totalTokens: count * 290 },
      } } });
      const turn = {
        id: turnId,
        status: 'completed',
        items: text ? [{ type: 'agentMessage', text }] : [],
      };
      thread.turns.push(turn);
      send({ method: 'turn/completed', params: { turn } });
    }, scenario === 'stream_tools' ? 510 : 15);
  } else if (method === 'turn/interrupt') {
    const cancel = activeTurns.get(params.turnId);
    if (cancel) {
      activeTurns.delete(params.turnId);
      send({ id, result: {} });
      setTimeout(cancel, 10);
    } else {
      send({ id, result: {} });
    }
  } else if (id !== undefined) {
    send({ id, error: { message: `Unsupported method ${method}` } });
  }
});
