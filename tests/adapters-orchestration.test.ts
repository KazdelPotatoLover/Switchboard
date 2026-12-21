import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AntigravityACPAdapter } from '../src/adapter/antigravity.js';
import { CodexAppServerAdapter } from '../src/adapter/codex-orchestration.js';
import { evaluatePermissionPolicy } from '../src/adapter/env.js';
import { AdapterError } from '../src/orchestration/types.js';

const MOCK_ACP = resolve('tests/helpers/mock-acp-server.mjs');
const MOCK_CODEX = resolve('tests/helpers/mock-codex-server.mjs');

describe('AntigravityACPAdapter (B1)', () => {
  it('discovers models, selects requested model, verifies clean env, and runs task', async () => {
    process.env.SWITCHBOARD_AGENT_TOKEN = 'secret-should-be-stripped';
    const adapter = new AntigravityACPAdapter({
      binary: process.execPath,
      args: [MOCK_ACP],
      env: { MOCK_ACP_ASSERT_CLEAN_ENV: '1' },
    });
    try {
      const models = await adapter.listModels();
      expect(models.map(m => m.id)).toEqual(['Gemini Neon', 'Gemini Hydrogen', 'Gemini Helium']);

      const session = await adapter.createSession({
        role: 'planner',
        cwd: resolve('.'),
        access_mode: 'read_only',
        requested_model: 'Gemini Neon',
        reasoning_effort: 'high',
      });
      expect(session.actual_model).toBe('Gemini Neon');
      expect(session.model_verified).toBe(true);

      const res = await adapter.runTask(session, { prompt: 'Return PLAN_ARTIFACT', timeout_ms: 10000 });
      expect(res.status).toBe('completed');
      expect(res.actual_model).toBe('Gemini Neon');
      expect(res.usage?.total_tokens).toBe(165);
      expect(res.usage?.cost_usd).toBeNull();
      expect(res.usage?.billing_mode).toBe('subscription');
      expect(JSON.parse(res.final_text).summary).toContain('Gemini Neon');

      // Switch model explicitly to Hydrogen
      const s2 = await adapter.selectModel(session, 'Gemini Hydrogen');
      expect(s2.actual_model).toBe('Gemini Hydrogen');
    } finally {
      delete process.env.SWITCHBOARD_AGENT_TOKEN;
      await adapter.dispose();
    }
  });

  it('rejects model mismatch instead of silently substituting another model (T01)', async () => {
    const adapter = new AntigravityACPAdapter({
      binary: process.execPath,
      args: [MOCK_ACP],
      env: { MOCK_ACP_SCENARIO: 'model_mismatch' },
    });
    try {
      await expect(adapter.createSession({
        role: 'planner',
        cwd: resolve('.'),
        access_mode: 'read_only',
        requested_model: 'Gemini Neon',
      })).rejects.toMatchObject({ code: 'model_mismatch' });
    } finally {
      await adapter.dispose();
    }
  });

  it('denies unauthorized write and shell permission requests in read_only role (T06)', async () => {
    const events: string[] = [];
    const adapter = new AntigravityACPAdapter({
      binary: process.execPath,
      args: [MOCK_ACP],
      env: { MOCK_ACP_SCENARIO: 'request_write_permission' },
    });
    try {
      const session = await adapter.createSession({
        role: 'planner',
        cwd: resolve('.'),
        access_mode: 'read_only',
        requested_model: 'Gemini Neon',
      });
      const res = await adapter.runTask(session, { prompt: 'Investigate', timeout_ms: 10000 }, {
        onEvent: (e) => events.push(`${e.type}:${e.summary}`),
      });
      expect(JSON.parse(res.final_text)).toEqual({ permission_denied: true });
      expect(events.some(e => e.includes('permission_decision:deny'))).toBe(true);
    } finally {
      await adapter.dispose();
    }
  });

  it('只读检查只允许单次访问安全路径，拒绝无目标、受保护文件和永久授权', () => {
    const policy = { cwd: process.cwd(), accessMode: 'read_only' as const, allowedWritePaths: [], denyWritePaths: ['private'] };
    const read = (paths: string[], kind = 'allow_once') => evaluatePermissionPolicy({
      request_id: 'p', action: 'read', target_paths: paths, summary: '读取文件',
      raw_options: [{ option_id: 'allow', label: '允许', kind }],
    }, policy).decision;
    expect(read(['src/adapter/codex.ts'])).toBe('allow_once');
    for (const targets of [[], ['.env.local'], ['private/file'], ['../outside'], ['src/a.key'], ['src/file', '.git/config']]) {
      expect(read(targets)).toBe('deny');
    }
    expect(read(['src/adapter/codex.ts'], 'allow_always')).toBe('deny');
  });

  it('blocks recursive orchestration tool calls via permission policy (T06)', () => {
    const decision = evaluatePermissionPolicy(
      { request_id: 'r1', action: 'mcp_tool', tool_name: 'switchboard_run_start', summary: 'start nested run' },
      { cwd: resolve('.'), accessMode: 'workspace_write', allowedWritePaths: ['src'], denyWritePaths: ['.env'] },
    );
    expect(decision.decision).toBe('deny');
    expect(decision.reason).toMatch(/recursive orchestration/i);
  });

  it('supports cancellation and classifies quota_exhausted & unsupported resume', async () => {
    const cancelAdapter = new AntigravityACPAdapter({
      binary: process.execPath,
      args: [MOCK_ACP],
      env: { MOCK_ACP_SCENARIO: 'hang_until_cancel', MOCK_ACP_NO_RESUME: '1' },
    });
    try {
      const session = await cancelAdapter.createSession({
        role: 'implementer_backend',
        cwd: resolve('.'),
        access_mode: 'workspace_write',
        requested_model: 'Gemini Hydrogen',
      });
      expect(session.resumable).toBe(false);
      await expect(cancelAdapter.resumeSession(session, {})).rejects.toMatchObject({ code: 'unsupported_operation' });

      const taskPromise = cancelAdapter.runTask(session, { prompt: 'Slow work', timeout_ms: 15000 });
      setTimeout(() => { void cancelAdapter.interrupt(session); }, 50);
      const res = await taskPromise;
      expect(res.status).toBe('interrupted');
    } finally {
      await cancelAdapter.dispose();
    }

    const quotaAdapter = new AntigravityACPAdapter({
      binary: process.execPath,
      args: [MOCK_ACP],
      env: { MOCK_ACP_SCENARIO: 'quota_exhausted' },
    });
    try {
      const session = await quotaAdapter.createSession({
        role: 'planner',
        cwd: resolve('.'),
        access_mode: 'read_only',
        requested_model: 'Gemini Neon',
      });
      await expect(quotaAdapter.runTask(session, { prompt: 'Plan', timeout_ms: 10000 }))
        .rejects.toMatchObject({ code: 'quota_exhausted' });
    } finally {
      await quotaAdapter.dispose();
    }
  });
});

