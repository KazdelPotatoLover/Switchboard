import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { normalizeRepository } from '../auth/repo-normalize.js';
import { DomainError } from '../domain/contracts.js';
import { denied, directoryId, optionalStat, stale, withDirectory, type Directory } from './directories.js';

const unsupported = () => new DomainError('GIT_UNSUPPORTED', '无法安全识别仓库，请检查 Git 元数据', 409);
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;

// Fixed metadata names (or validated ref components) only. Never open a pipe,
// follow a link, or let a growing file turn a preview into an unbounded read.
export async function metadata(dir: Directory, name: string, limit: number, tooLarge = unsupported) {
  if (!name || name.includes('/') || name === '..' || name === '.') throw denied();
  const path = join(dir.fdPath, name);
  const before = await optionalStat(path);
  if (!before) return null;
  if (!before.isFile() || before.nlink !== 1n || before.uid !== BigInt(process.getuid!()) ||
    before.dev !== (await dir.handle.stat({ bigint: true })).dev) throw denied();
  if (before.size > limit) throw tooLarge();
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat({ bigint: true });
    if (!info.isFile() || info.dev !== before.dev || info.ino !== before.ino || info.ctimeNs !== before.ctimeNs) throw stale();
    const bytes = Buffer.alloc(Number(info.size));
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset);
      if (!bytesRead) throw stale();
      offset += bytesRead;
    }
    if ((await file.stat({ bigint: true })).ctimeNs !== info.ctimeNs) throw stale();
    return bytes.toString('utf8');
  } finally { await file.close(); }
}

// Use Git only as a bounded stdin parser, outside the untrusted repository.
// No discovery, user/system configuration, includes, helpers or remote access.
function parseConfig(config: string): Promise<string[]> {
  if (config.includes('\0')) throw unsupported();
  return new Promise((resolve, reject) => {
    const parser = execFile('/usr/bin/git', ['config', '--no-includes', '--file', '-', '--null', '--list'], {
      cwd: '/', timeout: 2000, maxBuffer: 256 * 1024,
      env: { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
    }, (error, stdout) => error ? reject(unsupported()) : resolve(stdout.split('\0').filter(Boolean)));
    parser.stdin!.on('error', () => reject(unsupported()));
    parser.stdin!.end(config);
  });
}

function remoteInfo(entries: string[]) {
  const unknown = { remote: null, remote_status: 'unverified' };
  if (entries.some(e => /^(include(if)?\.|url\.|remote\..*\.pushurl\b)/i.test(e))) return unknown;
  const remotes = entries.filter(e => e.startsWith('remote.'));
  if (!remotes.length) return { remote: null, remote_status: 'local' };
  if (remotes.some(e => !e.startsWith('remote.origin.'))) return unknown;
  const urls = remotes.filter(e => e.startsWith('remote.origin.url\n'));
  if (urls.length !== 1) return unknown;
  const url = urls[0]!.slice('remote.origin.url\n'.length);
  // Normalization discards ports. Never use a different endpoint as evidence
  // for a grant that only names the host.
  if (/^[a-z]+:\/\/[^/]*:\d+\//i.test(url)) return unknown;
  if (!/^(?:https?:\/\/|ssh:\/\/|[a-zA-Z0-9._-]+@[a-zA-Z0-9.-]+:)/.test(url)) return unknown;
  try { return { remote: normalizeRepository(url), remote_status: 'identified' }; }
  catch { return unknown; }
}

async function looseRef(dir: Directory, parts: string[]): Promise<string | null> {
  const [name, ...rest] = parts;
  if (!rest.length) return metadata(dir, name!, 256);
  if (!await optionalStat(join(dir.fdPath, name!))) return null;
  return withDirectory(dir, name!, child => looseRef(child, rest));
}

async function headInfo(git: Directory) {
  const head = (await metadata(git, 'HEAD', 1024))?.trim();
  if (!head) throw unsupported();
  if (oid.test(head)) return { branch: null, detached: true, unborn: false };
  if (!head.startsWith('ref: refs/heads/')) throw unsupported();
  const ref = head.slice(5);
  const branch = ref.slice('refs/heads/'.length);
  const parts = ref.split('/');
  if (parts.length > 18 || branch.includes('..') || branch.includes('@{') || branch.endsWith('.') ||
    /[\s\p{Cc}\p{Cf}~^:?*[\\]/u.test(branch) || parts.some(p => !p || p.startsWith('.') || p.endsWith('.lock'))) throw unsupported();
  const loose = await looseRef(git, parts);
  if (loose !== null && !oid.test(loose.trim())) throw unsupported();
  const packed = loose === null ? await metadata(git, 'packed-refs', 1024 * 1024) : null;
  const found = packed?.split('\n').some(line => {
    if (!line.endsWith(' ' + ref)) return false;
    if (!oid.test(line.split(' ')[0]!)) throw unsupported();
    return true;
  });
  return { branch, detached: false, unborn: loose === null && !found };
}

export async function previewGit(dir: Directory) {
  return withDirectory(dir, '.git', async git => {
    for (const name of ['objects', 'refs']) {
      const info = await optionalStat(join(git.fdPath, name));
      if (!info) throw unsupported();
      directoryId(info);
    }
    if (await optionalStat(join(git.fdPath, 'commondir'))) throw unsupported();
    const config = await metadata(git, 'config', 128 * 1024);
    if (!config) throw unsupported();
    const entries = await parseConfig(config);
    if (entries.some(e => /^(core\.worktree\b|extensions\.(refstorage|worktreeconfig)\b|core\.bare(?!\nfalse$))/i.test(e))) throw unsupported();
    return { gitId: git.id, configDigest: createHash('sha256').update(config).digest('hex'),
      preview: { ...await headInfo(git), ...remoteInfo(entries) } };
  });
}
