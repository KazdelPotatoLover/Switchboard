import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { and, desc, eq, gt, inArray, isNull, ne, sql } from 'drizzle-orm';
import type { Database, QueryDatabase } from '../db/client.js';
import * as t from '../db/schema.js';
import { DomainError } from '../domain/contracts.js';
import { dummyVerifyPassword, hashPassword, needsRehash, validatePasswordStrength, verifyPassword } from './password.js';

export const USERNAME_REGEX = /^[a-z][a-z0-9_-]{2,31}$/;
export const SESSION_IDLE_MS = 8 * 3600 * 1000; // 8 hours
export const SESSION_ABSOLUTE_MS = 7 * 24 * 3600 * 1000; // 7 days
export const RECENT_AUTH_WINDOW_MS = 15 * 60 * 1000; // 15 minutes

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function normalizeUsername(raw: string): string {
  const normalized = raw.trim().toLowerCase();
  if (!USERNAME_REGEX.test(normalized)) {
    throw new DomainError(
      'VALIDATION_ERROR',
      'Username must be 3-32 lowercase ASCII letters, digits, hyphens, or underscores, starting with a letter',
      400,
    );
  }
  return normalized;
}

export function normalizeDisplayName(raw: string): string {
  const cleaned = raw.trim().replace(/[\r\n\t]+/g, ' ');
  if (cleaned.length < 1 || cleaned.length > 80) {
    throw new DomainError('VALIDATION_ERROR', 'Display name must be 1-80 characters', 400);
  }
  return cleaned;
}

export type PublicUser = {
  id: string;
  username: string;
  display_name: string;
  status: string;
  created_at: string;
  updated_at: string;
};

export type AuthenticatedWebSession = {
  user: PublicUser;
  session: {
    id: string;
    csrf_token: string;
    created_at: string;
    last_active_at: string;
    last_auth_at: string;
    idle_expires_at: string;
    absolute_expires_at: string;
  };
};

