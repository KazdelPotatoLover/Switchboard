import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { eq, inArray } from 'drizzle-orm';
import postgres, { type Row } from 'postgres';
import { z } from 'zod';
import { normalizeRepository } from '../auth/repo-normalize.js';
import { connectDatabase } from '../db/client.js';
import * as t from '../db/schema.js';

export const legacyMappingSchema = z.object({
  version: z.literal(1),
  projects: z.record(
    z.uuid(),
    z.object({
      owner_username: z.string().min(3).max(32),
      repo: z.string().min(1).max(300).optional(),
      member_usernames: z.array(z.string().min(3).max(32)).default([]),
    }).strict(),
  ),
  members: z.record(z.uuid(), z.record(z.string().min(1), z.string().min(3).max(32))).default({}),
}).strict();

export type LegacyMappingManifest = z.infer<typeof legacyMappingSchema>;

export type ImportReconciliationReport = {
  dry_run: boolean;
  source_counts: Record<string, number>;
  imported_counts: Record<string, number>;
  quarantined: { table: string; id: string; reason: string }[];
  excluded_by_policy: {
    legacy_tokens: string;
    legacy_web_sessions: string;
    legacy_planning_grants: string;
    legacy_mutation_requests: string;
  };
};

/**
 * Imports collaboration history from a read-only legacy database/schema copy into an accounts-mode
 * target database using an explicit owner/member mapping manifest.
 *
 * Per Section 6.1:
 * - Unmapped projects are quarantined (never silently assigned an owner).
 * - Unmapped authors keep read-only display labels with NULL user_id (zero permissions).
 * - Never inherits file tokens, web sessions, planning_agents grants, or mutation_requests cache.
 * - Closes legacy runtimes and releases active leases so new clients re-claim cleanly.
 */
