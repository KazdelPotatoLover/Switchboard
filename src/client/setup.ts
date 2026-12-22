import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { repositoriesMatch } from '../auth/repo-normalize.js';
import {
  atomicWritePrivateFile,
  connectionPath,
  gitOriginIdentity,
  isSwitchboardIgnored,
  readConnection,
  removeConnection,
  sanitizeSecret,
  writeConnection,
  type ConnectionConfig,
} from './connection.js';

export const MANAGED_START = '<!-- SWITCHBOARD:MANAGED:START -->';
export const MANAGED_END = '<!-- SWITCHBOARD:MANAGED:END -->';
export const REQUIRED_TOOLS = [
  'switchboard_begin_work',
  'switchboard_update_intent',
  'switchboard_manage_claim',
  'switchboard_get_context',
  'switchboard_get_project',
  'switchboard_report_progress',
  'switchboard_publish_findings',
] as const;

const OPTIONAL_KNOWLEDGE_TOOLS = [
  'switchboard_record_feedback',
  'switchboard_record_relation',
  'switchboard_record_feedback_use',
] as const;

export type ProjectSummary = { id: string; title: string; state: string; description?: string };

export type ServerProbeResult = {
  repo: string;
  member: string;
  role: string;
  projects: ProjectSummary[];
  tools: string[];
  capabilities: {
    conversation_entry: boolean;
    structured_feedback: boolean;
  };
  account?: {
    instance_id: string;
    user_id: string;
    membership_id: string;
    credential_id?: string;
    project_id: string;
    repo_binding_version: number;
  };
};

export type SetupOptions = {
  cwd: string;
  serverUrl: string;
  token: string;
  tokenEnvVar?: string;
  projectId?: string;
  repo?: string;
  member?: string;
  force?: boolean;
  installAgents?: boolean;
};

export type SetupResult = {
  connection: ConnectionConfig;
  connectionFile: string;
  codexSnippetFile: string;
  codexAddCommand: string;
  agentsUpdated: boolean;
  gitIgnored: boolean;
  probe: ServerProbeResult;
};

const templatePath = resolve(dirname(fileURLToPath(import.meta.url)), '../../templates/client/agents-block.md');

export function renderManagedAgentsBlock(config: ConnectionConfig): string {
  const template = readFileSync(templatePath, 'utf8').trim();
  // In accounts mode, keep shared AGENTS.md generic (no personal username or private project ID)
  // so multiple developers cloning the same repository do not overwrite each other's config.
  if (config.instance_id) {
    return template
      .replaceAll('{{PROJECT_ID}}', '自动发现（调用 `switchboard_get_project({})` 或读取被忽略的 `.switchboard/connection.json`）')
      .replaceAll('{{REPO}}', config.repo)
      .replaceAll('{{MEMBER}}', '由本机环境变量中的个人 Agent 凭据确定')
      .replaceAll('{{SERVER_URL}}', config.server_url);
  }
  return template
    .replaceAll('{{PROJECT_ID}}', config.project_id)
    .replaceAll('{{REPO}}', config.repo)
    .replaceAll('{{MEMBER}}', config.member)
    .replaceAll('{{SERVER_URL}}', config.server_url);
}

export function installAgentsBlock(cwd: string, config: ConnectionConfig): { path: string; status: 'created' | 'updated' | 'appended' } {
  const agentsPath = resolve(cwd, 'AGENTS.md');
  const block = renderManagedAgentsBlock(config);
  if (!existsSync(agentsPath)) {
    writeFileSync(agentsPath, `${block}\n`, 'utf8');
    return { path: agentsPath, status: 'created' };
  }
  const existing = readFileSync(agentsPath, 'utf8');
  const startIdx = existing.indexOf(MANAGED_START);
  const endIdx = existing.indexOf(MANAGED_END);
  if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
    const before = existing.slice(0, startIdx).trimEnd();
    const after = existing.slice(endIdx + MANAGED_END.length).trimStart();
    const next = [before, block, after].filter(Boolean).join('\n\n') + '\n';
    writeFileSync(agentsPath, next, 'utf8');
    return { path: agentsPath, status: 'updated' };
  }
  const trimmed = existing.trimEnd();
  const next = trimmed ? `${trimmed}\n\n${block}\n` : `${block}\n`;
  writeFileSync(agentsPath, next, 'utf8');
  return { path: agentsPath, status: 'appended' };
}

