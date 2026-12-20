import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Backwards compatibility for the project's former name "Preflight".
 *
 * - Environment variables: `PREFLIGHT_*` is still accepted when the matching
 *   `SWITCHBOARD_*` variable is unset, with a one-time deprecation warning.
 * - Local state directory: an existing `.preflight/` directory keeps being used
 *   while `.switchboard/` does not exist yet, with a one-time deprecation warning.
 *
 * Warnings go to stderr so stdio MCP transports are never polluted.
 */

export const STATE_DIR_NAME = '.switchboard';
export const LEGACY_STATE_DIR_NAME = '.preflight';
export const ENV_PREFIX = 'SWITCHBOARD_';
export const LEGACY_ENV_PREFIX = 'PREFLIGHT_';

const warned = new Set<string>();

function warnOnce(key: string, message: string): void {
  if (warned.has(key)) return;
  warned.add(key);
  process.stderr.write(`[switchboard] DEPRECATED: ${message}\n`);
}

/**
 * Returns a copy of `env` where every legacy `PREFLIGHT_*` variable is mirrored to
 * `SWITCHBOARD_*` unless the new name is already set. Legacy keys are kept as-is.
 */
export function withLegacyEnv(env: NodeJS.ProcessEnv, options: { warn?: boolean } = {}): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env };
  const migrated: string[] = [];
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || !key.startsWith(LEGACY_ENV_PREFIX)) continue;
    const next = `${ENV_PREFIX}${key.slice(LEGACY_ENV_PREFIX.length)}`;
    if (out[next] !== undefined) continue;
    out[next] = value;
    migrated.push(key);
  }
  if (migrated.length > 0 && options.warn !== false) {
    warnOnce(`env:${migrated.sort().join(',')}`, `environment variables ${migrated.join(', ')} use the old PREFLIGHT_ prefix; rename them to SWITCHBOARD_*.`);
  }
  return out;
}

/** Applies {@link withLegacyEnv} to `process.env` in place. Call once at process entry points. */
export function applyLegacyEnv(): void {
  const merged = withLegacyEnv(process.env);
  for (const [key, value] of Object.entries(merged)) {
    if (process.env[key] === undefined && value !== undefined) process.env[key] = value;
  }
}

/**
 * Name of the private per-repository state directory for `cwd`:
 * `.preflight` only when it exists and `.switchboard` does not, otherwise `.switchboard`.
 */
export function stateDirName(cwd: string): string {
  if (!existsSync(resolve(cwd, STATE_DIR_NAME)) && existsSync(resolve(cwd, LEGACY_STATE_DIR_NAME))) {
    warnOnce(`dir:${resolve(cwd)}`, `using legacy ${LEGACY_STATE_DIR_NAME}/ in ${resolve(cwd)}; stop running agents, rename it to ${STATE_DIR_NAME}/ and add ${STATE_DIR_NAME}/ to .gitignore.`);
    return LEGACY_STATE_DIR_NAME;
  }
  return STATE_DIR_NAME;
}

/** Absolute path inside the state directory of `cwd`. */
export function statePath(cwd: string, ...segments: string[]): string {
  return resolve(cwd, stateDirName(cwd), ...segments);
}

/**
 * Maps a repo-relative path rooted at `.switchboard/` onto the legacy directory when
 * `cwd` still uses `.preflight/`. Other paths are returned unchanged.
 */
export function resolveStateRelative(cwd: string, relativePath: string): string {
  const dir = stateDirName(cwd);
  if (dir === STATE_DIR_NAME) return relativePath;
  if (relativePath === STATE_DIR_NAME) return dir;
  if (relativePath.startsWith(`${STATE_DIR_NAME}/`)) return `${dir}${relativePath.slice(STATE_DIR_NAME.length)}`;
  return relativePath;
}
