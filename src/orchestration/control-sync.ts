import { randomUUID } from 'node:crypto';
import { readConnection } from '../client/connection.js';
import {
  appendRunEvent,
  assertRunIdentity,
  hasUnconfirmedStop,
  isRunServerRegistered,
  listLocalRunJournals,
  loadRunJournal,
  lockRunJournal,
  matchesRunConnection,
  markControlCommandOutcome,
  readPendingControlCommands,
  saveRunJournal,
} from './journal.js';
import { McpOrchestrationReporter, type OrchestrationServerReporter } from './server-reporter.js';

export type OfflineCancelSyncResult = {
  run_id: string;
  state: string;
  synced: boolean;
  reconciled_completed?: boolean;
  error?: string;
};

/**
 * Synchronizes an offline/non-running local cancellation to the Switchboard server (R07).
 * - Preserves `cancelling` state if server cannot be reached (idempotent retry via stable request_id).
 * - Never overwrites an already-completed server run (reconciles local journal to `completed` instead).
 * - Releases the server active-run slot and any leftover lease in the same server transaction.
 */
export async function syncOfflineRunCancellation(params: {
  cwd: string;
  runId: string;
  token?: string;
  reporter?: OrchestrationServerReporter;
}): Promise<OfflineCancelSyncResult> {
  const unlock = lockRunJournal(params.cwd, `run-${params.runId}`);
  let createdReporter: McpOrchestrationReporter | null = null;
  try {
    const journal = loadRunJournal(params.cwd, params.runId);
    if (!journal) {
      return { run_id: params.runId, state: 'not_found', synced: true };
    }
    if (!params.reporter) assertRunIdentity(params.cwd, journal, true);
    if (journal.state === 'completed') {
      const pendingCancels = readPendingControlCommands(params.cwd, journal.run_id).filter(c => c.action === 'cancel');
      for (const pc of pendingCancels) {
        markControlCommandOutcome(params.cwd, journal.run_id, pc.id, 'rejected', 'Workflow run already completed on server');
      }
      journal.pending_server_cancel = null;
      saveRunJournal(params.cwd, journal);
      return { run_id: journal.run_id, state: 'completed', synced: true, reconciled_completed: true };
    }
    if (journal.state === 'cancelled' && !journal.pending_server_cancel && (journal.server_cancel_confirmed || !isRunServerRegistered(journal))) {
      return { run_id: journal.run_id, state: 'cancelled', synced: true };
    }

    // R22: If the executor crashed during active cancellation BEFORE confirming local writer stop,
    // NEVER blindly release server leases or mark cancelled; escalate to recovery_required!
    if (hasUnconfirmedStop(journal)) {
      journal.stop_unconfirmed = true;
      const msg = 'Previous executor exited during cancellation before confirming local writer stop; inspect worktree and processes before reconciling.';
      journal.state = 'recovery_required';
      journal.waiting_reason = msg;
      saveRunJournal(params.cwd, journal);
      return { run_id: journal.run_id, state: 'recovery_required', synced: false, error: msg };
    }

    const pendingCancel = journal.pending_server_cancel ?? {
      request_id: randomUUID(),
      reason: journal.waiting_reason ?? 'Cancelled by user while offline',
      target_run_epoch: journal.confirmed_server_epoch ?? journal.run_epoch,
      target_control_version: journal.control_version,
      created_at: new Date().toISOString(),
    };
    journal.pending_server_cancel = pendingCancel;
    const registeredOnServer = isRunServerRegistered(journal);

    let reporter = params.reporter;
    if (!reporter) {
      let conn;
      try {
        conn = readConnection(params.cwd);
        if (journal.server_url && !matchesRunConnection(journal, conn)) throw new Error('IDENTITY_MISMATCH');
      } catch (err) {
        if (registeredOnServer) {
          // R18: NEVER falsely mark a server-registered run `cancelled` when connection.json is missing or corrupt!
          const msg = `Cannot read .switchboard/connection.json: ${err instanceof Error ? err.message : String(err)}`;
          journal.state = 'cancelling';
          journal.waiting_reason = `Cancellation pending server sync: ${msg}`;
          journal.pending_server_cancel = { ...pendingCancel, last_error: msg };
          saveRunJournal(params.cwd, journal);
          return { run_id: journal.run_id, state: 'cancelling', synced: false, error: msg };
        }
        // Pure offline local-only run that was never bound/registered with any server
        journal.state = 'cancelled';
        journal.server_cancel_confirmed = true;
        journal.completed_at = journal.completed_at ?? new Date().toISOString();
        journal.pending_server_cancel = null;
        for (const pc of readPendingControlCommands(params.cwd, journal.run_id).filter(c => c.action === 'cancel')) {
          markControlCommandOutcome(params.cwd, journal.run_id, pc.id, 'applied', 'Cancelled offline (local-only run)');
        }
        saveRunJournal(params.cwd, journal);
        return { run_id: journal.run_id, state: 'cancelled', synced: true };
      }
      const token = params.token?.trim()
        || process.env[conn.token_env_var]?.trim()
        || process.env.SWITCHBOARD_AGENT_TOKEN?.trim()
        || '';
      if (!token) {
        journal.state = 'cancelling';
        journal.pending_server_cancel = { ...pendingCancel, last_error: `Missing token in ${conn.token_env_var}` };
        saveRunJournal(params.cwd, journal);
        return { run_id: journal.run_id, state: 'cancelling', synced: false, error: `Missing token in ${conn.token_env_var}` };
      }
      createdReporter = new McpOrchestrationReporter(conn, token);
      reporter = createdReporter;
    }

    try {
      const res = await reporter.cancelRunOnServer({
        runId: journal.run_id,
        changeId: journal.change_id,
        expectedRunEpoch: pendingCancel.target_run_epoch ?? journal.confirmed_server_epoch ?? journal.run_epoch,
        controlVersion: pendingCancel.target_control_version ?? journal.control_version,
        reason: pendingCancel.reason,
        requestId: pendingCancel.request_id,
      });

      const pendingCancels = readPendingControlCommands(params.cwd, journal.run_id).filter(c => c.action === 'cancel');
      if (res.outcome === 'already_completed') {
        journal.state = 'completed';
        journal.completed_at = journal.completed_at ?? new Date().toISOString();
        journal.pending_server_cancel = null;
        journal.pending_completion = null;
        journal.lease_id = null;
        journal.lease_epoch = null;
        for (const pc of pendingCancels) {
          markControlCommandOutcome(params.cwd, journal.run_id, pc.id, 'rejected', 'Workflow run already committed completed on server');
        }
        appendRunEvent(journal, 'run.cancel_reconciled_completed', 'local_executor', {});
        saveRunJournal(params.cwd, journal);
        return { run_id: journal.run_id, state: 'completed', synced: true, reconciled_completed: true };
      }
      if (res.outcome === 'stale_epoch') {
        const remoteEpoch = res.serverInspection?.run?.run_epoch;
        const msg = `Offline cancellation rejected: server run already advanced to epoch ${remoteEpoch ?? 'newer'}`;
        journal.state = 'recovery_required';
        journal.waiting_reason = msg;
        journal.pending_server_cancel = null;
        for (const pc of pendingCancels) {
          markControlCommandOutcome(params.cwd, journal.run_id, pc.id, 'rejected', msg);
        }
        appendRunEvent(journal, 'run.cancel_rejected_stale_epoch', 'local_executor', { remote_epoch: remoteEpoch ?? null });
        saveRunJournal(params.cwd, journal);
        return { run_id: journal.run_id, state: 'recovery_required', synced: false, error: msg };
      }

      journal.state = 'cancelled';
      journal.server_cancel_confirmed = true;
      journal.completed_at = journal.completed_at ?? new Date().toISOString();
      journal.waiting_reason = pendingCancel.reason;
      journal.pending_server_cancel = null;
      journal.lease_id = null;
      journal.lease_epoch = null;
      for (const pc of pendingCancels) {
        markControlCommandOutcome(params.cwd, journal.run_id, pc.id, 'applied', 'Cancelled and confirmed on server');
      }
      appendRunEvent(journal, 'run.cancelled', 'user_control', { reason: pendingCancel.reason, offline_sync: true });
      saveRunJournal(params.cwd, journal);
      return { run_id: journal.run_id, state: 'cancelled', synced: true };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      journal.state = 'cancelling';
      journal.waiting_reason = `Cancellation pending server sync: ${msg}`;
      journal.pending_server_cancel = { ...pendingCancel, last_error: msg };
      saveRunJournal(params.cwd, journal);
      return { run_id: journal.run_id, state: 'cancelling', synced: false, error: msg };
    }
  } finally {
    if (createdReporter) await createdReporter.closeSession().catch(() => {});
    unlock();
  }
}

