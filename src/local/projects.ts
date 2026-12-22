import { createHash, randomUUID } from 'node:crypto';
import { basename, relative } from 'node:path';
import { z } from 'zod';
import { parseConnection } from '../client/connection.js';
import { authenticate, type Credential } from '../config.js';
import { DomainError, type Actor } from '../domain/contracts.js';
import { Management } from '../domain/management.js';
import type { CollaborationService } from '../domain/service.js';
import { stale } from './directories.js';
import type { LocalFolders } from './folders.js';
import { ProjectIndex, type Binding, type IndexOwner } from './project-index.js';

type Candidate = NonNullable<Awaited<ReturnType<LocalFolders['inspect']>>['candidate']>;
type Grant = NonNullable<Credential['local_workspace']>['projects'][number];
type Confirmation = {
  session: string; folder: string; expires: number; projectId: string; snapshot: string; requestId?: string;
};
export type LocalAccess = {
  session: string; port: number; opened: Map<string, string>;
  current: () => { admin: Credential; credentials: Credential[] };
};

const opening = z.object({ confirmation_id: z.uuid(), request_id: z.uuid() }).strict();
const unauthorized = () => new DomainError('LOCAL_PROJECT_DENIED', '尚未授权此仓库，请在本机检查项目授权和凭据', 403);
const invalidConnection = () => new DomainError('LOCAL_CONNECTION_INVALID', '连接文件无效或不属于当前本机服务，请检查后重新关联', 409);
const digest = (data: unknown) => createHash('sha256').update(JSON.stringify(data)).digest('hex');

function savedConnection(raw: string, port: number) {
  try {
    const config = parseConnection(JSON.parse(raw));
    const endpoints = ['127.0.0.1', 'localhost'].map(host => 'http://' + host + (port === 80 ? '' : ':' + port) + '/mcp');
    if (!endpoints.includes(config.server_url) || config.instance_id || config.user_id || config.membership_id ||
        config.credential_id || config.repo_binding_version) throw invalidConnection();
    return config;
  } catch { throw invalidConnection(); }
}

export class LocalProjects {
  private readonly index: ProjectIndex;
  private readonly confirmations = new Map<string, Confirmation>();

  constructor(private readonly root: string, state: string, private readonly folders: LocalFolders,
    private readonly service: CollaborationService, private readonly clock: () => Date,
    private readonly token: (name: string) => string | undefined) {
    this.index = new ProjectIndex(state, root);
  }

  // The repository never chooses an environment variable, URL or identity.
  // Only a server-admin grant and a live, matching local Agent can authorize it.
  private scope(access: LocalAccess) {
    const { admin, credentials } = access.current();
    if (!admin.local_workspace) return null;
    const owner: IndexOwner = { instance_id: admin.local_workspace.instance_id, member: admin.member, repo: admin.repo };
    const grantFor = (id: string) => {
      const grant = admin.local_workspace!.projects.find(g => g.project_id === id);
      if (!grant) return;
      const agent = authenticate(this.token(grant.token_env_var) ?? '', credentials);
      if (agent?.role === 'agent' && agent.member === grant.agent_member && agent.repo === grant.repo) return grant;
    };
    return { owner, grantFor };
  }

  private resolve(access: LocalAccess, dir: Candidate) {
    const scope = this.scope(access);
    if (!scope || dir.connection === null) return null;
    const saved = savedConnection(dir.connection, access.port);
    const grant = scope.grantFor(saved.project_id);
    if (!grant || dir.git.remote_status === 'unverified' || grant.remote !== dir.git.remote ||
        saved.repo !== grant.repo || saved.member !== grant.agent_member || saved.token_env_var !== grant.token_env_var) return null;
    const binding: Binding = {
      path: dir.path, directory_id: dir.directory_id, git_id: dir.git_id, project_id: saved.project_id,
      connection_version: saved.version, fingerprint: digest(dir.connection), grant_fingerprint: digest(grant),
    };
    const snapshot = digest([scope.owner, binding, dir.configDigest, dir.git]);
    return { owner: scope.owner, grant, binding, snapshot };
  }

  private async project(owner: IndexOwner, grant: Grant) {
    const actor: Actor = { role: 'human', member: owner.member, repo: grant.repo };
    const project = await new Management(this.service.db, actor, this.clock).project(grant.project_id);
    if (project.state !== 'active') throw new DomainError('PROJECT_ARCHIVED', '项目已归档，不能打开', 409);
    return { actor, title: project.title };
  }

