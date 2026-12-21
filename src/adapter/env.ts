import { lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import {
  AdapterError,
  type AccessMode,
  type AdapterErrorCode,
  type PermissionDecision,
  type PermissionRequest,
} from '../orchestration/types.js';

const STRIP_KEY_PATTERNS = [
  /^SWITCHBOARD_AGENT_TOKEN$/i,
  /^SWITCHBOARD_CLIENT_TOKENS_FILE$/i,
  /^SWITCHBOARD_AUTH_FILE$/i,
  /^SWITCHBOARD_ORCHESTRATION_SOCKET$/i,
  /^SWITCHBOARD_CONTROL_/i,
  /^DATABASE_URL$/i,
  /^POSTGRES_PASSWORD$/i,
  /^COMPANY_.*$/i,
  /_API_KEY$/i,
  /_SECRET$/i,
  /_TOKEN$/i,
  /_PASSWORD$/i,
];

const SENSITIVE_FILE_FRAGMENTS = ['.env', '.git', '.switchboard', '.pem', '.key', 'id_rsa', 'id_ed25519'];

const FORBIDDEN_ORCHESTRATION_TOOLS = new Set([
  'switchboard_run_start',
  'switchboard_run_control',
  'switchboard_report_run',
]);

/**
 * Builds a sanitized environment for official agent subprocesses so subagents
 * never inherit Switchboard tokens, company API keys, DB credentials, or control sockets,
 * and always receive SWITCHBOARD_ORCHESTRATION_SUBAGENT=1 to block recursive orchestration.
 */
export function buildSanitizedChildEnv(extraStripKeys: string[] = [], extraSet: Record<string, string> = {}): NodeJS.ProcessEnv {
  const stripSet = new Set(extraStripKeys.map(k => k.toUpperCase()));
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (stripSet.has(k.toUpperCase())) continue;
    if (STRIP_KEY_PATTERNS.some(re => re.test(k))) continue;
    out[k] = v;
  }
  out.SWITCHBOARD_ORCHESTRATION_SUBAGENT = '1';
  for (const [k, v] of Object.entries(extraSet)) {
    out[k] = v;
  }
  return out;
}

/**
 * Builds a minimal environment for running project test commands inside a worktree.
 */
export function buildSanitizedTestEnv(envAllowlist: string[] = []): NodeJS.ProcessEnv {
  const allowedBase = new Set(['PATH', 'HOME', 'USER', 'LANG', 'LC_ALL', 'TMPDIR', 'TEMP', 'TMP', 'NODE_ENV', 'TZ', 'TERM', 'CI']);
  for (const k of envAllowlist) allowedBase.add(k);
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (!allowedBase.has(k)) continue;
    if (STRIP_KEY_PATTERNS.some(re => re.test(k))) continue;
    out[k] = v;
  }
  out.SWITCHBOARD_ORCHESTRATION_SUBAGENT = '1';
  return out;
}

export function classifyAdapterError(err: unknown, fallbackCode: AdapterErrorCode = 'unknown'): AdapterError {
  if (err instanceof AdapterError) return err;
  const msg = err instanceof Error ? err.message : String(err);
  const lower = msg.toLowerCase();
  if (/model.*(?:unavailable|not found|does not exist)|unknown model|unsupported model/i.test(lower)) {
    return new AdapterError('model_unavailable', '模型不可用', false);
  }
  if (/unexpected eof|unexpected end of stream|premature close/i.test(lower)) {
    return new AdapterError('stream_eof', '流在响应完成前中断', true);
  }
  if (/enoent|not found|not installed/i.test(lower)) {
    return new AdapterError('cli_not_installed', msg, false);
  }
  if (/not authenticated|authentication required|login|unauthorized|401/i.test(lower)) {
    return new AdapterError('not_authenticated', msg, false);
  }
  if (/quota|usage limit|exhausted|insufficient_quota|billing/i.test(lower)) {
    return new AdapterError('quota_exhausted', msg, false);
  }
  if (/rate limit|too many requests|429/i.test(lower)) {
    return new AdapterError('rate_limited', msg, true);
  }
  if (/read-only|permission denied|blocked by read-only|policy_violation|forbidden/i.test(lower)) {
    return new AdapterError('permission_denied', msg, false);
  }
  if (/timed out|timeout/i.test(lower)) {
    return new AdapterError('timeout', msg, true);
  }
  if (/interrupted|cancelled|canceled/i.test(lower)) {
    return new AdapterError('interrupted', msg, false);
  }
  if (/process exited|crashed|epipe|broken pipe/i.test(lower)) {
    return new AdapterError('process_crashed', msg, true);
  }
  if (/econnrefused|econnreset|etimedout|enotfound|eai_again|socket hang up|network|fetch failed|connection reset|connection lost/i.test(lower)) {
    return new AdapterError('network_error', msg, true);
  }
  return new AdapterError(fallbackCode, msg, false);
}