export function removeAgentsBlock(cwd: string): boolean {
  const agentsPath = resolve(cwd, 'AGENTS.md');
  if (!existsSync(agentsPath)) return false;
  const existing = readFileSync(agentsPath, 'utf8');
  const startIdx = existing.indexOf(MANAGED_START);
  const endIdx = existing.indexOf(MANAGED_END);
  if (startIdx === -1 || endIdx === -1 || endIdx <= startIdx) return false;
  const before = existing.slice(0, startIdx).trimEnd();
  const after = existing.slice(endIdx + MANAGED_END.length).trimStart();
  const next = [before, after].filter(Boolean).join('\n\n');
  writeFileSync(agentsPath, next ? `${next}\n` : '', 'utf8');
  return true;
}

export function hasManagedAgentsBlock(cwd: string): boolean {
  const agentsPath = resolve(cwd, 'AGENTS.md');
  if (!existsSync(agentsPath)) return false;
  const existing = readFileSync(agentsPath, 'utf8');
  const startIdx = existing.indexOf(MANAGED_START);
  const endIdx = existing.indexOf(MANAGED_END);
  return startIdx !== -1 && endIdx !== -1 && endIdx > startIdx;
}

export function renderCodexTomlSnippet(config: ConnectionConfig): string {
  return [
    '# Generated by Switchboard client:setup (direct HTTP MCP mode).',
    '# Token is read from your environment variable; never store tokens in config files.',
    '[mcp_servers.switchboard]',
    `url = ${JSON.stringify(config.server_url)}`,
    `bearer_token_env_var = ${JSON.stringify(config.token_env_var)}`,
    '',
  ].join('\n');
}

export function codexAddCommand(config: ConnectionConfig): string {
  return `codex mcp add switchboard --url ${JSON.stringify(config.server_url)} --bearer-token-env-var ${config.token_env_var}`;
}