/**
 * Reconciles any locally pending offline cancellations for the same change_id
 * before a new run attempts to register on the server (eliminates R07 RUN_ALREADY_ACTIVE races).
 */
export async function reconcilePendingCancelsForChange(params: {
  cwd: string;
  changeId: string;
  token?: string;
  reporter?: OrchestrationServerReporter;
}): Promise<void> {
  const pending = listLocalRunJournals(params.cwd).filter(
    j => j.change_id === params.changeId && (j.state === 'cancelling' || j.pending_server_cancel !== null),
  );
  for (const j of pending) {
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      const latest = loadRunJournal(params.cwd, j.run_id);
      if (!latest || (latest.state !== 'cancelling' && latest.pending_server_cancel === null)) {
        break;
      }
      try {
        await syncOfflineRunCancellation({
          cwd: params.cwd,
          runId: j.run_id,
          token: params.token,
          reporter: params.reporter,
        });
        break;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // If detached `sync-cancel` worker holds `run-<id>` lock, wait briefly for it to finish server confirmation!
        if (/active local lock|LOCK/i.test(msg)) {
          await new Promise(r => setTimeout(r, 50));
          continue;
        }
        throw err;
      }
    }
  }
}

export type CompletedMemorySyncResult = {
  run_id: string;
  state: string;
  synced: boolean;
  flushed: number;
  remaining: number;
  error?: string;
};

