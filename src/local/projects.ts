import { createHash, randomUUID } from 'node:crypto';
import { basename, relative } from 'node:path';
import { z } from 'zod';
import { parseConnection } from '../client/connection.js';
import { probeSwitchboardServer } from '../client/setup.js';
import { authenticate, type Credential, type NewProjectRule } from '../config.js';
import { DomainError, type Actor } from '../domain/contracts.js';
import { Management } from '../domain/management.js';
import type { CollaborationService } from '../domain/service.js';
import { stale } from './directories.js';
import type { LocalFolders } from './folders.js';
import { connectionText, localConnection, setupFiles } from './install.js';
import { ProjectIndex, type Binding, type IndexOwner, type SetupJob } from './project-index.js';

type Candidate = NonNullable<Awaited<ReturnType<LocalFolders['inspect']>>['candidate']>;
type Grant = NonNullable<Credential['local_workspace']>['projects'][number];
type Setup = {
  job?: SetupJob; title: string; directory: string | null; directoryId: string; files: string[]; chosenTitle?: string;
};
type Opened = { project_id: string; title: string; connection_status: 'client_unverified'; tools_checked: true };
type Confirmation = {
  session: string; folder: string; expires: number; projectId?: string; snapshot: string; requestId?: string; setup?: Setup;
};
export type LocalAccess = {
  session: string; port: number; opened: Map<string, string>;
  current: () => { admin: Credential; credentials: Credential[] };
};