export async function importLegacyDatabase(params: {
  sourceUrl: string;
  sourceSchema?: string;
  targetUrl: string;
  targetSchema?: string;
  manifest: LegacyMappingManifest;
  dryRun?: boolean;
}): Promise<ImportReconciliationReport> {
  const manifest = legacyMappingSchema.parse(params.manifest);
  const dryRun = Boolean(params.dryRun);
  const dst = connectDatabase(params.targetUrl, params.targetSchema);
  const nowIso = new Date().toISOString();

  const quarantined: { table: string; id: string; reason: string }[] = [];
  const sourceCounts: Record<string, number> = {};
  const importedCounts = {
    projects: 0,
    memberships: 0,
    milestones: 0,
    goals: 0,
    sessions: 0,
    changes: 0,
    change_dependencies: 0,
    change_sessions: 0,
    work_claims: 0,
    findings: 0,
    work_relations: 0,
    finding_feedback_uses: 0,
    decisions: 0,
    decision_impacts: 0,
    decision_reviews: 0,
  };

  try {
    // Load target users by normalized username so all mapped owners/members are verified up front.
    const dstUsers = await dst.db.select().from(t.users);
    const userByUsername = new Map(dstUsers.map(u => [u.username.toLowerCase(), u]));

    for (const [projId, cfg] of Object.entries(manifest.projects)) {
      const owner = userByUsername.get(cfg.owner_username.toLowerCase());
      if (!owner || owner.status !== 'active') {
        throw new Error(`Mapped owner "${cfg.owner_username}" for project ${projId} does not exist or is disabled in target database`);
      }
      for (const m of cfg.member_usernames) {
        const u = userByUsername.get(m.toLowerCase());
        if (!u || u.status !== 'active') {
          throw new Error(`Mapped member "${m}" for project ${projId} does not exist or is disabled in target database`);
        }
      }
    }

    // Read all source tables using plain postgres queries (works on 008-era legacy DBs lacking 009/010 columns!).
    const srcClient = postgres(params.sourceUrl, {
      max: 1,
      onnotice: () => {},
      ...(params.sourceSchema ? { connection: { search_path: params.sourceSchema } } : {}),
    });

    try {
      const [
        srcProjects,
        srcMilestones,
        srcGoals,
        srcSessions,
        srcChanges,
        srcDeps,
        srcChangeSessions,
        srcClaims,
        srcFindings,
        srcRelations,
        srcUses,
        srcDecisions,
        srcImpacts,
        srcReviews,
      ] = await Promise.all([
        srcClient`SELECT * FROM projects`,
        srcClient`SELECT * FROM milestones`,
        srcClient`SELECT * FROM goals`,
        srcClient`SELECT * FROM sessions`,
        srcClient`SELECT * FROM changes`,
        srcClient`SELECT * FROM change_dependencies`,
        srcClient`SELECT * FROM change_sessions`,
        srcClient`SELECT * FROM work_claims`,
        srcClient`SELECT * FROM findings`,
        srcClient`SELECT * FROM work_relations`,
        srcClient`SELECT * FROM finding_feedback_uses`,
        srcClient`SELECT * FROM decisions`,
        srcClient`SELECT * FROM decision_impacts`,
        srcClient`SELECT * FROM decision_reviews`,
      ]);

      if ([srcProjects,srcGoals,srcChanges].some(rows=>rows.some(row=>row.trash_id))) {
        throw new Error('源库包含回收站记录；旧版导入工具不能安全保留删除状态，已停止导入。');
      }
      sourceCounts.projects = srcProjects.length;
      sourceCounts.milestones = srcMilestones.length;
      sourceCounts.goals = srcGoals.length;
      sourceCounts.sessions = srcSessions.length;
      sourceCounts.changes = srcChanges.length;
      sourceCounts.change_dependencies = srcDeps.length;
      sourceCounts.change_sessions = srcChangeSessions.length;
      sourceCounts.work_claims = srcClaims.length;
      sourceCounts.findings = srcFindings.length;
      sourceCounts.work_relations = srcRelations.length;
      sourceCounts.finding_feedback_uses = srcUses.length;
      sourceCounts.decisions = srcDecisions.length;
      sourceCounts.decision_impacts = srcImpacts.length;
      sourceCounts.decision_reviews = srcReviews.length;

      // Classify projects: mapped vs quarantined
      const importedProjectIds = new Set<string>();
      for (const p of srcProjects) {
        const id = String(p.id);
        if (!manifest.projects[id]) {
          quarantined.push({ table: 'projects', id, reason: 'missing_owner_mapping' });
        } else {
          importedProjectIds.add(id);
        }
      }

      const goalProject = new Map<string, string>();
      const validGoals: Row[] = [];
      for (const g of srcGoals) {
        const gid = String(g.id);
        const pid = String(g.project_id);
        if (!importedProjectIds.has(pid)) {
          quarantined.push({ table: 'goals', id: gid, reason: 'unmapped_project' });
          continue;
        }
        goalProject.set(gid, pid);
        validGoals.push(g);
      }

      const changeProject = new Map<string, string>();
      const validChanges: Row[] = [];
      for (const c of srcChanges) {
        const cid = String(c.id);
        const pid = goalProject.get(String(c.goal_id));
        if (!pid) {
          quarantined.push({ table: 'changes', id: cid, reason: 'orphan_or_unmapped_goal' });
          continue;
        }
        changeProject.set(cid, pid);
        validChanges.push(c);
      }

      const validMilestones = srcMilestones.filter(m => {
        if (!importedProjectIds.has(String(m.project_id))) {
          quarantined.push({ table: 'milestones', id: String(m.id), reason: 'unmapped_project' });
          return false;
        }
        return true;
      });

      const validDeps = srcDeps.filter(d => {
        const p1 = changeProject.get(String(d.change_id));
        const p2 = changeProject.get(String(d.depends_on_id));
        if (!p1 || !p2 || p1 !== p2) {
          quarantined.push({ table: 'change_dependencies', id: `${d.change_id}->${d.depends_on_id}`, reason: p1 !== p2 ? 'cross_project_dependency' : 'unmapped_change' });
          return false;
        }
        return true;
      });

      // Map sessions to their single provable project (or split/quarantine if cross-project)
      const sessionProjects = new Map<string, Set<string>>();
      const addSessionProj = (sid: string, pid: string) => {
        const set = sessionProjects.get(sid) ?? new Set<string>();
        set.add(pid);
        sessionProjects.set(sid, set);
      };
      for (const cs of srcChangeSessions) {
        const pid = changeProject.get(String(cs.change_id));
        if (pid) addSessionProj(String(cs.session_id), pid);
      }
      for (const f of srcFindings) {
        const pid = changeProject.get(String(f.change_id));
        if (pid) addSessionProj(String(f.session_id), pid);
      }
      for (const cl of srcClaims) {
        const pid = changeProject.get(String(cl.change_id));
        if (pid) addSessionProj(String(cl.session_id), pid);
      }

      const validSessionProject = new Map<string, string>();
      const validSessions: Row[] = [];
      for (const s of srcSessions) {
        const sid = String(s.id);
        const projs = sessionProjects.get(sid);
        if (!projs || projs.size === 0) {
          quarantined.push({ table: 'sessions', id: sid, reason: 'unreferenced_or_unmapped_session' });
          continue;
        }
        if (projs.size > 1) {
          quarantined.push({ table: 'sessions', id: sid, reason: 'cross_project_session' });
          continue;
        }
        const [pid] = [...projs];
        validSessionProject.set(sid, pid!);
        validSessions.push(s);
      }

      const findingProject = new Map<string, string>();
      const validFindings: Row[] = [];
      for (const f of srcFindings) {
        const fid = String(f.id);
        const pid = changeProject.get(String(f.change_id));
        const spid = validSessionProject.get(String(f.session_id));
        if (!pid || spid !== pid) {
          quarantined.push({ table: 'findings', id: fid, reason: 'unmapped_or_cross_project_session' });
          continue;
        }
        findingProject.set(fid, pid);
        validFindings.push(f);
      }
      // Check finding self-references stay within same project
      const cleanFindings = validFindings.filter(f => {
        const pid = findingProject.get(String(f.id))!;
        if (f.refutes_id && findingProject.get(String(f.refutes_id)) !== pid) {
          quarantined.push({ table: 'findings', id: String(f.id), reason: 'cross_project_refutes' });
          return false;
        }
        if (f.supersedes_id && findingProject.get(String(f.supersedes_id)) !== pid) {
          quarantined.push({ table: 'findings', id: String(f.id), reason: 'cross_project_supersedes' });
          return false;
        }
        return true;
      });
      const cleanFindingIds = new Set(cleanFindings.map(f => String(f.id)));

      const decisionProject = new Map<string, string>();
      const decisionImpactsByDecision = new Map<string, Row[]>();
      for (const di of srcImpacts) {
        const did = String(di.decision_id);
        const list = decisionImpactsByDecision.get(did) ?? [];
        list.push(di);
        decisionImpactsByDecision.set(did, list);
      }
      const validDecisions: Row[] = [];
      for (const d of srcDecisions) {
        const did = String(d.id);
        const imps = decisionImpactsByDecision.get(did) ?? [];
        const pids = new Set(imps.map(i => changeProject.get(String(i.change_id))).filter(Boolean) as string[]);
        if (pids.size !== 1) {
          quarantined.push({ table: 'decisions', id: did, reason: pids.size === 0 ? 'orphan_or_unmapped_decision' : 'cross_project_decision' });
          continue;
        }
        const [pid] = [...pids];
        decisionProject.set(did, pid!);
        validDecisions.push(d);
      }

      const validRelations = srcRelations.filter(r => {
        const p1 = changeProject.get(String(r.from_change_id));
        const p2 = changeProject.get(String(r.to_change_id));
        if (!p1 || !p2 || p1 !== p2) {
          quarantined.push({ table: 'work_relations', id: String(r.id), reason: 'cross_project_or_unmapped_relation' });
          return false;
        }
        return true;
      });

      const validUses = srcUses.filter(u => {
        const pc = changeProject.get(String(u.change_id));
        const pf = findingProject.get(String(u.finding_id));
        const ps = validSessionProject.get(String(u.session_id));
        if (!pc || pc !== pf || pc !== ps || !cleanFindingIds.has(String(u.finding_id))) {
          quarantined.push({ table: 'finding_feedback_uses', id: String(u.id), reason: 'cross_project_or_unmapped_feedback_use' });
          return false;
        }
        return true;
      });

      const resolveUserId = (projectId: string, legacyMember: string | null | undefined): string | null => {
        if (!legacyMember) return null;
        const mappedUsername = manifest.members[projectId]?.[legacyMember];
        if (!mappedUsername) return null;
        return userByUsername.get(mappedUsername.toLowerCase())?.id ?? null;
      };

      if (dryRun) {
        importedCounts.projects = importedProjectIds.size;
        importedCounts.milestones = validMilestones.length;
        importedCounts.goals = validGoals.length;
        importedCounts.sessions = validSessions.length;
        importedCounts.changes = validChanges.length;
        importedCounts.change_dependencies = validDeps.length;
        importedCounts.findings = cleanFindings.length;
        importedCounts.work_relations = validRelations.length;
        importedCounts.finding_feedback_uses = validUses.length;
        importedCounts.decisions = validDecisions.length;
        return {
          dry_run: true,
          source_counts: sourceCounts,
          imported_counts: importedCounts,
          quarantined,
          excluded_by_policy: {
            legacy_tokens: 'excluded (issue fresh per-project Agent credentials after import)',
            legacy_web_sessions: 'excluded (users sign in with new accounts)',
            legacy_planning_grants: 'excluded (re-grant explicitly per credential if needed)',
            legacy_mutation_requests: 'excluded (do not replay stale idempotency responses)',
          },
        };
      }

      // Execute atomic import into target database.
      await dst.db.transaction(async tx => {
        for (const p of srcProjects) {
          const pid = String(p.id);
          const cfg = manifest.projects[pid];
          if (!cfg) continue;
          const owner = userByUsername.get(cfg.owner_username.toLowerCase())!;
          const rawRepo = cfg.repo ?? (typeof p.repo === 'string' && p.repo.trim() ? p.repo : null);
          const normalizedRepo = rawRepo ? normalizeRepository(rawRepo) : null;
          const inserted = await tx.insert(t.projects).values({
            id: pid,
            repo: normalizedRepo ?? '',
            repo_normalized: normalizedRepo,
            repo_binding_version: normalizedRepo ? 1 : 0,
            authz_version: 1,
            title: String(p.title),
            description: String(p.description ?? ''),
            state: String(p.state ?? 'active'),
            planning_agents: [], // Never inherit legacy planning_agents grants
            is_default: false,
            version: Number(p.version ?? 1),
            created_by_user_id: owner.id,
            created_at: new Date(p.created_at).toISOString(),
            updated_at: nowIso,
          }).onConflictDoNothing().returning({ id: t.projects.id });
          if (inserted.length) importedCounts.projects++;

          // Ensure owner membership exists
          const [existingOwner] = await tx.select().from(t.projectMemberships)
            .where(eq(t.projectMemberships.project_id, pid));
          if (!existingOwner) {
            await tx.insert(t.projectMemberships).values({
              id: randomUUID(),
              project_id: pid,
              user_id: owner.id,
              role: 'owner',
              joined_at: nowIso,
            });
            importedCounts.memberships++;
          }
          for (const memberUsername of cfg.member_usernames) {
            const u = userByUsername.get(memberUsername.toLowerCase())!;
            if (u.id === owner.id) continue;
            const res = await tx.insert(t.projectMemberships).values({
              id: randomUUID(),
              project_id: pid,
              user_id: u.id,
              role: 'member',
              joined_at: nowIso,
            }).onConflictDoNothing().returning({ id: t.projectMemberships.id });
            if (res.length) importedCounts.memberships++;
          }
        }

        for (const m of validMilestones) {
          const res = await tx.insert(t.milestones).values({
            id: String(m.id),
            repo: normalizeRepository(String(m.repo)),
            project_id: String(m.project_id),
            title: String(m.title),
            due_date: m.due_date ? String(m.due_date) : null,
            state: String(m.state),
            version: Number(m.version ?? 1),
            created_at: new Date(m.created_at).toISOString(),
          }).onConflictDoNothing().returning({ id: t.milestones.id });
          if (res.length) importedCounts.milestones++;
        }

        for (const g of validGoals) {
          const pid = String(g.project_id);
          const res = await tx.insert(t.goals).values({
            id: String(g.id),
            repo: normalizeRepository(String(g.repo)),
            project_id: pid,
            milestone_id: g.milestone_id ? String(g.milestone_id) : null,
            title: String(g.title),
            objective: String(g.objective),
            acceptance: g.acceptance as string[],
            created_by: String(g.created_by),
            created_by_user_id: resolveUserId(pid, g.created_by ? String(g.created_by) : null),
            plan_state: String(g.plan_state ?? 'ready'),
            priority: Number(g.priority ?? 2),
            rank: Number(g.rank ?? 0),
            due_date: g.due_date ? String(g.due_date) : null,
            owner: g.owner ? String(g.owner) : null,
            kind: String(g.kind ?? 'requirement'),
            version: Number(g.version ?? 1),
            definition_version: Number(g.definition_version ?? 1),
            origin_source: g.origin_source ? String(g.origin_source) : null,
            origin_member: g.origin_member ? String(g.origin_member) : null,
            origin_user_id: resolveUserId(pid, g.origin_member ? String(g.origin_member) : null),
            conversation_key: g.conversation_key ? String(g.conversation_key) : null,
            intent_key: g.intent_key ? String(g.intent_key) : null,
            model_name: g.model_name ? String(g.model_name) : null,
            created_at: new Date(g.created_at).toISOString(),
          }).onConflictDoNothing().returning({ id: t.goals.id });
          if (res.length) importedCounts.goals++;
        }

        for (const s of validSessions) {
          const sid = String(s.id);
          const pid = validSessionProject.get(sid)!;
          const res = await tx.insert(t.sessions).values({
            id: sid,
            repo: normalizeRepository(String(s.repo)),
            project_id: pid,
            user_id: resolveUserId(pid, String(s.member)),
            member: String(s.member),
            agent_type: String(s.agent_type),
            model_name: s.model_name ? String(s.model_name) : null,
            created_at: new Date(s.created_at).toISOString(),
            last_seen_at: new Date(s.last_seen_at).toISOString(),
          }).onConflictDoNothing().returning({ id: t.sessions.id });
          if (res.length) importedCounts.sessions++;
        }

        for (const c of validChanges) {
          const cid = String(c.id);
          const pid = changeProject.get(cid)!;
          const res = await tx.insert(t.changes).values({
            id: cid,
            repo: normalizeRepository(String(c.repo)),
            project_id: pid,
            goal_id: String(c.goal_id),
            title: String(c.title),
            status: String(c.status),
            created_by: String(c.created_by),
            created_by_user_id: resolveUserId(pid, String(c.created_by)),
            model_name: c.model_name ? String(c.model_name) : null,
            version: Number(c.version ?? 1),
            likely_scope: c.likely_scope as string[],
            error_fingerprints: c.error_fingerprints as string[],
            branch: c.branch ? String(c.branch) : null,
            summary: String(c.summary),
            verification: (c.verification ?? null) as never,
            pr_url: c.pr_url ? String(c.pr_url) : null,
            lifecycle: String(c.lifecycle ?? 'managed'),
            task_acceptance: (c.task_acceptance ?? []) as string[],
            goal_criteria_indices: (c.goal_criteria_indices ?? []) as number[],
            definition_version: Number(c.definition_version ?? 1),
            goal_definition_version: Number(c.goal_definition_version ?? 1),
            claim_epoch: Number(c.claim_epoch ?? 0),
            created_at: new Date(c.created_at).toISOString(),
            updated_at: new Date(c.updated_at).toISOString(),
          }).onConflictDoNothing().returning({ id: t.changes.id });
          if (res.length) importedCounts.changes++;
        }

        for (const d of validDeps) {
          const pid = changeProject.get(String(d.change_id))!;
          const res = await tx.insert(t.dependencies).values({
            project_id: pid,
            change_id: String(d.change_id),
            depends_on_id: String(d.depends_on_id),
          }).onConflictDoNothing().returning({ change_id: t.dependencies.change_id });
          if (res.length) importedCounts.change_dependencies++;
        }

        for (const cs of srcChangeSessions) {
          const pid = changeProject.get(String(cs.change_id));
          if (!pid || validSessionProject.get(String(cs.session_id)) !== pid) continue;
          const res = await tx.insert(t.changeSessions).values({
            project_id: pid,
            change_id: String(cs.change_id),
            session_id: String(cs.session_id),
          }).onConflictDoNothing().returning({ change_id: t.changeSessions.change_id });
          if (res.length) importedCounts.change_sessions++;
        }

        // Historical claims are imported with any active leases released (release_reason = 'legacy_import').
        for (const cl of srcClaims) {
          const pid = changeProject.get(String(cl.change_id));
          if (!pid || validSessionProject.get(String(cl.session_id)) !== pid) continue;
          const res = await tx.insert(t.claims).values({
            id: String(cl.id),
            repo: normalizeRepository(String(cl.repo)),
            project_id: pid,
            change_id: String(cl.change_id),
            session_id: String(cl.session_id),
            member: String(cl.member),
            user_id: resolveUserId(pid, String(cl.member)),
            epoch: Number(cl.epoch),
            expires_at: new Date(cl.expires_at).toISOString(),
            released_at: cl.released_at ? new Date(cl.released_at).toISOString() : nowIso,
            release_reason: cl.released_at ? (cl.release_reason ? String(cl.release_reason) : null) : 'legacy_import',
            created_at: new Date(cl.created_at).toISOString(),
          }).onConflictDoNothing().returning({ id: t.claims.id });
          if (res.length) importedCounts.work_claims++;
        }

        // Insert findings in chronological order so refutes_id/supersedes_id parents exist first.
        const sortedFindings = [...cleanFindings].sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime());
        for (const f of sortedFindings) {
          const pid = findingProject.get(String(f.id))!;
          const res = await tx.insert(t.findings).values({
            id: String(f.id),
            repo: normalizeRepository(String(f.repo)),
            project_id: pid,
            change_id: String(f.change_id),
            session_id: String(f.session_id),
            author_user_id: null,
            kind: String(f.kind),
            content: String(f.content),
            confidence: Number(f.confidence),
            detail: f.detail ? String(f.detail) : null,
            conditions: f.conditions ? String(f.conditions) : null,
            evidence: (f.evidence ?? []) as never,
            refutes_id: f.refutes_id ? String(f.refutes_id) : null,
            supersedes_id: f.supersedes_id ? String(f.supersedes_id) : null,
            feedback: (f.feedback ?? null) as never,
            model_name: f.model_name ? String(f.model_name) : null,
            created_at: new Date(f.created_at).toISOString(),
          }).onConflictDoNothing().returning({ id: t.findings.id });
          if (res.length) importedCounts.findings++;
        }

        const sortedRelations = [...validRelations].sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime());
        for (const r of sortedRelations) {
          const pid = changeProject.get(String(r.from_change_id))!;
          const res = await tx.insert(t.workRelations).values({
            id: String(r.id),
            repo: normalizeRepository(String(r.repo)),
            project_id: pid,
            from_change_id: String(r.from_change_id),
            to_change_id: String(r.to_change_id),
            member: String(r.member),
            user_id: resolveUserId(pid, String(r.member)),
            relation: String(r.relation),
            rationale: String(r.rationale),
            evidence: (r.evidence ?? []) as never,
            status: String(r.status),
            report_source: String(r.report_source ?? 'agent_report'),
            from_version: r.from_version ? Number(r.from_version) : null,
            to_version: r.to_version ? Number(r.to_version) : null,
            from_scope_hash: r.from_scope_hash ? String(r.from_scope_hash) : null,
            to_scope_hash: r.to_scope_hash ? String(r.to_scope_hash) : null,
            supersedes_id: r.supersedes_id ? String(r.supersedes_id) : null,
            model_name: r.model_name ? String(r.model_name) : null,
            created_at: new Date(r.created_at).toISOString(),
          }).onConflictDoNothing().returning({ id: t.workRelations.id });
          if (res.length) importedCounts.work_relations++;
        }

        for (const u of validUses) {
          const pid = changeProject.get(String(u.change_id))!;
          const res = await tx.insert(t.findingFeedbackUses).values({
            id: String(u.id),
            repo: normalizeRepository(String(u.repo)),
            project_id: pid,
            change_id: String(u.change_id),
            session_id: String(u.session_id),
            finding_id: String(u.finding_id),
            member: String(u.member),
            user_id: resolveUserId(pid, String(u.member)),
            outcome: String(u.outcome),
            rationale: String(u.rationale),
            evidence: (u.evidence ?? []) as never,
            report_source: String(u.report_source ?? 'agent_report'),
            model_name: u.model_name ? String(u.model_name) : null,
            created_at: new Date(u.created_at).toISOString(),
          }).onConflictDoNothing().returning({ id: t.findingFeedbackUses.id });
          if (res.length) importedCounts.finding_feedback_uses++;
        }

        for (const d of validDecisions) {
          const pid = decisionProject.get(String(d.id))!;
          const res = await tx.insert(t.decisions).values({
            id: String(d.id),
            repo: normalizeRepository(String(d.repo)),
            project_id: pid,
            question: String(d.question),
            context: String(d.context),
            category: String(d.category),
            urgency: String(d.urgency),
            status: String(d.status),
            authority: String(d.authority ?? 'within_goal'),
            review_round: Number(d.review_round ?? 1),
            review_epoch: Number(d.review_epoch ?? 1),
            round_deadline_at: d.round_deadline_at ? new Date(d.round_deadline_at).toISOString() : null,
            deferred_reason: d.deferred_reason ? String(d.deferred_reason) : null,
            options: d.options as never,
            recommendation: d.recommendation ? String(d.recommendation) : null,
            raised_by: String(d.raised_by),
            raised_by_user_id: resolveUserId(pid, String(d.raised_by)),
            option_id: d.option_id ? String(d.option_id) : null,
            resolution: d.resolution ? String(d.resolution) : null,
            resolved_by: d.resolved_by ? String(d.resolved_by) : null,
            resolved_by_user_id: resolveUserId(pid, d.resolved_by ? String(d.resolved_by) : null),
            resolved_at: d.resolved_at ? new Date(d.resolved_at).toISOString() : null,
            version: Number(d.version ?? 1),
            created_at: new Date(d.created_at).toISOString(),
          }).onConflictDoNothing().returning({ id: t.decisions.id });
          if (res.length) importedCounts.decisions++;
        }

        for (const di of srcImpacts) {
          const pid = decisionProject.get(String(di.decision_id));
          if (!pid || changeProject.get(String(di.change_id)) !== pid) continue;
          const res = await tx.insert(t.decisionImpacts).values({
            project_id: pid,
            decision_id: String(di.decision_id),
            change_id: String(di.change_id),
          }).onConflictDoNothing().returning({ decision_id: t.decisionImpacts.decision_id });
          if (res.length) importedCounts.decision_impacts++;
        }

        for (const dr of srcReviews) {
          const pid = decisionProject.get(String(dr.decision_id));
          if (!pid || changeProject.get(String(dr.change_id)) !== pid || validSessionProject.get(String(dr.session_id)) !== pid) continue;
          const res = await tx.insert(t.decisionReviews).values({
            id: String(dr.id),
            repo: normalizeRepository(String(dr.repo)),
            project_id: pid,
            decision_id: String(dr.decision_id),
            review_epoch: Number(dr.review_epoch),
            review_round: Number(dr.review_round),
            change_id: String(dr.change_id),
            session_id: String(dr.session_id),
            member: String(dr.member),
            user_id: resolveUserId(pid, String(dr.member)),
            stance: String(dr.stance),
            option_id: dr.option_id ? String(dr.option_id) : null,
            rationale: String(dr.rationale),
            evidence: dr.evidence as never,
            model_name: dr.model_name ? String(dr.model_name) : null,
            created_at: new Date(dr.created_at).toISOString(),
          }).onConflictDoNothing().returning({ id: t.decisionReviews.id });
          if (res.length) importedCounts.decision_reviews++;
        }

        // Audit record for every imported project
        if (importedProjectIds.size) {
          const ids = [...importedProjectIds];
          const projects = await tx.select({ id: t.projects.id }).from(t.projects).where(inArray(t.projects.id, ids));
          for (const p of projects) {
            await tx.insert(t.auditEvents).values({
              id: randomUUID(),
              actor_label: 'legacy-import-cli',
              project_id: p.id,
              action: 'migration.legacy_imported',
              target_type: 'project',
              target_id: p.id,
              outcome: 'success',
              metadata: { quarantined_count: quarantined.length },
              created_at: nowIso,
            });
          }
        }
      });

      return {
        dry_run: false,
        source_counts: sourceCounts,
        imported_counts: importedCounts,
        quarantined,
        excluded_by_policy: {
          legacy_tokens: 'excluded (issue fresh per-project Agent credentials after import)',
          legacy_web_sessions: 'excluded (users sign in with new accounts)',
          legacy_planning_grants: 'excluded (re-grant explicitly per credential if needed)',
          legacy_mutation_requests: 'excluded (do not replay stale idempotency responses)',
        },
      };
    } finally {
      await srcClient.end();
    }
  } finally {
    await dst.client.end();
  }
}