export async function probeSwitchboardServer(params: {
  serverUrl: string;
  token: string;
  expectedRepo?: string;
  expectedMember?: string;
}): Promise<ServerProbeResult> {
  if (!params.token.trim()) {
    throw new Error('Missing Switchboard agent token in environment variable');
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(params.serverUrl);
  } catch {
    throw new Error(`Invalid server URL: ${params.serverUrl}`);
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new Error('Server URL must use http:// or https://');
  }

  const client = new Client({ name: 'switchboard-client-setup', version: '0.1.0' });
  try {
    const transport = new StreamableHTTPClientTransport(parsedUrl, {
      requestInit: { headers: { Authorization: `Bearer ${params.token}` } },
    });
    await client.connect(transport);
    const listed = await client.listTools();
    const tools = listed.tools.map((t) => t.name);
    const missing = REQUIRED_TOOLS.filter((name) => !tools.includes(name));
    if (missing.length) {
      throw new Error(`Server does not expose required conversation tools: ${missing.join(', ')}`);
    }

    const res = await client.callTool({ name: 'switchboard_get_project', arguments: {} });
    if (res.isError) {
      const content = (res.content as { type: string; text?: string }[])[0]?.text ?? 'Tool call failed';
      throw new Error(`Server rejected switchboard_get_project: ${sanitizeSecret(content, params.token)}`);
    }
    const structured = res.structuredContent as {
      data?: {
        repo: string;
        actor: {
          member: string;
          role: string;
          user_id?: string;
          membership_id?: string;
          credential_id?: string | null;
          project_id?: string;
          repo_binding_version?: number;
          instance_id?: string;
        };
        projects: ProjectSummary[];
      };
      meta?: {
        instance_id?: string;
        user_id?: string;
        membership_id?: string;
        credential_id?: string | null;
        project_id?: string;
        repo_binding_version?: number;
      };
    };
    const data = structured?.data;
    const meta = structured?.meta;
    if (!data?.repo || !data.actor?.member) {
      throw new Error('Server returned an unexpected switchboard_get_project payload');
    }
    if (data.actor.role !== 'agent') {
      throw new Error(`Credential belongs to role "${data.actor.role}"; conversation onboarding requires an "agent" token`);
    }
    if (params.expectedRepo && data.repo !== params.expectedRepo && !repositoriesMatch(data.repo, params.expectedRepo)) {
      throw new Error(`Repository mismatch: token authorizes "${data.repo}", expected "${params.expectedRepo}"`);
    }
    if (params.expectedMember && data.actor.member !== params.expectedMember) {
      throw new Error(`Member mismatch: token belongs to "${data.actor.member}", expected "${params.expectedMember}"`);
    }

    const instanceId = meta?.instance_id ?? data.actor.instance_id;
    const userId = meta?.user_id ?? data.actor.user_id;
    const membershipId = meta?.membership_id ?? data.actor.membership_id;
    const projectId = meta?.project_id ?? data.actor.project_id;
    const credentialId = meta?.credential_id ?? data.actor.credential_id ?? undefined;
    const repoBindingVersion = meta?.repo_binding_version ?? data.actor.repo_binding_version;

    const account = instanceId && userId && membershipId && projectId && repoBindingVersion
      ? {
        instance_id: instanceId,
        user_id: userId,
        membership_id: membershipId,
        credential_id: credentialId ?? undefined,
        project_id: projectId,
        repo_binding_version: repoBindingVersion,
      }
      : undefined;

    return {
      repo: data.repo,
      member: data.actor.member,
      role: data.actor.role,
      projects: data.projects ?? [],
      tools,
      capabilities: {
        conversation_entry: true,
        structured_feedback: OPTIONAL_KNOWLEDGE_TOOLS.every((name) => tools.includes(name)),
      },
      ...(account ? { account } : {}),
    };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    throw new Error(sanitizeSecret(msg, params.token));
  } finally {
    await client.close().catch(() => {});
  }
}

export async function runClientSetup(options: SetupOptions): Promise<SetupResult> {
  const tokenEnvVar = options.tokenEnvVar ?? 'SWITCHBOARD_AGENT_TOKEN';
  const detectedRepo = gitOriginIdentity(options.cwd);
  if (detectedRepo && options.repo && !repositoriesMatch(detectedRepo, options.repo)) {
    throw new Error('Repository mismatch: --repo does not match Git origin');
  }
  const probe = await probeSwitchboardServer({
    serverUrl: options.serverUrl,
    token: options.token,
    expectedRepo: detectedRepo ?? options.repo,
    expectedMember: options.member,
  });
  if (options.repo && probe.repo !== options.repo && !repositoriesMatch(probe.repo, options.repo)) {
    throw new Error('Repository mismatch: --repo does not match credential');
  }

  const activeProjects = probe.projects.filter((p) => p.state === 'active');
  let selectedProjectId = options.projectId;
  if (!selectedProjectId && probe.account?.project_id) {
    selectedProjectId = probe.account.project_id;
  }
  if (!selectedProjectId && existsSync(connectionPath(options.cwd))) {
    const saved = readConnection(options.cwd);
    if (saved.server_url === options.serverUrl && saved.repo === probe.repo && saved.member === probe.member) {
      selectedProjectId = saved.project_id;
    }
  }
  if (selectedProjectId) {
    const match = probe.projects.find((p) => p.id === selectedProjectId);
    if (!match) throw new Error(`Project ${selectedProjectId} was not found in repository ${probe.repo}`);
    if (match.state !== 'active') throw new Error(`Project ${selectedProjectId} is archived; choose an active project`);
  } else if (activeProjects.length === 1) {
    selectedProjectId = activeProjects[0]!.id;
  } else if (activeProjects.length === 0) {
    throw new Error(`No active projects exist in ${probe.repo}. Create one on the Switchboard board first, then rerun client:setup.`);
  } else {
    const list = activeProjects.map((p) => `${p.id} (${p.title})`).join(', ');
    throw new Error(`Multiple active projects found in ${probe.repo}; pass --project <uuid>: ${list}`);
  }

  const connection: ConnectionConfig = {
    version: 1,
    server_url: options.serverUrl,
    project_id: selectedProjectId,
    repo: probe.repo,
    member: probe.member,
    token_env_var: tokenEnvVar,
    ...(probe.account
      ? {
        instance_id: probe.account.instance_id,
        user_id: probe.account.user_id,
        membership_id: probe.account.membership_id,
        ...(probe.account.credential_id ? { credential_id: probe.account.credential_id } : {}),
        repo_binding_version: probe.account.repo_binding_version,
      }
      : {}),
  };

  const connectionFile = writeConnection(options.cwd, connection, { overwrite: options.force });
  const codexSnippetFile = resolve(options.cwd, '.switchboard/codex-mcp.toml');
  atomicWritePrivateFile(codexSnippetFile, renderCodexTomlSnippet(connection));

  let agentsUpdated = false;
  if (options.installAgents !== false) {
    installAgentsBlock(options.cwd, connection);
    agentsUpdated = true;
  }

  return {
    connection,
    connectionFile,
    codexSnippetFile,
    codexAddCommand: codexAddCommand(connection),
    agentsUpdated,
    gitIgnored: isSwitchboardIgnored(options.cwd),
    probe,
  };
}

