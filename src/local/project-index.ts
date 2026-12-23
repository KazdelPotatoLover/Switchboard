import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { z } from 'zod';
import { DomainError } from '../domain/contracts.js';
import { directoryId } from './directories.js';

const ownerSchema = z.object({ instance_id: z.uuid(), member: z.string().min(1).max(100), repo: z.string().min(1).max(200) });
const bindingSchema = z.object({
  path: z.string().max(4096).refine(p => isAbsolute(p) && resolve(p) === p),
  directory_id: z.string().max(100), git_id: z.string().max(100), project_id: z.uuid(),
  connection_version: z.number().int().positive(), fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  grant_fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
const location = bindingSchema.pick({ path: true, directory_id: true, git_id: true });
const reservation = location.extend({ rule: bindingSchema.shape.grant_fingerprint, port: z.number().int().min(1).max(65535),
  title: z.string().min(1).max(200), request_id: z.uuid() });
const jobSchema = reservation.extend({ creation_id: z.uuid(), project_id: z.uuid().optional() });
const clientSchema = z.object({ id: z.uuid(), name: z.string().regex(/^[a-z][a-z0-9_-]{0,30}$/),
  issued_at: z.iso.datetime().optional(), expires_at: z.iso.datetime(), hash: bindingSchema.shape.fingerprint }).strict();
export const clientMember = (client: { name: string; id: string }) => client.name + '-' + client.id.slice(0, 12);
const recordSchema = bindingSchema.extend({ last_opened: z.iso.datetime(), request_id: z.uuid(), hidden: z.boolean(),
  clients: z.array(clientSchema).max(32).optional(),
  bridge: bindingSchema.shape.fingerprint.optional(),
  enrollment: reservation.pick({ rule: true, request_id: true }).optional() });
const indexSchema = z.object({ version: z.literal(1), owner: ownerSchema.strict(), entries: z.array(recordSchema).max(512),
  pending: z.array(jobSchema).max(512).default([]) }).strict();
type Location = z.infer<typeof location>;
export type SetupJob = z.infer<typeof jobSchema>;
export type IndexOwner = z.infer<typeof ownerSchema>;
export type Binding = z.infer<typeof bindingSchema>;
type Entry = z.infer<typeof recordSchema>;
const limit = 2 * 1024 * 1024;
const invalid = () => new DomainError('LOCAL_INDEX_UNAVAILABLE', '本机私有索引不可用，请检查权限、内容或写入锁', 409);
const conflict = () => new DomainError('LOCAL_BINDING_CONFLICT', '目录、项目或连接已变化，需要明确重新关联', 409);

function inside(root: string, path: string) {
  const rel = relative(root, path);
  return rel !== '..' && !rel.startsWith('../');
}

function overlaps(a: Location, b: Location) {
  return a.path === b.path || a.directory_id === b.directory_id || a.git_id === b.git_id;
}

function pendingAt(jobs: SetupJob[], target: Location) {
  const matches = jobs.filter(job => overlaps(job, target));
  const job = matches[0];
  if (matches.length > 1 || (job && (job.path !== target.path || job.directory_id !== target.directory_id || job.git_id !== target.git_id))) throw conflict();
  return job;
}

function find(entries: Entry[], binding: Binding) {
  const matches = entries.filter(e => overlaps(e, binding) || e.project_id === binding.project_id);
  const entry = matches[0];
  if (matches.length > 1 || (entry && (Object.keys(bindingSchema.shape) as (keyof Binding)[]).some(k => entry[k] !== binding[k]))) throw conflict();
  return entry;
}

// Linux only. The launcher supplies a private directory, never a repository
// setting. Keep the directory pinned across read, compare and atomic rename.
export class ProjectIndex {
  private readonly id: string;

  constructor(private readonly state: string, private readonly root: string) {
    try {
      if (realpathSync(state) !== state || realpathSync(root) !== root || inside(root, state) || inside(state, root)) throw invalid();
      for (let dir = state; dir !== '/'; dir = dirname(dir)) {
        if (lstatSync(join(dir, '.git'), { throwIfNoEntry: false })) throw invalid();
      }
      const info = lstatSync(state, { bigint: true });
      if (info.mode & 0o077n) throw invalid();
      this.id = directoryId(info);
    } catch { throw invalid(); }
  }

  private read(file: string, owner: IndexOwner): { entries: Entry[]; pending: SetupJob[] } {
    const before = lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (!before) return { entries: [], pending: [] };
    if (!before.isFile() || before.nlink !== 1n || before.uid !== BigInt(process.getuid!()) ||
        before.mode & 0o077n || before.size > limit) throw invalid();
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = fstatSync(fd, { bigint: true });
      if (info.dev !== before.dev || info.ino !== before.ino || info.ctimeNs !== before.ctimeNs) throw invalid();
      const data = Buffer.alloc(Number(info.size));
      if (readSync(fd, data) !== data.length || fstatSync(fd, { bigint: true }).ctimeNs !== info.ctimeNs) throw invalid();
      const saved = indexSchema.parse(JSON.parse(data.toString('utf8')));
      if (JSON.stringify(saved.owner) !== JSON.stringify(owner)) throw invalid();
      return saved;
    } finally { closeSync(fd); }
  }

  private access<T>(identity: IndexOwner, write: boolean, apply: (entries: Entry[], pending: SetupJob[]) => T): T {
    try {
      const owner = ownerSchema.parse(identity);
      const key = createHash('sha256').update(JSON.stringify(owner)).digest('hex');
      const fd = openSync(this.state, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY);
      try {
        const dir = '/proc/self/fd/' + fd;
        const info = fstatSync(fd, { bigint: true });
        if (realpathSync(dir) !== this.state || directoryId(info) !== this.id || info.mode & 0o077n) throw invalid();
        const file = join(dir, key + '.json');
        const load = () => {
          const { entries, pending } = this.read(file, owner);
          return { entries, pending, result: apply(entries, pending) };
        };
        if (!write) return load().result;
        // A concurrent process must re-read after winning the lock. A leftover
        // lock after a crash blocks writes instead of replacing unknown data.
        const lock = file + '.lock';
        const temp = file + '.' + randomUUID() + '.tmp';
        const guard = openSync(lock, 'wx', 0o600);
        try {
          const { entries, pending, result } = load();
          const data = JSON.stringify(indexSchema.parse({ version: 1, owner, entries, pending }));
          if (Buffer.byteLength(data) > limit) throw invalid();
          writeFileSync(temp, data, { flag: 'wx', mode: 0o600, flush: true });
          renameSync(temp, file);
          fsyncSync(fd);
          return result;
        } finally {
          closeSync(guard);
          unlinkSync(lock);
          if (lstatSync(temp, { throwIfNoEntry: false })) unlinkSync(temp);
        }
      } finally { closeSync(fd); }
    } catch (error) {
      if (error instanceof DomainError && ['LOCAL_BINDING_CONFLICT', 'LOCAL_PROJECT_DENIED'].includes(error.code)) throw error;
      throw invalid();
    }
  }

  list(owner: IndexOwner, includeHidden = false) {
    return this.access(owner, false, entries => entries.filter(e => (includeHidden || !e.hidden) && inside(this.root, e.path))
      .sort((a, b) => b.last_opened.localeCompare(a.last_opened)));
  }

  match(owner: IndexOwner, binding: Binding) {
    return this.access(owner, false, entries => !!find(entries, binding));
  }

  pending(owner: IndexOwner, target: Location) {
    return this.access(owner, false, (_, jobs) => pendingAt(jobs, target));
  }

  // Persist a server-generated mutation ID before the database transaction.
  // A browser request ID must never select a pre-existing project mutation.
  reserve(owner: IndexOwner, input: z.infer<typeof reservation>) {
    return this.access(owner, true, (entries, jobs) => {
      const record = reservation.parse(input);
      if (!inside(this.root, record.path) || entries.some(e => overlaps(e, record) ||
        e.request_id === record.request_id || e.enrollment?.request_id === record.request_id)) throw conflict();
      const job = pendingAt(jobs, record);
      if (job) {
        if (job.rule !== record.rule || job.port !== record.port || job.title !== record.title || job.request_id !== record.request_id) throw conflict();
        return job;
      }
      if (jobs.some(j => j.request_id === record.request_id) || entries.length + jobs.length >= 512) throw conflict();
      const next: SetupJob = { ...record, creation_id: randomUUID() };
      jobs.push(next);
      return next;
    });
  }

  created(owner: IndexOwner, job: SetupJob, projectId: string) {
    this.access(owner, true, (entries, jobs) => {
      const current = pendingAt(jobs, job);
      if (!current || current.creation_id !== job.creation_id || (current.project_id && current.project_id !== projectId) ||
          entries.some(e => e.project_id === projectId)) throw conflict();
      current.project_id = projectId;
    });
  }

  remember(owner: IndexOwner, binding: Binding, requestId: string, now: Date, creationId?: string, bridge?: string) {
    return this.access(owner, true, (entries, jobs) => {
      if (!inside(this.root, binding.path)) throw invalid();
      const existing = find(entries, binding);
      const job = pendingAt(jobs, binding);
      if (creationId !== job?.creation_id || (job && (job.project_id !== binding.project_id || job.request_id !== requestId)) ||
          jobs.some(j => j !== job && (j.request_id === requestId || j.project_id === binding.project_id))) throw conflict();
      if (existing?.request_id === requestId) return existing;
      if (entries.some(e => e.request_id === requestId || e.enrollment?.request_id === requestId)) throw conflict();
      const next = recordSchema.parse({ ...binding, request_id: requestId, last_opened: now.toISOString(), hidden: false });
      if (bridge) next.bridge = bindingSchema.shape.fingerprint.parse(bridge);
      if (job) {
        next.enrollment = { rule: job.rule, request_id: job.request_id };
        jobs.splice(jobs.indexOf(job), 1);
      }
      if (existing) Object.assign(existing, next);
      else entries.push(next);
      return next;
    });
  }

  updateClients(owner: IndexOwner, projectId: string, fingerprint: string, now: Date,
    change?: { name: string } | { remove: string }, revokedBefore = -1) {
    return this.access(owner, !!change, entries => {
      const entry = entries.find(e => e.project_id === projectId && inside(this.root, e.path));
      if (!entry || entry.grant_fingerprint !== fingerprint) throw conflict();
      const clients = (entry.clients ?? []).filter(c => Date.parse(c.expires_at) > now.getTime() && (c.issued_at ? Date.parse(c.issued_at) : 0) > revokedBefore);
      let token: string | undefined;
      if (change && 'name' in change) {
        if (clients.length >= 32 || clients.some(c => c.name === change.name)) {
          throw new DomainError('LOCAL_BINDING_CONFLICT', '客户端名称重复或已达 32 个，请先撤销旧凭据。', 409);
        }
        token = 'sbl_' + projectId + '_' + randomBytes(32).toString('hex');
        clients.push(clientSchema.parse({ id: randomUUID(), name: change.name, issued_at: now.toISOString(),
          expires_at: new Date(now.getTime() + 30 * 86400000).toISOString(),
          hash: createHash('sha256').update(token).digest('hex') }));
      } else if (change) {
        const index = clients.findIndex(c => c.id === change.remove);
        if (index >= 0) clients.splice(index, 1);
      }
      if (change) entry.clients = clients;
      return { clients: clients.map(c => ({ id: c.id, name: c.name, member: clientMember(c), expires_at: c.expires_at })), token };
    });
  }

  hide(owner: IndexOwner, projectId: string, grantFingerprint: string) {
    this.access(owner, true, entries => {
      const entry = entries.find(e => e.project_id === projectId && inside(this.root, e.path));
      if (entry && entry.grant_fingerprint !== grantFingerprint) {
        throw new DomainError('LOCAL_PROJECT_DENIED', '项目授权已变化，请重新检查目录', 403);
      }
      if (entry) entry.hidden = true;
    });
  }
}
