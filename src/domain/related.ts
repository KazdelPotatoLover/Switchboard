import { createHash } from 'node:crypto';
import type { Change } from '../db/schema.js';
import type * as t from '../db/schema.js';
import { canonical } from './contracts.js';

export type GoalSummary = {
  id: string;
  title: string;
  objective: string;
  acceptance: string[];
  definition_version?: number;
};

export type ActiveClaimSummary = {
  change_id: string;
  member: string;
  session_id: string;
  expires_at: string;
};

export type RelationSummary = {
  relation: string;
  status: string;
  stale: boolean;
  stale_reasons: string[];
};

export type RelatedContext = {
  goalsById?: Map<string, GoalSummary>;
  rootCausesByChange?: Map<string, string[]>;
  activeClaimsByChange?: Map<string, ActiveClaimSummary>;
  relationsByPeer?: Map<string, RelationSummary>;
};

export type ReuseGuidance = {
  source_change_id: string;
  source_goal_id: string;
  source_member: string;
  head_sha: string | null;
  verification_command: string | null;
  verification_source: string | null;
  remaining_to_verify: string[];
};

export type EvaluatedRelation = typeof t.workRelations.$inferSelect & {
  stale: boolean;
  stale_reasons: string[];
  superseded_by: string | null;
};

const CLASSIFICATION_RELATIONS = new Set([
  'same_work',
  'related_but_distinct',
  'not_related',
  'intentional_parallel',
  'collaborates',
]);

export const CLEARING_CLAIM_RELATIONS = new Set([
  'related_but_distinct',
  'intentional_parallel',
  'collaborates',
  'not_related',
  'depends_on',
  'reuses',
]);

export function titleTokens(text: string): Set<string> {
  const normalized = text.toLowerCase();
  const words: string[] = normalized.match(/[a-z0-9_]{2,}/g) ?? [];
  for (const segment of normalized.match(/[\p{Script=Han}]+/gu) ?? []) {
    for (let i = 0; i + 1 < segment.length; i++) words.push(segment.slice(i, i + 2));
  }
  return new Set(words);
}