const displayName = z.string().trim().min(1).max(200).regex(/^[^\\/\p{Cc}\p{Cf}]+$/u);
const opening = z.object({ confirmation_id: z.uuid(), request_id: z.uuid(), title: displayName.optional() }).strict();
const unauthorized = () => new DomainError('LOCAL_PROJECT_DENIED', '尚未授权此仓库，请在本机检查项目授权和凭据', 403);
const invalidConnection = () => new DomainError('LOCAL_CONNECTION_INVALID', '连接文件无效或不属于当前本机服务，请检查后重新关联', 409);
const digest = (data: unknown) => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const ruleKey = (r: NewProjectRule) => digest([r.repo, r.remote, r.agent_member, r.token_env_var]);
const folderKey = (dir: Candidate) => digest([dir.path, dir.directory_id, dir.git_id, dir.configDigest, dir.git]);
const busy = () => new DomainError('LOCAL_SETUP_BUSY', '正在接入此目录，请稍后重新预览', 409);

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
  private readonly installing = new Map<string, { ref: Confirmation; result: Promise<Opened> }>();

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
    const rules = admin.local_workspace.new_projects ?? [];
    const valid = (rule: NewProjectRule) => {
      const agent = authenticate(this.token(rule.token_env_var) ?? '', credentials);
      return agent?.role === 'agent' && agent.member === rule.agent_member && agent.repo === rule.repo;
    };
    let rows: ReturnType<ProjectIndex['list']> | undefined;
    const grantFor = (id: string): Grant | undefined => {
      const explicit = admin.local_workspace!.projects.find(g => g.project_id === id);
      if (explicit) return valid(explicit) ? explicit : undefined;
      if (!rules.length) return;
      // A source grant alone never authorizes an existing project. Require a
      // completed enrollment for this owner in the private, pinned index.
      rows ??= this.index.list(owner, true);
      const enrolled = rows.find(row => row.project_id === id)?.enrollment;
      const rule = enrolled && rules.find(r => ruleKey(r) === enrolled.rule);
      if (rule && valid(rule)) return { project_id: id, ...rule };
    };
    const newRule = (dir: Candidate) => {
      if (dir.git.remote_status === 'unverified') return;
      const rule = rules.find(r => r.remote === dir.git.remote);
      if (rule && valid(rule)) return rule;
    };
    return { owner, grantFor, newRule };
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

  private confirm(access: LocalAccess, folder: string, data: Pick<Confirmation, 'snapshot' | 'setup' | 'projectId'>) {
    const id = randomUUID();
    if (this.confirmations.size >= 512) this.confirmations.delete(this.confirmations.keys().next().value!);
    this.confirmations.set(id, { ...data, session: access.session, folder, expires: this.clock().getTime() + 120000 });
    return id;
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
    const scope = this.scope(access);
    const job = scope ? this.index.pending(scope.owner, candidate) : undefined;
    if (scope && (candidate.connection === null || job)) {
      if (recent.success) throw stale();
      const rule = scope.newRule(candidate);
      if (!rule) return { ...preview, action: 'unavailable', guidance: preview.guidance + '尚未授权此仓库。请在本机配置首次接入授权。' };
      if (job && (job.rule !== ruleKey(rule) || job.port !== access.port)) throw unauthorized();
      if (this.installing.has(candidate.directory_id)) throw busy();
      if (this.index.list(scope.owner, true).some(e => e.path === candidate.path || e.directory_id === candidate.directory_id || e.git_id === candidate.git_id)) {
        throw invalidConnection();
      }
      const config = job?.project_id ? localConnection(rule, job.project_id, access.port) : undefined;
      const plan = await this.folders.atGitRoot(access.session, preview.folder_id, candidate, d => setupFiles(d, config));
      const title = job?.title ?? preview.name.slice(0, 200).trim();
      const snapshot = digest([scope.owner, ruleKey(rule), folderKey(candidate)]);
      const confirmation_id = this.confirm(access, preview.folder_id, { snapshot, setup: { ...plan, title, job, directoryId: candidate.directory_id } });
      return { ...preview, confirmation_id, title, relative_path: relative(this.root, candidate.path) || '.', files: plan.files,
        action: job ? 'resume_project' : 'create_project',
        guidance: preview.guidance + (job ? '已保存接入进度，将复用原请求。' : '尚未接入。确认后创建独立项目。') +
          '生成本机连接和 HTTP 配置片段，检查服务端工具。不修改 Codex 设置或 AGENTS.md，不启动模型。' };
    }
    const resolved = this.resolve(access, candidate);
    if (!resolved) {
      return { ...preview, action: 'unavailable', guidance: preview.guidance + '尚未授权此仓库。' };
    }
    const { owner, binding, grant, snapshot } = resolved;
    if (recent.success && recent.data.recent_id !== binding.project_id) throw stale();
    const existing = this.index.match(owner, binding);
    const { title } = await this.project(owner, grant);
    const confirmation_id = this.confirm(access, preview.folder_id, { projectId: binding.project_id, snapshot });
    return { ...preview, confirmation_id, project_id: binding.project_id, title, relative_path: relative(this.root, binding.path) || '.',
      action: existing ? 'open_existing' : 'associate_existing',
      guidance: preview.guidance + (existing ? '已匹配本机记录。' : '旧连接没有实例标识，请确认目录与项目一致后关联。') +
        '只更新本机最近记录，不改写项目文件。客户端连接尚未核验。' };
  }

  async open(access: LocalAccess, input: unknown) {
    const { confirmation_id, request_id, title: name } = opening.parse(input);
    const ref = this.confirmations.get(confirmation_id);
    if (!ref || ref.session !== access.session || ref.expires <= this.clock().getTime()) throw stale();
    if (name !== undefined && (!ref.setup || ref.setup.job)) throw new DomainError('VALIDATION_ERROR', '只有新项目可以指定显示名');
    if (ref.setup) {
      const title = displayName.parse(name ?? ref.setup.title);
      if (ref.requestId && (ref.requestId !== request_id || ref.setup.chosenTitle !== title)) throw stale();
      ref.requestId = request_id;
      ref.setup.chosenTitle = title;
      if (!ref.projectId) return this.startSetup(access, confirmation_id, ref, ref.setup, request_id, title);
    }
    if (!ref.projectId) throw stale();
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
    if (!ref.setup) this.index.remember(result.owner, result.binding, request_id, this.clock());
    ref.requestId = request_id;
    access.opened.set(ref.projectId, digest([result.owner, result.grant]));
    return { project_id: ref.projectId, title, connection_status: 'client_unverified', ...(ref.setup ? { tools_checked: true } : {}) };
  }

  private async startSetup(access: LocalAccess, id: string, ref: Confirmation, setup: Setup, requestId: string, title: string) {
    const active = this.installing.get(setup.directoryId);
    if (active) {
      if (active.ref !== ref) throw busy();
      return active.result;
    }
    const result = this.install(access, id, ref, setup, requestId, title);
    this.installing.set(setup.directoryId, { ref, result });
    try { return await result; }
    finally { this.installing.delete(setup.directoryId); }
  }

  private async install(access: LocalAccess, id: string, ref: Confirmation, setup: Setup, requestId: string, title: string): Promise<Opened> {
    const { candidate } = await this.folders.inspect(access.session, { folder_id: ref.folder }, true);
    if (!candidate || candidate.directory_id !== setup.directoryId) throw stale();
    const authorize = () => {
      if (this.confirmations.get(id) !== ref || ref.expires <= this.clock().getTime()) throw stale();
      const scope = this.scope(access);
      const rule = scope?.newRule(candidate);
      if (!scope || !rule) throw unauthorized();
      if (digest([scope.owner, ruleKey(rule), folderKey(candidate)]) !== ref.snapshot) throw stale();
      return { owner: scope.owner, rule };
    };
    const { owner, rule } = authorize();
    const atRoot = (config?: ReturnType<typeof localConnection>, write = false) =>
      this.folders.atGitRoot(access.session, ref.folder, candidate, d => setupFiles(d, config,
        write ? { directory: setup.directory, files: setup.files, authorize } : undefined));
    const previous = setup.job?.project_id ? localConnection(rule, setup.job.project_id, access.port) : undefined;
    const plan = await atRoot(previous);
    if (setup.directory !== plan.directory || digest(setup.files) !== digest(plan.files)) throw stale();
    authorize();
    const pending = this.index.pending(owner, candidate);
    if (pending?.creation_id !== setup.job?.creation_id) throw stale();
    const job = this.index.reserve(owner, { path: candidate.path, directory_id: candidate.directory_id, git_id: candidate.git_id,
      rule: ruleKey(rule), port: access.port, title, request_id: pending?.request_id ?? requestId });
    let stage = '已预留接入请求，项目创建结果待确认。请检查数据库';
    try {
      let projectId = job.project_id;
      if (!projectId) {
        const created = await this.service.execute({ role: 'human', member: owner.member, repo: rule.repo }, 'switchboard_manage_project', {
          request_id: job.creation_id, operation: 'create', title: job.title, planning_agents: [],
        }) as { project: { id: string } };
        projectId = created.project.id;
        stage = '项目已创建，保存恢复点失败。请检查本机私有索引';
        this.index.created(owner, job, projectId);
      }
      const grant = { project_id: projectId, ...rule };
      stage = '项目已创建，请检查项目状态、目录权限和 .switchboard 文件冲突';
      await this.project(owner, grant);
      const config = localConnection(rule, projectId, access.port);
      await atRoot(config, true);
      stage = '项目和配置已保存，服务端工具尚未核验。请检查本机服务和 Agent 授权';
      const current = authorize();
      const probe = await probeSwitchboardServer({ serverUrl: config.server_url, token: this.token(current.rule.token_env_var) ?? '',
        expectedRepo: rule.repo, expectedMember: rule.agent_member });
      if (probe.account || probe.repo !== rule.repo || !probe.projects.some(p => p.id === projectId && p.state === 'active')) throw unauthorized();
      stage = '配置已保存、工具已核验。请检查目录和本机私有索引';
      const { title: actualTitle } = await this.project(owner, grant);
      if ((await atRoot(config)).files.length) throw stale();
      const checked = (await this.folders.inspect(access.session, { folder_id: ref.folder }, true)).candidate;
      if (!checked || folderKey(checked) !== folderKey(candidate) || checked.connection !== connectionText(config)) throw stale();
      authorize();
      const binding: Binding = { path: checked.path, directory_id: checked.directory_id, git_id: checked.git_id, project_id: projectId,
        connection_version: config.version, fingerprint: digest(checked.connection), grant_fingerprint: digest(grant) };
      this.index.remember(owner, binding, job.request_id, this.clock(), job.creation_id);
      ref.projectId = projectId;
      ref.snapshot = digest([owner, binding, checked.configDigest, checked.git]);
      access.opened.set(projectId, digest([owner, grant]));
      return { project_id: projectId, title: actualTitle, connection_status: 'client_unverified', tools_checked: true };
    } catch (error) {
      this.confirmations.delete(id);
      if (error instanceof DomainError && (error.status === 403 || error.code === 'PROJECT_ARCHIVED')) throw error;
      throw new DomainError('LOCAL_SETUP_INCOMPLETE', stage + '，重新预览后继续接入。不会覆盖已有文件。', 409);
    }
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
