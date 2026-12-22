import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { z } from 'zod';
import { normalizeRepository } from '../auth/repo-normalize.js';

export const CONNECTION_RELATIVE_PATH = '.switchboard/connection.json';
export const SESSIONS_RELATIVE_DIR = '.switchboard/client-sessions';

export const connectionSchema = z.object({
  version: z.literal(1),
  server_url: z.url().refine((u) => {
    const parsed = new URL(u);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  }, 'server_url must use http or https'),
  project_id: z.uuid(),
  repo: z.string().trim().min(1).max(200),
  member: z.string().trim().min(1).max(100),
  token_env_var: z.string().regex(/^[A-Z_][A-Z0-9_]*$/, 'token_env_var must be an uppercase environment variable name').default('SWITCHBOARD_AGENT_TOKEN'),
  instance_id: z.uuid().optional(),
  user_id: z.uuid().optional(),
  membership_id: z.uuid().optional(),
  credential_id: z.uuid().optional(),
  repo_binding_version: z.number().int().positive().optional(),
}).strict();

export type ConnectionConfig = z.infer<typeof connectionSchema>;

export const intentRecordSchema = z.object({
  intent_key: z.uuid(),
  request_id: z.uuid(),
  goal_id: z.uuid().optional(),
  change_id: z.uuid().optional(),
  session_id: z.uuid().optional(),
  title: z.string().trim().min(1).max(200),
  updated_at: z.string(),
}).strict();

export const conversationContextSchema = z.object({
  version: z.literal(1),
  conversation_key: z.uuid(),
  project_id: z.uuid(),
  member: z.string().trim().min(1).max(100),
  active_intent_key: z.uuid().optional(),
  intents: z.array(intentRecordSchema).default([]),
}).strict();

export type IntentRecord = z.infer<typeof intentRecordSchema>;
export type ConversationContext = z.infer<typeof conversationContextSchema>;

export function sanitizeSecret(text: string, secret?: string): string {
  if (!secret || secret.length < 6) return text;
  return text.split(secret).join('[REDACTED]');
}

export function atomicWritePrivateFile(filePath: string, content: string): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { chmodSync(dir, 0o700); } catch { /* ignore on platforms without POSIX chmod */ }
  const tmpPath = `${filePath}.${randomUUID()}.tmp`;
  writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
  renameSync(tmpPath, filePath);
  try { chmodSync(filePath, 0o600); } catch { /* ignore on platforms without POSIX chmod */ }
}

export function connectionPath(cwd: string): string {
  return resolve(cwd, CONNECTION_RELATIVE_PATH);
}

export function parseConnection(raw: unknown): ConnectionConfig {
  return connectionSchema.parse(raw);
}

