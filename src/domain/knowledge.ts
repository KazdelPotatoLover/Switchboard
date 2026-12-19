import { and, desc, eq, inArray, or } from 'drizzle-orm';
import type { QueryDatabase } from '../db/client.js';
import * as t from '../db/schema.js';
import type { Actor } from './contracts.js';
import { extractModules, titleTokens, tokenOverlap } from './related.js';

export const KNOWLEDGE_RANKING_WEIGHTS = {
  scope_module: 0.30,
  error_fingerprint: 0.25,
  objective_acceptance: 0.20,
  feedback_evidence: 0.15,
  recency_version: 0.10,
} as const;

export type RelevanceReason = {
  feature: keyof typeof KNOWLEDGE_RANKING_WEIGHTS | 'amends_relevant_finding';
  weight: number;
  score: number;
  contribution: number;
  detail: string;
};

export type CorrectionEntry = {
  target_id: string;
  id: string;
  relation: 'retracted' | 'superseded' | 'refuted';
  content: string;
  conditions: string | null;
  reason: string | null;
  member: string;
  created_at: string;
  disposition: string | null;
};

export type CandidateFindingRow = {
  finding: typeof t.findings.$inferSelect;
  change: t.Change;
  goal: typeof t.goals.$inferSelect;
  member: string;
  agent_type: string;
};

export type RankTarget = {
  change: t.Change;
  goal: typeof t.goals.$inferSelect;
  now: Date;
};

export type RankedFinding = typeof t.findings.$inferSelect & {
  change_title: string;
  member: string;
  agent_type: string;
  source: 'agent_report';
  amended_by: { id: string; refutes_id: string | null; supersedes_id: string | null }[];
  relevance_score: number;
  relevance_reasons: RelevanceReason[];
  origin: {
    change_id: string;
    change_title: string;
    change_status: string;
    goal_id: string;
    goal_definition_version: number;
    change_definition_version: number;
    member: string;
    agent_type: string;
    head_sha: string | null;
  };
  version_applicability: {
    change_definition_version: number;
    goal_definition_version: number;
    current_goal_definition_version: number;
    goal_definition_changed: boolean;
    head_sha: string | null;
  };
  correction_status: 'active' | 'retracted' | 'superseded' | 'refuted';
  correction_chain: CorrectionEntry[];
  use_summary: {
    adopted: number;
    not_applicable: number;
    retest: number;
    refuted: number;
    records: {
      id: string;
      change_id: string;
      member: string;
      outcome: string;
      rationale: string;
      created_at: string;
    }[];
  };
  advisory_scope: 'conditional_evidence';
};

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function classifyAmendment(amender: CandidateFindingRow, targetId: string): 'retracted' | 'superseded' | 'refuted' {
  if (amender.finding.supersedes_id === targetId) {
    return amender.finding.feedback?.disposition === 'retracted' ? 'retracted' : 'superseded';
  }
  return 'refuted';
}

