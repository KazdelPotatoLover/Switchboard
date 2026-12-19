import { describe, expect, it } from 'vitest';
import { hashPassword, verifyPassword, validatePasswordStrength } from '../src/auth/password.js';
import { RateLimiter } from '../src/auth/rate-limit.js';
import { normalizeRepository, repositoriesMatch } from '../src/auth/repo-normalize.js';

describe('B2 password hashing and strength validation', () => {
  it('hashes with Argon2id (or scrypt on Node < 24.7) and verifies securely', async () => {
    const hash = await hashPassword('Correct-Horse-Battery-Staple-2026!');
    expect(hash.startsWith('$argon2id$v=19$m=19456,t=2,p=1$') || hash.startsWith('$scrypt$')).toBe(true);
    expect(await verifyPassword('Correct-Horse-Battery-Staple-2026!', hash)).toBe(true);
    expect(await verifyPassword('Wrong-Password-2026!', hash)).toBe(false);
    expect(await verifyPassword('', hash)).toBe(false);
  });

  it('enforces password length bounds without blocking passphrases', () => {
    expect(validatePasswordStrength('short')).not.toBeNull();
    expect(validatePasswordStrength('a'.repeat(257))).not.toBeNull();
    expect(validatePasswordStrength('ten-char-ok')).toBeNull();
    expect(validatePasswordStrength('correct horse battery staple with spaces')).toBeNull();
  });
});

describe('B2 rate limiter', () => {
  it('blocks excess attempts within the window and resets after window passes', () => {
    let now = 1_000_000;
    const limiter = new RateLimiter(() => new Date(now));
    expect(limiter.consume('login', 'alice', 2, 60_000)).toBe(true);
    expect(limiter.consume('login', 'alice', 2, 60_000)).toBe(true);
    expect(limiter.consume('login', 'alice', 2, 60_000)).toBe(false);
    expect(limiter.consume('login', 'bob', 2, 60_000)).toBe(true);
    now += 61_000;
    expect(limiter.consume('login', 'alice', 2, 60_000)).toBe(true);
  });
});

describe('B3 repository normalization', () => {
  it('normalizes HTTPS, SSH, and owner/repo formats consistently', () => {
    expect(normalizeRepository('https://github.com/Org/Repo.git')).toBe('github.com/org/repo');
    expect(normalizeRepository('git@github.com:Org/Repo.git')).toBe('github.com/org/repo');
    expect(normalizeRepository('ssh://git@gitlab.example.com:2222/Team/Sub/App.git')).toBe('gitlab.example.com/team/sub/app');
    expect(normalizeRepository('Org/Repo')).toBe('org/repo');
    expect(repositoriesMatch('https://github.com/Org/Repo.git', 'org/repo')).toBe(true);
    expect(repositoriesMatch('https://github.com/Org/Repo.git', 'https://gitlab.com/Org/Repo.git')).toBe(false);
  });

  it('rejects embedded credentials, traversal, and malformed paths', () => {
    expect(() => normalizeRepository('https://user:pass@github.com/org/repo.git')).toThrow();
    expect(() => normalizeRepository('../secret/repo')).toThrow();
    expect(() => normalizeRepository('just-one-segment')).toThrow();
  });
});
