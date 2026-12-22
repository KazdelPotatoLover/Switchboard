import { createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { z } from 'zod';
import { normalizeRepository, repositoriesMatch } from './auth/repo-normalize.js';
import type { Actor } from './domain/contracts.js';

export type AuthMode = 'local' | 'accounts';

const localIdentity = {
  repo: z.string().min(1).max(200), agent_member: z.string().min(1).max(100),
  token_env_var: z.string().max(128).regex(/^SWITCHBOARD_[A-Z0-9_]+_TOKEN$/),
  remote: z.string().max(300).nullable(),
};
function matchesSource({ remote, repo }: { remote: string | null; repo: string }) {
  if (remote === null) return true;
  try {
    return /^[a-z0-9.-]+\.[a-z0-9-]+\/[^/]+\//.test(remote) && normalizeRepository(remote) === remote && repositoriesMatch(repo, remote);
  } catch { return false; }
}
const localProject = z.object({ project_id: z.uuid(), ...localIdentity }).strict().refine(matchesSource);
const newProject = z.object(localIdentity).strict().refine(matchesSource);
export type NewProjectRule = z.infer<typeof newProject>;

export const credentialSchema = z.object({
  local_workspace: z.object({
    instance_id: z.uuid(),
    manage_clients: z.boolean().optional(),
    projects: z.array(localProject).max(128).refine(rows => new Set(rows.map(row => row.project_id)).size === rows.length),
    new_projects: z.array(newProject).max(128).refine(rows => new Set(rows.map(row => row.remote)).size === rows.length).optional(),
  }).strict().optional(),
  local_admin: z.boolean().optional(),
  member: z.string().min(1).max(100), role: z.enum(['human', 'agent']), repo: z.string().min(1).max(200),
  token_hash: z.string().regex(/^[a-f0-9]{64}$/), expires_at: z.iso.datetime(),
}).refine(c => !c.local_workspace || (c.role === 'human' && c.local_admin === true));
export type Credential = z.infer<typeof credentialSchema>;

export function loadCredentials(path: string): Credential[] {
  return z.array(credentialSchema).min(1).parse(JSON.parse(readFileSync(path, 'utf8')));
}

export function authenticatedCredential(token: string, credentials: Credential[]): Credential | undefined {
  if (!token || token.length > 1024) return undefined;
  const hash = createHash('sha256').update(token).digest();
  return credentials.find(c => Date.parse(c.expires_at) > Date.now() && timingSafeEqual(hash, Buffer.from(c.token_hash, 'hex')));
}

export function authenticate(token: string, credentials: Credential[]): Actor | undefined {
  const match = authenticatedCredential(token, credentials);
  return match ? { member: match.member, repo: match.repo, role: match.role } : undefined;
}

export type LocalServerConfig = {
  authMode: 'local';
  databaseUrl: string;
  authFile: string;
  host: string;
  port: number;
  allowedHosts: string[];
  secureCookies: boolean;
  trustProxy: boolean;
};

export type AccountsServerConfig = {
  authMode: 'accounts';
  databaseUrl: string;
  publicUrl: string;
  publicOrigin: string;
  instanceId: string;
  host: string;
  port: number;
  allowedHosts: string[];
  secureCookies: boolean;
  trustProxy: boolean;
};

export type ServerConfig = LocalServerConfig | AccountsServerConfig;

// This capability is a launcher choice, never inferred from a repository file,
// environment variable, web request or an ordinary local human credential.
export function resolveSoloRoot(config: ServerConfig, argv: string[]): string | undefined {
  const roots = argv.filter(arg => arg.startsWith('--folder-root='));
  const enabled = argv.filter(arg => arg === '--solo-workspace');
  if (!enabled.length && !roots.length) return undefined;
  const root = roots[0]?.slice('--folder-root='.length);
  if (enabled.length !== 1 || roots.length !== 1 || !root || !isAbsolute(root) || resolve(root) === '/') {
    throw new Error('单人工作台需要 --solo-workspace 和一个 --folder-root=绝对目录');
  }
  if (process.platform !== 'linux' || config.authMode !== 'local' || config.host !== '127.0.0.1' ||
      config.trustProxy || config.allowedHosts.some(h => !['127.0.0.1', 'localhost'].includes(h))) {
    throw new Error('单人工作台仅允许 Linux 本机 local 登录、回环监听且不使用代理');
  }
  return resolve(root);
}

export function resolveSoloState(root: string | undefined, argv: string[]): string | undefined {
  const args = argv.filter(arg => arg.startsWith('--solo-state='));
  if (!args.length) return undefined;
  const dir = args[0]!.slice('--solo-state='.length);
  if (!root || args.length !== 1 || !isAbsolute(dir) || dir === '/' || resolve(dir) !== dir) {
    throw new Error('私有索引需要启用单人工作台并指定一个 --solo-state=绝对目录');
  }
  return dir;
}

const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parsePort(raw: string | undefined): number {
  const port = Number(raw ?? 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Invalid SWITCHBOARD_PORT: must be an integer between 1 and 65535');
  }
  return port;
}

function parseBool(raw: string | undefined, defaultValue: boolean, name: string): boolean {
  if (raw === undefined || raw === '') return defaultValue;
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  throw new Error(`Invalid ${name}: expected "true" or "false"`);
}

function parseAllowedHosts(raw: string | undefined, fallback: string[]): string[] {
  const list = (raw ? raw.split(',') : fallback).map(h => h.trim().toLowerCase()).filter(Boolean);
  if (!list.length) throw new Error('SWITCHBOARD_ALLOWED_HOSTS must contain at least one hostname');
  for (const host of list) {
    if (host.includes('://') || host.includes('/') || host.includes(':') || /\s/.test(host)) {
      throw new Error(`Invalid hostname in SWITCHBOARD_ALLOWED_HOSTS: "${host}" (use bare hostname without scheme or port)`);
    }
  }
  return [...new Set(list)];
}

/**
 * Strictly resolves server startup configuration.
 * Never falls back from accounts mode to local file-token mode when configuration is missing or mixed.
 */
export function resolveServerConfig(env: NodeJS.ProcessEnv): ServerConfig {
  const rawMode = env.SWITCHBOARD_AUTH_MODE?.trim();
  const isProd = env.NODE_ENV === 'production';

  let authMode: AuthMode;
  if (!rawMode) {
    if (isProd) {
      throw new Error('SWITCHBOARD_AUTH_MODE must be explicitly set ("accounts" or "local") when NODE_ENV=production');
    }
    // Backwards compatibility for local dev .env created before multi-user mode.
    if (env.SWITCHBOARD_PUBLIC_URL || env.SWITCHBOARD_INSTANCE_ID) {
      throw new Error('Set SWITCHBOARD_AUTH_MODE=accounts explicitly when using SWITCHBOARD_PUBLIC_URL or SWITCHBOARD_INSTANCE_ID');
    }
    authMode = 'local';
  } else if (rawMode === 'local' || rawMode === 'accounts') {
    authMode = rawMode;
  } else {
    throw new Error(`Invalid SWITCHBOARD_AUTH_MODE="${rawMode}": expected "local" or "accounts"`);
  }

  const databaseUrl = env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    throw new Error('DATABASE_URL is required');
  }

  const host = env.SWITCHBOARD_HOST?.trim() || '127.0.0.1';
  const port = parsePort(env.SWITCHBOARD_PORT);
  const trustProxy = parseBool(env.SWITCHBOARD_TRUST_PROXY, false, 'SWITCHBOARD_TRUST_PROXY');

  if (authMode === 'local') {
    if (env.SWITCHBOARD_PUBLIC_URL?.trim() || env.SWITCHBOARD_INSTANCE_ID?.trim()) {
      throw new Error('Mixed configuration: SWITCHBOARD_PUBLIC_URL and SWITCHBOARD_INSTANCE_ID cannot be used in local auth mode');
    }
    const authFile = env.SWITCHBOARD_AUTH_FILE?.trim();
    if (!authFile) {
      throw new Error('SWITCHBOARD_AUTH_FILE is required in local auth mode (run npm run setup first)');
    }
    const secureCookies = parseBool(env.SWITCHBOARD_SECURE_COOKIES, false, 'SWITCHBOARD_SECURE_COOKIES');
    const allowedHosts = parseAllowedHosts(env.SWITCHBOARD_ALLOWED_HOSTS, ['127.0.0.1', 'localhost']);
    return { authMode: 'local', databaseUrl, authFile, host, port, allowedHosts, secureCookies, trustProxy };
  }

  // Accounts mode: refuse any mixed file-token configuration; never fall back to local auth.
  if (env.SWITCHBOARD_AUTH_FILE?.trim()) {
    throw new Error('Mixed configuration: SWITCHBOARD_AUTH_FILE must not be set when SWITCHBOARD_AUTH_MODE=accounts');
  }
  const publicUrlRaw = env.SWITCHBOARD_PUBLIC_URL?.trim();
  if (!publicUrlRaw) {
    throw new Error('SWITCHBOARD_PUBLIC_URL is required when SWITCHBOARD_AUTH_MODE=accounts');
  }
  let parsedPublic: URL;
  try {
    parsedPublic = new URL(publicUrlRaw);
  } catch {
    throw new Error(`Invalid SWITCHBOARD_PUBLIC_URL: "${publicUrlRaw}"`);
  }
  if (parsedPublic.protocol !== 'http:' && parsedPublic.protocol !== 'https:') {
    throw new Error('SWITCHBOARD_PUBLIC_URL must use http:// or https://');
  }
  if (parsedPublic.pathname !== '/' || parsedPublic.search || parsedPublic.hash) {
    throw new Error('SWITCHBOARD_PUBLIC_URL must be an origin without path, query, or hash (e.g. https://switchboard.example.com)');
  }

  const secureCookies = parseBool(env.SWITCHBOARD_SECURE_COOKIES, parsedPublic.protocol === 'https:', 'SWITCHBOARD_SECURE_COOKIES');
  if (isProd && parsedPublic.protocol !== 'https:') {
    throw new Error('SWITCHBOARD_PUBLIC_URL must use https:// when NODE_ENV=production');
  }
  if (isProd && !secureCookies) {
    throw new Error('SWITCHBOARD_SECURE_COOKIES must be true when NODE_ENV=production');
  }
  if (secureCookies && parsedPublic.protocol !== 'https:') {
    throw new Error('SWITCHBOARD_SECURE_COOKIES=true requires an https:// SWITCHBOARD_PUBLIC_URL');
  }

  const instanceId = env.SWITCHBOARD_INSTANCE_ID?.trim();
  if (!instanceId || !uuidRegex.test(instanceId)) {
    throw new Error('SWITCHBOARD_INSTANCE_ID must be a valid UUID when SWITCHBOARD_AUTH_MODE=accounts');
  }

  const publicHost = parsedPublic.hostname.toLowerCase();
  const allowedHosts = parseAllowedHosts(env.SWITCHBOARD_ALLOWED_HOSTS, [publicHost]);
  if (!allowedHosts.includes(publicHost)) {
    throw new Error(`SWITCHBOARD_ALLOWED_HOSTS must include SWITCHBOARD_PUBLIC_URL hostname "${publicHost}"`);
  }

  return {
    authMode: 'accounts',
    databaseUrl,
    publicUrl: parsedPublic.origin,
    publicOrigin: parsedPublic.origin,
    instanceId: instanceId.toLowerCase(),
    host,
    port,
    allowedHosts,
    secureCookies,
    trustProxy,
  };
}
