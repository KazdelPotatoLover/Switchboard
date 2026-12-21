import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import { redact } from '../domain/contracts.js';
import { atomicWritePrivateFile } from './connection.js';

export const BRIDGE_JOURNALS_RELATIVE_DIR = '.switchboard/bridge-journals';

export const SAFE_OUTBOX_TOOLS = new Set([
  'switchboard_begin_work',
  'switchboard_record_feedback',
  'switchboard_record_feedback_use',
  'switchboard_publish_findings',
]);

export const STATEFUL_NO_REPLAY_TOOLS = new Set([
  'switchboard_record_relation',
  'switchboard_start_work',
  'switchboard_report_progress',
  'switchboard_manage_claim',
  'switchboard_ack_updates',
  'switchboard_update_intent',
  'switchboard_propose_decision',
  'switchboard_review_decision',
]);

export const outboxEntrySchema = z.object({
  id: z.uuid(),
  tool: z.string().min(1),
  request_id: z.uuid(),
  args: z.record(z.string(), z.unknown()),
  state: z.enum(['queued', 'in_flight', 'acked', 'conflict']),
  attempts: z.number().int().min(0),
  last_error: z.string().optional(),
  registered_change_id: z.uuid().optional(),
  created_at: z.string(),
  updated_at: z.string(),
}).strict();

export const leaseEntrySchema = z.object({
  change_id: z.uuid(),
  lease_id: z.uuid(),
  lease_epoch: z.number().int().positive(),
  expires_at: z.string(),
}).strict();

export const bridgeJournalSchema = z.object({
  version: z.literal(1),
  client_id: z.uuid(),
  anonymous: z.boolean().optional(),
  registrations: z.array(z.object({
    session_id: z.uuid(), change_id: z.uuid(), conversation_key: z.string().optional(), intent_key: z.string().optional(),
  }).strict()).optional(),
  server_url: z.string().min(1).optional(),
  instance_id: z.uuid().optional(),
  user_id: z.uuid().optional(),
  membership_id: z.uuid().optional(),
  credential_id: z.uuid().optional(),
  repo_binding_version: z.number().int().positive().optional(),
  project_id: z.uuid(),
  repo: z.string().min(1),
  member: z.string().min(1),
  session_id: z.uuid().optional(),
  runtime_id: z.uuid().optional(),
  runtime_epoch: z.number().int().positive().optional(),
  runtime_version: z.number().int().positive().optional(),
  leases: z.array(leaseEntrySchema).default([]),
  outbox: z.array(outboxEntrySchema).default([]),
}).strict();

export type OutboxEntry = z.infer<typeof outboxEntrySchema>;
export type LeaseEntry = z.infer<typeof leaseEntrySchema>;
export type BridgeJournal = z.infer<typeof bridgeJournalSchema>;

export type JournalIdentityContext = {
  projectId: string;
  repo: string;
  member: string;
  serverUrl?: string;
  instanceId?: string;
  userId?: string;
  membershipId?: string;
  credentialId?: string;
  repoBindingVersion?: number;
};

export class JournalContextMismatchError extends Error {
  constructor(message: string, public readonly pendingCount: number) {
    super(message);
    this.name = 'JournalContextMismatchError';
  }
}

export function journalPath(cwd: string, clientId: string): string {
  z.uuid().parse(clientId);
  return resolve(cwd, BRIDGE_JOURNALS_RELATIVE_DIR, `${clientId}.json`);
}

export function lockJournal(cwd: string, clientId: string): () => void {
  const path = journalPath(cwd, clientId) + '.lock';
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const fd = openSync(path, 'a', 0o600);
  const result = spawnSync('flock', ['-n', '3'], { stdio: ['ignore', 'ignore', 'pipe', fd] });
  if (result.status !== 0) {
    closeSync(fd);
    throw result.error ?? new Error('Bridge journal is already in use. Choose a separate --client-id for each conversation.');
  }
  return () => closeSync(fd);
}

export function journalMatchesContext(loaded: BridgeJournal, expected: JournalIdentityContext): boolean {
  if (loaded.project_id !== expected.projectId || loaded.repo !== expected.repo || loaded.member !== expected.member) {
    return false;
  }
  // If either side carries server/account identity, ALL identity fields must match strictly.
  const hasAccountContext = Boolean(
    expected.instanceId || expected.userId || expected.membershipId || expected.credentialId || expected.repoBindingVersion ||
    loaded.instance_id || loaded.user_id || loaded.membership_id || loaded.credential_id || loaded.repo_binding_version,
  );
  if (hasAccountContext) {
    if (loaded.server_url !== expected.serverUrl) return false;
    if (loaded.instance_id !== expected.instanceId) return false;
    if (loaded.user_id !== expected.userId) return false;
    if (loaded.membership_id !== expected.membershipId) return false;
    if (loaded.credential_id !== expected.credentialId) return false;
    if (loaded.repo_binding_version !== expected.repoBindingVersion) return false;
  } else if (expected.serverUrl && loaded.server_url && loaded.server_url !== expected.serverUrl) {
    return false;
  }
  return true;
}

