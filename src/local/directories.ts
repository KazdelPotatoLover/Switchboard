import { constants, type BigIntStats } from 'node:fs';
import { access, lstat, open, realpath, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { DomainError } from '../domain/contracts.js';

export const denied = () => new DomainError('FOLDER_DENIED', '目录不可访问或不在授权范围内', 403);
export const stale = () => new DomainError('FOLDER_CHANGED', '目录发生变化或标识过期，请重新浏览', 409);

export function directoryId(info: BigIntStats) {
  if (!info.isDirectory() || info.uid !== BigInt(process.getuid!()) || (info.mode & 0o700n) !== 0o700n) throw denied();
  return [info.dev, info.ino, info.birthtimeNs].join(':');
}

// Pin each component through the parent descriptor. Opening a whole path with
// O_NOFOLLOW alone would still follow a swapped intermediate symlink.
export type Directory = { handle: FileHandle; path: string; fdPath: string; id: string; git: boolean };

export async function optionalStat(path: string) {
  try { return await lstat(path, { bigint: true }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export async function withDirectory<T>(parent: Directory | null, name: string, fn: (dir: Directory) => Promise<T>): Promise<T> {
  if (parent && (!name || name === '.' || name === '..' || name.includes('/'))) throw denied();
  const path = parent ? join(parent.path, name) : name;
  const target = parent ? join(parent.fdPath, name) : name;
  const handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY);
  try {
    const fdPath = '/proc/self/fd/' + handle.fd;
    const info = await handle.stat({ bigint: true });
    const id = directoryId(info);
    if (await realpath(fdPath) !== path || (parent && info.dev !== (await parent.handle.stat({ bigint: true })).dev)) throw denied();
    await access(fdPath, constants.R_OK | constants.W_OK | constants.X_OK);
    const git = await optionalStat(join(fdPath, '.git'));
    if (git && !git.isDirectory()) throw new DomainError('WORKTREE_UNSUPPORTED', '请选择独立 Git 主目录，不支持链接工作树', 403);
    const value = await fn({ handle, path, fdPath, id, git: !!git });
    if (await realpath(fdPath) !== path || directoryId(await lstat(path, { bigint: true })) !== id) throw stale();
    return value;
  } finally { await handle.close(); }
}