function toPublicUser(row: typeof t.users.$inferSelect): PublicUser {
  return {
    id: row.id,
    username: row.username,
    display_name: row.display_name,
    status: row.status,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export async function recordAudit(
  db: QueryDatabase,
  params: {
    actorUserId?: string | null;
    actorLabel: string;
    projectId?: string | null;
    action: string;
    targetType?: string | null;
    targetId?: string | null;
    outcome: 'success' | 'denied' | 'failure';
    requestId?: string | null;
    metadata?: Record<string, unknown>;
    nowIso: string;
  },
) {
  await db.insert(t.auditEvents).values({
    id: randomUUID(),
    actor_user_id: params.actorUserId ?? null,
    actor_label: params.actorLabel,
    project_id: params.projectId ?? null,
    action: params.action,
    target_type: params.targetType ?? null,
    target_id: params.targetId ?? null,
    outcome: params.outcome,
    request_id: params.requestId ?? null,
    metadata: params.metadata ?? {},
    created_at: params.nowIso,
  });
}

/**
 * Releases active claims and closes active runtimes for a set of sessions (used when revoking
 * credentials, removing a member, resetting password, or disabling an account).
 */
export async function terminateUserProjectRuntimesAndClaims(
  db: QueryDatabase,
  params: { userId?: string; projectId?: string; membershipId?: string; credentialId?: string; memberLabel?: string; reason: string; nowIso: string },
) {
  const runtimeFilters = [];
  const claimFilters = [isNull(t.claims.released_at)];

  if (params.credentialId) {
    runtimeFilters.push(eq(t.runtimes.credential_id, params.credentialId));
    claimFilters.push(eq(t.claims.credential_id, params.credentialId));
  } else if (params.membershipId) {
    runtimeFilters.push(eq(t.runtimes.membership_id, params.membershipId));
    claimFilters.push(eq(t.claims.membership_id, params.membershipId));
  } else if (params.userId) {
    runtimeFilters.push(eq(t.runtimes.user_id, params.userId));
    claimFilters.push(eq(t.claims.user_id, params.userId));
  } else {
    return;
  }

  if (params.projectId) {
    runtimeFilters.push(eq(t.runtimes.project_id, params.projectId));
    claimFilters.push(eq(t.claims.project_id, params.projectId));
  }

  await db.update(t.runtimes)
    .set({ state: 'stopped', version: sql`${t.runtimes.version} + 1`, heartbeat_at: params.nowIso, expires_at: params.nowIso })
    .where(and(...runtimeFilters));

  const released = await db.update(t.claims)
    .set({ released_at: params.nowIso, release_reason: params.reason })
    .where(and(...claimFilters))
    .returning({ change_id: t.claims.change_id });

  const changeIds = [...new Set(released.map(r => r.change_id))];
  if (changeIds.length) {
    await db.update(t.changes)
      .set({ version: sql`${t.changes.version} + 1`, updated_at: params.nowIso })
      .where(inArray(t.changes.id, changeIds));
  }
}

export class AccountService {
  constructor(public db: Database, private clock: () => Date = () => new Date()) {}

  private now(): Date { return this.clock(); }
  private nowIso(): string { return this.clock().toISOString(); }

  /**
   * Ensures database instance_settings matches the configured mode and instanceId.
   * Refuses mismatched mode or instance_id to prevent connecting to the wrong database or downgrading.
   */
  async verifyInstanceMode(mode: 'local' | 'accounts', instanceId?: string): Promise<{ auth_mode: string; instance_id: string | null }> {
    return this.db.transaction(async db => {
      await db.execute(sql`SELECT pg_advisory_xact_lock(48291901)`);
      const [existing] = await db.select().from(t.instanceSettings).where(eq(t.instanceSettings.id, true));
      if (!existing) {
        const [inserted] = await db.insert(t.instanceSettings).values({
          id: true,
          auth_mode: mode,
          instance_id: mode === 'accounts' ? (instanceId ?? null) : null,
          created_at: this.nowIso(),
          updated_at: this.nowIso(),
        }).returning();
        return { auth_mode: inserted!.auth_mode, instance_id: inserted!.instance_id };
      }
      if (existing.auth_mode !== mode) {
        throw new Error(`Database auth_mode mismatch: database is configured for "${existing.auth_mode}" but server is starting in "${mode}" mode`);
      }
      if (mode === 'accounts' && instanceId && existing.instance_id && existing.instance_id !== instanceId) {
        throw new Error(`Database instance_id mismatch: database has "${existing.instance_id}" but server has "${instanceId}"`);
      }
      if (mode === 'accounts' && instanceId && !existing.instance_id) {
        await db.update(t.instanceSettings).set({ instance_id: instanceId, updated_at: this.nowIso() }).where(eq(t.instanceSettings.id, true));
        return { auth_mode: existing.auth_mode, instance_id: instanceId };
      }
      return { auth_mode: existing.auth_mode, instance_id: existing.instance_id };
    });
  }

  private async issueWebSession(
    db: QueryDatabase,
    userId: string,
    meta: { userAgent?: string; ipHint?: string },
  ) {
    const now = this.now();
    const nowIso = now.toISOString();
    const token = randomBytes(32).toString('hex');
    const csrfToken = randomBytes(32).toString('hex');
    const idleExpires = new Date(now.getTime() + SESSION_IDLE_MS).toISOString();
    const absoluteExpires = new Date(now.getTime() + SESSION_ABSOLUTE_MS).toISOString();
    const [session] = await db.insert(t.webSessions).values({
      id: randomUUID(),
      user_id: userId,
      token_hash: sha256Hex(token),
      csrf_token: csrfToken,
      user_agent: meta.userAgent ? meta.userAgent.slice(0, 200) : null,
      ip_hint: meta.ipHint ? meta.ipHint.slice(0, 64) : null,
      created_at: nowIso,
      last_active_at: nowIso,
      last_auth_at: nowIso,
      idle_expires_at: idleExpires,
      absolute_expires_at: absoluteExpires,
    }).returning();
    return { token, session: session! };
  }

  async createInviteTicket(params: {
    reservedUsername?: string;
    expiresInHours?: number;
    note?: string;
    createdBy?: string;
  } = {}) {
    const reserved = params.reservedUsername ? normalizeUsername(params.reservedUsername) : null;
    const hours = params.expiresInHours ?? 24;
    if (!Number.isFinite(hours) || hours <= 0 || hours > 24 * 30) {
      throw new DomainError('VALIDATION_ERROR', 'expiresInHours must be between 1 and 720', 400);
    }
    const rawTicket = `pf_reg_${randomBytes(24).toString('base64url')}`;
    const nowIso = this.nowIso();
    const expiresAt = new Date(this.now().getTime() + hours * 3600 * 1000).toISOString();
    const id = randomUUID();
    await this.db.transaction(async db => {
      if (reserved) {
        const [taken] = await db.select({ id: t.users.id }).from(t.users).where(eq(t.users.username, reserved));
        if (taken) throw new DomainError('USERNAME_TAKEN', `Username "${reserved}" is already registered`, 409);
      }
      await db.insert(t.accountTickets).values({
        id,
        purpose: 'register',
        target_user_id: null,
        reserved_username: reserved,
        token_hash: sha256Hex(rawTicket),
        note: params.note?.trim().slice(0, 200) ?? null,
        created_by: params.createdBy ?? 'admin-cli',
        created_at: nowIso,
        expires_at: expiresAt,
      });
      await recordAudit(db, {
        actorLabel: params.createdBy ?? 'admin-cli',
        action: 'ticket.register_created',
        targetType: 'account_ticket',
        targetId: id,
        outcome: 'success',
        metadata: { reserved_username: reserved, expires_at: expiresAt },
        nowIso,
      });
    });
    return { id, purpose: 'register' as const, ticket: rawTicket, reserved_username: reserved, expires_at: expiresAt };
  }

  async createResetTicket(params: {
    username: string;
    expiresInMinutes?: number;
    note?: string;
    createdBy?: string;
  }) {
    const username = normalizeUsername(params.username);
    const minutes = params.expiresInMinutes ?? 15;
    if (!Number.isFinite(minutes) || minutes <= 0 || minutes > 120) {
      throw new DomainError('VALIDATION_ERROR', 'expiresInMinutes must be between 1 and 120', 400);
    }
    const rawTicket = `pf_rst_${randomBytes(24).toString('base64url')}`;
    const nowIso = this.nowIso();
    const expiresAt = new Date(this.now().getTime() + minutes * 60 * 1000).toISOString();
    const id = randomUUID();
    return this.db.transaction(async db => {
      const [user] = await db.select().from(t.users).where(eq(t.users.username, username));
      if (!user) throw new DomainError('USER_NOT_FOUND', `User "${username}" was not found`, 404);
      if (user.status !== 'active') throw new DomainError('USER_DISABLED', `User "${username}" is disabled`, 409);
      await db.insert(t.accountTickets).values({
        id,
        purpose: 'reset',
        target_user_id: user.id,
        reserved_username: null,
        token_hash: sha256Hex(rawTicket),
        note: params.note?.trim().slice(0, 200) ?? null,
        created_by: params.createdBy ?? 'admin-cli',
        created_at: nowIso,
        expires_at: expiresAt,
      });
      await recordAudit(db, {
        actorLabel: params.createdBy ?? 'admin-cli',
        action: 'ticket.reset_created',
        targetType: 'user',
        targetId: user.id,
        outcome: 'success',
        metadata: { ticket_id: id, expires_at: expiresAt },
        nowIso,
      });
      return { id, purpose: 'reset' as const, username: user.username, ticket: rawTicket, expires_at: expiresAt };
    });
  }

  async revokeTicket(ticketId: string, actorLabel = 'admin-cli') {
    const nowIso = this.nowIso();
    const [updated] = await this.db.update(t.accountTickets)
      .set({ revoked_at: nowIso })
      .where(and(eq(t.accountTickets.id, ticketId), isNull(t.accountTickets.consumed_at), isNull(t.accountTickets.revoked_at)))
      .returning();
    if (!updated) throw new DomainError('TICKET_NOT_FOUND', 'Active ticket was not found', 404);
    await recordAudit(this.db, {
      actorLabel,
      action: 'ticket.revoked',
      targetType: 'account_ticket',
      targetId: ticketId,
      outcome: 'success',
      nowIso,
    });
    return updated;
  }

  async listTickets() {
    return this.db.select({
      id: t.accountTickets.id,
      purpose: t.accountTickets.purpose,
      target_user_id: t.accountTickets.target_user_id,
      reserved_username: t.accountTickets.reserved_username,
      note: t.accountTickets.note,
      created_by: t.accountTickets.created_by,
      created_at: t.accountTickets.created_at,
      expires_at: t.accountTickets.expires_at,
      consumed_at: t.accountTickets.consumed_at,
      revoked_at: t.accountTickets.revoked_at,
    }).from(t.accountTickets).orderBy(desc(t.accountTickets.created_at)).limit(100);
  }

  async register(params: {
    ticket: string;
    username: string;
    displayName: string;
    password: string;
    userAgent?: string;
    ipHint?: string;
    requestId?: string;
  }) {
    const username = normalizeUsername(params.username);
    const displayName = normalizeDisplayName(params.displayName);
    const pwErr = validatePasswordStrength(params.password);
    if (pwErr) throw new DomainError('VALIDATION_ERROR', pwErr, 400);
    const ticketHash = sha256Hex(params.ticket.trim());
    const passwordHash = await hashPassword(params.password);
    const nowIso = this.nowIso();

    return this.db.transaction(async db => {
      // Atomic single-use ticket consumption prevents concurrent double registration.
      const [consumed] = await db.update(t.accountTickets)
        .set({ consumed_at: nowIso })
        .where(and(
          eq(t.accountTickets.token_hash, ticketHash),
          eq(t.accountTickets.purpose, 'register'),
          isNull(t.accountTickets.consumed_at),
          isNull(t.accountTickets.revoked_at),
          gt(t.accountTickets.expires_at, nowIso),
        ))
        .returning();

      if (!consumed) {
        await recordAudit(db, {
          actorLabel: username,
          action: 'auth.register',
          outcome: 'denied',
          requestId: params.requestId,
          metadata: { reason: 'invalid_or_used_ticket' },
          nowIso,
        });
        throw new DomainError('INVALID_TICKET', 'Registration ticket is invalid, expired, or already used', 401);
      }

      if (consumed.reserved_username && consumed.reserved_username !== username) {
        throw new DomainError('INVALID_TICKET', 'Registration ticket is reserved for a different username', 403);
      }

      const [existing] = await db.select({ id: t.users.id }).from(t.users).where(eq(t.users.username, username));
      if (existing) {
        throw new DomainError('USERNAME_TAKEN', 'This username is already taken', 409);
      }

      const userId = randomUUID();
      const [user] = await db.insert(t.users).values({
        id: userId,
        username,
        display_name: displayName,
        password_hash: passwordHash,
        status: 'active',
        token_version: 1,
        created_at: nowIso,
        updated_at: nowIso,
      }).returning();

      await db.update(t.accountTickets)
        .set({ consumed_by_user_id: userId })
        .where(eq(t.accountTickets.id, consumed.id));

      const { token: sessionToken, session } = await this.issueWebSession(db, userId, {
        userAgent: params.userAgent,
        ipHint: params.ipHint,
      });

      await recordAudit(db, {
        actorUserId: userId,
        actorLabel: username,
        action: 'auth.register',
        targetType: 'user',
        targetId: userId,
        outcome: 'success',
        requestId: params.requestId,
        metadata: { ticket_id: consumed.id },
        nowIso,
      });

      return {
        user: toPublicUser(user!),
        sessionToken,
        csrfToken: session.csrf_token,
        session,
      };
    });
  }

  async login(params: {
    username: string;
    password: string;
    userAgent?: string;
    ipHint?: string;
    requestId?: string;
  }) {
    const rawUser = params.username.trim().toLowerCase();
    const nowIso = this.nowIso();

    if (!USERNAME_REGEX.test(rawUser)) {
      await dummyVerifyPassword(params.password);
      throw new DomainError('INVALID_CREDENTIALS', 'Invalid username or password', 401);
    }

    const [user] = await this.db.select().from(t.users).where(eq(t.users.username, rawUser));
    if (!user) {
      await dummyVerifyPassword(params.password);
      await recordAudit(this.db, {
        actorLabel: rawUser,
        action: 'auth.login',
        outcome: 'failure',
        requestId: params.requestId,
        metadata: { reason: 'unknown_user' },
        nowIso,
      });
      throw new DomainError('INVALID_CREDENTIALS', 'Invalid username or password', 401);
    }

    const valid = await verifyPassword(params.password, user.password_hash);
    if (!valid || user.status !== 'active') {
      await recordAudit(this.db, {
        actorUserId: user.id,
        actorLabel: user.username,
        action: 'auth.login',
        outcome: 'failure',
        requestId: params.requestId,
        metadata: { reason: user.status !== 'active' ? 'user_disabled' : 'bad_password' },
        nowIso,
      });
      throw new DomainError('INVALID_CREDENTIALS', 'Invalid username or password', 401);
    }

    const upgradedHash = needsRehash(user.password_hash) ? await hashPassword(params.password) : null;

    return this.db.transaction(async db => {
      if (upgradedHash) {
        await db.update(t.users).set({ password_hash: upgradedHash, updated_at: nowIso }).where(eq(t.users.id, user.id));
      }
      const { token: sessionToken, session } = await this.issueWebSession(db, user.id, {
        userAgent: params.userAgent,
        ipHint: params.ipHint,
      });
      await recordAudit(db, {
        actorUserId: user.id,
        actorLabel: user.username,
        action: 'auth.login',
        targetType: 'web_session',
        targetId: session.id,
        outcome: 'success',
        requestId: params.requestId,
        nowIso,
      });
      return {
        user: toPublicUser(user),
        sessionToken,
        csrfToken: session.csrf_token,
        session,
      };
    });
  }

  async authenticateWebSession(sessionToken: string): Promise<AuthenticatedWebSession | null> {
    if (!sessionToken || sessionToken.length > 256) return null;
    const hash = sha256Hex(sessionToken);
    const now = this.now();
    const nowIso = now.toISOString();

    const [row] = await this.db
      .select({ session: t.webSessions, user: t.users })
      .from(t.webSessions)
      .innerJoin(t.users, eq(t.users.id, t.webSessions.user_id))
      .where(eq(t.webSessions.token_hash, hash));

    if (!row) return null;
    if (row.user.status !== 'active' || row.session.revoked_at !== null) return null;
    if (Date.parse(row.session.idle_expires_at) <= now.getTime() || Date.parse(row.session.absolute_expires_at) <= now.getTime()) {
      return null;
    }

    // Slide idle expiry (bounded by absolute_expires_at) if > 60s since last active.
    const nextIdleMs = Math.min(now.getTime() + SESSION_IDLE_MS, Date.parse(row.session.absolute_expires_at));
    const nextIdleIso = new Date(nextIdleMs).toISOString();
    if (now.getTime() - Date.parse(row.session.last_active_at) >= 60_000) {
      await this.db.update(t.webSessions)
        .set({ last_active_at: nowIso, idle_expires_at: nextIdleIso })
        .where(eq(t.webSessions.id, row.session.id));
    }

    return {
      user: toPublicUser(row.user),
      session: {
        id: row.session.id,
        csrf_token: row.session.csrf_token,
        created_at: row.session.created_at,
        last_active_at: nowIso,
        last_auth_at: row.session.last_auth_at,
        idle_expires_at: nextIdleIso,
        absolute_expires_at: row.session.absolute_expires_at,
      },
    };
  }

  async logout(sessionId: string, userId: string, username: string, requestId?: string) {
    const nowIso = this.nowIso();
    await this.db.transaction(async db => {
      await db.update(t.webSessions)
        .set({ revoked_at: nowIso })
        .where(and(eq(t.webSessions.id, sessionId), eq(t.webSessions.user_id, userId), isNull(t.webSessions.revoked_at)));
      await recordAudit(db, {
        actorUserId: userId,
        actorLabel: username,
        action: 'auth.logout',
        targetType: 'web_session',
        targetId: sessionId,
        outcome: 'success',
        requestId,
        nowIso,
      });
    });
  }

  async updateProfile(userId: string, displayNameRaw: string, requestId?: string) {
    const displayName = normalizeDisplayName(displayNameRaw);
    const nowIso = this.nowIso();
    return this.db.transaction(async db => {
      const [user] = await db.update(t.users)
        .set({ display_name: displayName, updated_at: nowIso })
        .where(and(eq(t.users.id, userId), eq(t.users.status, 'active')))
        .returning();
      if (!user) throw new DomainError('UNAUTHORIZED', 'Active account required', 401);
      await recordAudit(db, {
        actorUserId: user.id,
        actorLabel: user.username,
        action: 'account.profile_updated',
        targetType: 'user',
        targetId: user.id,
        outcome: 'success',
        requestId,
        nowIso,
      });
      return toPublicUser(user);
    });
  }

  async verifyUserPassword(userId: string, password: string): Promise<boolean> {
    const [user] = await this.db.select().from(t.users).where(and(eq(t.users.id, userId), eq(t.users.status, 'active')));
    if (!user) return false;
    return verifyPassword(password, user.password_hash);
  }

  async changePassword(params: {
    userId: string;
    currentSessionId: string;
    currentPassword: string;
    newPassword: string;
    requestId?: string;
  }) {
    const pwErr = validatePasswordStrength(params.newPassword);
    if (pwErr) throw new DomainError('VALIDATION_ERROR', pwErr, 400);
    const nowIso = this.nowIso();

    const [user] = await this.db.select().from(t.users).where(and(eq(t.users.id, params.userId), eq(t.users.status, 'active')));
    if (!user) throw new DomainError('UNAUTHORIZED', 'Active account required', 401);

    const ok = await verifyPassword(params.currentPassword, user.password_hash);
    if (!ok) {
      await recordAudit(this.db, {
        actorUserId: user.id,
        actorLabel: user.username,
        action: 'auth.password_changed',
        outcome: 'denied',
        requestId: params.requestId,
        metadata: { reason: 'wrong_current_password' },
        nowIso,
      });
      throw new DomainError('INVALID_CREDENTIALS', 'Current password is incorrect', 401);
    }

    const newHash = await hashPassword(params.newPassword);
    await this.db.transaction(async db => {
      await db.update(t.users)
        .set({ password_hash: newHash, token_version: sql`${t.users.token_version} + 1`, updated_at: nowIso })
        .where(eq(t.users.id, user.id));
      // Revoke all other web sessions; refresh last_auth_at on the current session.
      await db.update(t.webSessions)
        .set({ revoked_at: nowIso })
        .where(and(eq(t.webSessions.user_id, user.id), ne(t.webSessions.id, params.currentSessionId), isNull(t.webSessions.revoked_at)));
      await db.update(t.webSessions)
        .set({ last_auth_at: nowIso })
        .where(eq(t.webSessions.id, params.currentSessionId));
      await recordAudit(db, {
        actorUserId: user.id,
        actorLabel: user.username,
        action: 'auth.password_changed',
        targetType: 'user',
        targetId: user.id,
        outcome: 'success',
        requestId: params.requestId,
        nowIso,
      });
    });
  }

  async resetPassword(params: { ticket: string; newPassword: string; requestId?: string }) {
    const pwErr = validatePasswordStrength(params.newPassword);
    if (pwErr) throw new DomainError('VALIDATION_ERROR', pwErr, 400);
    const ticketHash = sha256Hex(params.ticket.trim());
    const newHash = await hashPassword(params.newPassword);
    const nowIso = this.nowIso();

    return this.db.transaction(async db => {
      const [consumed] = await db.update(t.accountTickets)
        .set({ consumed_at: nowIso })
        .where(and(
          eq(t.accountTickets.token_hash, ticketHash),
          eq(t.accountTickets.purpose, 'reset'),
          isNull(t.accountTickets.consumed_at),
          isNull(t.accountTickets.revoked_at),
          gt(t.accountTickets.expires_at, nowIso),
        ))
        .returning();

      if (!consumed || !consumed.target_user_id) {
        await recordAudit(db, {
          actorLabel: 'anonymous',
          action: 'auth.reset_password',
          outcome: 'denied',
          requestId: params.requestId,
          metadata: { reason: 'invalid_or_used_ticket' },
          nowIso,
        });
        throw new DomainError('INVALID_TICKET', 'Recovery ticket is invalid, expired, or already used', 401);
      }

      const [user] = await db.select().from(t.users).where(eq(t.users.id, consumed.target_user_id));
      if (!user || user.status !== 'active') {
        throw new DomainError('INVALID_TICKET', 'Account is not eligible for password recovery', 403);
      }

      await db.update(t.users)
        .set({ password_hash: newHash, token_version: sql`${t.users.token_version} + 1`, updated_at: nowIso })
        .where(eq(t.users.id, user.id));

      await db.update(t.accountTickets)
        .set({ consumed_by_user_id: user.id })
        .where(eq(t.accountTickets.id, consumed.id));

      // Revoke all other unused reset tickets for this user.
      await db.update(t.accountTickets)
        .set({ revoked_at: nowIso })
        .where(and(
          eq(t.accountTickets.target_user_id, user.id),
          eq(t.accountTickets.purpose, 'reset'),
          isNull(t.accountTickets.consumed_at),
          isNull(t.accountTickets.revoked_at),
        ));

      // Revoke ALL web sessions and ALL active agent credentials on account recovery.
      await db.update(t.webSessions)
        .set({ revoked_at: nowIso })
        .where(and(eq(t.webSessions.user_id, user.id), isNull(t.webSessions.revoked_at)));

      const revokedCreds = await db.update(t.agentCredentials)
        .set({ revoked_at: nowIso, revoke_reason: 'password_reset' })
        .where(and(eq(t.agentCredentials.user_id, user.id), isNull(t.agentCredentials.revoked_at)))
        .returning({ project_id: t.agentCredentials.project_id });

      const affectedProjectIds = [...new Set(revokedCreds.map(c => c.project_id))];
      for (const projectId of affectedProjectIds) {
        await terminateUserProjectRuntimesAndClaims(db, {
          userId: user.id,
          projectId,
          memberLabel: user.username,
          reason: 'password_reset',
          nowIso,
        });
        await db.update(t.projects)
          .set({ authz_version: sql`${t.projects.authz_version} + 1`, updated_at: nowIso })
          .where(eq(t.projects.id, projectId));
      }

      await recordAudit(db, {
        actorUserId: user.id,
        actorLabel: user.username,
        action: 'auth.reset_password',
        targetType: 'user',
        targetId: user.id,
        outcome: 'success',
        requestId: params.requestId,
        metadata: { ticket_id: consumed.id, revoked_credentials: revokedCreds.length },
        nowIso,
      });

      return { username: user.username, reset: true };
    });
  }

  async listWebSessions(userId: string, currentSessionId: string) {
    const nowIso = this.nowIso();
    const rows = await this.db.select({
      id: t.webSessions.id,
      user_agent: t.webSessions.user_agent,
      ip_hint: t.webSessions.ip_hint,
      created_at: t.webSessions.created_at,
      last_active_at: t.webSessions.last_active_at,
      idle_expires_at: t.webSessions.idle_expires_at,
      absolute_expires_at: t.webSessions.absolute_expires_at,
    })
      .from(t.webSessions)
      .where(and(
        eq(t.webSessions.user_id, userId),
        isNull(t.webSessions.revoked_at),
        gt(t.webSessions.idle_expires_at, nowIso),
        gt(t.webSessions.absolute_expires_at, nowIso),
      ))
      .orderBy(desc(t.webSessions.last_active_at));

    return rows.map(r => ({ ...r, current: r.id === currentSessionId }));
  }

  async revokeWebSession(userId: string, username: string, targetSessionId: string, requestId?: string) {
    const nowIso = this.nowIso();
    const [updated] = await this.db.update(t.webSessions)
      .set({ revoked_at: nowIso })
      .where(and(eq(t.webSessions.id, targetSessionId), eq(t.webSessions.user_id, userId), isNull(t.webSessions.revoked_at)))
      .returning();
    if (!updated) throw new DomainError('NOT_FOUND', 'Session was not found', 404);
    await recordAudit(this.db, {
      actorUserId: userId,
      actorLabel: username,
      action: 'auth.session_revoked',
      targetType: 'web_session',
      targetId: targetSessionId,
      outcome: 'success',
      requestId,
      nowIso,
    });
    return { revoked: true };
  }

  async revokeOtherWebSessions(userId: string, username: string, currentSessionId: string, requestId?: string) {
    const nowIso = this.nowIso();
    const revoked = await this.db.update(t.webSessions)
      .set({ revoked_at: nowIso })
      .where(and(eq(t.webSessions.user_id, userId), ne(t.webSessions.id, currentSessionId), isNull(t.webSessions.revoked_at)))
      .returning({ id: t.webSessions.id });
    await recordAudit(this.db, {
      actorUserId: userId,
      actorLabel: username,
      action: 'auth.other_sessions_revoked',
      targetType: 'user',
      targetId: userId,
      outcome: 'success',
      requestId,
      metadata: { count: revoked.length },
      nowIso,
    });
    return { revoked_count: revoked.length };
  }

  async disableUser(usernameRaw: string, reason = 'admin_disabled', actorLabel = 'admin-cli') {
    const username = normalizeUsername(usernameRaw);
    const nowIso = this.nowIso();
    return this.db.transaction(async db => {
      const [user] = await db.select().from(t.users).where(eq(t.users.username, username));
      if (!user) throw new DomainError('USER_NOT_FOUND', `User "${username}" was not found`, 404);

      await db.update(t.users)
        .set({ status: 'disabled', disabled_at: nowIso, token_version: sql`${t.users.token_version} + 1`, updated_at: nowIso })
        .where(eq(t.users.id, user.id));

      await db.update(t.webSessions)
        .set({ revoked_at: nowIso })
        .where(and(eq(t.webSessions.user_id, user.id), isNull(t.webSessions.revoked_at)));

      await db.update(t.accountTickets)
        .set({ revoked_at: nowIso })
        .where(and(eq(t.accountTickets.target_user_id, user.id), isNull(t.accountTickets.consumed_at), isNull(t.accountTickets.revoked_at)));

      const revokedCreds = await db.update(t.agentCredentials)
        .set({ revoked_at: nowIso, revoke_reason: reason })
        .where(and(eq(t.agentCredentials.user_id, user.id), isNull(t.agentCredentials.revoked_at)))
        .returning({ project_id: t.agentCredentials.project_id });

      const memberships = await db.select({ project_id: t.projectMemberships.project_id })
        .from(t.projectMemberships)
        .where(and(eq(t.projectMemberships.user_id, user.id), isNull(t.projectMemberships.left_at)));

      const projectIds = [...new Set([...revokedCreds.map(c => c.project_id), ...memberships.map(m => m.project_id)])];
      for (const projectId of projectIds) {
        await terminateUserProjectRuntimesAndClaims(db, {
          userId: user.id,
          projectId,
          memberLabel: user.username,
          reason,
          nowIso,
        });
        await db.update(t.projects)
          .set({ authz_version: sql`${t.projects.authz_version} + 1`, updated_at: nowIso })
          .where(eq(t.projects.id, projectId));
      }

      await recordAudit(db, {
        actorLabel,
        action: 'admin.user_disabled',
        targetType: 'user',
        targetId: user.id,
        outcome: 'success',
        metadata: { username: user.username, reason, revoked_credentials: revokedCreds.length },
        nowIso,
      });

      return { id: user.id, username: user.username, status: 'disabled', revoked_credentials: revokedCreds.length };
    });
  }

  async enableUser(usernameRaw: string, actorLabel = 'admin-cli') {
    const username = normalizeUsername(usernameRaw);
    const nowIso = this.nowIso();
    const [user] = await this.db.update(t.users)
      .set({ status: 'active', disabled_at: null, updated_at: nowIso })
      .where(eq(t.users.username, username))
      .returning();
    if (!user) throw new DomainError('USER_NOT_FOUND', `User "${username}" was not found`, 404);
    await recordAudit(this.db, {
      actorLabel,
      action: 'admin.user_enabled',
      targetType: 'user',
      targetId: user.id,
      outcome: 'success',
      metadata: { username: user.username },
      nowIso,
    });
    return toPublicUser(user);
  }

  async listUsers() {
    const rows = await this.db.select().from(t.users).orderBy(desc(t.users.created_at)).limit(200);
    return rows.map(toPublicUser);
  }

  /**
   * Auditable operator recovery when a project's sole owner has been disabled.
   */
  async adminTransferOwner(projectId: string, toUsernameRaw: string, actorLabel = 'admin-cli') {
    const toUsername = normalizeUsername(toUsernameRaw);
    const nowIso = this.nowIso();
    return this.db.transaction(async db => {
      await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${projectId}, 0))`);
      const [project] = await db.select().from(t.projects).where(eq(t.projects.id, projectId));
      if (!project) throw new DomainError('PROJECT_NOT_FOUND', 'Project not found', 404);
      const [targetUser] = await db.select().from(t.users).where(and(eq(t.users.username, toUsername), eq(t.users.status, 'active')));
      if (!targetUser) throw new DomainError('USER_NOT_FOUND', `Active user "${toUsername}" not found`, 404);

      const [currentOwner] = await db.select().from(t.projectMemberships)
        .where(and(eq(t.projectMemberships.project_id, projectId), eq(t.projectMemberships.role, 'owner'), isNull(t.projectMemberships.left_at)));
      if (currentOwner) {
        await db.update(t.projectMemberships).set({ role: 'member' }).where(eq(t.projectMemberships.id, currentOwner.id));
      }
      const [existingTarget] = await db.select().from(t.projectMemberships)
        .where(and(eq(t.projectMemberships.project_id, projectId), eq(t.projectMemberships.user_id, targetUser.id), isNull(t.projectMemberships.left_at)));
      if (existingTarget) {
        await db.update(t.projectMemberships).set({ role: 'owner' }).where(eq(t.projectMemberships.id, existingTarget.id));
      } else {
        await db.insert(t.projectMemberships).values({
          id: randomUUID(),
          project_id: projectId,
          user_id: targetUser.id,
          role: 'owner',
          joined_at: nowIso,
        });
      }
      await db.update(t.projects).set({
        pending_transfer_to_user_id: null,
        pending_transfer_initiated_at: null,
        version: sql`${t.projects.version} + 1`,
        authz_version: sql`${t.projects.authz_version} + 1`,
        updated_at: nowIso,
      }).where(eq(t.projects.id, projectId));

      await recordAudit(db, {
        actorLabel,
        projectId,
        action: 'admin.project_owner_transferred',
        targetType: 'project',
        targetId: projectId,
        outcome: 'success',
        metadata: { previous_owner_user_id: currentOwner?.user_id ?? null, new_owner_user_id: targetUser.id, new_owner_username: targetUser.username },
        nowIso,
      });
      return { project_id: projectId, new_owner: targetUser.username };
    });
  }
}