export function anonymousBacklog(cwd: string, current: BridgeJournal,
  match: (candidate: BridgeJournal) => boolean = j => pendingOutbox(j).length > 0): string[] {
  const dir = resolve(cwd, BRIDGE_JOURNALS_RELATIVE_DIR);
  if (!existsSync(dir)) return [];
  const ids: string[] = [];
  const expected: JournalIdentityContext = {
    projectId: current.project_id,
    repo: current.repo,
    member: current.member,
    serverUrl: current.server_url,
    instanceId: current.instance_id,
    userId: current.user_id,
    membershipId: current.membership_id,
    credentialId: current.credential_id,
    repoBindingVersion: current.repo_binding_version,
  };
  for (const file of readdirSync(dir)) {
    if (!file.endsWith('.json') || file === current.client_id + '.json') continue;
    try {
      const j = bridgeJournalSchema.parse(JSON.parse(readFileSync(join(dir, file), 'utf8')));
      if (j.anonymous && file === j.client_id + '.json' && journalMatchesContext(j, expected) && match(j)) {
        ids.push(j.client_id);
      }
    } catch { /* An unrelated unreadable journal cannot safely be replayed. */ }
  }
  return ids;
}

/**
 * Counts un-replayed pending outbox entries sitting in journals from a different server, account,
 * membership, credential, or legacy identity so the user is explicitly warned instead of silently replaying.
 */
export function countMismatchedPendingJournals(cwd: string, current: BridgeJournal): { journals: number; entries: number } {
  const dir = resolve(cwd, BRIDGE_JOURNALS_RELATIVE_DIR);
  if (!existsSync(dir)) return { journals: 0, entries: 0 };
  const expected: JournalIdentityContext = {
    projectId: current.project_id,
    repo: current.repo,
    member: current.member,
    serverUrl: current.server_url,
    instanceId: current.instance_id,
    userId: current.user_id,
    membershipId: current.membership_id,
    credentialId: current.credential_id,
    repoBindingVersion: current.repo_binding_version,
  };
  let journals = 0;
  let entries = 0;
  for (const file of readdirSync(dir)) {
    if (!file.endsWith('.json') || file === current.client_id + '.json') continue;
    try {
      const j = bridgeJournalSchema.parse(JSON.parse(readFileSync(join(dir, file), 'utf8')));
      const pending = pendingOutbox(j).length;
      if (pending > 0 && !journalMatchesContext(j, expected)) {
        journals++;
        entries += pending;
      }
    } catch { /* ignore unreadable */ }
  }
  return { journals, entries };
}

export function loadOrCreateJournal(
  cwd: string,
  params: JournalIdentityContext & { clientId?: string; anonymous?: boolean },
): BridgeJournal {
  const clientId = params.clientId ?? randomUUID();
  const file = journalPath(cwd, clientId);
  if (existsSync(file)) {
    const loaded = bridgeJournalSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
    if (loaded.client_id !== clientId || !journalMatchesContext(loaded, params)) {
      const pending = pendingOutbox(loaded).length;
      throw new JournalContextMismatchError(
        `Bridge journal belongs to a different server, account, membership, credential, or project; automatic replay halted (${pending} pending ${pending === 1 ? 'entry' : 'entries'} require manual review).`,
        pending,
      );
    }
    return loaded;
  }
  const fresh: BridgeJournal = {
    version: 1,
    client_id: clientId,
    anonymous: params.anonymous,
    ...(params.serverUrl ? { server_url: params.serverUrl } : {}),
    ...(params.instanceId ? { instance_id: params.instanceId } : {}),
    ...(params.userId ? { user_id: params.userId } : {}),
    ...(params.membershipId ? { membership_id: params.membershipId } : {}),
    ...(params.credentialId ? { credential_id: params.credentialId } : {}),
    ...(params.repoBindingVersion ? { repo_binding_version: params.repoBindingVersion } : {}),
    project_id: params.projectId,
    repo: params.repo,
    member: params.member,
    leases: [],
    outbox: [],
  };
  saveJournal(cwd, fresh);
  return fresh;
}

