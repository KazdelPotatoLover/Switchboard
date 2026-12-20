import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';

const IS_POSIX = process.platform !== 'win32';
const trackedGroups = new Set<number>();
let exitHookRegistered = false;

function registerParentCleanupHook(): void {
  if (exitHookRegistered) return;
  exitHookRegistered = true;
  const cleanup = () => {
    for (const pgid of trackedGroups) {
      if (pgid <= 0 || pgid === process.pid) continue;
      try {
        if (IS_POSIX) process.kill(-pgid, 'SIGKILL');
        else process.kill(pgid, 'SIGKILL');
      } catch {
        // Already exited or ESRCH
      }
    }
    trackedGroups.clear();
  };
  process.once('exit', cleanup);
}

/**
 * Checks whether any process in the isolated child process group is still alive.
 * Never targets the current process or its own process group.
 */
export function isProcessGroupAlive(pgid: number | undefined | null): boolean {
  if (!pgid || pgid <= 0 || pgid === process.pid) return false;
  try {
    if (IS_POSIX) {
      process.kill(-pgid, 0);
    } else {
      process.kill(pgid, 0);
    }
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return false;
    // EPERM means process still exists (cannot confirm stopped)
    return true;
  }
}

export function signalProcessGroup(pgid: number | undefined | null, signal: NodeJS.Signals): void {
  if (!pgid || pgid <= 0 || pgid === process.pid) return;
  try {
    if (IS_POSIX) {
      process.kill(-pgid, signal);
    } else {
      process.kill(pgid, signal);
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ESRCH') {
      // Fallback to direct pid signal
      try {
        process.kill(pgid, signal);
      } catch {
        // Ignore if already exited
      }
    }
  }
}

/**
 * Spawns a child in its own isolated POSIX process group (`detached: true` on POSIX)
 * so all descendants (including grandchildren spawned by test runners or agent CLIs)
 * can be terminated and stop-confirmed atomically without affecting sibling runs or host services.
 */
export function spawnInProcessGroup(
  command: string,
  args: readonly string[],
  options: SpawnOptions = {},
): ChildProcess {
  registerParentCleanupHook();
  const child = spawn(command, args, {
    ...options,
    detached: IS_POSIX,
  });
  const pgid = child.pid;
  if (pgid && pgid > 0 && pgid !== process.pid) {
    trackedGroups.add(pgid);
    child.once('exit', () => {
      if (!isProcessGroupAlive(pgid)) {
        trackedGroups.delete(pgid);
      }
    });
  }
  return child;
}

/**
 * Gracefully terminates an isolated process tree (SIGTERM -> poll -> SIGKILL -> poll)
 * and confirms whether all descendants have exited.
 */
export async function terminateProcessTree(
  target: ChildProcess | number | null | undefined,
  opts: { graceMs?: number; hardKillMs?: number; pollMs?: number } = {},
): Promise<{ confirmedStopped: boolean }> {
  const pgid = typeof target === 'number' ? target : target?.pid;
  if (!pgid || pgid <= 0 || pgid === process.pid) {
    return { confirmedStopped: true };
  }

  const graceMs = opts.graceMs ?? 600;
  const hardKillMs = opts.hardKillMs ?? 1500;
  const pollMs = opts.pollMs ?? 25;

  const waitUntilDead = async (budgetMs: number): Promise<boolean> => {
    const deadline = Date.now() + budgetMs;
    while (Date.now() < deadline) {
      if (!isProcessGroupAlive(pgid)) {
        trackedGroups.delete(pgid);
        return true;
      }
      await new Promise(r => setTimeout(r, pollMs));
    }
    const dead = !isProcessGroupAlive(pgid);
    if (dead) trackedGroups.delete(pgid);
    return dead;
  };

  if (!isProcessGroupAlive(pgid)) {
    trackedGroups.delete(pgid);
    return { confirmedStopped: true };
  }

  // Phase 1: Graceful SIGTERM to the entire process group
  signalProcessGroup(pgid, 'SIGTERM');
  if (await waitUntilDead(graceMs)) {
    return { confirmedStopped: true };
  }

  // Phase 2: Forced SIGKILL to the entire process group
  signalProcessGroup(pgid, 'SIGKILL');
  const confirmedStopped = await waitUntilDead(hardKillMs);
  return { confirmedStopped };
}

export type ProcessGroupRunResult = {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  aborted: boolean;
  spawnErrorCode?: string;
  spawnErrorMessage?: string;
  confirmedStopped: boolean;
};

/**
 * Runs an executable in its own process group with deterministic timeout, AbortSignal cancellation,
 * bounded output buffers, and verified teardown of the entire descendant process tree.
 */
export async function runProcessInGroup(params: {
  command: string;
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  maxBuffer?: number;
  signal?: AbortSignal;
}): Promise<ProcessGroupRunResult> {
  const maxBuffer = params.maxBuffer ?? 2 * 1024 * 1024;
  if (params.signal?.aborted) {
    return {
      stdout: '',
      stderr: '',
      exitCode: null,
      signal: null,
      timedOut: false,
      aborted: true,
      confirmedStopped: true,
    };
  }

  const child = spawnInProcessGroup(params.command, params.args, {
    cwd: params.cwd,
    env: params.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stdout = '';
  let stderr = '';
  let timedOut = false;
  let aborted = false;
  let settled = false;
  let spawnErr: NodeJS.ErrnoException | null = null;
  let exitCode: number | null = null;
  let exitSignal: NodeJS.Signals | null = null;
  let stopPromise: Promise<{ confirmedStopped: boolean }> | null = null;

  const ensureTreeStopped = (): Promise<{ confirmedStopped: boolean }> => {
    if (!stopPromise) {
      stopPromise = terminateProcessTree(child, { graceMs: 500, hardKillMs: 1500 });
    }
    return stopPromise;
  };

  child.stdout?.on('data', (chunk: Buffer | string) => {
    if (stdout.length < maxBuffer) {
      stdout += String(chunk).slice(0, maxBuffer - stdout.length);
    }
  });
  child.stderr?.on('data', (chunk: Buffer | string) => {
    if (stderr.length < maxBuffer) {
      stderr += String(chunk).slice(0, maxBuffer - stderr.length);
    }
  });

  return new Promise<ProcessGroupRunResult>(resolveRun => {
    let timer: NodeJS.Timeout | null = null;

    const finish = async () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      params.signal?.removeEventListener('abort', onAbort);

      // Always verify no orphaned descendants remain in this command's isolated process group!
      const { confirmedStopped } = await ensureTreeStopped();
      resolveRun({
        stdout,
        stderr,
        exitCode,
        signal: exitSignal,
        timedOut,
        aborted,
        spawnErrorCode: spawnErr?.code,
        spawnErrorMessage: spawnErr?.message,
        confirmedStopped,
      });
    };

    const onAbort = () => {
      aborted = true;
      void ensureTreeStopped().then(() => finish());
    };

    if (params.signal) {
      if (params.signal.aborted) {
        onAbort();
        return;
      }
      params.signal.addEventListener('abort', onAbort, { once: true });
    }

    timer = setTimeout(() => {
      timedOut = true;
      void ensureTreeStopped().then(() => finish());
    }, params.timeoutMs);

    child.once('error', err => {
      spawnErr = err as NodeJS.ErrnoException;
      void finish();
    });

    child.once('exit', (code, sig) => {
      exitCode = code;
      exitSignal = sig;
      void finish();
    });
  });
}