export function extractModules(paths: string[]): string[] {
  const modules = new Set<string>();
  for (const raw of paths) {
    const normalized = raw.replace(/\\/g, '/').replace(/^\.\//, '');
    const slash = normalized.lastIndexOf('/');
    if (slash > 0) modules.add(normalized.slice(0, slash));
  }
  return [...modules].sort();
}

export function tokenOverlap(a: Set<string>, b: Set<string>): { intersection: number; similarity: number } {
  if (!a.size || !b.size) return { intersection: 0, similarity: 0 };
  let intersection = 0;
  for (const tok of a) if (b.has(tok)) intersection++;
  const union = a.size + b.size - intersection;
  return { intersection, similarity: union ? intersection / union : 0 };
}

export function changeScopeHash(
  change: Pick<Change, 'title' | 'likely_scope' | 'error_fingerprints' | 'task_acceptance' | 'definition_version' | 'goal_definition_version'>,
  goal?: Pick<GoalSummary, 'definition_version' | 'objective' | 'acceptance'>,
): string {
  const payload = {
    def: change.definition_version,
    gdef: goal?.definition_version ?? change.goal_definition_version,
    title: change.title,
    scope: [...new Set(change.likely_scope)].sort(),
    fps: [...new Set(change.error_fingerprints)].sort(),
    acc: change.task_acceptance,
    obj: goal?.objective ?? '',
    gacc: goal?.acceptance ?? [],
  };
  return createHash('sha256').update(canonical(payload)).digest('hex').slice(0, 16);
}

export function evaluateRelations(
  relations: (typeof t.workRelations.$inferSelect)[],
  changesById: Map<string, Change>,
  goalsById: Map<string, GoalSummary>,
): EvaluatedRelation[] {
  const supersededBy = new Map<string, string>();
  for (const r of relations) {
    if (r.supersedes_id) supersededBy.set(r.supersedes_id, r.id);
  }
  // Sort ascending by created_at (then id) so a newer classification relation from the same member
  // on the same directed pair implicitly supersedes older classification relations.
  const ordered = [...relations].sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
  const latestClassification = new Map<string, string>();
  for (const r of ordered) {
    if (!CLASSIFICATION_RELATIONS.has(r.relation)) continue;
    const key = `${r.from_change_id}:${r.to_change_id}:${r.member}`;
    const prev = latestClassification.get(key);
    if (prev && !supersededBy.has(prev)) supersededBy.set(prev, r.id);
    latestClassification.set(key, r.id);
  }

  const hashCache = new Map<string, string>();
  const hashFor = (changeId: string): string | null => {
    if (hashCache.has(changeId)) return hashCache.get(changeId)!;
    const c = changesById.get(changeId);
    if (!c) return null;
    const h = changeScopeHash(c, goalsById.get(c.goal_id));
    hashCache.set(changeId, h);
    return h;
  };

  return relations.map(r => {
    const reasons: string[] = [];
    const by = supersededBy.get(r.id) ?? null;
    if (by) reasons.push('superseded');
    if (r.from_scope_hash) {
      const currentFrom = hashFor(r.from_change_id);
      if (currentFrom && currentFrom !== r.from_scope_hash) reasons.push('from_scope_changed');
    }
    if (r.to_scope_hash) {
      const currentTo = hashFor(r.to_change_id);
      if (currentTo && currentTo !== r.to_scope_hash) reasons.push('to_scope_changed');
    }
    return {
      ...r,
      stale: reasons.length > 0,
      stale_reasons: reasons,
      superseded_by: by,
    };
  });
}

function objectiveText(change: Change, goal: GoalSummary | undefined, includeGoal: boolean): string {
  const parts: string[] = [];
  if (includeGoal && goal) {
    parts.push(goal.objective, ...goal.acceptance);
  }
  parts.push(...change.task_acceptance);
  return parts.join(' ');
}

function scoreRelation(current: Change, other: Change, ctx?: RelatedContext) {
  const sameGoal = current.goal_id === other.goal_id;
  const sharedFiles = current.likely_scope.filter(p => other.likely_scope.includes(p));
  const curModules = extractModules(current.likely_scope);
  const otherModules = new Set(extractModules(other.likely_scope));
  const sharedModules = curModules.filter(m => otherModules.has(m));
  const fingerprints = current.error_fingerprints.filter(p => other.error_fingerprints.includes(p));

  const a = titleTokens(current.title);
  const b = titleTokens(other.title);
  const { similarity: titleSim } = tokenOverlap(a, b);

  const curGoal = ctx?.goalsById?.get(current.goal_id);
  const otherGoal = ctx?.goalsById?.get(other.goal_id);
  const curObjTokens = titleTokens(objectiveText(current, curGoal, !sameGoal));
  const otherObjTokens = titleTokens(objectiveText(other, otherGoal, !sameGoal));
  const { intersection: objIntersection, similarity: objSim } = tokenOverlap(curObjTokens, otherObjTokens);
  const hasObjectiveOverlap = objIntersection >= 2 && objSim >= 0.2;

  const curRoots = ctx?.rootCausesByChange?.get(current.id) ?? [];
  const otherRoots = ctx?.rootCausesByChange?.get(other.id) ?? [];
  const { intersection: rootIntersection, similarity: rootSim } = curRoots.length && otherRoots.length
    ? tokenOverlap(titleTokens(curRoots.join(' ')), titleTokens(otherRoots.join(' ')))
    : { intersection: 0, similarity: 0 };
  const hasRootCauseOverlap = rootIntersection >= 2 && rootSim >= 0.2;

  const evidence = [
    ...(sameGoal ? [{ kind: 'same_goal', source: 'agent_explicit', value: current.goal_id }] : []),
    ...sharedFiles.map(value => ({ kind: 'shared_declared_scope', source: 'agent_explicit', value })),
    ...sharedModules.map(value => ({ kind: 'shared_module', source: 'derived_path', value })),
    ...fingerprints.map(value => ({ kind: 'same_error_fingerprint', source: 'agent_explicit', value })),
    ...(hasRootCauseOverlap ? [{ kind: 'shared_root_cause', source: 'agent_findings', value: rootSim.toFixed(2) }] : []),
    ...(hasObjectiveOverlap ? [{ kind: 'objective_acceptance_overlap', source: 'goal_definition', value: objSim.toFixed(2) }] : []),
    ...(titleSim >= 0.25 ? [{ kind: 'title_token_overlap', source: 'rules', value: titleSim.toFixed(2) }] : []),
  ];

  const hasFingerprint = fingerprints.length > 0;
  const highConfidenceDuplicate =
    (hasFingerprint && (sharedFiles.length > 0 || sharedModules.length > 0 || hasRootCauseOverlap || hasObjectiveOverlap || titleSim >= 0.25)) ||
    (hasRootCauseOverlap && (sharedFiles.length > 0 || sharedModules.length > 0 || hasObjectiveOverlap || titleSim >= 0.25)) ||
    (sharedFiles.length > 0 && titleSim >= 0.5 && hasObjectiveOverlap) ||
    (!sameGoal && titleSim >= 0.5 && objIntersection >= 2 && objSim >= 0.35);

  const score = Math.min(
    0.98,
    titleSim * 0.3 +
      (sameGoal ? 0.18 : 0) +
      (sharedFiles.length ? 0.32 : sharedModules.length ? 0.18 : 0) +
      (hasFingerprint ? 0.48 : 0) +
      (hasRootCauseOverlap ? 0.42 : 0) +
      (hasObjectiveOverlap ? Math.min(0.28, objSim * 0.4) : 0),
  );

  const activeClaim = ctx?.activeClaimsByChange?.get(other.id) ?? null;
  const existingRelation = ctx?.relationsByPeer?.get(other.id) ?? null;
  const candidateKind: 'active_work' | 'completed_result' = other.status === 'completed' ? 'completed_result' : 'active_work';

  let recommendedAction: 'reuse_completed' | 'coordinate_or_wait' | 'coordinate_division' | 'continue_independently';
  if (candidateKind === 'completed_result') {
    recommendedAction = 'reuse_completed';
  } else if (existingRelation && !existingRelation.stale && CLEARING_CLAIM_RELATIONS.has(existingRelation.relation)) {
    recommendedAction = 'continue_independently';
  } else if (highConfidenceDuplicate && activeClaim && activeClaim.member !== current.created_by) {
    recommendedAction = 'coordinate_or_wait';
  } else if (highConfidenceDuplicate || sharedFiles.length > 0 || sameGoal) {
    recommendedAction = 'coordinate_division';
  } else {
    recommendedAction = 'continue_independently';
  }

  const remainingToVerify = current.task_acceptance.length
    ? current.task_acceptance
    : (curGoal?.acceptance ?? []);

  const reuseGuidance: ReuseGuidance | null = candidateKind === 'completed_result'
    ? {
      source_change_id: other.id,
      source_goal_id: other.goal_id,
      source_member: other.created_by,
      head_sha: other.verification?.head_sha ?? null,
      verification_command: other.verification?.command ?? null,
      verification_source: other.verification?.source ?? null,
      remaining_to_verify: remainingToVerify,
    }
    : null;

  return {
    change_id: other.id,
    title: other.title,
    member: other.created_by,
    relation: highConfidenceDuplicate ? 'possible_duplicate' : 'related_to',
    confidence: Number(score.toFixed(2)),
    evidence,
    declared_scope_overlap: sharedFiles,
    shared_modules: sharedModules,
    candidate_kind: candidateKind,
    high_confidence_duplicate: highConfidenceDuplicate,
    active_claim: activeClaim ? { member: activeClaim.member, session_id: activeClaim.session_id, expires_at: activeClaim.expires_at } : null,
    existing_relation: existingRelation,
    recommended_action: recommendedAction,
    reuse_guidance: reuseGuidance,
    blocking: false,
  };
}

export function relatedWork(current: Change, candidates: Change[], ctx?: RelatedContext, limit = 10) {
  return candidates
    .filter(c => (current.project_id ? c.project_id === current.project_id : c.repo === current.repo) && c.id !== current.id && !['completed', 'abandoned'].includes(c.status))
    .map(other => scoreRelation(current, other, ctx))
    .filter(r => r.evidence.length > 0)
    .sort((a, b) => b.confidence - a.confidence)
    .slice(0, limit);
}

export function projectRelatedWork(current: Change, candidates: Change[], ctx?: RelatedContext) {
  return candidates
    .filter(c => (current.project_id ? c.project_id === current.project_id : c.repo === current.repo) && c.id !== current.id && c.status !== 'abandoned')
    .map(other => ({
      ...scoreRelation(current, other, ctx),
      goal_id: other.goal_id,
      status: other.status,
      summary: other.summary,
      verification: other.status === 'completed' ? other.verification : null,
    }))
    .filter(r => r.evidence.length > 0)
    .sort((a, b) => b.confidence - a.confidence)
    .slice(0, 10);
}
