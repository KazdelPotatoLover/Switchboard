import { randomBytes, scrypt as cryptoScrypt, timingSafeEqual } from 'node:crypto';
import * as cryptoModule from 'node:crypto';

export const ARGON2_MEMORY_KIB = 19_456; // 19 MiB (OWASP Password Storage Cheat Sheet minimum)
export const ARGON2_PASSES = 2;
export const ARGON2_PARALLELISM = 1;
export const HASH_KEY_LEN = 32;
export const SALT_LEN = 16;

// Bounded concurrency to protect CPU/RAM against concurrent password hashing spikes.
const MAX_CONCURRENT_HASHES = 4;
let activeHashes = 0;
const waitQueue: (() => void)[] = [];

async function withHashPermit<T>(fn: () => Promise<T>): Promise<T> {
  if (activeHashes >= MAX_CONCURRENT_HASHES) {
    await new Promise<void>(resolve => waitQueue.push(resolve));
  }
  activeHashes++;
  try {
    return await fn();
  } finally {
    activeHashes--;
    const next = waitQueue.shift();
    if (next) next();
  }
}

type Argon2Fn = (
  algorithm: 'argon2id',
  parameters: {
    message: string | Buffer;
    nonce: Buffer;
    parallelism: number;
    tagLength: number;
    memory: number;
    passes: number;
  },
  callback: (err: Error | null, derivedKey: Buffer) => void,
) => void;

function getNativeArgon2(): Argon2Fn | undefined {
  const fn = (cryptoModule as unknown as { argon2?: Argon2Fn }).argon2;
  return typeof fn === 'function' ? fn : undefined;
}

function b64NoPad(buf: Buffer): string {
  return buf.toString('base64').replace(/=+$/, '');
}

function fromB64NoPad(str: string): Buffer {
  const pad = (4 - (str.length % 4)) % 4;
  return Buffer.from(str + '='.repeat(pad), 'base64');
}

function runArgon2id(password: string, salt: Buffer, memory: number, passes: number, parallelism: number, tagLength: number): Promise<Buffer> {
  const argon2Fn = getNativeArgon2();
  if (!argon2Fn) {
    return Promise.reject(new Error('Native Argon2id is unavailable in this Node.js runtime; use Node 24.7+'));
  }
  return new Promise((resolve, reject) => {
    argon2Fn('argon2id', { message: password, nonce: salt, memory, passes, parallelism, tagLength }, (err, key) => {
      if (err) reject(err);
      else resolve(key);
    });
  });
}

function runScrypt(password: string, salt: Buffer, N: number, r: number, p: number, keyLen: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    cryptoScrypt(password, salt, keyLen, { N, r, p, maxmem: 64 * 1024 * 1024 }, (err, key) => {
      if (err) reject(err);
      else resolve(key);
    });
  });
}

export function validatePasswordStrength(password: string): string | null {
  if (typeof password !== 'string') return 'Password is required';
  if (password.length < 10) return 'Password must be at least 10 characters long';
  if (password.length > 256) return 'Password must be at most 256 characters long';
  return null;
}

/**
 * Hashes a password with OWASP-compliant Argon2id (m=19MiB, t=2, p=1) in PHC format
 * when running on Node 24.7+, falling back to OWASP scrypt (N=32768, r=8, p=1) on Node 22.x.
 */
export async function hashPassword(password: string): Promise<string> {
  return withHashPermit(async () => {
    const salt = randomBytes(SALT_LEN);
    if (getNativeArgon2()) {
      const key = await runArgon2id(password, salt, ARGON2_MEMORY_KIB, ARGON2_PASSES, ARGON2_PARALLELISM, HASH_KEY_LEN);
      return `$argon2id$v=19$m=${ARGON2_MEMORY_KIB},t=${ARGON2_PASSES},p=${ARGON2_PARALLELISM}$${b64NoPad(salt)}$${b64NoPad(key)}`;
    }
    const N = 32_768;
    const r = 8;
    const p = 1;
    const key = await runScrypt(password, salt, N, r, p, HASH_KEY_LEN);
    return `$scrypt$N=${N},r=${r},p=${p}$${b64NoPad(salt)}$${b64NoPad(key)}`;
  });
}

export async function verifyPassword(password: string, encoded: string): Promise<boolean> {
  if (!password || password.length > 256 || !encoded) return false;
  return withHashPermit(async () => {
    try {
      if (encoded.startsWith('$argon2id$')) {
        const parts = encoded.split('$');
        // ['', 'argon2id', 'v=19', 'm=...,t=...,p=...', salt, hash]
        if (parts.length !== 6 || parts[2] !== 'v=19') return false;
        const params = Object.fromEntries(parts[3]!.split(',').map(kv => kv.split('=')));
        const memory = Number(params.m);
        const passes = Number(params.t);
        const parallelism = Number(params.p);
        if (!Number.isInteger(memory) || !Number.isInteger(passes) || !Number.isInteger(parallelism)) return false;
        if (memory < 8192 || memory > 262_144 || passes < 1 || passes > 20 || parallelism < 1 || parallelism > 8) return false;
        const salt = fromB64NoPad(parts[4]!);
        const expected = fromB64NoPad(parts[5]!);
        const derived = await runArgon2id(password, salt, memory, passes, parallelism, expected.length);
        return derived.length === expected.length && timingSafeEqual(derived, expected);
      }
      if (encoded.startsWith('$scrypt$')) {
        const parts = encoded.split('$');
        // ['', 'scrypt', 'N=...,r=...,p=...', salt, hash]
        if (parts.length !== 5) return false;
        const params = Object.fromEntries(parts[2]!.split(',').map(kv => kv.split('=')));
        const N = Number(params.N);
        const r = Number(params.r);
        const p = Number(params.p);
        if (!Number.isInteger(N) || !Number.isInteger(r) || !Number.isInteger(p)) return false;
        const salt = fromB64NoPad(parts[3]!);
        const expected = fromB64NoPad(parts[4]!);
        const derived = await runScrypt(password, salt, N, r, p, expected.length);
        return derived.length === expected.length && timingSafeEqual(derived, expected);
      }
      return false;
    } catch {
      return false;
    }
  });
}

let cachedDummyHash: Promise<string> | null = null;
export async function dummyVerifyPassword(password: string): Promise<void> {
  cachedDummyHash ??= hashPassword('switchboard-dummy-timing-equalizer-password');
  const dummy = await cachedDummyHash;
  await verifyPassword(password || 'dummy', dummy);
}

export function needsRehash(encoded: string): boolean {
  if (getNativeArgon2() && !encoded.startsWith('$argon2id$')) return true;
  return false;
}
