import { randomBytes, randomUUID } from 'node:crypto';
import { and, desc, eq, gt, inArray, isNull, sql } from 'drizzle-orm';
import type { Database, QueryDatabase } from '../db/client.js';
import * as t from '../db/schema.js';
import { DomainError, type Actor } from '../domain/contracts.js';
import { publish } from '../domain/reliability.js';
import {
  normalizeUsername,
  recordAudit,
  sha256Hex,
  terminateUserProjectRuntimesAndClaims,
} from './accounts.js';
import { normalizeRepository } from './repo-normalize.js';

const INVITATION_DEFAULT_DAYS = 7;
const CREDENTIAL_DEFAULT_DAYS = 90;
const TRANSFER_EXPIRY_MS = 24 * 3600 * 1000;

export type ProjectListItem = {
  id: string;
  title: string;
  description: string;
  state: string;
  version: number;
  repo: string;
  repo_normalized: string | null;
  repo_binding_version: number;
  authz_version: number;
  created_at: string;
  updated_at: string;
  role: 'owner' | 'member';
  membership_id: string;
  member_count: number;
  pending_transfer_to_user_id: string | null;
};

export type CredentialMetadata = {
  id: string;
  project_id: string;
  membership_id: string;
  user_id: string;
  username: string;
  display_name: string;
  label: string;
  public_id: string;
  token_last4: string;
  repo_binding_version: number;
  can_plan: boolean;
  created_at: string;
  expires_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
  revoke_reason: string | null;
  status: 'active' | 'expired' | 'revoked';
};

export class ProjectAccessService {
  constructor(
    public db: Database,
    private instanceId: string,
    private clock: () => Date = () => new Date(),
  ) {}

  private now(): Date { return this.clock(); }
  private nowIso(): string { return this.clock().toISOString(); }