// Match only an acknowledged conversation registration, never an executor or a peer's lease.
// Legacy journals lack registered_change_id; the server must still verify participation.
export function matchesRegistration(journal: BridgeJournal, tool: string, args: Record<string, unknown>): boolean {
  if (!journal.anonymous || !journal.session_id || (args.session_id && args.session_id !== journal.session_id)) return false;
  if (args.project_id && args.project_id !== journal.project_id) return false;
  if (journal.registrations?.some(r => r.session_id === journal.session_id && (tool === 'switchboard_begin_work'
    ? !!args.intent_key && !!args.conversation_key && r.intent_key === args.intent_key && r.conversation_key === args.conversation_key
    : !!args.session_id && r.change_id === args.change_id))) return true;
  return journal.outbox.some(entry => {
    if (entry.tool !== 'switchboard_begin_work' || entry.state !== 'acked') return false;
    if (tool === 'switchboard_begin_work') {
      return !!args.intent_key && !!args.conversation_key && args.intent_key === entry.args.intent_key &&
        args.conversation_key === entry.args.conversation_key;
    }
    if (!args.change_id || !args.session_id) return false;
    return !entry.registered_change_id || entry.registered_change_id === args.change_id;
  });
}

export function saveJournal(cwd: string, journal: BridgeJournal): string {
  const validated = bridgeJournalSchema.parse(journal);
  const file = journalPath(cwd, validated.client_id);
  atomicWritePrivateFile(file, `${JSON.stringify(validated, null, 2)}\n`);
  return file;
}

export function stripRuntimeArgs(args: Record<string, unknown>): Record<string, unknown> {
  const clean: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) {
    if (k === 'runtime_id' || k === 'runtime_epoch') continue;
    clean[k] = v;
  }
  return redact(clean);
}

export function enqueueOutbox(
  cwd: string,
  journal: BridgeJournal,
  tool: string,
  requestId: string,
  args: Record<string, unknown>,
  initialState: 'queued' | 'in_flight' = 'in_flight',
): OutboxEntry {
  const existing = journal.outbox.find((e) => e.tool === tool && e.request_id === requestId);
  const now = new Date().toISOString();
  if (existing) {
    existing.state = initialState;
    existing.attempts += 1;
    existing.updated_at = now;
    saveJournal(cwd, journal);
    return existing;
  }
  const entry: OutboxEntry = {
    id: randomUUID(),
    tool,
    request_id: requestId,
    args: stripRuntimeArgs(args),
    state: initialState,
    attempts: initialState === 'in_flight' ? 1 : 0,
    created_at: now,
    updated_at: now,
  };
  journal.outbox.push(entry);
  const acked = journal.outbox.filter((e) => e.state === 'acked');
  if (acked.length > 50) {
    const expired = acked.slice(0, acked.length - 50);
    for (const entry of expired) rememberAcknowledgedWork(journal, entry);
    const dropIds = new Set(expired.map(e => e.id));
    journal.outbox = journal.outbox.filter((e) => !dropIds.has(e.id));
  }
  saveJournal(cwd, journal);
  return entry;
}

function rememberAcknowledgedWork(journal: BridgeJournal, entry: OutboxEntry) {
  if (!journal.anonymous || !journal.session_id || entry.tool !== 'switchboard_begin_work' ||
    entry.state !== 'acked' || !entry.registered_change_id) return;
  const registrations = journal.registrations ??= [];
  const { conversation_key, intent_key } = entry.args;
  if (registrations.some(r => r.session_id === journal.session_id && r.change_id === entry.registered_change_id &&
    r.conversation_key === conversation_key && r.intent_key === intent_key)) return;
  registrations.push({ session_id: journal.session_id, change_id: entry.registered_change_id,
    conversation_key: typeof conversation_key === 'string' ? conversation_key : undefined,
    intent_key: typeof intent_key === 'string' ? intent_key : undefined });
}

export function markOutbox(
  cwd: string,
  journal: BridgeJournal,
  entryId: string,
  state: OutboxEntry['state'],
  lastError?: string,
): void {
  const entry = journal.outbox.find((e) => e.id === entryId);
  if (!entry) return;
  entry.state = state;
  rememberAcknowledgedWork(journal, entry);
  entry.last_error = lastError;
  entry.updated_at = new Date().toISOString();
  saveJournal(cwd, journal);
}

export function pendingOutbox(journal: BridgeJournal): OutboxEntry[] {
  return journal.outbox.filter((e) => e.state === 'queued' || e.state === 'in_flight');
}

export function upsertLease(cwd: string, journal: BridgeJournal, lease: LeaseEntry): void {
  const idx = journal.leases.findIndex((l) => l.change_id === lease.change_id);
  if (idx >= 0) journal.leases[idx] = lease;
  else journal.leases.push(lease);
  saveJournal(cwd, journal);
}

export function removeLease(cwd: string, journal: BridgeJournal, changeId: string): void {
  const before = journal.leases.length;
  journal.leases = journal.leases.filter((l) => l.change_id !== changeId);
  if (journal.leases.length !== before) saveJournal(cwd, journal);
}
