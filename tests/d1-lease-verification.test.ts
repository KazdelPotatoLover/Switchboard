import { describe, expect, it } from 'vitest';
import { classifyLeaseVerification } from '../src/adapter/runtime.js';

const baseLease = { id: 'lease-1', epoch: 1, change_id: 'chg-1' };
const sessionId = 'sess-1';
const now = Date.parse('2026-06-01T12:00:00.000Z');

function makeContext(overrides: Record<string, unknown> = {}) {
  return {
    blocking: false,
    task: {
      id: 'chg-1',
      status: 'implementing',
      claim_state: 'claimed',
      claim: {
        id: 'lease-1',
        epoch: 1,
        session_id: sessionId,
        member: 'alice',
        expires_at: '2026-06-01T12:10:00.000Z',
        released_at: null,
        release_reason: null,
        repo: 'r',
        change_id: 'chg-1',
        created_at: '2026-06-01T12:00:00.000Z',
      },
      ...overrides,
    },
  } as unknown as Parameters<typeof classifyLeaseVerification>[2];
}

describe('D1 direct lease verification classification', () => {
  it('returns valid for matching unexpired lease', () => {
    const res = classifyLeaseVerification(baseLease, sessionId, makeContext(), now);
    expect(res.status).toBe('valid');
  });

  it('returns closed when task is completed or abandoned', () => {
    expect(classifyLeaseVerification(baseLease, sessionId, makeContext({ status: 'completed', claim: null }), now).status).toBe('closed');
    expect(classifyLeaseVerification(baseLease, sessionId, makeContext({ status: 'abandoned', claim: null }), now).status).toBe('closed');
  });

  it('distinguishes expired, taken_over, and unloaded leases', () => {
    expect(
      classifyLeaseVerification(
        baseLease,
        sessionId,
        makeContext({ claim: { id: 'lease-1', epoch: 1, session_id: sessionId, expires_at: '2026-06-01T11:59:00.000Z' } }),
        now,
      ).status,
    ).toBe('expired');

    expect(
      classifyLeaseVerification(baseLease, sessionId, makeContext({ claim: null, claim_state: 'expired' }), now).status,
    ).toBe('expired');

    expect(
      classifyLeaseVerification(
        baseLease,
        sessionId,
        makeContext({ claim: { id: 'lease-2', epoch: 2, session_id: 'sess-other', expires_at: '2026-06-01T12:10:00.000Z' } }),
        now,
      ).status,
    ).toBe('taken_over');

    expect(classifyLeaseVerification(baseLease, sessionId, null, now).status).toBe('unloaded');
    expect(classifyLeaseVerification(baseLease, sessionId, makeContext({ claim: null, claim_state: 'unclaimed' }), now).status).toBe('unloaded');
  });
});