  private async lockProject(db: QueryDatabase, projectId: string) {
    await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${projectId}, 0))`);
  }

  private async loadActiveMembership(db: QueryDatabase, userId: string, projectId: string) {
    const [row] = await db
      .select({
        project: t.projects,
        membership: t.projectMemberships,
        user: t.users,
      })
      .from(t.projectMemberships)
      .innerJoin(t.projects, eq(t.projects.id, t.projectMemberships.project_id))
      .innerJoin(t.users, eq(t.users.id, t.projectMemberships.user_id))
      .where(and(
        eq(t.projectMemberships.project_id, projectId),
        eq(t.projectMemberships.user_id, userId),
        isNull(t.projectMemberships.left_at),
        eq(t.users.status, 'active'),
      ));
    if (!row) {
      // Uniform 404 hides existence of projects the user is not a member of.
      throw new DomainError('PROJECT_NOT_FOUND', 'Project was not found', 404);
    }
    return row;
  }

  async resolveWebActorForProject(userId: string, projectId: string): Promise<Actor> {
    const row = await this.loadActiveMembership(this.db, userId, projectId);
    const role = row.membership.role as 'owner' | 'member';
    return {
      member: row.user.username,
      role: 'human',
      repo: row.project.repo_normalized ?? row.project.repo ?? '',
      account: {
        mode: 'accounts',
        instance_id: this.instanceId,
        user_id: row.user.id,
        username: row.user.username,
        display_name: row.user.display_name,
        project_id: row.project.id,
        membership_id: row.membership.id,
        project_role: role,
        principal_type: 'web_user',
        can_plan: role === 'owner',
        repo_binding_version: row.project.repo_binding_version,
        authz_version: row.project.authz_version,
      },
    };
  }

  async listProjectsForUser(userId: string): Promise<{ owned: ProjectListItem[]; joined: ProjectListItem[]; projects: ProjectListItem[] }> {
    const rows = await this.db
      .select({
        project: t.projects,
        membership: t.projectMemberships,
      })
      .from(t.projectMemberships)
      .innerJoin(t.projects, eq(t.projects.id, t.projectMemberships.project_id))
      .where(and(
        eq(t.projectMemberships.user_id, userId),
        isNull(t.projectMemberships.left_at),
      ))
      .orderBy(desc(t.projects.updated_at), t.projects.id);

    const projectIds = rows.map(r => r.project.id);
    const counts = projectIds.length
      ? await this.db
        .select({
          project_id: t.projectMemberships.project_id,
          count: sql<number>`count(*)::int`,
        })
        .from(t.projectMemberships)
        .where(and(
          inArray(t.projectMemberships.project_id, projectIds),
          isNull(t.projectMemberships.left_at),
        ))
        .groupBy(t.projectMemberships.project_id)
      : [];
    const countMap = new Map(counts.map(c => [c.project_id, c.count]));

    const items: ProjectListItem[] = rows.map(r => ({
      id: r.project.id,
      title: r.project.title,
      description: r.project.description,
      state: r.project.state,
      version: r.project.version,
      repo: r.project.repo_normalized ?? r.project.repo,
      repo_normalized: r.project.repo_normalized,
      repo_binding_version: r.project.repo_binding_version,
      authz_version: r.project.authz_version,
      created_at: r.project.created_at,
      updated_at: r.project.updated_at,
      role: r.membership.role as 'owner' | 'member',
      membership_id: r.membership.id,
      member_count: countMap.get(r.project.id) ?? 1,
      pending_transfer_to_user_id: r.project.pending_transfer_to_user_id,
    }));

    return {
      owned: items.filter(i => i.role === 'owner'),
      joined: items.filter(i => i.role === 'member'),
      projects: items,
    };
  }

  async createProject(
    userId: string,
    username: string,
    params: { title: string; description?: string; repo?: string | null },
    requestId?: string,
  ) {
    const title = params.title.trim();
    if (!title || title.length > 200) {
      throw new DomainError('VALIDATION_ERROR', 'Project title must be 1-200 characters', 400);
    }
    const description = (params.description ?? '').trim().slice(0, 2000);
    const normalizedRepo = params.repo && params.repo.trim() ? normalizeRepository(params.repo) : null;
    const nowIso = this.nowIso();

    return this.db.transaction(async db => {
      const projectId = randomUUID();
      const membershipId = randomUUID();
      const [project] = await db.insert(t.projects).values({
        id: projectId,
        repo: normalizedRepo ?? '',
        repo_normalized: normalizedRepo,
        repo_binding_version: normalizedRepo ? 1 : 0,
        authz_version: 1,
        title,
        description,
        state: 'active',
        planning_agents: [],
        is_default: false,
        version: 1,
        created_by_user_id: userId,
        created_at: nowIso,
        updated_at: nowIso,
      }).returning();

      const [membership] = await db.insert(t.projectMemberships).values({
        id: membershipId,
        project_id: projectId,
        user_id: userId,
        role: 'owner',
        joined_at: nowIso,
      }).returning();

      await recordAudit(db, {
        actorUserId: userId,
        actorLabel: username,
        projectId,
        action: 'project.created',
        targetType: 'project',
        targetId: projectId,
        outcome: 'success',
        requestId,
        metadata: { repo_bound: Boolean(normalizedRepo) },
        nowIso,
      });

      return {
        project: {
          ...project!,
          role: 'owner' as const,
          membership_id: membership!.id,
          member_count: 1,
        },
      };
    });
  }

  async getProjectDetail(userId: string, projectId: string) {
    const row = await this.loadActiveMembership(this.db, userId, projectId);
    const [countRow] = await this.db
      .select({ count: sql<number>`count(*)::int` })
      .from(t.projectMemberships)
      .where(and(eq(t.projectMemberships.project_id, projectId), isNull(t.projectMemberships.left_at)));
    return {
      project: {
        id: row.project.id,
        title: row.project.title,
        description: row.project.description,
        state: row.project.state,
        version: row.project.version,
        repo: row.project.repo_normalized ?? row.project.repo,
        repo_normalized: row.project.repo_normalized,
        repo_binding_version: row.project.repo_binding_version,
        authz_version: row.project.authz_version,
        created_at: row.project.created_at,
        updated_at: row.project.updated_at,
        role: row.membership.role as 'owner' | 'member',
        membership_id: row.membership.id,
        member_count: countRow?.count ?? 1,
        pending_transfer_to_user_id: row.project.pending_transfer_to_user_id,
      },
    };
  }

  async updateProject(
    userId: string,
    projectId: string,
    params: { title?: string; description?: string; expectedVersion: number },
    requestId?: string,
  ) {
    const nowIso = this.nowIso();
    return this.db.transaction(async db => {
      await this.lockProject(db, projectId);
      const { project, membership, user } = await this.loadActiveMembership(db, userId, projectId);
      if (membership.role !== 'owner') {
        throw new DomainError('FORBIDDEN', 'Only the project owner can update project settings', 403);
      }
      if (project.version !== params.expectedVersion) {
        throw new DomainError('STALE_VERSION', `Refresh project; current version is ${project.version}`, 409);
      }
      const nextTitle = params.title !== undefined ? params.title.trim() : project.title;
      if (!nextTitle || nextTitle.length > 200) {
        throw new DomainError('VALIDATION_ERROR', 'Project title must be 1-200 characters', 400);
      }
      const nextDesc = params.description !== undefined ? params.description.trim().slice(0, 2000) : project.description;

      const [updated] = await db.update(t.projects).set({
        title: nextTitle,
        description: nextDesc,
        version: project.version + 1,
        updated_at: nowIso,
      }).where(eq(t.projects.id, projectId)).returning();

      await recordAudit(db, {
        actorUserId: user.id,
        actorLabel: user.username,
        projectId,
        action: 'project.updated',
        targetType: 'project',
        targetId: projectId,
        outcome: 'success',
        requestId,
        nowIso,
      });
      return { project: updated! };
    });
  }

  async bindRepository(
    userId: string,
    projectId: string,
    params: { repo: string; expectedVersion: number },
    requestId?: string,
  ) {
    const normalized = normalizeRepository(params.repo);
    const nowIso = this.nowIso();
    return this.db.transaction(async db => {
      await this.lockProject(db, projectId);
      const { project, membership, user } = await this.loadActiveMembership(db, userId, projectId);
      if (membership.role !== 'owner') {
        throw new DomainError('FORBIDDEN', 'Only the project owner can bind a repository', 403);
      }
      if (project.state !== 'active') {
        throw new DomainError('PROJECT_ARCHIVED', 'Cannot bind repository on an archived project', 409);
      }
      if (project.version !== params.expectedVersion) {
        throw new DomainError('STALE_VERSION', `Refresh project; current version is ${project.version}`, 409);
      }
      if (project.repo_normalized === normalized && project.repo_binding_version > 0) {
        return { project, unchanged: true };
      }

      if (project.repo_normalized && project.repo_normalized !== normalized) {
        // Check if collaboration data exists in this project; v1 disallows rebinding when history exists.
        const [goalCount] = await db.select({ c: sql<number>`count(*)::int` }).from(t.goals).where(eq(t.goals.project_id, projectId));
        const [rtCount] = await db.select({ c: sql<number>`count(*)::int` }).from(t.runtimes).where(eq(t.runtimes.project_id, projectId));
        if ((goalCount?.c ?? 0) > 0 || (rtCount?.c ?? 0) > 0) {
          throw new DomainError(
            'REPO_REBIND_BLOCKED',
            'Projects with existing collaboration history cannot change their bound repository; create a new project instead',
            409,
          );
        }
      }

      const nextBindingVersion = project.repo_binding_version + 1;
      const [updated] = await db.update(t.projects).set({
        repo: normalized,
        repo_normalized: normalized,
        repo_binding_version: nextBindingVersion,
        version: project.version + 1,
        authz_version: project.authz_version + 1,
        updated_at: nowIso,
      }).where(eq(t.projects.id, projectId)).returning();

      // Any credentials tied to an older binding version are invalidated immediately.
      await db.update(t.agentCredentials)
        .set({ revoked_at: nowIso, revoked_by_user_id: user.id, revoke_reason: 'repo_rebound' })
        .where(and(eq(t.agentCredentials.project_id, projectId), isNull(t.agentCredentials.revoked_at)));

      await recordAudit(db, {
        actorUserId: user.id,
        actorLabel: user.username,
        projectId,
        action: 'project.repo_bound',
        targetType: 'project',
        targetId: projectId,
        outcome: 'success',
        requestId,
        metadata: { repo_normalized: normalized, repo_binding_version: nextBindingVersion },
        nowIso,
      });

      return { project: updated!, unchanged: false };
    });
  }

  async setArchiveState(
    userId: string,
    projectId: string,
    params: { state: 'active' | 'archived'; expectedVersion: number },
    requestId?: string,
  ) {
    const nowIso = this.nowIso();
    return this.db.transaction(async db => {
      await this.lockProject(db, projectId);
      const { project, membership, user } = await this.loadActiveMembership(db, userId, projectId);
      if (membership.role !== 'owner') {
        throw new DomainError('FORBIDDEN', 'Only the project owner can archive or restore a project', 403);
      }
      if (project.version !== params.expectedVersion) {
        throw new DomainError('STALE_VERSION', `Refresh project; current version is ${project.version}`, 409);
      }
      const [updated] = await db.update(t.projects).set({
        state: params.state,
        version: project.version + 1,
        authz_version: project.authz_version + 1,
        updated_at: nowIso,
      }).where(eq(t.projects.id, projectId)).returning();

      const actor: Actor = {
        member: user.username,
        role: 'human',
        repo: updated!.repo_normalized ?? updated!.repo ?? '',
        account: {
          mode: 'accounts',
          instance_id: this.instanceId,
          user_id: user.id,
          username: user.username,
          display_name: user.display_name,
          project_id: projectId,
          membership_id: membership.id,
          project_role: 'owner',
          principal_type: 'web_user',
          can_plan: true,
          repo_binding_version: updated!.repo_binding_version,
          authz_version: updated!.authz_version,
        },
      };
      await publish(db, actor, 'project.updated', projectId, { state: params.state, version: updated!.version }, this.clock);

      await recordAudit(db, {
        actorUserId: user.id,
        actorLabel: user.username,
        projectId,
        action: params.state === 'archived' ? 'project.archived' : 'project.restored',
        targetType: 'project',
        targetId: projectId,
        outcome: 'success',
        requestId,
        nowIso,
      });
      return { project: updated! };
    });
  }

  async listMembersAndInvitations(userId: string, projectId: string) {
    const { project, membership } = await this.loadActiveMembership(this.db, userId, projectId);
    const nowIso = this.nowIso();

    const members = await this.db
      .select({
        membership_id: t.projectMemberships.id,
        user_id: t.users.id,
        username: t.users.username,
        display_name: t.users.display_name,
        user_status: t.users.status,
        role: t.projectMemberships.role,
        joined_at: t.projectMemberships.joined_at,
      })
      .from(t.projectMemberships)
      .innerJoin(t.users, eq(t.users.id, t.projectMemberships.user_id))
      .where(and(eq(t.projectMemberships.project_id, projectId), isNull(t.projectMemberships.left_at)))
      .orderBy(t.projectMemberships.joined_at);

    const invitations = membership.role === 'owner'
      ? await this.db
        .select({
          id: t.projectInvitations.id,
          invitee_user_id: t.users.id,
          invitee_username: t.users.username,
          invitee_display_name: t.users.display_name,
          status: t.projectInvitations.status,
          created_at: t.projectInvitations.created_at,
          expires_at: t.projectInvitations.expires_at,
        })
        .from(t.projectInvitations)
        .innerJoin(t.users, eq(t.users.id, t.projectInvitations.invitee_user_id))
        .where(and(
          eq(t.projectInvitations.project_id, projectId),
          eq(t.projectInvitations.status, 'pending'),
          gt(t.projectInvitations.expires_at, nowIso),
        ))
        .orderBy(desc(t.projectInvitations.created_at))
      : [];

    return {
      role: membership.role,
      pending_transfer_to_user_id: project.pending_transfer_to_user_id,
      members,
      invitations,
    };
  }

  async inviteMember(
    userId: string,
    projectId: string,
    params: { username: string; expiresInDays?: number },
    requestId?: string,
  ) {
    const targetUsername = normalizeUsername(params.username);
    const days = params.expiresInDays ?? INVITATION_DEFAULT_DAYS;
    if (!Number.isFinite(days) || days < 1 || days > 30) {
      throw new DomainError('VALIDATION_ERROR', 'expiresInDays must be between 1 and 30', 400);
    }
    const nowIso = this.nowIso();
    const expiresAt = new Date(this.now().getTime() + days * 24 * 3600 * 1000).toISOString();

    return this.db.transaction(async db => {
      await this.lockProject(db, projectId);
      const { project, membership, user } = await this.loadActiveMembership(db, userId, projectId);
      if (membership.role !== 'owner') {
        throw new DomainError('FORBIDDEN', 'Only the project owner can invite members', 403);
      }
      if (project.state !== 'active') {
        throw new DomainError('PROJECT_ARCHIVED', 'Cannot invite members to an archived project', 409);
      }

      const [invitee] = await db.select().from(t.users).where(and(eq(t.users.username, targetUsername), eq(t.users.status, 'active')));
      if (!invitee) {
        await recordAudit(db, {
          actorUserId: user.id,
          actorLabel: user.username,
          projectId,
          action: 'invitation.created',
          outcome: 'failure',
          requestId,
          metadata: { reason: 'target_unavailable' },
          nowIso,
        });
        throw new DomainError('INVITATION_FAILED', 'Unable to invite this user; verify the exact username is active', 400);
      }

      const [alreadyMember] = await db.select({ id: t.projectMemberships.id })
        .from(t.projectMemberships)
        .where(and(
          eq(t.projectMemberships.project_id, projectId),
          eq(t.projectMemberships.user_id, invitee.id),
          isNull(t.projectMemberships.left_at),
        ));
      if (alreadyMember) {
        throw new DomainError('ALREADY_MEMBER', 'This user is already an active member of the project', 409);
      }

      // Expire any stale pending invitations for this pair first.
      await db.update(t.projectInvitations)
        .set({ status: 'expired', responded_at: nowIso })
        .where(and(
          eq(t.projectInvitations.project_id, projectId),
          eq(t.projectInvitations.invitee_user_id, invitee.id),
          eq(t.projectInvitations.status, 'pending'),
          sql`${t.projectInvitations.expires_at} <= ${nowIso}::timestamptz`,
        ));

      const [existingPending] = await db.select({ id: t.projectInvitations.id })
        .from(t.projectInvitations)
        .where(and(
          eq(t.projectInvitations.project_id, projectId),
          eq(t.projectInvitations.invitee_user_id, invitee.id),
          eq(t.projectInvitations.status, 'pending'),
        ));
      if (existingPending) {
        throw new DomainError('INVITATION_EXISTS', 'An active invitation is already pending for this user', 409);
      }

      const [invitation] = await db.insert(t.projectInvitations).values({
        id: randomUUID(),
        project_id: projectId,
        invited_by_user_id: user.id,
        invitee_user_id: invitee.id,
        status: 'pending',
        created_at: nowIso,
        expires_at: expiresAt,
      }).returning();

      await recordAudit(db, {
        actorUserId: user.id,
        actorLabel: user.username,
        projectId,
        action: 'invitation.created',
        targetType: 'project_invitation',
        targetId: invitation!.id,
        outcome: 'success',
        requestId,
        metadata: { invitee_user_id: invitee.id },
        nowIso,
      });

      return {
        invitation: {
          ...invitation!,
          invitee_username: invitee.username,
          invitee_display_name: invitee.display_name,
        },
      };
    });
  }

  async revokeInvitation(userId: string, projectId: string, invitationId: string, requestId?: string) {
    const nowIso = this.nowIso();
    return this.db.transaction(async db => {
      await this.lockProject(db, projectId);
      const { membership, user } = await this.loadActiveMembership(db, userId, projectId);
      if (membership.role !== 'owner') {
        throw new DomainError('FORBIDDEN', 'Only the project owner can revoke invitations', 403);
      }
      const [updated] = await db.update(t.projectInvitations)
        .set({ status: 'revoked', responded_at: nowIso })
        .where(and(
          eq(t.projectInvitations.id, invitationId),
          eq(t.projectInvitations.project_id, projectId),
          eq(t.projectInvitations.status, 'pending'),
        ))
        .returning();
      if (!updated) throw new DomainError('NOT_FOUND', 'Pending invitation not found', 404);
      await recordAudit(db, {
        actorUserId: user.id,
        actorLabel: user.username,
        projectId,
        action: 'invitation.revoked',
        targetType: 'project_invitation',
        targetId: invitationId,
        outcome: 'success',
        requestId,
        nowIso,
      });
      return { revoked: true };
    });
  }

  async listMyInvitations(userId: string) {
    const nowIso = this.nowIso();
    return this.db
      .select({
        id: t.projectInvitations.id,
        project_id: t.projects.id,
        project_title: t.projects.title,
        project_description: t.projects.description,
        project_repo: t.projects.repo_normalized,
        project_state: t.projects.state,
        invited_by_username: t.users.username,
        invited_by_display_name: t.users.display_name,
        created_at: t.projectInvitations.created_at,
        expires_at: t.projectInvitations.expires_at,
      })
      .from(t.projectInvitations)
      .innerJoin(t.projects, eq(t.projects.id, t.projectInvitations.project_id))
      .innerJoin(t.users, eq(t.users.id, t.projectInvitations.invited_by_user_id))
      .where(and(
        eq(t.projectInvitations.invitee_user_id, userId),
        eq(t.projectInvitations.status, 'pending'),
        gt(t.projectInvitations.expires_at, nowIso),
        eq(t.projects.state, 'active'),
      ))
      .orderBy(desc(t.projectInvitations.created_at));
  }

  async acceptInvitation(userId: string, username: string, invitationId: string, requestId?: string) {
    const nowIso = this.nowIso();
    return this.db.transaction(async db => {
      const [inv] = await db.select().from(t.projectInvitations)
        .where(and(eq(t.projectInvitations.id, invitationId), eq(t.projectInvitations.invitee_user_id, userId)));
      if (!inv) throw new DomainError('NOT_FOUND', 'Invitation was not found', 404);

      await this.lockProject(db, inv.project_id);

      // Re-read & atomically transition pending -> accepted under project lock.
      const [accepted] = await db.update(t.projectInvitations)
        .set({ status: 'accepted', responded_at: nowIso })
        .where(and(
          eq(t.projectInvitations.id, invitationId),
          eq(t.projectInvitations.invitee_user_id, userId),
          eq(t.projectInvitations.status, 'pending'),
          gt(t.projectInvitations.expires_at, nowIso),
        ))
        .returning();
      if (!accepted) {
        throw new DomainError('INVITATION_NOT_PENDING', 'Invitation is expired, revoked, or already handled', 409);
      }

      const [project] = await db.select().from(t.projects).where(eq(t.projects.id, inv.project_id));
      if (!project || project.state !== 'active') {
        throw new DomainError('PROJECT_ARCHIVED', 'Cannot join an archived project', 409);
      }

      const [existing] = await db.select().from(t.projectMemberships)
        .where(and(
          eq(t.projectMemberships.project_id, inv.project_id),
          eq(t.projectMemberships.user_id, userId),
          isNull(t.projectMemberships.left_at),
        ));
      if (existing) {
        throw new DomainError('ALREADY_MEMBER', 'Already an active member of this project', 409);
      }

      const [membership] = await db.insert(t.projectMemberships).values({
        id: randomUUID(),
        project_id: inv.project_id,
        user_id: userId,
        role: 'member',
        joined_at: nowIso,
      }).returning();

      await db.update(t.projects)
        .set({ authz_version: sql`${t.projects.authz_version} + 1`, updated_at: nowIso })
        .where(eq(t.projects.id, inv.project_id));

      await recordAudit(db, {
        actorUserId: userId,
        actorLabel: username,
        projectId: inv.project_id,
        action: 'invitation.accepted',
        targetType: 'project_membership',
        targetId: membership!.id,
        outcome: 'success',
        requestId,
        metadata: { invitation_id: invitationId },
        nowIso,
      });

      return { membership: membership!, project_id: inv.project_id };
    });
  }

  async declineInvitation(userId: string, username: string, invitationId: string, requestId?: string) {
    const nowIso = this.nowIso();
    const [updated] = await this.db.update(t.projectInvitations)
      .set({ status: 'declined', responded_at: nowIso })
      .where(and(
        eq(t.projectInvitations.id, invitationId),
        eq(t.projectInvitations.invitee_user_id, userId),
        eq(t.projectInvitations.status, 'pending'),
      ))
      .returning();
    if (!updated) throw new DomainError('NOT_FOUND', 'Pending invitation was not found', 404);
    await recordAudit(this.db, {
      actorUserId: userId,
      actorLabel: username,
      projectId: updated.project_id,
      action: 'invitation.declined',
      targetType: 'project_invitation',
      targetId: invitationId,
      outcome: 'success',
      requestId,
      nowIso,
    });
    return { declined: true };
  }

  async removeMember(ownerUserId: string, projectId: string, targetMembershipId: string, requestId?: string) {
    const nowIso = this.nowIso();
    return this.db.transaction(async db => {
      await this.lockProject(db, projectId);
      const { project, membership: ownerMembership, user: ownerUser } = await this.loadActiveMembership(db, ownerUserId, projectId);
      if (ownerMembership.role !== 'owner') {
        throw new DomainError('FORBIDDEN', 'Only the project owner can remove members', 403);
      }

      const [target] = await db
        .select({ membership: t.projectMemberships, user: t.users })
        .from(t.projectMemberships)
        .innerJoin(t.users, eq(t.users.id, t.projectMemberships.user_id))
        .where(and(
          eq(t.projectMemberships.id, targetMembershipId),
          eq(t.projectMemberships.project_id, projectId),
          isNull(t.projectMemberships.left_at),
        ));
      if (!target) throw new DomainError('NOT_FOUND', 'Active member was not found', 404);
      if (target.membership.role === 'owner') {
        throw new DomainError('OWNER_TRANSFER_REQUIRED', 'Cannot remove the project owner; transfer ownership first', 409);
      }

      await db.update(t.projectMemberships)
        .set({ left_at: nowIso, leave_reason: 'removed' })
        .where(eq(t.projectMemberships.id, target.membership.id));

      // Revoke all agent credentials issued under this membership.
      const revokedCreds = await db.update(t.agentCredentials)
        .set({ revoked_at: nowIso, revoked_by_user_id: ownerUser.id, revoke_reason: 'member_removed' })
        .where(and(eq(t.agentCredentials.membership_id, target.membership.id), isNull(t.agentCredentials.revoked_at)))
        .returning({ id: t.agentCredentials.id });

      // Terminate active runtimes and release active leases for this membership in this project.
      await terminateUserProjectRuntimesAndClaims(db, {
        membershipId: target.membership.id,
        projectId,
        reason: 'member_removed',
        nowIso,
      });

      const clearTransfer = project.pending_transfer_to_user_id === target.user.id;
      await db.update(t.projects).set({
        ...(clearTransfer ? { pending_transfer_to_user_id: null, pending_transfer_initiated_at: null } : {}),
        authz_version: sql`${t.projects.authz_version} + 1`,
        updated_at: nowIso,
      }).where(eq(t.projects.id, projectId));

      await recordAudit(db, {
        actorUserId: ownerUser.id,
        actorLabel: ownerUser.username,
        projectId,
        action: 'member.removed',
        targetType: 'project_membership',
        targetId: target.membership.id,
        outcome: 'success',
        requestId,
        metadata: { removed_user_id: target.user.id, revoked_credentials: revokedCreds.length },
        nowIso,
      });

      return { removed: true, revoked_credentials: revokedCreds.length };
    });
  }

  async leaveProject(userId: string, projectId: string, requestId?: string) {
    const nowIso = this.nowIso();
    return this.db.transaction(async db => {
      await this.lockProject(db, projectId);
      const { project, membership, user } = await this.loadActiveMembership(db, userId, projectId);
      if (membership.role === 'owner') {
        throw new DomainError('OWNER_TRANSFER_REQUIRED', 'Transfer project ownership before leaving', 409);
      }

      await db.update(t.projectMemberships)
        .set({ left_at: nowIso, leave_reason: 'left' })
        .where(eq(t.projectMemberships.id, membership.id));

      const revokedCreds = await db.update(t.agentCredentials)
        .set({ revoked_at: nowIso, revoked_by_user_id: user.id, revoke_reason: 'member_left' })
        .where(and(eq(t.agentCredentials.membership_id, membership.id), isNull(t.agentCredentials.revoked_at)))
        .returning({ id: t.agentCredentials.id });

      await terminateUserProjectRuntimesAndClaims(db, {
        membershipId: membership.id,
        projectId,
        reason: 'member_left',
        nowIso,
      });

      const clearTransfer = project.pending_transfer_to_user_id === user.id;
      await db.update(t.projects).set({
        ...(clearTransfer ? { pending_transfer_to_user_id: null, pending_transfer_initiated_at: null } : {}),
        authz_version: sql`${t.projects.authz_version} + 1`,
        updated_at: nowIso,
      }).where(eq(t.projects.id, projectId));

      await recordAudit(db, {
        actorUserId: user.id,
        actorLabel: user.username,
        projectId,
        action: 'member.left',
        targetType: 'project_membership',
        targetId: membership.id,
        outcome: 'success',
        requestId,
        metadata: { revoked_credentials: revokedCreds.length },
        nowIso,
      });
      return { left: true, revoked_credentials: revokedCreds.length };
    });
  }

  async initiateOwnershipTransfer(
    ownerUserId: string,
    projectId: string,
    targetUserId: string,
    requestId?: string,
  ) {
    const nowIso = this.nowIso();
    return this.db.transaction(async db => {
      await this.lockProject(db, projectId);
      const { project, membership, user } = await this.loadActiveMembership(db, ownerUserId, projectId);
      if (membership.role !== 'owner') {
        throw new DomainError('FORBIDDEN', 'Only the project owner can initiate ownership transfer', 403);
      }
      if (project.state !== 'active') {
        throw new DomainError('PROJECT_ARCHIVED', 'Cannot transfer an archived project', 409);
      }
      if (targetUserId === ownerUserId) {
        throw new DomainError('VALIDATION_ERROR', 'Target user is already the project owner', 400);
      }

      const [target] = await db
        .select({ membership: t.projectMemberships, user: t.users })
        .from(t.projectMemberships)
        .innerJoin(t.users, eq(t.users.id, t.projectMemberships.user_id))
        .where(and(
          eq(t.projectMemberships.project_id, projectId),
          eq(t.projectMemberships.user_id, targetUserId),
          isNull(t.projectMemberships.left_at),
          eq(t.users.status, 'active'),
        ));
      if (!target) {
        throw new DomainError('NOT_FOUND', 'Target user must be an active member of this project', 404);
      }

      await db.update(t.projects).set({
        pending_transfer_to_user_id: target.user.id,
        pending_transfer_initiated_at: nowIso,
        updated_at: nowIso,
      }).where(eq(t.projects.id, projectId));

      await recordAudit(db, {
        actorUserId: user.id,
        actorLabel: user.username,
        projectId,
        action: 'project.transfer_initiated',
        targetType: 'user',
        targetId: target.user.id,
        outcome: 'success',
        requestId,
        nowIso,
      });

      return { pending_transfer_to_user_id: target.user.id, target_username: target.user.username };
    });
  }

  async acceptOwnershipTransfer(targetUserId: string, projectId: string, requestId?: string) {
    const now = this.now();
    const nowIso = now.toISOString();
    return this.db.transaction(async db => {
      await this.lockProject(db, projectId);
      const { project, membership: targetMembership, user: targetUser } = await this.loadActiveMembership(db, targetUserId, projectId);
      if (project.pending_transfer_to_user_id !== targetUserId || !project.pending_transfer_initiated_at) {
        throw new DomainError('TRANSFER_NOT_PENDING', 'No pending ownership transfer for your account', 409);
      }
      if (now.getTime() - Date.parse(project.pending_transfer_initiated_at) > TRANSFER_EXPIRY_MS) {
        await db.update(t.projects).set({ pending_transfer_to_user_id: null, pending_transfer_initiated_at: null }).where(eq(t.projects.id, projectId));
        throw new DomainError('TRANSFER_EXPIRED', 'Ownership transfer request has expired', 409);
      }

      const [currentOwner] = await db.select().from(t.projectMemberships)
        .where(and(
          eq(t.projectMemberships.project_id, projectId),
          eq(t.projectMemberships.role, 'owner'),
          isNull(t.projectMemberships.left_at),
        ));
      if (!currentOwner) throw new DomainError('CONFLICT', 'Project has no active owner', 409);
      if (currentOwner.id === targetMembership.id) {
        throw new DomainError('CONFLICT', 'You are already the project owner', 409);
      }

      // Demote previous owner BEFORE promoting new owner to satisfy single-owner partial unique index atomically.
      await db.update(t.projectMemberships).set({ role: 'member' }).where(eq(t.projectMemberships.id, currentOwner.id));
      await db.update(t.projectMemberships).set({ role: 'owner' }).where(eq(t.projectMemberships.id, targetMembership.id));
      await db.update(t.projects).set({
        pending_transfer_to_user_id: null,
        pending_transfer_initiated_at: null,
        version: project.version + 1,
        authz_version: project.authz_version + 1,
        updated_at: nowIso,
      }).where(eq(t.projects.id, projectId));

      await recordAudit(db, {
        actorUserId: targetUser.id,
        actorLabel: targetUser.username,
        projectId,
        action: 'project.transfer_accepted',
        targetType: 'project',
        targetId: projectId,
        outcome: 'success',
        requestId,
        metadata: { previous_owner_user_id: currentOwner.user_id, new_owner_user_id: targetUser.id },
        nowIso,
      });

      return { project_id: projectId, owner_user_id: targetUser.id };
    });
  }

  // ---- B4: Per-project Agent Credentials ----

  async issueAgentCredential(
    userId: string,
    projectId: string,
    params: { label: string; expiresInDays?: number },
    requestId?: string,
  ) {
    const label = params.label.trim().replace(/[\r\n\t]+/g, ' ');
    if (label.length < 1 || label.length > 80) {
      throw new DomainError('VALIDATION_ERROR', 'Credential label must be 1-80 characters', 400);
    }
    const days = params.expiresInDays ?? CREDENTIAL_DEFAULT_DAYS;
    if (!Number.isFinite(days) || days < 1 || days > 365) {
      throw new DomainError('VALIDATION_ERROR', 'expiresInDays must be between 1 and 365', 400);
    }
    const nowIso = this.nowIso();
    const expiresAt = new Date(this.now().getTime() + days * 24 * 3600 * 1000).toISOString();

    return this.db.transaction(async db => {
      await this.lockProject(db, projectId);
      const { project, membership, user } = await this.loadActiveMembership(db, userId, projectId);
      if (project.state !== 'active') {
        throw new DomainError('PROJECT_ARCHIVED', 'Cannot issue credentials for an archived project', 409);
      }
      if (!project.repo_normalized || project.repo_binding_version <= 0) {
        throw new DomainError('REPO_NOT_BOUND', 'Bind a repository to this project before issuing Agent credentials', 409);
      }

      const publicId = `pfk_${randomBytes(4).toString('hex')}`;
      const secretPart = randomBytes(24).toString('hex');
      const token = `${publicId}_${secretPart}`;
      const tokenLast4 = token.slice(-4);
      const tokenHash = sha256Hex(token);

      const [cred] = await db.insert(t.agentCredentials).values({
        id: randomUUID(),
        project_id: projectId,
        membership_id: membership.id,
        user_id: user.id,
        repo_binding_version: project.repo_binding_version,
        label,
        public_id: publicId,
        token_last4: tokenLast4,
        token_hash: tokenHash,
        can_plan: false,
        created_at: nowIso,
        expires_at: expiresAt,
      }).returning();

      await recordAudit(db, {
        actorUserId: user.id,
        actorLabel: user.username,
        projectId,
        action: 'credential.issued',
        targetType: 'agent_credential',
        targetId: cred!.id,
        outcome: 'success',
        requestId,
        metadata: { public_id: publicId, label, expires_at: expiresAt },
        nowIso,
      });

      return {
        credential: {
          id: cred!.id,
          project_id: cred!.project_id,
          membership_id: cred!.membership_id,
          user_id: cred!.user_id,
          username: user.username,
          display_name: user.display_name,
          label: cred!.label,
          public_id: cred!.public_id,
          token_last4: cred!.token_last4,
          repo_binding_version: cred!.repo_binding_version,
          can_plan: cred!.can_plan,
          created_at: cred!.created_at,
          expires_at: cred!.expires_at,
          last_used_at: cred!.last_used_at,
          revoked_at: cred!.revoked_at,
          revoke_reason: cred!.revoke_reason,
          status: 'active' as const,
        },
        // Plaintext token returned ONCE on creation.
        token,
      };
    });
  }

  async listAgentCredentials(userId: string, projectId: string): Promise<CredentialMetadata[]> {
    const { membership } = await this.loadActiveMembership(this.db, userId, projectId);
    const nowMs = this.now().getTime();

    const rows = await this.db
      .select({
        cred: t.agentCredentials,
        username: t.users.username,
        display_name: t.users.display_name,
      })
      .from(t.agentCredentials)
      .innerJoin(t.users, eq(t.users.id, t.agentCredentials.user_id))
      .where(and(
        eq(t.agentCredentials.project_id, projectId),
        membership.role === 'owner' ? undefined : eq(t.agentCredentials.user_id, userId),
      ))
      .orderBy(desc(t.agentCredentials.created_at));

    return rows.map(({ cred, username, display_name }) => ({
      id: cred.id,
      project_id: cred.project_id,
      membership_id: cred.membership_id,
      user_id: cred.user_id,
      username,
      display_name,
      label: cred.label,
      public_id: cred.public_id,
      token_last4: cred.token_last4,
      repo_binding_version: cred.repo_binding_version,
      can_plan: cred.can_plan,
      created_at: cred.created_at,
      expires_at: cred.expires_at,
      last_used_at: cred.last_used_at,
      revoked_at: cred.revoked_at,
      revoke_reason: cred.revoke_reason,
      status: cred.revoked_at ? 'revoked' : Date.parse(cred.expires_at) <= nowMs ? 'expired' : 'active',
    }));
  }

  async revokeAgentCredential(userId: string, projectId: string, credentialId: string, requestId?: string) {
    const nowIso = this.nowIso();
    return this.db.transaction(async db => {
      await this.lockProject(db, projectId);
      const { membership, user } = await this.loadActiveMembership(db, userId, projectId);

      const [cred] = await db
        .select({ cred: t.agentCredentials, ownerUsername: t.users.username })
        .from(t.agentCredentials)
        .innerJoin(t.users, eq(t.users.id, t.agentCredentials.user_id))
        .where(and(eq(t.agentCredentials.id, credentialId), eq(t.agentCredentials.project_id, projectId)));

      if (!cred) throw new DomainError('NOT_FOUND', 'Credential was not found', 404);
      if (membership.role !== 'owner' && cred.cred.user_id !== userId) {
        throw new DomainError('FORBIDDEN', 'You may only revoke your own credentials', 403);
      }

      if (!cred.cred.revoked_at) {
        const reason = cred.cred.user_id === userId ? 'revoked_by_user' : 'revoked_by_owner';
        await db.update(t.agentCredentials)
          .set({
            revoked_at: nowIso,
            revoked_by_user_id: user.id,
            revoke_reason: reason,
          })
          .where(eq(t.agentCredentials.id, credentialId));
        await terminateUserProjectRuntimesAndClaims(db, {
          credentialId,
          projectId,
          reason,
          nowIso,
        });
      }

      await db.update(t.projects)
        .set({ authz_version: sql`${t.projects.authz_version} + 1`, updated_at: nowIso })
        .where(eq(t.projects.id, projectId));

      await recordAudit(db, {
        actorUserId: user.id,
        actorLabel: user.username,
        projectId,
        action: 'credential.revoked',
        targetType: 'agent_credential',
        targetId: credentialId,
        outcome: 'success',
        requestId,
        metadata: { public_id: cred.cred.public_id, credential_user_id: cred.cred.user_id },
        nowIso,
      });
      return { revoked: true, credential_id: credentialId };
    });
  }

  async setCredentialPlanning(ownerUserId: string, projectId: string, credentialId: string, canPlan: boolean, requestId?: string) {
    const nowIso = this.nowIso();
    return this.db.transaction(async db => {
      await this.lockProject(db, projectId);
      const { membership, user } = await this.loadActiveMembership(db, ownerUserId, projectId);
      if (membership.role !== 'owner') {
        throw new DomainError('FORBIDDEN', 'Only the project owner can manage planning authority', 403);
      }
      const [cred] = await db.select().from(t.agentCredentials)
        .where(and(eq(t.agentCredentials.id, credentialId), eq(t.agentCredentials.project_id, projectId), isNull(t.agentCredentials.revoked_at)));
      if (!cred) throw new DomainError('NOT_FOUND', 'Active credential was not found', 404);

      const [updated] = await db.update(t.agentCredentials).set({
        can_plan: canPlan,
        planning_granted_by_user_id: canPlan ? user.id : null,
        planning_granted_at: canPlan ? nowIso : null,
      }).where(eq(t.agentCredentials.id, credentialId)).returning();

      await db.update(t.projects)
        .set({ authz_version: sql`${t.projects.authz_version} + 1`, updated_at: nowIso })
        .where(eq(t.projects.id, projectId));

      await recordAudit(db, {
        actorUserId: user.id,
        actorLabel: user.username,
        projectId,
        action: canPlan ? 'credential.planning_granted' : 'credential.planning_revoked',
        targetType: 'agent_credential',
        targetId: credentialId,
        outcome: 'success',
        requestId,
        nowIso,
      });

      return { credential_id: updated!.id, can_plan: updated!.can_plan };
    });
  }

  async authenticateAgentToken(token: string): Promise<Actor | null> {
    if (!token || token.length > 512) return null;
    const hash = sha256Hex(token);
    const now = this.now();
    const nowIso = now.toISOString();

    const [row] = await this.db
      .select({
        cred: t.agentCredentials,
        membership: t.projectMemberships,
        user: t.users,
        project: t.projects,
      })
      .from(t.agentCredentials)
      .innerJoin(t.projectMemberships, eq(t.projectMemberships.id, t.agentCredentials.membership_id))
      .innerJoin(t.users, eq(t.users.id, t.agentCredentials.user_id))
      .innerJoin(t.projects, eq(t.projects.id, t.agentCredentials.project_id))
      .where(eq(t.agentCredentials.token_hash, hash));

    if (!row) return null;
    if (row.cred.revoked_at !== null) return null;
    if (Date.parse(row.cred.expires_at) <= now.getTime()) return null;
    if (row.membership.left_at !== null) return null;
    if (row.user.status !== 'active') return null;
    if (!row.project.repo_normalized || row.project.repo_binding_version <= 0) return null;
    if (row.cred.repo_binding_version !== row.project.repo_binding_version) return null;

    if (!row.cred.last_used_at || now.getTime() - Date.parse(row.cred.last_used_at) >= 60_000) {
      await this.db.update(t.agentCredentials)
        .set({ last_used_at: nowIso })
        .where(eq(t.agentCredentials.id, row.cred.id));
    }

    return {
      member: row.user.username,
      role: 'agent',
      repo: row.project.repo_normalized,
      account: {
        mode: 'accounts',
        instance_id: this.instanceId,
        user_id: row.user.id,
        username: row.user.username,
        display_name: row.user.display_name,
        project_id: row.project.id,
        membership_id: row.membership.id,
        project_role: row.membership.role as 'owner' | 'member',
        principal_type: 'agent_credential',
        credential_id: row.cred.id,
        can_plan: row.cred.can_plan,
        repo_binding_version: row.project.repo_binding_version,
        authz_version: row.project.authz_version,
      },
    };
  }
}