function computeDomainSignals(target: RankTarget, row: CandidateFindingRow): {
  scopeScore: number;
  scopeDetail: string | null;
  fpScore: number;
  fpDetail: string | null;
  objScore: number;
  objDetail: string | null;
} {
  const f = row.finding;
  const findingText = `${f.content} ${f.detail ?? ''} ${f.conditions ?? ''}`.toLowerCase();

  // 1. File & module relevance (30%). Missing target scope => 0 (never treated as a match).
  let scopeScore = 0;
  let scopeDetail: string | null = null;
  if (target.change.likely_scope.length > 0) {
    const targetFiles = target.change.likely_scope;
    const targetModules = extractModules(targetFiles);
    const sourceFiles = new Set(row.change.likely_scope);
    const sourceModules = new Set(extractModules(row.change.likely_scope));

    const exactFiles = targetFiles.filter(p => sourceFiles.has(p));
    const sharedMods = targetModules.filter(m => sourceModules.has(m));
    const mentionedFiles = targetFiles.filter(p => findingText.includes(p.toLowerCase()));
    const mentionedMods = targetModules.filter(m => findingText.includes(m.toLowerCase()));

    if (exactFiles.length > 0) {
      const ratio = exactFiles.length / targetFiles.length;
      scopeScore = Math.min(1, 0.75 + 0.25 * ratio);
      scopeDetail = `shared files: ${exactFiles.slice(0, 3).join(', ')}`;
    } else if (sharedMods.length > 0) {
      scopeScore = 0.55;
      scopeDetail = `shared modules: ${sharedMods.slice(0, 3).join(', ')}`;
    } else if (mentionedFiles.length > 0) {
      scopeScore = 0.5;
      scopeDetail = `mentions file: ${mentionedFiles.slice(0, 3).join(', ')}`;
    } else if (mentionedMods.length > 0) {
      scopeScore = 0.35;
      scopeDetail = `mentions module: ${mentionedMods.slice(0, 3).join(', ')}`;
    }
  }

  // 2. Error fingerprints (25%). Missing target fingerprints => 0.
  let fpScore = 0;
  let fpDetail: string | null = null;
  if (target.change.error_fingerprints.length > 0) {
    const sourceFps = new Set(row.change.error_fingerprints.map(x => x.toLowerCase()));
    const exactFps = target.change.error_fingerprints.filter(fp => sourceFps.has(fp.toLowerCase()));
    const textFps = target.change.error_fingerprints.filter(fp => findingText.includes(fp.toLowerCase()));
    if (exactFps.length > 0) {
      fpScore = 1.0;
      fpDetail = `matching error fingerprints: ${exactFps.slice(0, 3).join(', ')}`;
    } else if (textFps.length > 0) {
      fpScore = 0.8;
      fpDetail = `mentions error fingerprint: ${textFps.slice(0, 3).join(', ')}`;
    }
  }

  // 3. Objective & acceptance similarity (20%). Missing tokens => 0.
  let objScore = 0;
  let objDetail: string | null = null;
  const targetObjText = [
    target.change.title,
    target.goal.title,
    target.goal.objective,
    ...target.goal.acceptance,
    ...target.change.task_acceptance,
  ].join(' ');
  const candidateObjText = [
    f.content,
    f.detail ?? '',
    f.conditions ?? '',
    row.change.title,
    row.goal.objective,
  ].join(' ');
  const targetTokens = titleTokens(targetObjText);
  const candTokens = titleTokens(candidateObjText);
  if (targetTokens.size > 0 && candTokens.size > 0) {
    const { intersection, similarity } = tokenOverlap(targetTokens, candTokens);
    if (intersection >= 2 || similarity >= 0.2) {
      const recall = intersection / Math.min(targetTokens.size, candTokens.size);
      objScore = Math.min(1, similarity * 0.55 + recall * 0.45);
      objDetail = `objective/acceptance overlap (${intersection} shared tokens, jaccard=${similarity.toFixed(2)})`;
    }
  }

  return { scopeScore, scopeDetail, fpScore, fpDetail, objScore, objDetail };
}

