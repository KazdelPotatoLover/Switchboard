import { randomUUID } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { opendir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { z } from 'zod';
import { DomainError } from '../domain/contracts.js';
import { denied, directoryId, optionalStat, stale, withDirectory, type Directory } from './directories.js';
import { metadata, previewGit } from './git-preview.js';

const listing = z.object({ parent_id: z.uuid().optional(), cursor: z.uuid().optional() }).strict()
  .refine(q => !q.parent_id || !q.cursor);
const selection = z.union([z.object({ folder_id: z.uuid() }).strict(), z.object({ path: z.string().min(1).max(4096) }).strict()]);
type Location = { names: string[]; ids: string[] };
type Reference = Location & { session: string; expires: number; offset?: number; version?: bigint };
type Crumb = { folder_id: string; name: string };

function visible(name: string) {
  return name.length > 0 && !name.startsWith('.') && !/[\\/\p{Cc}\p{Cf}]/u.test(name);
}

export class LocalFolders {
  private refs = new Map<string, Reference>();
  private rootId: string;

  constructor(private root: string, private clock: () => Date) {
    if (process.platform !== 'linux' || !isAbsolute(root) || root === '/' || root === homedir() ||
      root.split('/').some(part => part === '.git' || part === '.switchboard') || realpathSync(root) !== root) throw denied();
    // A launcher root inside a worktree would hide the actual Git root from
    // traversal. Check only marker existence, never read parent configuration.
    for (let parent = dirname(root); ; parent = dirname(parent)) {
      if (lstatSync(join(parent, '.git'), { throwIfNoEntry: false })) throw denied();
      if (parent === '/') break;
    }
    this.rootId = directoryId(lstatSync(root, { bigint: true }));
  }

  private issue(session: string, location: Location, offset?: number, version?: bigint) {
    const key = randomUUID();
    if (this.refs.size >= 4096) this.refs.delete(this.refs.keys().next().value!);
    this.refs.set(key, { ...location, session, expires: this.clock().getTime() + 120000, offset, version });
    return key;
  }

  private lookup(session: string, key: string, page = false) {
    const ref = this.refs.get(key);
    if (!ref || ref.session !== session || ref.expires <= this.clock().getTime() || (ref.offset !== undefined) !== page) throw stale();
    return ref;
  }

  private manual(path: string): Location {
    if (path.split('/').includes('..')) throw denied();
    const target = path.startsWith('~/') ? join(homedir(), path.slice(2)) : path;
    if (!isAbsolute(target)) throw denied();
    const rel = relative(this.root, resolve(target));
    const names = rel ? rel.split('/') : [];
    if (names.length > 32 || !names.every(visible)) throw denied();
    return { names, ids: [this.rootId] };
  }

  private async visit<T>(session: string, location: Location,
    fn: (dir: Directory, path: Location, crumbs: Crumb[], ancestor?: Crumb) => Promise<T>): Promise<T> {
    const crumbs: Crumb[] = [];
    const ids: string[] = [];
    let ancestor: Crumb | undefined;
    const walk = (dir: Directory): Promise<T> => {
      const depth = ids.length;
      if (location.ids[depth] && dir.id !== location.ids[depth]) throw stale();
      ids.push(dir.id);
      const path = { names: location.names.slice(0, depth), ids: [...ids] };
      const crumb = { name: basename(dir.path), folder_id: this.issue(session, path) };
      crumbs.push(crumb);
      if (depth === location.names.length) return fn(dir, path, crumbs, ancestor);
      if (dir.git) ancestor = crumb;
      return withDirectory(dir, location.names[depth]!, walk);
    };
    try { return await withDirectory(null, this.root, walk); }
    catch (error) {
      if (error instanceof DomainError) throw error;
      throw denied();
    }
  }

  async list(session: string, raw: unknown) {
    const { parent_id, cursor } = listing.parse(raw);
    const page = cursor ? this.lookup(session, cursor, true) : undefined;
    const location = page ?? (parent_id ? this.lookup(session, parent_id) : this.manual(this.root));
    return this.visit(session, location, async (dir, path, breadcrumbs) => {
      const folders: (Crumb & { git: boolean })[] = [];
      const version = (await dir.handle.stat({ bigint: true })).mtimeNs;
      if (page && page.version !== version) throw stale();
      let index = 0;
      let next_cursor: string | null = null;
      const start = page?.offset ?? 0;
      for await (const entry of await opendir(dir.fdPath)) {
        if (index++ < start) continue;
        if (folders.length === 50 || index > start + 500) {
          next_cursor = this.issue(session, path, index - 1, version);
          break;
        }
        if (path.names.length >= 32 || !entry.isDirectory() || !visible(entry.name)) continue;
        try {
          const item = await withDirectory(dir, entry.name, async child => ({
            name: entry.name, git: child.git,
            folder_id: this.issue(session, { names: [...path.names, entry.name], ids: [...path.ids, child.id] }),
          }));
          folders.push(item);
        } catch (error) {
          if (!(error instanceof DomainError) && !['ENOENT', 'ENOTDIR', 'EACCES', 'ELOOP'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
        }
      }
      if ((await dir.handle.stat({ bigint: true })).mtimeNs !== version) throw stale();
      return { breadcrumbs, folders, next_cursor };
    });
  }

  async inspect(session: string, raw: unknown, checkConnection = false) {
    const input = selection.parse(raw);
    const location = 'path' in input ? this.manual(input.path) : this.lookup(session, input.folder_id);
    return this.visit(session, location, async (dir, _path, crumbs, ancestor) => {
      const folder = crumbs.at(-1)!;
      if (!dir.git) return { preview: ancestor
        ? { ...folder, kind: 'subdirectory', git_root: ancestor, guidance: '这是仓库子目录，请选择 Git 根目录。' }
        : { ...folder, kind: 'not_git', guidance: '此目录不是 Git 仓库，请选择已有仓库或自行初始化后重试。' } };
      const { preview: git, gitId, configDigest } = await previewGit(dir);
      const notes: string[] = [];
      if (git.remote_status === 'local') notes.push('本地 Git 仓库。');
      else if (!checkConnection) notes.push('尚未授权此仓库。');
      if (git.remote_status === 'unverified') notes.push('无法确认唯一远程，请检查本地配置。');
      if (ancestor) notes.push('这是嵌套仓库，请明确选择目标仓库。');
      if (git.unborn) notes.push('当前分支首次提交前无法创建隔离工作树。');
      const connection = checkConnection && await optionalStat(join(dir.fdPath, '.switchboard'))
        ? await withDirectory(dir, '.switchboard', d => metadata(d, 'connection.json', 16384,
          () => new DomainError('LOCAL_CONNECTION_INVALID', '现有连接过大，请在本机检查', 409))) : null;
      return {
        preview: { ...folder, kind: 'git', nested: !!ancestor, parent_git_root: ancestor, ...git, guidance: notes.join('') },
        // Never serialize this part into a board, API response or shared storage.
        candidate: { path: dir.path, directory_id: dir.id, git_id: gitId, configDigest, connection, git },
      };
    });
  }

  async atGitRoot<T>(session: string, folder: string, expected: { git_id: string; configDigest: string },
    fn: (dir: Directory) => Promise<T>) {
    return this.visit(session, this.lookup(session, folder), async dir => {
      if (!dir.git) throw stale();
      const git = await previewGit(dir);
      if (git.gitId !== expected.git_id || git.configDigest !== expected.configDigest) throw stale();
      return fn(dir);
    });
  }
}
