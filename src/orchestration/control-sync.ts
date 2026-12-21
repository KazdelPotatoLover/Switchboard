import { randomUUID } from 'node:crypto';
import { readConnection } from '../client/connection.js';
import {
  appendRunEvent,
  isRunServerRegistered,
  listLocalRunJournals,
  loadRunJournal,
  lockRunJournal,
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
    if (journal.pending_server_cancel?.writer_stop_confirmed === false) {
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