describe('CodexAppServerAdapter (B2)', () => {
  it('enforces read-only sandbox on start & resume, verifies clean env, and captures usage', async () => {
    process.env.SWITCHBOARD_AGENT_TOKEN = 'secret-codex-stripped';
    const adapter = new CodexAppServerAdapter({
      binary: process.execPath,
      args: [MOCK_CODEX],
      env: { MOCK_CODEX_ASSERT_CLEAN_ENV: '1', MOCK_CODEX_SCENARIO: 'audit_pass' },
    });
    try {
      const models = await adapter.listModels();
      expect(models.some(m => m.id === 'gpt-5')).toBe(true);

      const session = await adapter.createSession({
        role: 'auditor',
        cwd: resolve('.'),
        access_mode: 'read_only',
        requested_model: 'gpt-5',
      });
      expect(session.actual_model).toBe('gpt-5');
      expect(session.model_verified).toBe(true);

      const resumed = await adapter.resumeSession(session, { access_mode: 'read_only' });
      expect(resumed.access_mode).toBe('read_only');

      const res = await adapter.runTask(resumed, { prompt: 'CANDIDATE_SHA: abcdef1234567', timeout_ms: 10000 });
      expect(res.status).toBe('completed');
      expect(res.usage?.total_tokens).toBe(290);
      expect(res.usage?.cost_usd).toBeNull();
      const retry = await adapter.runTask(resumed, { prompt: 'CANDIDATE_SHA: abcdef1234567', timeout_ms: 10000 });
      expect(retry.usage?.total_tokens).toBe(290);
      expect(JSON.parse(res.final_text).verdict).toBe('pass');
    } finally {
      delete process.env.SWITCHBOARD_AGENT_TOKEN;
      await adapter.dispose();
    }
  });

  it('rejects write attempt in read-only sandbox, checkpoint-only reply, empty reply, and model mismatch', async () => {
    for (const [scenario, expectedCode] of [
      ['attempt_write_in_readonly', 'permission_denied'],
      ['checkpoint_only', 'invalid_output'],
      ['empty_response', 'empty_response'],
      ['quota_exhausted', 'quota_exhausted'],
    ] as const) {
      const adapter = new CodexAppServerAdapter({
        binary: process.execPath,
        args: [MOCK_CODEX],
        env: { MOCK_CODEX_SCENARIO: scenario },
      });
      try {
        const session = await adapter.createSession({
          role: 'auditor',
          cwd: resolve('.'),
          access_mode: 'read_only',
          requested_model: 'gpt-5',
        });
        await expect(adapter.runTask(session, { prompt: 'Audit', timeout_ms: 10000 }))
          .rejects.toMatchObject({ code: expectedCode });
      } finally {
        await adapter.dispose();
      }
    }

    const mismatchAdapter = new CodexAppServerAdapter({
      binary: process.execPath,
      args: [MOCK_CODEX],
      env: { MOCK_CODEX_SCENARIO: 'model_mismatch' },
    });
    try {
      await expect(mismatchAdapter.createSession({
        role: 'auditor',
        cwd: resolve('.'),
        access_mode: 'read_only',
        requested_model: 'gpt-5',
      })).rejects.toBeInstanceOf(AdapterError);
    } finally {
      await mismatchAdapter.dispose();
    }
  });

  it('interrupts hanging Codex turns cleanly', async () => {
    const adapter = new CodexAppServerAdapter({
      binary: process.execPath,
      args: [MOCK_CODEX],
      env: { MOCK_CODEX_SCENARIO: 'hang_until_interrupt' },
    });
    try {
      const session = await adapter.createSession({
        role: 'auditor',
        cwd: resolve('.'),
        access_mode: 'read_only',
        requested_model: 'gpt-5',
      });
      const p = adapter.runTask(session, { prompt: 'Slow audit', timeout_ms: 15000 });
      setTimeout(() => { void adapter.interrupt(session); }, 50);
      const res = await p;
      expect(res.status).toBe('interrupted');
    } finally {
      await adapter.dispose();
    }
  });
});