  async inspect(access: LocalAccess, input: unknown) {
    const recent = z.object({ recent_id: z.uuid() }).strict().safeParse(input);
    if (recent.success) {
      const scope = this.scope(access);
      const grant = scope?.grantFor(recent.data.recent_id);
      if (!scope || !grant) throw unauthorized();
      const row = this.index.list(scope.owner).find(e => e.project_id === recent.data.recent_id);
      if (!row) throw stale();
      if (row.grant_fingerprint !== digest(grant)) throw unauthorized();
      input = { path: row.path };
    }
    const { preview, candidate } = await this.folders.inspect(access.session, input, !!this.scope(access));
    if (!candidate) return preview;
    const resolved = this.resolve(access, candidate);
    if (!resolved) {
      const note = candidate.connection === null && candidate.git.remote_status !== 'unverified'
        ? '没有可核验的已接入项目，请先使用本机客户端接入。' : '尚未授权此仓库。';
      return { ...preview, action: 'unavailable', guidance: preview.guidance + note };
    }
    const { owner, binding, grant, snapshot } = resolved;
    if (recent.success && recent.data.recent_id !== binding.project_id) throw stale();
    const existing = this.index.match(owner, binding);
    const { title } = await this.project(owner, grant);
    const confirmation_id = randomUUID();
    if (this.confirmations.size >= 512) this.confirmations.delete(this.confirmations.keys().next().value!);
    this.confirmations.set(confirmation_id, { session: access.session, folder: preview.folder_id,
      projectId: binding.project_id, snapshot, expires: this.clock().getTime() + 120000 });
    return { ...preview, confirmation_id, project_id: binding.project_id, title, relative_path: relative(this.root, binding.path) || '.',
      action: existing ? 'open_existing' : 'associate_existing',
      guidance: preview.guidance + (existing ? '已匹配本机记录。' : '旧连接没有实例标识，请确认目录与项目一致后关联。') +
        '只更新本机最近记录，不改写项目文件。客户端连接尚未核验。' };
  }

  async open(access: LocalAccess, input: unknown) {
    const { confirmation_id, request_id } = opening.parse(input);
    const ref = this.confirmations.get(confirmation_id);
    if (!ref || ref.session !== access.session || ref.expires <= this.clock().getTime()) throw stale();
    const scope = this.scope(access);
    const grant = scope?.grantFor(ref.projectId);
    if (!scope || !grant) throw unauthorized();
    const { title } = await this.project(scope.owner, grant);
    const { candidate } = await this.folders.inspect(access.session, { folder_id: ref.folder }, true);
    const result = candidate && this.resolve(access, candidate);
    // No awaits between the final identity checks, atomic index update and
    // recording the request. Replays with another request ID must re-preview.
    if (!result || result.snapshot !== ref.snapshot || ref.expires <= this.clock().getTime() ||
        this.confirmations.get(confirmation_id) !== ref || (ref.requestId && ref.requestId !== request_id)) throw stale();
    this.index.remember(result.owner, result.binding, request_id, this.clock());
    ref.requestId = request_id;
    access.opened.set(ref.projectId, digest([result.owner, result.grant]));
    return { project_id: ref.projectId, title, connection_status: 'client_unverified' };
  }

  async boardActor(access: LocalAccess, projectId: string) {
    const scope = this.scope(access);
    const grant = scope?.grantFor(projectId);
    if (!scope || !grant || access.opened.get(projectId) !== digest([scope.owner, grant])) throw unauthorized();
    return (await this.project(scope.owner, grant)).actor;
  }

  recent(access: LocalAccess) {
    const scope = this.scope(access);
    if (!scope) return { projects: [] };
    return { projects: this.index.list(scope.owner).filter(row => {
      const grant = scope.grantFor(row.project_id);
      return grant && row.grant_fingerprint === digest(grant);
    }).map(row => ({
      project_id: row.project_id, name: basename(row.path), relative_path: relative(this.root, row.path) || '.', last_opened: row.last_opened,
    })) };
  }

  hide(access: LocalAccess, projectId: string) {
    const scope = this.scope(access);
    const grant = scope?.grantFor(projectId);
    if (!scope || !grant) throw unauthorized();
    this.index.hide(scope.owner, projectId, digest(grant));
    return { removed: true };
  }
}