export function normalizeRepoRelativePath(cwd: string, targetPath: string): { ok: true; relPath: string } | { ok: false; reason: string } {
  const rootReal = realpathSync(cwd);
  const abs = isAbsolute(targetPath) ? resolve(targetPath) : resolve(rootReal, targetPath);
  let checkedAbs = abs;
  try {
    // Check symlink escape if file exists (including dangling symlinks!)
    const st = lstatSync(abs);
    if (!st.isSymbolicLink()) checkedAbs = realpathSync(abs);
    if (st.isSymbolicLink()) {
      try {
        checkedAbs = realpathSync(abs);
      } catch {
        const rawLink = readlinkSync(abs);
        checkedAbs = isAbsolute(rawLink) ? resolve(rawLink) : resolve(dirname(abs), rawLink);
      }
      // Also verify the lexical symlink path itself doesn't escape
      const lexicalRel = relative(rootReal, abs).replace(/\\/g, '/');
      if (!lexicalRel || lexicalRel.startsWith('..') || isAbsolute(lexicalRel)) {
        return { ok: false, reason: `Symlink "${targetPath}" escapes worktree boundary` };
      }
    }
  } catch {
    // File does not exist (deleted or not yet created); verify nearest existing ancestor doesn't escape via symlink
    let parent = resolve(abs, '..');
    while (parent !== resolve(parent, '..')) {
      try {
        const realParent = realpathSync(parent);
        const relParent = relative(rootReal, realParent);
        if (relParent.startsWith('..') || isAbsolute(relParent)) {
          return { ok: false, reason: `Target path "${targetPath}" traverses outside worktree root` };
        }
        break;
      } catch {
        parent = resolve(parent, '..');
      }
    }
  }
  const rel = relative(rootReal, checkedAbs).replace(/\\/g, '/');
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    return { ok: false, reason: `Target path "${targetPath}" escapes worktree boundary` };
  }
  const lower = rel.toLowerCase();
  if ([lower, relative(rootReal, abs).replace(/\\/g, '/').toLowerCase()].some(p =>
    p.split('/').some(part => SENSITIVE_FILE_FRAGMENTS.includes(part) || /^\.env\.|\.(?:pem|key)$|^\.(?:npmrc|netrc|ssh)$/.test(part)))) {
    return { ok: false, reason: 'Protected path' };
  }
  if (SENSITIVE_FILE_FRAGMENTS.some(frag => lower === frag || lower.startsWith(`${frag}/`) || lower.endsWith(`/${frag}`) || lower.includes(`/${frag}/`))) {
    return { ok: false, reason: `Target path "${rel}" touches a protected sensitive path` };
  }
  return { ok: true, relPath: rel };
}

export function isPathWithinAllowedScopes(relPath: string, allowedScopes: string[], denyScopes: string[]): boolean {
  const norm = relPath.replace(/\\/g, '/').replace(/^\.\//, '');
  for (const deny of denyScopes) {
    const d = deny.replace(/\\/g, '/').replace(/\/$/, '');
    if (norm === d || norm.startsWith(`${d}/`)) return false;
  }
  if (allowedScopes.length === 0) return false;
  for (const allow of allowedScopes) {
    const a = allow.replace(/\\/g, '/').replace(/\/$/, '');
    if (a === '.' || a === '*') return true;
    if (norm === a || norm.startsWith(`${a}/`)) return true;
  }
  return false;
}

/**
 * Deterministic permission gate for official agent permission requests.
 * Never auto-approves writes in read_only roles, arbitrary shell commands, or recursive orchestration tools.
 */
export function evaluatePermissionPolicy(
  request: PermissionRequest,
  policy: {
    cwd: string;
    accessMode: AccessMode;
    allowedWritePaths: string[];
    denyWritePaths: string[];
  },
): PermissionDecision {
  const denyOption = request.raw_options?.find(o => /reject|deny|cancel/i.test(o.kind ?? o.option_id))?.option_id;
  const allowOption = request.raw_options?.find(o => (o.kind ?? o.option_id) === 'allow_once')?.option_id;
  if (request.raw_options && !allowOption) return { decision: 'deny', option_id: denyOption, reason: 'No single-use permission option' };

  if (request.tool_name && FORBIDDEN_ORCHESTRATION_TOOLS.has(request.tool_name)) {
    return { decision: 'deny', option_id: denyOption, reason: `Subagent is forbidden from invoking recursive orchestration tool "${request.tool_name}"` };
  }

  if (request.action === 'read') {
    if (!request.target_paths?.length || request.target_paths.some(path => {
      const checked = normalizeRepoRelativePath(policy.cwd, path);
      return !checked.ok || !isPathWithinAllowedScopes(checked.relPath, ['.'], policy.denyWritePaths);
    })) return { decision: 'deny', option_id: denyOption, reason: 'Missing or protected read target' };
    return { decision: 'allow_once', option_id: allowOption, reason: 'Read-only inspection permitted' };
  }

  if (policy.accessMode === 'read_only') {
    return { decision: 'deny', option_id: denyOption, reason: `Action "${request.action}" denied for read_only role` };
  }

  if (request.action === 'shell' || request.action === 'network' || request.action === 'other') {
    return { decision: 'deny', option_id: denyOption, reason: `Action "${request.action}" requires explicit local policy and is denied automatically` };
  }

  if (request.action === 'write' || request.action === 'delete') {
    const targets = request.target_paths ?? [];
    if (targets.length === 0) {
      return { decision: 'deny', option_id: denyOption, reason: 'Write/delete request omitted target paths' };
    }
    for (const target of targets) {
      const check = normalizeRepoRelativePath(policy.cwd, target);
      if (!check.ok) {
        return { decision: 'deny', option_id: denyOption, reason: check.reason };
      }
      if (!isPathWithinAllowedScopes(check.relPath, policy.allowedWritePaths, policy.denyWritePaths)) {
        return { decision: 'deny', option_id: denyOption, reason: `Path "${check.relPath}" is outside allowed write scope` };
      }
    }
    return { decision: 'allow_once', option_id: allowOption, reason: 'Write within authorized worktree scope' };
  }

  return { decision: 'deny', option_id: denyOption, reason: `Unhandled permission action "${request.action}" denied by default` };
}