async function main() {
  const args = process.argv.slice(2);
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (!a.startsWith('--')) continue;
    const key = a.slice(2);
    const next = args[i + 1];
    if (!next || next.startsWith('--')) flags[key] = true;
    else { flags[key] = next; i++; }
  }
  const sourceUrl = typeof flags['source-url'] === 'string' ? flags['source-url'] : '';
  const targetUrl = typeof flags['target-url'] === 'string' ? flags['target-url'] : (process.env.DATABASE_URL ?? '');
  const mapPath = typeof flags.map === 'string' ? flags.map : '';
  if (!sourceUrl || !targetUrl || !mapPath) {
    console.log('Usage: node dist/src/cli/import-legacy.js --source-url <pg-url> --target-url <pg-url> --map <mapping.json> [--source-schema <name>] [--target-schema <name>] [--dry-run]');
    process.exit(1);
  }
  const manifest = legacyMappingSchema.parse(JSON.parse(readFileSync(mapPath, 'utf8')));
  const report = await importLegacyDatabase({
    sourceUrl,
    sourceSchema: typeof flags['source-schema'] === 'string' ? flags['source-schema'] : undefined,
    targetUrl,
    targetSchema: typeof flags['target-schema'] === 'string' ? flags['target-schema'] : undefined,
    manifest,
    dryRun: Boolean(flags['dry-run']),
  });
  console.log(JSON.stringify(report, null, 2));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch(err => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