export function rankProjectKnowledge(
  target: RankTarget,
  candidates: CandidateFindingRow[],
  uses: (typeof t.findingFeedbackUses.$inferSelect)[],
  limit = 20,
): RankedFinding[] {
  const byId = new Map(candidates.map(r => [r.finding.id, r]));
  const usesByFinding = new Map<string, (typeof t.findingFeedbackUses.$inferSelect)[]>();
  for (const u of uses) {
    const list = usesByFinding.get(u.finding_id) ?? [];
    list.push(u);
    usesByFinding.set(u.finding_id, list);
  }

  const amendersByTarget = new Map<string, CandidateFindingRow[]>();
  for (const row of candidates) {
    for (const refId of [row.finding.refutes_id, row.finding.supersedes_id]) {
      if (!refId) continue;
      const list = amendersByTarget.get(refId) ?? [];
      list.push(row);
      amendersByTarget.set(refId, list);
    }
  }

  // First pass: direct domain signals so correction findings can inherit domain relevance from their target.
  const directDomain = new Map<string, ReturnType<typeof computeDomainSignals>>();
  for (const row of candidates) {
    directDomain.set(row.finding.id, computeDomainSignals(target, row));
  }

  const ranked: RankedFinding[] = candidates.map(row => {
    const f = row.finding;
    const direct = directDomain.get(f.id)!;
    const reasons: RelevanceReason[] = [];

    let scopeScore = direct.scopeScore;
    let fpScore = direct.fpScore;
    let objScore = direct.objScore;
    let inheritedFrom: string | null = null;

    // If this finding corrects/refutes a more strongly relevant target finding, inherit 0.85x of target's
    // domain relevance so concise corrections surface alongside the original finding.
    for (const refId of [f.supersedes_id, f.refutes_id]) {
      if (!refId) continue;
      const refDirect = directDomain.get(refId);
      if (!refDirect) continue;
      const refDomainSum =
        refDirect.scopeScore * KNOWLEDGE_RANKING_WEIGHTS.scope_module +
        refDirect.fpScore * KNOWLEDGE_RANKING_WEIGHTS.error_fingerprint +
        refDirect.objScore * KNOWLEDGE_RANKING_WEIGHTS.objective_acceptance;
      const selfDomainSum =
        scopeScore * KNOWLEDGE_RANKING_WEIGHTS.scope_module +
        fpScore * KNOWLEDGE_RANKING_WEIGHTS.error_fingerprint +
        objScore * KNOWLEDGE_RANKING_WEIGHTS.objective_acceptance;
      if (refDomainSum * 0.85 > selfDomainSum) {
        scopeScore = Math.max(scopeScore, refDirect.scopeScore * 0.85);
        fpScore = Math.max(fpScore, refDirect.fpScore * 0.85);
        objScore = Math.max(objScore, refDirect.objScore * 0.85);
        inheritedFrom = refId;
      }
    }

    if (scopeScore > 0) {
      const contribution = scopeScore * KNOWLEDGE_RANKING_WEIGHTS.scope_module;
      reasons.push({
        feature: 'scope_module',
        weight: KNOWLEDGE_RANKING_WEIGHTS.scope_module,
        score: round3(scopeScore),
        contribution: round3(contribution),
        detail: direct.scopeDetail ?? `inherited scope relevance from amended finding ${inheritedFrom}`,
      });
    }
    if (fpScore > 0) {
      const contribution = fpScore * KNOWLEDGE_RANKING_WEIGHTS.error_fingerprint;
      reasons.push({
        feature: 'error_fingerprint',
        weight: KNOWLEDGE_RANKING_WEIGHTS.error_fingerprint,
        score: round3(fpScore),
        contribution: round3(contribution),
        detail: direct.fpDetail ?? `inherited error fingerprint relevance from amended finding ${inheritedFrom}`,
      });
    }
    if (objScore > 0) {
      const contribution = objScore * KNOWLEDGE_RANKING_WEIGHTS.objective_acceptance;
      reasons.push({
        feature: 'objective_acceptance',
        weight: KNOWLEDGE_RANKING_WEIGHTS.objective_acceptance,
        score: round3(objScore),
        contribution: round3(contribution),
        detail: direct.objDetail ?? `inherited objective relevance from amended finding ${inheritedFrom}`,
      });
    }
    if (inheritedFrom) {
      reasons.push({
        feature: 'amends_relevant_finding',
        weight: 0,
        score: 1,
        contribution: 0,
        detail: `correction/refutation for relevant finding ${inheritedFrom}`,
      });
    }

    // 4. Adoption / retest / refutation evidence (15%). Missing evidence/uses => 0.
    const findingUses = usesByFinding.get(f.id) ?? [];
    const adopted = findingUses.filter(u => u.outcome === 'adopted').length;
    const retest = findingUses.filter(u => u.outcome === 'retest').length;
    const refutedUses = findingUses.filter(u => u.outcome === 'refuted').length;
    const notApplicable = findingUses.filter(u => u.outcome === 'not_applicable').length;
    const amenders = amendersByTarget.get(f.id) ?? [];

    let evidenceScore = 0;
    const evidenceDetails: string[] = [];
    if (adopted > 0 || retest > 0) {
      evidenceScore = Math.min(1, 0.55 + (adopted + retest - 1) * 0.2);
      if (adopted) evidenceDetails.push(`adopted=${adopted}`);
      if (retest) evidenceDetails.push(`retest=${retest}`);
    }
    if (refutedUses > 0 || amenders.length > 0) {
      evidenceScore = Math.max(evidenceScore, 0.5);
      if (refutedUses) evidenceDetails.push(`refuted_uses=${refutedUses}`);
      if (amenders.length) evidenceDetails.push(`amendments=${amenders.length}`);
    }
    if (notApplicable > 0) {
      evidenceScore = evidenceScore > 0 ? Math.max(0.25, evidenceScore * 0.8) : 0.3;
      evidenceDetails.push(`not_applicable=${notApplicable}`);
    }
    if (evidenceScore === 0 && f.evidence.length > 0) {
      evidenceScore = 0.25;
      evidenceDetails.push(`attached_evidence=${f.evidence.length}`);
    }
    if (evidenceScore > 0) {
      reasons.push({
        feature: 'feedback_evidence',
        weight: KNOWLEDGE_RANKING_WEIGHTS.feedback_evidence,
        score: round3(evidenceScore),
        contribution: round3(evidenceScore * KNOWLEDGE_RANKING_WEIGHTS.feedback_evidence),
        detail: evidenceDetails.join(', '),
      });
    }

    // Correction chain & explicit status (retracted / superseded / refuted / active).
    const sortedAmenders = [...amenders].sort((a, b) => a.finding.created_at.localeCompare(b.finding.created_at));
    // The disposition describes the action on the referenced record. Only
    // direct amendments change this record's status; expose descendants for audit.
    const correctionChain: CorrectionEntry[] = [];
    const visited = new Set([f.id]);
    const queue = [f.id];
    for (const targetId of queue) {
      for (const a of amendersByTarget.get(targetId) ?? []) {
        const amendment = a.finding;
        if (visited.has(amendment.id)) continue;
        visited.add(amendment.id);
        queue.push(amendment.id);
        correctionChain.push({
          id: amendment.id, target_id: targetId, relation: classifyAmendment(a, targetId),
          content: amendment.content, conditions: amendment.conditions ?? amendment.feedback?.conditions ?? null,
          reason: amendment.feedback ? amendment.feedback.reason : (amendment.detail ?? null),
          member: a.member, created_at: amendment.created_at, disposition: amendment.feedback?.disposition ?? null,
        });
      }
    }
    correctionChain.sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
    const directRelations = new Set(sortedAmenders.map(a => classifyAmendment(a, f.id)));
    let correctionStatus: 'active' | 'retracted' | 'superseded' | 'refuted' = 'active';
    if (f.feedback?.disposition === 'retracted' || directRelations.has('retracted')) {
      correctionStatus = 'retracted';
    } else if (directRelations.has('superseded') || (!f.supersedes_id && f.feedback?.disposition === 'superseded')) {
      correctionStatus = 'superseded';
    } else if (directRelations.has('refuted')) {
      correctionStatus = 'refuted';
    }

    // 5. Recency & version applicability (10%).
    const createdMs = Date.parse(f.created_at);
    const goalDefinitionChanged = row.change.goal_definition_version !== row.goal.definition_version;
    let recencyVersionScore = 0;
    const rvDetails: string[] = [];
    if (Number.isFinite(createdMs)) {
      const ageDays = Math.max(0, (target.now.getTime() - createdMs) / 86_400_000);
      const recencyPart = Math.exp(-ageDays / 30) * 0.5;
      const versionPart =
        correctionStatus === 'retracted' ? 0.05 :
        correctionStatus === 'superseded' ? 0.15 :
        goalDefinitionChanged ? 0.25 : 0.5;
      recencyVersionScore = recencyPart + versionPart;
      rvDetails.push(`age=${ageDays.toFixed(1)}d`);
      if (goalDefinitionChanged) rvDetails.push('source_goal_definition_changed');
      if (correctionStatus !== 'active') rvDetails.push(`status=${correctionStatus}`);
    }
    if (recencyVersionScore > 0) {
      reasons.push({
        feature: 'recency_version',
        weight: KNOWLEDGE_RANKING_WEIGHTS.recency_version,
        score: round3(recencyVersionScore),
        contribution: round3(recencyVersionScore * KNOWLEDGE_RANKING_WEIGHTS.recency_version),
        detail: rvDetails.join(', '),
      });
    }

    const totalScore = round3(
      scopeScore * KNOWLEDGE_RANKING_WEIGHTS.scope_module +
      fpScore * KNOWLEDGE_RANKING_WEIGHTS.error_fingerprint +
      objScore * KNOWLEDGE_RANKING_WEIGHTS.objective_acceptance +
      evidenceScore * KNOWLEDGE_RANKING_WEIGHTS.feedback_evidence +
      recencyVersionScore * KNOWLEDGE_RANKING_WEIGHTS.recency_version,
    );

    const headSha = f.feedback?.head_sha ?? f.evidence.find(e => e.head_sha)?.head_sha ?? row.change.verification?.head_sha ?? null;

    return {
      ...f,
      change_title: row.change.title,
      member: row.member,
      agent_type: row.agent_type,
      source: 'agent_report' as const,
      amended_by: sortedAmenders.map(a => ({
        id: a.finding.id,
        refutes_id: a.finding.refutes_id,
        supersedes_id: a.finding.supersedes_id,
      })),
      relevance_score: totalScore,
      relevance_reasons: reasons,
      origin: {
        change_id: row.change.id,
        change_title: row.change.title,
        change_status: row.change.status,
        goal_id: row.goal.id,
        goal_definition_version: row.change.goal_definition_version,
        change_definition_version: row.change.definition_version,
        member: row.member,
        agent_type: row.agent_type,
        head_sha: headSha,
      },
      version_applicability: {
        change_definition_version: row.change.definition_version,
        goal_definition_version: row.change.goal_definition_version,
        current_goal_definition_version: row.goal.definition_version,
        goal_definition_changed: goalDefinitionChanged,
        head_sha: headSha,
      },
      correction_status: correctionStatus,
      correction_chain: correctionChain,
      use_summary: {
        adopted,
        not_applicable: notApplicable,
        retest,
        refuted: refutedUses,
        records: findingUses.slice(0, 10).map(u => ({
          id: u.id,
          change_id: u.change_id,
          member: u.member,
          outcome: u.outcome,
          rationale: u.rationale,
          created_at: u.created_at,
        })),
      },
      advisory_scope: 'conditional_evidence' as const,
    };
  });

  // Sort by relevance_score DESC, then created_at DESC, then id DESC for deterministic ordering.
  void byId;
  return ranked
    .sort((a, b) =>
      b.relevance_score - a.relevance_score ||
      b.created_at.localeCompare(a.created_at) ||
      b.id.localeCompare(a.id),
    )
    .slice(0, limit);
}

