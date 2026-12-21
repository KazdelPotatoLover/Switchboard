import { describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  SAFE_OUTBOX_TOOLS,
  STATEFUL_NO_REPLAY_TOOLS,
  enqueueOutbox,
  journalPath,
  loadOrCreateJournal,
  markOutbox,
  matchesRegistration,
  pendingOutbox,
  removeLease,
  upsertLease,
} from '../src/client/journal.js';
import { BRIDGE_CAPABILITIES, BridgeLifecycle } from '../src/client/lifecycle.js';

describe('A2 bridge journal and lifecycle boundaries', () => {
  it('匿名会话已确认的登记在历史投递清理后仍可精确找回', () => {
    const dir = mkdtempSync(join(tmpdir(), 'switchboard-registration-'));
    try {
      const ctx = { projectId: randomUUID(), repo: 'org/demo', member: 'alice', anonymous: true };
      const j = loadOrCreateJournal(dir, ctx);
      j.session_id = randomUUID();
      const keys = { conversation_key: randomUUID(), intent_key: randomUUID() };
      const entry = enqueueOutbox(dir, j, 'switchboard_begin_work', randomUUID(), keys, 'in_flight');
      entry.registered_change_id = randomUUID();
      markOutbox(dir, j, entry.id, 'acked');
      for (let i = 0; i < 52; i++) {
        const feedback = enqueueOutbox(dir, j, 'switchboard_record_feedback', randomUUID(), {}, 'in_flight');
        markOutbox(dir, j, feedback.id, 'acked');
      }
      const restored = loadOrCreateJournal(dir, { ...ctx, clientId: j.client_id });
      expect(restored.outbox.some(e => e.id === entry.id)).toBe(false);
      expect(matchesRegistration(restored, 'switchboard_begin_work', keys)).toBe(true);
      const match = (change_id: string) => matchesRegistration(restored, 'switchboard_record_feedback', { session_id: j.session_id, change_id });
      expect(match(entry.registered_change_id)).toBe(true);
      expect(match(randomUUID())).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('classifies safe summary outbox tools separately from stateful tools and writes 0600 redacted journals', () => {
    expect(SAFE_OUTBOX_TOOLS.has('switchboard_begin_work')).toBe(true);
    expect(SAFE_OUTBOX_TOOLS.has('switchboard_record_feedback')).toBe(true);
    expect(SAFE_OUTBOX_TOOLS.has('switchboard_report_progress')).toBe(false);
    expect(STATEFUL_NO_REPLAY_TOOLS.has('switchboard_report_progress')).toBe(true);
    expect(STATEFUL_NO_REPLAY_TOOLS.has('switchboard_manage_claim')).toBe(true);

    const dir = mkdtempSync(join(tmpdir(), 'switchboard-a2-'));
    try {
      const projectId = randomUUID();
      const j = loadOrCreateJournal(dir, { projectId, repo: 'owner/repo', member: 'codex' });
      const file = journalPath(dir, j.client_id);
      expect(statSync(file).mode & 0o777).toBe(0o600);

      const reqId = randomUUID();
      const entry = enqueueOutbox(dir, j, 'switchboard_record_feedback', reqId, {
        request_id: reqId,
        runtime_id: randomUUID(),
        runtime_epoch: 1,
        content: 'Do not leak api_key=super-secret-val',
      }, 'queued');

      const raw = readFileSync(file, 'utf8');
      expect(raw).not.toContain('super-secret-val');
      expect(raw).not.toContain('runtime_epoch');
      expect(pendingOutbox(j)).toHaveLength(1);

      markOutbox(dir, j, entry.id, 'acked');
      expect(pendingOutbox(j)).toHaveLength(0);

      const changeId = randomUUID();
      upsertLease(dir, j, { change_id: changeId, lease_id: randomUUID(), lease_epoch: 1, expires_at: new Date(Date.now() + 60000).toISOString() });
      expect(j.leases).toHaveLength(1);
      removeLease(dir, j, changeId);
      expect(j.leases).toHaveLength(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('tracks model inactivity honestly and never claims native message hooks', async () => {
    expect(BRIDGE_CAPABILITIES.native_user_message_hooks).toBe(false);
    expect(BRIDGE_CAPABILITIES.native_turn_hooks).toBe(false);

    let now = 1000;
    let released = 0;
    let closed = 0;
    const lc = new BridgeLifecycle({
      inactivityTimeoutMs: 500,
      heartbeatMs: 10000,
      now: () => now,
      onTick: async () => {},
      onIdleRelease: async () => { released++; },
      onClose: async () => { closed++; },
    });
    expect(lc.isIdle()).toBe(false);
    expect(lc.modelState()).toBe('running');
    now += 600;
    expect(lc.isIdle()).toBe(true);
    expect(lc.modelState()).toBe('waiting');
    lc.touch();
    expect(lc.isIdle()).toBe(false);
    await lc.shutdown();
    expect(closed).toBe(1);
    expect(released).toBe(0);
  });
});
