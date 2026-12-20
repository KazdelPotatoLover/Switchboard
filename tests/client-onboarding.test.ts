import { describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  loadOrCreateConversation,
  parseConnection,
  parseGitRemoteSlug,
  readConnection,
  sanitizeSecret,
  startOrReuseIntent,
  writeConnection,
} from '../src/client/connection.js';
import {
  MANAGED_END,
  MANAGED_START,
  hasManagedAgentsBlock,
  installAgentsBlock,
  removeAgentsBlock,
  renderCodexTomlSnippet,
} from '../src/client/setup.js';

describe('A1 client onboarding connection and context', () => {
  it('validates version 1 connection.json strictly and rejects invalid URLs, UUIDs, or extra fields', () => {
    const valid = {
      version: 1 as const,
      server_url: 'http://127.0.0.1:3000/mcp',
      project_id: randomUUID(),
      repo: 'owner/repo',
      member: 'codex',
      token_env_var: 'SWITCHBOARD_AGENT_TOKEN',
    };
    expect(parseConnection(valid).version).toBe(1);
    expect(() => parseConnection({ ...valid, server_url: 'ftp://example.com/mcp' })).toThrow();
    expect(() => parseConnection({ ...valid, project_id: 'not-a-uuid' })).toThrow();
    expect(() => parseConnection({ ...valid, token_env_var: 'bad-var-name' })).toThrow();
    expect(() => parseConnection({ ...valid, token: 'secret-leak' })).toThrow();
  });

  it('writes connection.json with 0600 permissions, refuses silent overwrite, and parses git remotes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'switchboard-a1-'));
    try {
      const cfg = {
        version: 1 as const,
        server_url: 'http://127.0.0.1:3000/mcp',
        project_id: randomUUID(),
        repo: 'KazdelPotatoLover/switchboard',
        member: 'codex',
        token_env_var: 'SWITCHBOARD_CODEX_TOKEN',
      };
      const file = writeConnection(dir, cfg);
      expect(readConnection(dir)).toEqual(cfg);
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(() => writeConnection(dir, cfg)).toThrow(/already exists/);
      writeConnection(dir, { ...cfg, member: 'gemini' }, { overwrite: true });
      expect(readConnection(dir).member).toBe('gemini');

      const toml = renderCodexTomlSnippet(cfg);
      expect(toml).toContain('bearer_token_env_var = "SWITCHBOARD_CODEX_TOKEN"');
      expect(toml).not.toContain('Bearer ');

      expect(parseGitRemoteSlug('https://github.com/KazdelPotatoLover/switchboard.git')).toBe('KazdelPotatoLover/switchboard');
      expect(parseGitRemoteSlug('git@github.com:KazdelPotatoLover/switchboard.git')).toBe('KazdelPotatoLover/switchboard');
      expect(sanitizeSecret('Auth failed for tok_1234567890', 'tok_1234567890')).toBe('Auth failed for [REDACTED]');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('installs, updates idempotently, and revokes the managed AGENTS.md block without losing user rules', () => {
    const dir = mkdtempSync(join(tmpdir(), 'switchboard-a1-agents-'));
    try {
      const userRules = '# Existing Repo Rules\n\nKeep commits atomic.\n';
      writeFileSync(join(dir, 'AGENTS.md'), userRules, 'utf8');
      const cfg1 = {
        version: 1 as const,
        server_url: 'http://127.0.0.1:3000/mcp',
        project_id: randomUUID(),
        repo: 'owner/repo',
        member: 'codex',
        token_env_var: 'SWITCHBOARD_AGENT_TOKEN',
      };
      const first = installAgentsBlock(dir, cfg1);
      expect(first.status).toBe('appended');
      expect(hasManagedAgentsBlock(dir)).toBe(true);

      const cfg2 = { ...cfg1, project_id: randomUUID() };
      const second = installAgentsBlock(dir, cfg2);
      expect(second.status).toBe('updated');
      const content = readFileSync(join(dir, 'AGENTS.md'), 'utf8');
      expect(content.split(MANAGED_START).length - 1).toBe(1);
      expect(content.split(MANAGED_END).length - 1).toBe(1);
      expect(content).toContain('# Existing Repo Rules');
      expect(content).toContain(cfg2.project_id);
      expect(content).not.toContain(cfg1.project_id);

      expect(removeAgentsBlock(dir)).toBe(true);
      expect(hasManagedAgentsBlock(dir)).toBe(false);
      expect(readFileSync(join(dir, 'AGENTS.md'), 'utf8').trim()).toBe(userRules.trim());
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('isolates two independent conversations in the same directory and recovers intents on restart', () => {
    const dir = mkdtempSync(join(tmpdir(), 'switchboard-a1-conv-'));
    try {
      const projectId = randomUUID();
      const conv1 = loadOrCreateConversation(dir, { projectId, member: 'codex' });
      const conv2 = loadOrCreateConversation(dir, { projectId, member: 'codex' });
      expect(conv1.conversation_key).not.toBe(conv2.conversation_key);

      const goal1 = randomUUID();
      const change1 = randomUUID();
      const started = startOrReuseIntent(dir, conv1, 'Fix login timeout', { goalId: goal1, changeId: change1 });
      expect(started.reused).toBe(false);

      // Restart: reload conv1 by conversation_key and reuse existing intent_key -> preserves request_id & goal_id.
      const reloaded = loadOrCreateConversation(dir, { conversationKey: conv1.conversation_key, projectId, member: 'codex' });
      const retried = startOrReuseIntent(dir, reloaded, 'Fix login timeout (browser only)', { intentKey: started.intent.intent_key });
      expect(retried.reused).toBe(true);
      expect(retried.intent.request_id).toBe(started.intent.request_id);
      expect(retried.intent.goal_id).toBe(goal1);

      // Independent request in same conversation gets a new intent_key & request_id.
      const separate = startOrReuseIntent(dir, retried.context, 'Add metrics export');
      expect(separate.reused).toBe(false);
      expect(separate.intent.intent_key).not.toBe(started.intent.intent_key);
      expect(separate.context.intents).toHaveLength(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