/**
 * R30: Idempotent post-completion memory flush for already-completed runs that retained
 * unsynced `pending_memory_writes` (e.g. findings/feedback dropped during finalization).
 * - Preserves terminal `completed` state (never bumps run_epoch or dispatches any model).
 * - Uses scoped `attach_memory_session` strictly for THIS completed change_id.
 * - Passes each write's deterministic `id` as `requestId` so repeated invocations write at most once.
 */
export async function syncCompletedRunMemoryWrites(params: {
  cwd: string;
  runId: string;
  token?: string;
  reporter?: OrchestrationServerReporter;
}): Promise<CompletedMemorySyncResult> {
  const unlock = lockRunJournal(params.cwd, `run-${params.runId}`);
  let createdReporter: McpOrchestrationReporter | null = null;
  let openedLease: Awaited<ReturnType<OrchestrationServerReporter['openExecutorSession']>> | null = null;
  try {
    const journal = loadRunJournal(params.cwd, params.runId);
    if (!journal) {
      return { run_id: params.runId, state: 'not_found', synced: false, flushed: 0, remaining: 0, error: `Run ${params.runId} not found` };
    }
    if (!params.reporter) assertRunIdentity(params.cwd, journal);
    const unsynced = journal.pending_memory_writes.filter(m => !m.synced);
    if (journal.state !== 'completed') {
      return {
        run_id: journal.run_id,
        state: journal.state,
        synced: false,
        flushed: 0,
        remaining: unsynced.length,
        error: `sync-memory only applies to completed runs (current state="${journal.state}")`,
      };
    }
    if (unsynced.length === 0) {
      return { run_id: journal.run_id, state: 'completed', synced: true, flushed: 0, remaining: 0 };
    }

    let reporter = params.reporter;
    if (!reporter) {
      let conn;
      try {
        conn = readConnection(params.cwd);
        if (journal.server_url && !matchesRunConnection(journal, conn)) throw new Error('IDENTITY_MISMATCH');
      } catch (err) {
        const msg = `Cannot read .switchboard/connection.json: ${err instanceof Error ? err.message : String(err)}`;
        return { run_id: journal.run_id, state: 'completed', synced: false, flushed: 0, remaining: unsynced.length, error: msg };
      }
      const token = params.token?.trim()
        || process.env[conn.token_env_var]?.trim()
        || process.env.SWITCHBOARD_AGENT_TOKEN?.trim()
        || '';
      if (!token) {
        return {
          run_id: journal.run_id,
          state: 'completed',
          synced: false,
          flushed: 0,
          remaining: unsynced.length,
          error: `Missing token in ${conn.token_env_var}`,
        };
      }
      createdReporter = new McpOrchestrationReporter(conn, token);
      reporter = createdReporter;
    }

    const lease = await reporter.openExecutorSession({ projectId: journal.project_id });
    openedLease = lease;
    await reporter.attachCompletedRunMemorySession?.({
      runId: journal.run_id,
      changeId: journal.change_id,
      lease,
    });

    let flushed = 0;
    let remaining = 0;
    let lastError: string | undefined;
    for (const item of journal.pending_memory_writes) {
      if (item.synced) continue;
      try {
        if (item.kind === 'feedback_use') {
          const p = item.payload as { finding_id: string; outcome: 'adopted' | 'not_applicable' | 'retest' | 'refuted'; rationale: string };
          await reporter.recordFeedbackUse({
            changeId: journal.change_id,
            sessionId: lease.session_id,
            lease,
            findingId: p.finding_id,
            outcome: p.outcome,
            rationale: p.rationale,
            requestId: item.id,
          });
        } else if (item.kind === 'finding') {
          const p = item.payload as { kind: string; content: string; conditions?: string };
          await reporter.publishMemoryFindings({
            changeId: journal.change_id,
            sessionId: lease.session_id,
            lease,
            findings: [p],
            requestId: item.id,
          });
        }
        item.synced = true;
        item.last_error = undefined;
        flushed++;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        item.last_error = msg;
        lastError = msg;
        remaining++;
      }
      saveRunJournal(params.cwd, journal);
    }

    if (remaining === 0 && journal.delivery_report && Array.isArray(journal.delivery_report.remaining_risks)) {
      journal.delivery_report = {
        ...journal.delivery_report,
        remaining_risks: (journal.delivery_report.remaining_risks as string[]).filter(r => !r.includes('pending memory write(s) awaiting retry sync')),
      };
      saveRunJournal(params.cwd, journal);
    }

    return {
      run_id: journal.run_id,
      state: 'completed',
      synced: remaining === 0,
      flushed,
      remaining,
      ...(lastError ? { error: lastError } : {}),
    };
  } finally {
    if (openedLease && (params.reporter ?? createdReporter)) {
      await (params.reporter ?? createdReporter)!.closeSession(openedLease, 'stopped').catch(() => {});
    } else if (createdReporter) {
      await createdReporter.closeSession().catch(() => {});
    }
    unlock();
  }
}