export async function runClientCheck(cwd: string, env: NodeJS.ProcessEnv = process.env): Promise<{
  connection: ConnectionConfig;
  probe: ServerProbeResult;
  agentsBlockPresent: boolean;
  gitIgnored: boolean;
}> {
  const connection = readConnection(cwd);
  const origin = gitOriginIdentity(cwd);
  if (origin && !repositoriesMatch(connection.repo, origin)) {
    throw new Error('Repository mismatch: saved connection does not match Git origin');
  }
  const token = env[connection.token_env_var] ?? '';
  if (!token) {
    throw new Error(`Environment variable ${connection.token_env_var} is not set`);
  }
  const probe = await probeSwitchboardServer({
    serverUrl: connection.server_url,
    token,
    expectedRepo: connection.repo,
    expectedMember: connection.member,
  });
  const match = probe.projects.find((p) => p.id === connection.project_id && p.state === 'active');
  if (!match) {
    throw new Error(`Configured project ${connection.project_id} is missing or archived on server`);
  }
  if (connection.instance_id && probe.account) {
    if (probe.account.instance_id !== connection.instance_id) {
      throw new Error('Server instance_id changed; re-pair this workspace with npm run client:setup -- --force');
    }
    if (probe.account.user_id !== connection.user_id || probe.account.membership_id !== connection.membership_id) {
      throw new Error('Credential account or project membership changed; re-pair with npm run client:setup -- --force');
    }
    if (connection.credential_id && probe.account.credential_id && probe.account.credential_id !== connection.credential_id) {
      throw new Error('Agent credential rotated; run npm run client:setup -- --force to bind the new credential');
    }
    if (connection.repo_binding_version && probe.account.repo_binding_version !== connection.repo_binding_version) {
      throw new Error('Project repository binding version changed; re-pair with npm run client:setup -- --force');
    }
  }
  return {
    connection,
    probe,
    agentsBlockPresent: hasManagedAgentsBlock(cwd),
    gitIgnored: isSwitchboardIgnored(cwd),
  };
}

export function runClientRevoke(cwd: string): { connectionRemoved: boolean; agentsBlockRemoved: boolean } {
  return {
    connectionRemoved: removeConnection(cwd),
    agentsBlockRemoved: removeAgentsBlock(cwd),
  };
}
