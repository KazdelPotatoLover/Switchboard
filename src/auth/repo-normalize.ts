import { DomainError } from '../domain/contracts.js';

/**
 * Normalizes a Git repository URL or shorthand slug into a stable lowercase identifier:
 * - https://github.com/Owner/Repo.git -> github.com/owner/repo
 * - git@github.com:Owner/Repo.git -> github.com/owner/repo
 * - ssh://git@git.internal:2222/team/sub/repo.git -> git.internal/team/sub/repo
 * - Owner/Repo -> owner/repo
 *
 * Rejects embedded credentials, query strings, fragments, path traversal, or control characters.
 */
export function normalizeRepository(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 300 || /[\r\n\t\s]/.test(trimmed)) {
    throw new DomainError('VALIDATION_ERROR', 'Repository must be a valid Git URL or owner/repo path', 400);
  }
  if (trimmed.includes('..') || trimmed.includes('\\')) {
    throw new DomainError('VALIDATION_ERROR', 'Repository path contains invalid characters', 400);
  }

  let host: string | null = null;
  let pathPart: string;

  // SCP-style SSH: git@host:owner/repo(.git)
  const scpMatch = trimmed.match(/^([a-zA-Z0-9._-]+)@([a-zA-Z0-9.-]+):(.+)$/);
  if (scpMatch) {
    host = scpMatch[2]!.toLowerCase();
    pathPart = scpMatch[3]!;
  } else if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new DomainError('VALIDATION_ERROR', 'Invalid repository URL', 400);
    }
    if (!['https:', 'http:', 'ssh:', 'git:'].includes(parsed.protocol)) {
      throw new DomainError('VALIDATION_ERROR', 'Unsupported repository URL scheme', 400);
    }
    if (parsed.password || (parsed.username && parsed.protocol !== 'ssh:')) {
      throw new DomainError('VALIDATION_ERROR', 'Repository URL must not embed credentials', 400);
    }
    if (parsed.search || parsed.hash) {
      throw new DomainError('VALIDATION_ERROR', 'Repository URL must not contain query or fragment', 400);
    }
    host = parsed.hostname.toLowerCase();
    pathPart = parsed.pathname;
  } else {
    // Plain host/owner/repo or owner/repo
    const cleaned = trimmed.replace(/^\/+|\/+$/g, '');
    const parts = cleaned.split('/').filter(Boolean);
    if (parts.length < 2) {
      throw new DomainError('VALIDATION_ERROR', 'Repository must include at least owner/repo', 400);
    }
    if (parts.length >= 3 && parts[0]!.includes('.')) {
      host = parts[0]!.toLowerCase();
      pathPart = parts.slice(1).join('/');
    } else {
      pathPart = parts.join('/');
    }
  }

  const normalizedPath = pathPart
    .replace(/^\/+|\/+$/g, '')
    .replace(/\.git$/i, '')
    .toLowerCase();

  const segments = normalizedPath.split('/').filter(Boolean);
  if (segments.length < 2 || segments.some(seg => !/^[a-z0-9._-]+$/.test(seg))) {
    throw new DomainError('VALIDATION_ERROR', 'Repository path must be a clean owner/repo path', 400);
  }

  if (host && !/^[a-z0-9.-]+$/.test(host)) {
    throw new DomainError('VALIDATION_ERROR', 'Invalid repository host', 400);
  }

  return host ? `${host}/${segments.join('/')}` : segments.join('/');
}

/**
 * Compares two normalized (or raw) repository identifiers.
 * Allows matching `github.com/org/repo` with `org/repo` when one side omitted the host,
 * while never matching different hosts (`github.com/org/repo` != `gitlab.com/org/repo`).
 */
export function repositoriesMatch(a: string, b: string): boolean {
  try {
    const na = normalizeRepository(a);
    const nb = normalizeRepository(b);
    if (na === nb) return true;
    const pa = na.split('/');
    const pb = nb.split('/');
    const aHasHost = pa.length >= 3 && pa[0]!.includes('.');
    const bHasHost = pb.length >= 3 && pb[0]!.includes('.');
    if (aHasHost === bHasHost) return false;
    const pathA = aHasHost ? pa.slice(1).join('/') : na;
    const pathB = bHasHost ? pb.slice(1).join('/') : nb;
    return pathA === pathB;
  } catch {
    return false;
  }
}
