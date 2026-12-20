import { describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseConnection } from '../src/client/connection.js';
import {
  JournalContextMismatchError,
  anonymousBacklog,
  countMismatchedPendingJournals,
  enqueueOutbox,
  loadOrCreateJournal,
} from '../src/client/journal.js';
import { installAgentsBlock } from '../src/client/setup.js';

describe('D2/D3 multi-user client setup and bridge journal isolation', () => {
  it('keeps shared AGENTS.md generic in accounts mode without embedding member or private project ID', () => {
    const dir = mkdtempSync(join(tmpdir(), 'switchboard-d2-'));
    try {
      const cfg = parseConnection({
        version: 1,
        server_url: 'https://switchboard.example.com/mcp',
        project_id: randomUUID(),
        repo: 'github.com/org/shared-repo',
        member: 'alice',
        token_env_var: 'SWITCHBOARD_AGENT_TOKEN',
        instance_id: randomUUID(),
        user_id: randomUUID(),
        membership_id: randomUUID(),
        credential_id: randomUUID(),
        repo_binding_version: 1,
      });
      installAgentsBlock(dir, cfg);
      const agentsMd = readFileSync(join(dir, 'AGENTS.md'), 'utf8');
      expect(agentsMd).not.toContain(cfg.project_id);
      expect(agentsMd).not.toContain('alice');
      expect(agentsMd).toContain('switchboard_get_project');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('halts automatic replay and reports pending count on account, membership, credential, server, or legacy journal mismatch', () => {
    const dir = mkdtempSync(join(tmpdir(), 'switchboard-d3-'));
    try {
      const baseCtx = {
        clientId: randomUUID(),
        serverUrl: 'https://switchboard.example.com/mcp',
        instanceId: randomUUID(),
        userId: randomUUID(),
        membershipId: randomUUID(),
        credentialId: randomUUID(),
        repoBindingVersion: 1,
        projectId: randomUUID(),
        repo: 'github.com/org/shared-repo',
        member: 'alice',
      };
      const j = loadOrCreateJournal(dir, baseCtx);
      enqueueOutbox(dir, j, 'switchboard_record_feedback', randomUUID(), { content: 'pending 1' }, 'queued');
      enqueueOutbox(dir, j, 'switchboard_record_feedback', randomUUID(), { content: 'pending 2' }, 'queued');

      // Same context reloads cleanly
      const reloaded = loadOrCreateJournal(dir, baseCtx);
      expect(reloaded.outbox).toHaveLength(2);

      // Every identity dimension change must throw JournalContextMismatchError with pendingCount = 2
      const mutations = [
        { ...baseCtx, userId: randomUUID(), member: 'bob' },
        { ...baseCtx, membershipId: randomUUID() },
        { ...baseCtx, credentialId: randomUUID() },
        { ...baseCtx, instanceId: randomUUID() },
        { ...baseCtx, serverUrl: 'https://other.example.com/mcp' },
        { ...baseCtx, repoBindingVersion: 2 },
      ];
      for (const altered of mutations) {
        let caught: unknown;
        try {
          loadOrCreateJournal(dir, altered);
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(JournalContextMismatchError);
        expect((caught as JournalContextMismatchError).pendingCount).toBe(2);
      }

      // Anonymous journal from a different account/credential is NOT returned in anonymousBacklog,
      // and IS counted by countMismatchedPendingJournals!
      const anonOld = loadOrCreateJournal(dir, {
        ...baseCtx,
        clientId: randomUUID(),
        anonymous: true,
      });
      enqueueOutbox(dir, anonOld, 'switchboard_record_feedback', randomUUID(), { content: 'anon pending' }, 'queued');

      const newAccountJournal = loadOrCreateJournal(dir, {
        ...baseCtx,
        clientId: randomUUID(),
        userId: randomUUID(),
        member: 'bob',
        membershipId: randomUUID(),
        credentialId: randomUUID(),
      });
      expect(anonymousBacklog(dir, newAccountJournal)).toEqual([]);
      const mismatched = countMismatchedPendingJournals(dir, newAccountJournal);
      expect(mismatched.journals).toBe(2);
      expect(mismatched.entries).toBe(3);

      // Legacy journal (missing instanceId/userId/credentialId) is rejected when switching to accounts mode
      const legacyId = randomUUID();
      const legacy = loadOrCreateJournal(dir, {
        clientId: legacyId,
        projectId: baseCtx.projectId,
        repo: baseCtx.repo,
        member: 'alice',
      });
      enqueueOutbox(dir, legacy, 'switchboard_record_feedback', randomUUID(), { content: 'legacy pending' }, 'queued');
      expect(() => loadOrCreateJournal(dir, { ...baseCtx, clientId: legacyId })).toThrow(JournalContextMismatchError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