export function readConnection(cwd: string): ConnectionConfig {
  const file = connectionPath(cwd);
  if (!existsSync(file)) throw new Error(`Switchboard connection file not found at ${CONNECTION_RELATIVE_PATH}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw new Error(`Invalid JSON in ${CONNECTION_RELATIVE_PATH}`);
  }
  return parseConnection(parsed);
}

export function writeConnection(cwd: string, config: ConnectionConfig, options: { overwrite?: boolean } = {}): string {
  const validated = parseConnection(config);
  const file = connectionPath(cwd);
  if (existsSync(file) && !options.overwrite) {
    throw new Error(`Connection file already exists at ${CONNECTION_RELATIVE_PATH}; pass --force to overwrite`);
  }
  atomicWritePrivateFile(file, `${JSON.stringify(validated, null, 2)}\n`);
  return file;
}

export function removeConnection(cwd: string): boolean {
  const file = connectionPath(cwd);
  if (!existsSync(file)) return false;
  rmSync(file, { force: true });
  return true;
}

export function parseGitRemoteSlug(remoteUrl: string): string | null {
  const trimmed = remoteUrl.trim().replace(/\/+$/, '');
  const sshMatch = trimmed.match(/^[^@]+@[^:]+:(.+?)(?:\.git)?$/);
  if (sshMatch?.[1]) return sshMatch[1];
  try {
    const url = new URL(trimmed);
    const cleaned = url.pathname.replace(/^\/+/, '').replace(/\.git$/, '');
    return cleaned || null;
  } catch {
    return null;
  }
}

export function detectGitRemoteRepo(cwd: string): string | null {
  try {
    const out = execFileSync('git', ['remote', 'get-url', 'origin'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return parseGitRemoteSlug(out);
  } catch {
    return null;
  }
}

// Unlike the display slug, the authorization check must retain the Git host.
// A missing repository is supported by the existing CLI, an unreadable origin is not.
export function gitOriginIdentity(cwd: string): string | undefined {
  const git = (...args: string[]) => execFileSync('git', args, {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000, maxBuffer: 32768,
  }).trim();
  try {
    const remotes = git('remote');
    if (!remotes) return undefined;
    const url = git('remote', 'get-url', '--all', 'origin');
    if (/^(?:https?:\/\/|ssh:\/\/|git:\/\/|[a-zA-Z0-9._-]+@[a-zA-Z0-9.-]+:)/.test(url)) return normalizeRepository(url);
  } catch {
    // Setup may target a fresh directory. Fail closed for a broken Git tree.
    let parent = resolve(cwd);
    while (!existsSync(resolve(parent, '.git'))) {
      if (dirname(parent) === parent) return undefined;
      parent = dirname(parent);
    }
  }
  throw new Error('Repository mismatch: cannot verify Git origin');
}

export function isSwitchboardIgnored(cwd: string): boolean {
  try {
    execFileSync('git', ['check-ignore', '-q', '.switchboard/connection.json'], { cwd, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

export function conversationStatePath(cwd: string, conversationKey: string): string {
  z.uuid().parse(conversationKey);
  return resolve(cwd, SESSIONS_RELATIVE_DIR, `${conversationKey}.json`);
}

export function loadOrCreateConversation(
  cwd: string,
  params: { conversationKey?: string; projectId: string; member: string },
): ConversationContext {
  const key = params.conversationKey ?? randomUUID();
  const file = conversationStatePath(cwd, key);
  if (existsSync(file)) {
    const ctx = conversationContextSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
    if (ctx.project_id !== params.projectId || ctx.member !== params.member) {
      throw new Error('Conversation context belongs to a different project or member');
    }
    return ctx;
  }
  const created: ConversationContext = {
    version: 1,
    conversation_key: key,
    project_id: params.projectId,
    member: params.member,
    intents: [],
  };
  atomicWritePrivateFile(file, `${JSON.stringify(created, null, 2)}\n`);
  return created;
}

export function saveConversation(cwd: string, ctx: ConversationContext): string {
  const validated = conversationContextSchema.parse(ctx);
  const file = conversationStatePath(cwd, validated.conversation_key);
  atomicWritePrivateFile(file, `${JSON.stringify(validated, null, 2)}\n`);
  return file;
}

export function startOrReuseIntent(
  cwd: string,
  ctx: ConversationContext,
  title: string,
  options: { intentKey?: string; goalId?: string; changeId?: string; sessionId?: string } = {},
): { context: ConversationContext; intent: IntentRecord; reused: boolean } {
  const existing = options.intentKey ? ctx.intents.find((i) => i.intent_key === options.intentKey) : undefined;
  if (existing) {
    const updated: IntentRecord = {
      ...existing,
      title: title.trim() || existing.title,
      goal_id: options.goalId ?? existing.goal_id,
      change_id: options.changeId ?? existing.change_id,
      session_id: options.sessionId ?? existing.session_id,
      updated_at: new Date().toISOString(),
    };
    const next: ConversationContext = {
      ...ctx,
      active_intent_key: updated.intent_key,
      intents: ctx.intents.map((i) => (i.intent_key === updated.intent_key ? updated : i)),
    };
    saveConversation(cwd, next);
    return { context: next, intent: updated, reused: true };
  }
  const intent: IntentRecord = {
    intent_key: options.intentKey ?? randomUUID(),
    request_id: randomUUID(),
    goal_id: options.goalId,
    change_id: options.changeId,
    session_id: options.sessionId,
    title: title.trim(),
    updated_at: new Date().toISOString(),
  };
  const next: ConversationContext = {
    ...ctx,
    active_intent_key: intent.intent_key,
    intents: [...ctx.intents, intent],
  };
  saveConversation(cwd, next);
  return { context: next, intent, reused: false };
}