export async function queryRankedProjectKnowledge(
  db: QueryDatabase,
  actor: Actor,
  target: RankTarget,
  limit = 20,
) {
  const projectId = actor.account ? actor.account.project_id : target.goal.project_id;
  const rows = await db
    .select({
      finding: t.findings,
      change: t.changes,
      goal: t.goals,
      member: t.sessions.member,
      agent_type: t.sessions.agent_type,
    })
    .from(t.findings)
    .innerJoin(t.changes, and(eq(t.changes.id, t.findings.change_id), eq(t.changes.project_id, projectId)))
    .innerJoin(t.goals, and(eq(t.goals.id, t.changes.goal_id), eq(t.goals.project_id, projectId)))
    .innerJoin(t.sessions, eq(t.sessions.id, t.findings.session_id))
    .where(and(
      eq(t.findings.project_id, projectId),
      actor.account ? undefined : eq(t.findings.repo, actor.repo),
    ))
    .orderBy(desc(t.findings.created_at), desc(t.findings.id))
    .limit(500);

  const ids = rows.map(r => r.finding.id);
  const [uses, extraAmenders] = ids.length
    ? await Promise.all([
      db.select().from(t.findingFeedbackUses)
        .where(and(
          eq(t.findingFeedbackUses.project_id, projectId),
          actor.account ? undefined : eq(t.findingFeedbackUses.repo, actor.repo),
          inArray(t.findingFeedbackUses.finding_id, ids),
        ))
        .orderBy(desc(t.findingFeedbackUses.created_at)),
      db.select({
        finding: t.findings,
        change: t.changes,
        goal: t.goals,
        member: t.sessions.member,
        agent_type: t.sessions.agent_type,
      })
        .from(t.findings)
        .innerJoin(t.changes, and(eq(t.changes.id, t.findings.change_id), eq(t.changes.project_id, projectId)))
        .innerJoin(t.goals, and(eq(t.goals.id, t.changes.goal_id), eq(t.goals.project_id, projectId)))
        .innerJoin(t.sessions, eq(t.sessions.id, t.findings.session_id))
        .where(and(
          eq(t.findings.project_id, projectId),
          actor.account ? undefined : eq(t.findings.repo, actor.repo),
          or(inArray(t.findings.refutes_id, ids), inArray(t.findings.supersedes_id, ids)),
        )),
    ])
    : [[], []];

  const mergedMap = new Map<string, CandidateFindingRow>();
  for (const r of [...rows, ...extraAmenders]) mergedMap.set(r.finding.id, r);
  const ranked = rankProjectKnowledge(target, [...mergedMap.values()], uses, limit);

  return {
    findings: ranked,
    next_cursor: null as string | null,
    limit,
    ranking_mode: 'relevance' as const,
    ranking_weights: KNOWLEDGE_RANKING_WEIGHTS,
    candidate_pool_size: mergedMap.size,
  };
}
