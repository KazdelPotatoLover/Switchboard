import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import { redact } from '../domain/contracts.js';
import { atomicWritePrivateFile } from './connection.js';

export const BRIDGE_JOURNALS_RELATIVE_DIR = join('.preflight', 'bridge-journals');

export const SAFE_OUTBOX_TOOLS = new Set([
  'preflight_begin_work',
  'preflight_record_feedback',
  'preflight_record_feedback_use',
  'preflight_publish_findings',
]);

export const STATEFUL_NO_REPLAY_TOOLS = new Set([
  'preflight_record_relation',
  'preflight_start_work',
  'preflight_report_progress',
  'preflight_manage_claim',
  'preflight_ack_updates',
  'preflight_update_intent',
  'preflight_propose_decision',
  'preflight_review_decision',
]);

export const outboxEntrySchema = z.object({
  id: z.uuid(),
  tool: z.string().min(1),
  request_id: z.uuid(),
  args: z.record(z.string(), z.unknown()),
  state: z.enum(['queued', 'in_flight', 'acked', 'conflict']),
  attempts: z.number().int().min(0),
  last_error: z.string().optional(),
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

export function journalPath(cwd: string, clientId: string): string {
  z.uuid().parse(clientId);
  return resolve(cwd, BRIDGE_JOURNALS_RELATIVE_DIR, `${clientId}.json`);
}

// Lock a separate inode: atomic journal replacement must not release ownership.
// flock(1) operates on the inherited open file description. The parent keeps it
// alive until closeSync (including automatic descriptor cleanup after a crash).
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

export function anonymousBacklog(cwd: string, current: BridgeJournal): string[] {
  const dir = resolve(cwd, BRIDGE_JOURNALS_RELATIVE_DIR);
  const ids: string[] = [];
  for (const file of readdirSync(dir)) {
    if (!file.endsWith('.json') || file === current.client_id + '.json') continue;
    try {
      const j = bridgeJournalSchema.parse(JSON.parse(readFileSync(join(dir, file), 'utf8')));
      if (j.anonymous && file === j.client_id + '.json' && j.project_id === current.project_id &&
          j.repo === current.repo && j.member === current.member && pendingOutbox(j).length) ids.push(j.client_id);
    } catch { /* An unrelated unreadable journal cannot safely be replayed. */ }
  }
  return ids;
}

export function loadOrCreateJournal(
  cwd: string,
  params: { clientId?: string; anonymous?: boolean; projectId: string; repo: string; member: string },
): BridgeJournal {
  const clientId = params.clientId ?? randomUUID();
  const file = journalPath(cwd, clientId);
  if (existsSync(file)) {
    const loaded = bridgeJournalSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
    if (loaded.client_id !== clientId || loaded.project_id !== params.projectId || loaded.repo !== params.repo || loaded.member !== params.member) {
      throw new Error('Bridge journal belongs to a different project, repository, or member');
    }
    return loaded;
  }
  const fresh: BridgeJournal = {
    version: 1,
    client_id: clientId,
    anonymous: params.anonymous,
    project_id: params.projectId,
    repo: params.repo,
    member: params.member,
    leases: [],
    outbox: [],
  };
  saveJournal(cwd, fresh);
  return fresh;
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
  // Keep journal compact: retain all pending/conflict entries + latest 50 acked records.
  const acked = journal.outbox.filter((e) => e.state === 'acked');
  if (acked.length > 50) {
    const dropIds = new Set(acked.slice(0, acked.length - 50).map((e) => e.id));
    journal.outbox = journal.outbox.filter((e) => !dropIds.has(e.id));
  }
  saveJournal(cwd, journal);
  return entry;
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
