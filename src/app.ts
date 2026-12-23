import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { migrationFiles } from './db/migrate.js';
import { resolve } from 'node:path';
import { eq, sql } from 'drizzle-orm';
import { Hono, type Context, type MiddlewareHandler } from 'hono';
import type { HttpBindings } from '@hono/node-server';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { bodyLimit } from 'hono/body-limit';
import { z, ZodError } from 'zod';
import { AccountService, RECENT_AUTH_WINDOW_MS, SESSION_IDLE_MS, recordAudit, type AuthenticatedWebSession } from './auth/accounts.js';
import { ProjectAccessService } from './auth/projects.js';
import { RateLimiter } from './auth/rate-limit.js';
import { authenticate, authenticatedCredential, type Credential } from './config.js';
import * as t from './db/schema.js';
import { DomainError, schemas, type Actor, type Action } from './domain/contracts.js';
import { ACTION_POLICIES } from './domain/permissions.js';
import { computeOrchestrationStats, getProjectRunDetail, listProjectRuns } from './domain/orchestration.js';
import type { CollaborationService } from './domain/service.js';
import { LocalFolders } from './local/folders.js';
import type { SoloBridgeHost } from './local/bridge-host.js';
import { LocalProjects, type LocalAccess } from './local/projects.js';
import { localReply } from './local/run-reply.js';
import { adminQuery, actionInput, adminAction, listAdmin } from './domain/admin.js';
import { lifecycle, lifecycleInput, type AdminScope } from './domain/lifecycle.js';
import { requestControl, controlInput, exchange, exchangeInput } from './domain/admin-control.js';
import { decideRun, decisionInput } from './domain/decision-card.js';
import { handleMcp } from './mcp/server.js';

export type AppOptions = {
  service: CollaborationService;
  authMode?: 'local' | 'accounts';
  credentials?: () => Credential[];
  soloRoot?: string;
  soloState?: string;
  soloBridge?: SoloBridgeHost;
  localToken?: (name: string) => string | undefined;
  publicOrigin?: string;
  instanceId?: string;
  allowedHosts?: string[];
  secureCookies?: boolean;
  trustProxy?: boolean;
  clock?: () => Date;
  accounts?: AccountService;
  projectAccess?: ProjectAccessService;
  rateLimiter?: RateLimiter;
  disableRateLimit?: boolean;
};

type AppEnvironment = {
  Variables: {
    actor?: Actor;
    localAccess: LocalAccess;
    webSession?: AuthenticatedWebSession;
    requestId: string;
  };
};

const uuidSchema = z.uuid();

function safeCompare(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export function createApp(options: AppOptions) {
  const authMode = options.authMode ?? 'local';
  if (authMode === 'local' && !options.credentials) {
    throw new Error('Local auth mode requires a credentials provider');
  }
  if (authMode === 'accounts' && options.credentials) {
    throw new Error('Accounts auth mode must not accept a file credentials provider');
  }

  const clock = options.clock ?? (() => new Date());
  const instanceId = options.instanceId ?? '';
  const accounts = authMode === 'accounts' ? (options.accounts ?? new AccountService(options.service.db, clock)) : null;
  const projectAccess = authMode === 'accounts' ? (options.projectAccess ?? new ProjectAccessService(options.service.db, instanceId, clock)) : null;
  const rateLimiter = options.rateLimiter ?? new RateLimiter(clock);

  const app = new Hono<AppEnvironment>();
  const loginSessions = new Map<string, { token: string; expires: number; csrf: string; opened: Map<string, string> }>();
  const cookieName = 'switchboard_session';
  const allowedHosts = (options.allowedHosts ?? ['localhost', '127.0.0.1']).map(h => h.toLowerCase());
  if (options.soloRoot && (authMode !== 'local' || options.trustProxy || options.publicOrigin ||
      allowedHosts.some(h => !['127.0.0.1', 'localhost'].includes(h)))) {
    throw new Error('目录功能不允许账号模式、代理或外部访问');
  }

  const clientIp = (c: Context<AppEnvironment>): string => {
    if (options.trustProxy) {
      const xff = c.req.header('x-forwarded-for');
      if (xff) return xff.split(',')[0]!.trim().slice(0, 64);
      const realIp = c.req.header('x-real-ip');
      if (realIp) return realIp.trim().slice(0, 64);
    }
    return 'direct';
  };

  const enforceRateLimit = (c: Context<AppEnvironment>, scope: string, key: string, maxAttempts: number, windowMs: number) => {
    if (options.disableRateLimit) return;
    if (!rateLimiter.consume(scope, key, maxAttempts, windowMs)) {
      throw new DomainError('RATE_LIMITED', 'Too many requests; please wait and try again', 429 as unknown as 400);
    }
  };

  app.use('*', async (c, next) => {
    c.set('requestId', randomUUID());
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Referrer-Policy', 'no-referrer');
    c.header('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    c.header('Cache-Control', 'no-store');
    const url = new URL(c.req.url);
    const rawHost = (options.trustProxy ? c.req.header('x-forwarded-host') : undefined) ?? c.req.header('host') ?? url.hostname;
    const hostHeader = rawHost.split(',')[0]!.trim().split(':')[0]!.toLowerCase();
    if (!allowedHosts.includes(hostHeader)) throw new DomainError('FORBIDDEN', 'Host is not allowed', 403);
    const origin = c.req.header('origin');
    const expectedOrigin = options.publicOrigin ?? url.origin;
    if (origin && origin !== expectedOrigin) throw new DomainError('FORBIDDEN', 'Cross-origin requests are not allowed', 403);
    await next();
  });

  app.use('*', bodyLimit({ maxSize: 256 * 1024, onError: c => c.json({ error: { code: 'PAYLOAD_TOO_LARGE', message: 'Maximum body size is 256 KiB' } }, 413) }));

  app.onError((error, c) => {
    if (error instanceof DomainError) {
      const status = (error.status as number) === 429 ? 429 : error.status;
      return c.json({ error: { code: error.code, message: error.message }, meta: { request_id: c.get('requestId') } }, status as 400 | 401 | 403 | 404 | 409 | 413 | 429 | 503);
    }
    if (error instanceof ZodError || error instanceof SyntaxError) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: 'Input does not match the contract' }, meta: { request_id: c.get('requestId') } }, 400);
    }
    console.error(JSON.stringify({ level: 'error', request_id: c.get('requestId'), error_type: error.name }));
    return c.json({ error: { code: 'UPSTREAM_UNAVAILABLE', message: 'Service unavailable; retry later' }, meta: { request_id: c.get('requestId') } }, 503);
  });

  app.get('/health', c => c.json({ status: 'ok', version: '0.1.0', auth_mode: authMode }));

  app.get('/ready', async c => {
    try {
      await options.service.db.execute(sql`SELECT 1`);
      const expectedMigrations = migrationFiles().length;
      const applied = await options.service.db.execute<{ c: number }>(sql`SELECT count(*)::int AS c FROM schema_migrations`);
      const appliedCount = Number(applied[0]?.c ?? 0);
      if (appliedCount < expectedMigrations) {
        return c.json({ status: 'not_ready', reason: 'pending_migrations', applied: appliedCount, expected: expectedMigrations }, 503);
      }
      if (authMode === 'accounts') {
        const [settings] = await options.service.db.select().from(t.instanceSettings).where(eq(t.instanceSettings.id, true));
        if (settings && settings.auth_mode !== 'accounts') {
          return c.json({ status: 'not_ready', reason: 'auth_mode_mismatch' }, 503);
        }
        if (settings && instanceId && settings.instance_id && settings.instance_id !== instanceId) {
          return c.json({ status: 'not_ready', reason: 'instance_id_mismatch' }, 503);
        }
      }
      return c.json({ status: 'ready', auth_mode: authMode, migrations: appliedCount });
    } catch {
      return c.json({ status: 'not_ready', reason: 'database_unavailable' }, 503);
    }
  });

  app.get('/auth/mode', c => c.json({
    data: {
      auth_mode: authMode,
      ...(options.soloRoot ? { solo_workspace: true } : {}),
      ...(options.soloRoot || projectAccess ? { management_console: true, decision_cards: true } : {}),
      instance_id: authMode === 'accounts' ? (instanceId || null) : null,
      public_origin: options.publicOrigin ?? null,
    },
  }));

  app.get('/', c => c.html(readFileSync(resolve('public/index.html'), 'utf8')));
  app.get('/admin', c => c.html(readFileSync(resolve('public/admin.html'), 'utf8')));
  app.get('/decision-card.js', c => { c.header('Content-Type','application/javascript'); return c.body(readFileSync(resolve('public/decision-card.js'),'utf8')); });
  app.get('/admin.js', c => { c.header('Content-Type', 'application/javascript'); return c.body(readFileSync(resolve('public/admin.js'), 'utf8')); });
  app.get('/admin.css', c => { c.header('Content-Type', 'text/css'); return c.body(readFileSync(resolve('public/admin.css'), 'utf8')); });
  app.get('/graph.js', c => { c.header('Content-Type', 'application/javascript'); return c.body(readFileSync(resolve('public/graph.js'), 'utf8')); });
  app.get('/canvas-renderer.js', c => { c.header('Content-Type', 'application/javascript'); return c.body(readFileSync(resolve('public/canvas-renderer.js'), 'utf8')); });
  app.get('/app.js', c => { c.header('Content-Type', 'application/javascript'); return c.body(readFileSync(resolve('public/app.js'), 'utf8')); });
  app.get('/folders.js', c => { c.header('Content-Type', 'application/javascript'); return c.body(readFileSync(resolve('public/folders.js'), 'utf8')); });
  app.get('/style.css', c => { c.header('Content-Type', 'text/css'); return c.body(readFileSync(resolve('public/style.css'), 'utf8')); });

  const setSessionCookie = (c: Context<AppEnvironment>, token: string) => {
    setCookie(c, cookieName, token, {
      httpOnly: true,
      sameSite: 'Strict',
      secure: options.secureCookies ?? false,
      path: '/',
      maxAge: Math.floor(SESSION_IDLE_MS / 1000),
    });
  };

  // ---- Auth Routes ----

  app.post('/auth/register', async c => {
    if (authMode !== 'accounts' || !accounts) {
      throw new DomainError('NOT_FOUND', 'Registration is only available in accounts mode', 404);
    }
    const ip = clientIp(c);
    enforceRateLimit(c, 'register_ip', ip, 10, 15 * 60_000);
    const body = z.object({
      ticket: z.string().min(10).max(256),
      username: z.string().min(3).max(32),
      display_name: z.string().min(1).max(80),
      password: z.string().min(1).max(256),
    }).strict().parse(await c.req.json());

    const result = await accounts.register({
      ticket: body.ticket,
      username: body.username,
      displayName: body.display_name,
      password: body.password,
      userAgent: c.req.header('user-agent'),
      ipHint: ip,
      requestId: c.get('requestId'),
    });
    setSessionCookie(c, result.sessionToken);
    return c.json({
      data: {
        user: result.user,
        csrf_token: result.csrfToken,
        session: {
          id: result.session.id,
          idle_expires_at: result.session.idle_expires_at,
          absolute_expires_at: result.session.absolute_expires_at,
        },
      },
      meta: { request_id: c.get('requestId') },
    }, 201);
  });

  app.post('/auth/login', async c => {
    if (authMode === 'local') {
      const { token } = z.object({ token: z.string().max(1024) }).strict().parse(await c.req.json());
      const actor = typeof token === 'string' ? authenticate(token, options.credentials!()) : undefined;
      if (!actor || actor.role !== 'human') throw new DomainError('UNAUTHORIZED', 'Use an unexpired human board token', 401);
      for (const [key, session] of loginSessions) if (session.expires <= Date.now()) loginSessions.delete(key);
      if (loginSessions.size >= 500) throw new DomainError('UPSTREAM_UNAVAILABLE', 'Too many board sessions', 503);
      const key = randomBytes(32).toString('hex');
      loginSessions.set(key, { token, expires: Date.now() + 8 * 3600000, csrf: randomBytes(32).toString('hex'), opened: new Map() });
      setSessionCookie(c, key);
      return c.json({ data: actor });
    }

    const ip = clientIp(c);
    enforceRateLimit(c, 'login_ip', ip, 20, 15 * 60_000);
    const body = z.object({
      username: z.string().min(1).max(64),
      password: z.string().min(1).max(256),
    }).strict().parse(await c.req.json());
    enforceRateLimit(c, 'login_user', body.username.trim().toLowerCase(), 10, 15 * 60_000);

    const result = await accounts!.login({
      username: body.username,
      password: body.password,
      userAgent: c.req.header('user-agent'),
      ipHint: ip,
      requestId: c.get('requestId'),
    });
    setSessionCookie(c, result.sessionToken);
    return c.json({
      data: {
        user: result.user,
        csrf_token: result.csrfToken,
        session: {
          id: result.session.id,
          idle_expires_at: result.session.idle_expires_at,
          absolute_expires_at: result.session.absolute_expires_at,
        },
      },
      meta: { request_id: c.get('requestId') },
    });
  });

  app.post('/auth/reset', async c => {
    if (authMode !== 'accounts' || !accounts) {
      throw new DomainError('NOT_FOUND', 'Password recovery is only available in accounts mode', 404);
    }
    const ip = clientIp(c);
    enforceRateLimit(c, 'reset_ip', ip, 10, 15 * 60_000);
    const body = z.object({
      ticket: z.string().min(10).max(256),
      new_password: z.string().min(1).max(256),
    }).strict().parse(await c.req.json());

    const result = await accounts.resetPassword({
      ticket: body.ticket,
      newPassword: body.new_password,
      requestId: c.get('requestId'),
    });
    deleteCookie(c, cookieName, { path: '/' });
    return c.json({ data: result, meta: { request_id: c.get('requestId') } });
  });

  app.post('/auth/logout', async c => {
    if (authMode === 'local') {
      const cookie = getCookie(c, cookieName);
      if (cookie) loginSessions.delete(cookie);
      deleteCookie(c, cookieName, { path: '/' });
      return c.json({ data: { logged_out: true } });
    }
    const cookie = getCookie(c, cookieName);
    if (cookie && accounts) {
      const web = await accounts.authenticateWebSession(cookie);
      if (web) {
        const csrfHeader = c.req.header('x-csrf-token') ?? '';
        if (!csrfHeader || !safeCompare(csrfHeader, web.session.csrf_token)) {
          throw new DomainError('FORBIDDEN', 'Invalid or missing CSRF token', 403);
        }
        await accounts.logout(web.session.id, web.user.id, web.user.username, c.get('requestId'));
      }
    }
    deleteCookie(c, cookieName, { path: '/' });
    return c.json({ data: { logged_out: true }, meta: { request_id: c.get('requestId') } });
  });

  // ---- Authentication Middleware ----

  const authenticateApiRequest: MiddlewareHandler<AppEnvironment> = async (c, next) => {
    if (authMode === 'local') {
      const bearer = c.req.header('authorization')?.match(/^Bearer (.+)$/i)?.[1];
      const cookie = getCookie(c, cookieName);
      const session = cookie ? loginSessions.get(cookie) : undefined;
      const token = bearer ?? (session && session.expires > Date.now() ? session.token : '');
      const actor = authenticate(token, options.credentials!());
      if (!actor) throw new DomainError('UNAUTHORIZED', 'Missing, expired or revoked credential', 401);
      c.set('actor', actor);
      await next();
      return;
    }

    // Accounts mode: web API uses browser session cookie ONLY; never accepts Bearer or file tokens.
    if (c.req.header('authorization')) {
      throw new DomainError('UNAUTHORIZED', 'Web API requires a browser session cookie; use /mcp for Agent Bearer credentials', 401);
    }
    const cookie = getCookie(c, cookieName);
    if (!cookie || !accounts) {
      throw new DomainError('UNAUTHORIZED', 'Sign in to continue', 401);
    }
    const web = await accounts.authenticateWebSession(cookie);
    if (!web) {
      deleteCookie(c, cookieName, { path: '/' });
      throw new DomainError('UNAUTHORIZED', 'Session expired or revoked; sign in again', 401);
    }
    if (!['GET', 'HEAD', 'OPTIONS'].includes(c.req.method)) {
      const csrfHeader = c.req.header('x-csrf-token') ?? '';
      if (!csrfHeader || !safeCompare(csrfHeader, web.session.csrf_token)) {
        throw new DomainError('FORBIDDEN', 'Invalid or missing CSRF token', 403);
      }
    }
    c.set('webSession', web);
    await next();
  };

  const authenticateMcpRequest: MiddlewareHandler<AppEnvironment> = async (c, next) => {
    if (authMode === 'local') {
      const bearer = c.req.header('authorization')?.match(/^Bearer (.+)$/i)?.[1];
      const cookie = getCookie(c, cookieName);
      const session = cookie ? loginSessions.get(cookie) : undefined;
      const token = bearer ?? (session && session.expires > Date.now() ? session.token : '');
      const actor = bearer?.startsWith('sbl_') && local && (c.env as HttpBindings)?.incoming?.socket.remoteAddress === '127.0.0.1'
        ? await local.clientActor(bearer, options.credentials!) : authenticate(token, options.credentials!());
      if (!actor) throw new DomainError('UNAUTHORIZED', 'Missing, expired or revoked credential', 401);
      c.set('actor', actor);
      await next();
      return;
    }

    // Accounts mode: /mcp uses per-project Agent Bearer credential ONLY; never accepts web cookies.
    const bearer = c.req.header('authorization')?.match(/^Bearer (.+)$/i)?.[1]?.trim();
    if (!bearer || !projectAccess) {
      throw new DomainError('UNAUTHORIZED', 'Agent Bearer credential is required for /mcp', 401);
    }
    const actor = await projectAccess.authenticateAgentToken(bearer);
    if (!actor) {
      throw new DomainError('UNAUTHORIZED', 'Missing, expired, or revoked Agent credential', 401);
    }
    c.set('actor', actor);
    await next();
  };

  app.use('/api/*', authenticateApiRequest);
  app.use('/mcp', authenticateMcpRequest);
  app.post('/executor/control', authenticateMcpRequest, async c => {
    const actor = c.get('actor');
    if (!c.req.header('authorization')?.match(/^Bearer /i) || actor?.role !== 'agent') {
      throw new DomainError('FORBIDDEN','仅限发起运行的执行客户端',403);
    }
    const data = await exchange(options.service.db, actor, exchangeInput.parse(await c.req.json()));
    return c.json({data,meta:{request_id:c.get('requestId')}});
  });

  if (options.soloState && !options.soloRoot) throw new Error('私有索引需要单人工作台授权目录');
  if (options.soloBridge && !options.soloState) throw new Error('本机桥接需要私有索引');
  const folders = options.soloRoot && new LocalFolders(options.soloRoot, clock);
  const local = options.soloRoot && folders && options.soloState && new LocalProjects(options.soloRoot,
    options.soloState, folders, options.service, clock, options.localToken ?? (() => undefined), options.soloBridge);
  if (folders) {
    app.use('/api/v1/local/*', async (c, next) => {
      const socket = (c.env as HttpBindings | undefined)?.incoming?.socket;
      const host = c.req.header('host');
      const origin = c.req.header('origin');
      const site = c.req.header('sec-fetch-site');
      const cookie = getCookie(c, cookieName);
      const session = cookie && loginSessions.get(cookie);
      const actor = c.get('actor');
      if (!socket || socket.localAddress !== '127.0.0.1' || socket.remoteAddress !== '127.0.0.1' ||
          !host || !['127.0.0.1', 'localhost'].some(h => host === h + (socket.localPort === 80 ? '' : ':' + socket.localPort)) ||
          (site && site !== 'same-origin') || (origin ? origin !== 'http://' + host : site !== 'same-origin' || c.req.method !== 'GET') ||
          Object.keys(c.req.header()).some(h => /^(forwarded$|x-forwarded-|x-real-ip$|authorization$)/i.test(h)) ||
          !session || !cookie || session.expires <= Date.now() || actor?.role !== 'human') {
        throw new DomainError('FORBIDDEN', '仅允许本机管理员的同源浏览器会话', 403);
      }
      const current = () => {
        const credentials = options.credentials!();
        const admin = authenticatedCredential(session.token, credentials);
        if (!admin?.local_admin || admin.role !== 'human' || admin.member !== actor.member || admin.repo !== actor.repo ||
            loginSessions.get(cookie) !== session || session.expires <= Date.now()) {
          throw new DomainError('FORBIDDEN', '仅允许本机管理员的同源浏览器会话', 403);
        }
        return { admin, credentials };
      };
      current();
      if (c.req.path !== '/api/v1/local/session' && !safeCompare(c.req.header('x-csrf-token') ?? '', session.csrf)) {
        throw new DomainError('FORBIDDEN', '请重新获取本机会话', 403);
      }
      c.set('localAccess', { session: session.csrf, port: socket.localPort!, opened: session.opened, current });
      await next();
    });
    app.get('/api/v1/local/session', c => c.json({
      data: { csrf_token: c.get('localAccess').session, recent: !!local,
        manage_clients: local && c.get('localAccess').current().admin.local_workspace?.manage_clients }, meta: { request_id: c.get('requestId') },
    }));
    app.get('/api/v1/local/folders', async c => {
      if (Object.values(c.req.queries()).some(values => values.length !== 1)) {
        throw new DomainError('VALIDATION_ERROR', 'Query parameters must occur once');
      }
      const data = await folders.list(c.get('localAccess').session, c.req.query());
      return c.json({ data, meta: { request_id: c.get('requestId') } });
    });
    app.post('/api/v1/local/projects/inspect', async c => {
      const access = c.get('localAccess');
      const body = await c.req.json();
      const data = local ? await local.inspect(access, body) : (await folders.inspect(access.session, body)).preview;
      return c.json({ data, meta: { request_id: c.get('requestId') } });
    });
    if (local) {
      app.on(['GET', 'POST'], '/api/v1/local/projects/:id/clients', async c => {
        const data = await local.clients(c.get('localAccess'), uuidSchema.parse(c.req.param('id')),
          c.req.method === 'POST' ? await c.req.json() : undefined);
        return c.json({ data, meta: { request_id: c.get('requestId') } });
      });
      if (options.soloBridge) app.get('/api/v1/local/projects/:id/bridge', async c => {
        const data = await local.bridgeStatus(c.get('localAccess'), uuidSchema.parse(c.req.param('id')));
        c.header('Cache-Control', 'no-store');
        return c.json({ data, meta: { request_id: c.get('requestId') } });
      });
      app.post('/api/v1/local/projects/open', async c => {
        const data = await local.open(c.get('localAccess'), await c.req.json());
        return c.json({ data, meta: { request_id: c.get('requestId') } });
      });
      app.get('/api/v1/local/projects/recent', c => c.json({
        data: local.recent(c.get('localAccess')), meta: { request_id: c.get('requestId') },
      }));
      app.delete('/api/v1/local/projects/recent/:id', c => c.json({
        data: local.hide(c.get('localAccess'), uuidSchema.parse(c.req.param('id'))), meta: { request_id: c.get('requestId') },
      }));
      app.get('/api/v1/local/projects/:id/atlas', async c => {
        const projectId = uuidSchema.parse(c.req.param('id'));
        const actor = await local.boardActor(c.get('localAccess'), projectId);
        const tag = await options.service.atlasFingerprint(actor, projectId);
        c.header('ETag', tag);
        if (c.req.header('if-none-match') === tag) return c.body(null, 304);
        const data = await options.service.project(actor, projectId);
        return c.json({ data: { ...data, projects: data.projects.filter(p => p.id === projectId) },
          meta: { request_id: c.get('requestId') } });
      });
    }
  }

  // ---- Accounts-mode Account & Project Management Routes ----

  const requireAccountsMode = (c: Context<AppEnvironment>) => {
    if (authMode !== 'accounts' || !accounts || !projectAccess) {
      throw new DomainError('NOT_FOUND', 'Route is only available in accounts mode', 404);
    }
    const web = c.get('webSession');
    if (!web) throw new DomainError('UNAUTHORIZED', 'Sign in to continue', 401);
    return { accounts, projectAccess, web };
  };

  app.get('/api/v1/me', c => {
    const { web } = requireAccountsMode(c);
    return c.json({
      data: {
        user: web.user,
        csrf_token: web.session.csrf_token,
        session: {
          id: web.session.id,
          created_at: web.session.created_at,
          last_active_at: web.session.last_active_at,
          last_auth_at: web.session.last_auth_at,
          idle_expires_at: web.session.idle_expires_at,
          absolute_expires_at: web.session.absolute_expires_at,
        },
        instance_id: instanceId || null,
      },
      meta: { request_id: c.get('requestId') },
    });
  });

  app.patch('/api/v1/me', async c => {
    const { accounts: acct, web } = requireAccountsMode(c);
    const body = z.object({ display_name: z.string().min(1).max(80) }).strict().parse(await c.req.json());
    const user = await acct.updateProfile(web.user.id, body.display_name, c.get('requestId'));
    return c.json({ data: { user }, meta: { request_id: c.get('requestId') } });
  });

  app.post('/api/v1/me/password', async c => {
    const { accounts: acct, web } = requireAccountsMode(c);
    const body = z.object({
      current_password: z.string().min(1).max(256),
      new_password: z.string().min(1).max(256),
    }).strict().parse(await c.req.json());
    await acct.changePassword({
      userId: web.user.id,
      currentSessionId: web.session.id,
      currentPassword: body.current_password,
      newPassword: body.new_password,
      requestId: c.get('requestId'),
    });
    return c.json({ data: { password_changed: true }, meta: { request_id: c.get('requestId') } });
  });

  app.get('/api/v1/me/sessions', async c => {
    const { accounts: acct, web } = requireAccountsMode(c);
    const sessions = await acct.listWebSessions(web.user.id, web.session.id);
    return c.json({ data: { sessions }, meta: { request_id: c.get('requestId') } });
  });

  app.delete('/api/v1/me/sessions/:id', async c => {
    const { accounts: acct, web } = requireAccountsMode(c);
    const sessionId = uuidSchema.parse(c.req.param('id'));
    const data = await acct.revokeWebSession(web.user.id, web.user.username, sessionId, c.get('requestId'));
    return c.json({ data, meta: { request_id: c.get('requestId') } });
  });

  app.post('/api/v1/me/sessions/revoke-others', async c => {
    const { accounts: acct, web } = requireAccountsMode(c);
    const data = await acct.revokeOtherWebSessions(web.user.id, web.user.username, web.session.id, c.get('requestId'));
    return c.json({ data, meta: { request_id: c.get('requestId') } });
  });

  app.get('/api/v1/me/invitations', async c => {
    const { projectAccess: pa, web } = requireAccountsMode(c);
    const invitations = await pa.listMyInvitations(web.user.id);
    return c.json({ data: { invitations }, meta: { request_id: c.get('requestId') } });
  });

  app.post('/api/v1/me/invitations/:id/accept', async c => {
    const { projectAccess: pa, web } = requireAccountsMode(c);
    const invitationId = uuidSchema.parse(c.req.param('id'));
    const data = await pa.acceptInvitation(web.user.id, web.user.username, invitationId, c.get('requestId'));
    return c.json({ data, meta: { request_id: c.get('requestId') } });
  });

  app.post('/api/v1/me/invitations/:id/decline', async c => {
    const { projectAccess: pa, web } = requireAccountsMode(c);
    const invitationId = uuidSchema.parse(c.req.param('id'));
    const data = await pa.declineInvitation(web.user.id, web.user.username, invitationId, c.get('requestId'));
    return c.json({ data, meta: { request_id: c.get('requestId') } });
  });

  // Projects & Membership Management
  app.get('/api/v1/projects', async c => {
    const { projectAccess: pa, web } = requireAccountsMode(c);
    const data = await pa.listProjectsForUser(web.user.id);
    return c.json({ data, meta: { request_id: c.get('requestId') } });
  });

  app.post('/api/v1/projects', async c => {
    const { projectAccess: pa, web } = requireAccountsMode(c);
    const body = z.object({
      title: z.string().min(1).max(200),
      description: z.string().max(2000).optional(),
      repo: z.string().max(300).nullable().optional(),
    }).strict().parse(await c.req.json());
    const data = await pa.createProject(web.user.id, web.user.username, body, c.get('requestId'));
    return c.json({ data, meta: { request_id: c.get('requestId') } }, 201);
  });

  app.get('/api/v1/projects/:id', async c => {
    const { projectAccess: pa, web } = requireAccountsMode(c);
    const projectId = uuidSchema.parse(c.req.param('id'));
    const data = await pa.getProjectDetail(web.user.id, projectId);
    return c.json({ data, meta: { request_id: c.get('requestId') } });
  });

  app.patch('/api/v1/projects/:id', async c => {
    const { projectAccess: pa, web } = requireAccountsMode(c);
    const projectId = uuidSchema.parse(c.req.param('id'));
    const body = z.object({
      title: z.string().min(1).max(200).optional(),
      description: z.string().max(2000).optional(),
      expected_version: z.number().int().positive(),
    }).strict().parse(await c.req.json());
    const data = await pa.updateProject(web.user.id, projectId, {
      title: body.title,
      description: body.description,
      expectedVersion: body.expected_version,
    }, c.get('requestId'));
    return c.json({ data, meta: { request_id: c.get('requestId') } });
  });

  app.post('/api/v1/projects/:id/repository', async c => {
    const { projectAccess: pa, web } = requireAccountsMode(c);
    const projectId = uuidSchema.parse(c.req.param('id'));
    const body = z.object({
      repo: z.string().min(1).max(300),
      expected_version: z.number().int().positive(),
    }).strict().parse(await c.req.json());
    const data = await pa.bindRepository(web.user.id, projectId, {
      repo: body.repo,
      expectedVersion: body.expected_version,
    }, c.get('requestId'));
    return c.json({ data, meta: { request_id: c.get('requestId') } });
  });

  app.post('/api/v1/projects/:id/archive', async c => {
    const { projectAccess: pa, web } = requireAccountsMode(c);
    const projectId = uuidSchema.parse(c.req.param('id'));
    const body = z.object({
      state: z.enum(['active', 'archived']),
      expected_version: z.number().int().positive(),
    }).strict().parse(await c.req.json());
    const data = await pa.setArchiveState(web.user.id, projectId, {
      state: body.state,
      expectedVersion: body.expected_version,
    }, c.get('requestId'));
    return c.json({ data, meta: { request_id: c.get('requestId') } });
  });

  app.get('/api/v1/projects/:id/members', async c => {
    const { projectAccess: pa, web } = requireAccountsMode(c);
    const projectId = uuidSchema.parse(c.req.param('id'));
    const data = await pa.listMembersAndInvitations(web.user.id, projectId);
    return c.json({ data, meta: { request_id: c.get('requestId') } });
  });

  app.post('/api/v1/projects/:id/invitations', async c => {
    const { projectAccess: pa, web } = requireAccountsMode(c);
    enforceRateLimit(c, 'invite_user', web.user.id, 20, 15 * 60_000);
    const projectId = uuidSchema.parse(c.req.param('id'));
    const body = z.object({
      username: z.string().min(3).max(32),
      expires_in_days: z.number().int().min(1).max(30).optional(),
    }).strict().parse(await c.req.json());
    const data = await pa.inviteMember(web.user.id, projectId, {
      username: body.username,
      expiresInDays: body.expires_in_days,
    }, c.get('requestId'));
    return c.json({ data, meta: { request_id: c.get('requestId') } }, 201);
  });

  app.delete('/api/v1/projects/:id/invitations/:invitationId', async c => {
    const { projectAccess: pa, web } = requireAccountsMode(c);
    const projectId = uuidSchema.parse(c.req.param('id'));
    const invitationId = uuidSchema.parse(c.req.param('invitationId'));
    const data = await pa.revokeInvitation(web.user.id, projectId, invitationId, c.get('requestId'));
    return c.json({ data, meta: { request_id: c.get('requestId') } });
  });

  app.delete('/api/v1/projects/:id/members/:membershipId', async c => {
    const { projectAccess: pa, web } = requireAccountsMode(c);
    const projectId = uuidSchema.parse(c.req.param('id'));
    const membershipId = uuidSchema.parse(c.req.param('membershipId'));
    const data = await pa.removeMember(web.user.id, projectId, membershipId, c.get('requestId'));
    return c.json({ data, meta: { request_id: c.get('requestId') } });
  });

  app.post('/api/v1/projects/:id/leave', async c => {
    const { projectAccess: pa, web } = requireAccountsMode(c);
    const projectId = uuidSchema.parse(c.req.param('id'));
    const data = await pa.leaveProject(web.user.id, projectId, c.get('requestId'));
    return c.json({ data, meta: { request_id: c.get('requestId') } });
  });

  app.post('/api/v1/projects/:id/transfer', async c => {
    const { accounts: acct, projectAccess: pa, web } = requireAccountsMode(c);
    const projectId = uuidSchema.parse(c.req.param('id'));
    const body = z.object({
      target_user_id: uuidSchema,
      password: z.string().min(1).max(256).optional(),
    }).strict().parse(await c.req.json());

    const recentAuthOk = clock().getTime() - Date.parse(web.session.last_auth_at) <= RECENT_AUTH_WINDOW_MS;
    if (body.password) {
      const ok = await acct.verifyUserPassword(web.user.id, body.password);
      if (!ok) throw new DomainError('INVALID_CREDENTIALS', 'Password verification failed', 401);
    } else if (!recentAuthOk) {
      throw new DomainError('REAUTH_REQUIRED', 'Please confirm your password to transfer project ownership', 403);
    }

    const data = await pa.initiateOwnershipTransfer(web.user.id, projectId, body.target_user_id, c.get('requestId'));
    return c.json({ data, meta: { request_id: c.get('requestId') } });
  });

  app.post('/api/v1/projects/:id/transfer/accept', async c => {
    const { projectAccess: pa, web } = requireAccountsMode(c);
    const projectId = uuidSchema.parse(c.req.param('id'));
    const data = await pa.acceptOwnershipTransfer(web.user.id, projectId, c.get('requestId'));
    return c.json({ data, meta: { request_id: c.get('requestId') } });
  });

  // Agent Credentials
  app.get('/api/v1/projects/:id/credentials', async c => {
    const { projectAccess: pa, web } = requireAccountsMode(c);
    const projectId = uuidSchema.parse(c.req.param('id'));
    const credentials = await pa.listAgentCredentials(web.user.id, projectId);
    return c.json({ data: { credentials }, meta: { request_id: c.get('requestId') } });
  });

  app.post('/api/v1/projects/:id/credentials', async c => {
    const { projectAccess: pa, web } = requireAccountsMode(c);
    const projectId = uuidSchema.parse(c.req.param('id'));
    const body = z.object({
      label: z.string().min(1).max(80),
      expires_in_days: z.number().int().min(1).max(365).optional(),
    }).strict().parse(await c.req.json());
    const data = await pa.issueAgentCredential(web.user.id, projectId, {
      label: body.label,
      expiresInDays: body.expires_in_days,
    }, c.get('requestId'));
    return c.json({ data, meta: { request_id: c.get('requestId') } }, 201);
  });

  app.delete('/api/v1/projects/:id/credentials/:credentialId', async c => {
    const { projectAccess: pa, web } = requireAccountsMode(c);
    const projectId = uuidSchema.parse(c.req.param('id'));
    const credentialId = uuidSchema.parse(c.req.param('credentialId'));
    const data = await pa.revokeAgentCredential(web.user.id, projectId, credentialId, c.get('requestId'));
    return c.json({ data, meta: { request_id: c.get('requestId') } });
  });

  app.patch('/api/v1/projects/:id/credentials/:credentialId/planning', async c => {
    const { projectAccess: pa, web } = requireAccountsMode(c);
    const projectId = uuidSchema.parse(c.req.param('id'));
    const credentialId = uuidSchema.parse(c.req.param('credentialId'));
    const body = z.object({ can_plan: z.boolean() }).strict().parse(await c.req.json());
    const data = await pa.setCredentialPlanning(web.user.id, projectId, credentialId, body.can_plan, c.get('requestId'));
    return c.json({ data, meta: { request_id: c.get('requestId') } });
  });

  // ---- Helper: Resolve Web Actor in Accounts Mode from Target Entity ----

  const resolveProjectIdForResource = async (ref: { project_id?: string; goal_id?: string; change_id?: string; decision_id?: string }): Promise<string | null> => {
    if (ref.project_id) return ref.project_id;
    if (ref.goal_id) {
      const [g] = await options.service.db.select({ project_id: t.goals.project_id }).from(t.goals).where(eq(t.goals.id, ref.goal_id));
      return g?.project_id ?? null;
    }
    if (ref.change_id) {
      const [row] = await options.service.db
        .select({ project_id: t.goals.project_id })
        .from(t.changes)
        .innerJoin(t.goals, eq(t.goals.id, t.changes.goal_id))
        .where(eq(t.changes.id, ref.change_id));
      return row?.project_id ?? null;
    }
    if (ref.decision_id) {
      const [row] = await options.service.db
        .select({ project_id: t.goals.project_id })
        .from(t.decisionImpacts)
        .innerJoin(t.changes, eq(t.changes.id, t.decisionImpacts.change_id))
        .innerJoin(t.goals, eq(t.goals.id, t.changes.goal_id))
        .where(eq(t.decisionImpacts.decision_id, ref.decision_id))
        .limit(1);
      return row?.project_id ?? null;
    }
    return null;
  };

  // ---- Shared Board & Collaboration Routes ----

  if (local) app.get('/api/v1/local/projects/:id/findings', async c => {
    const id = uuidSchema.parse(c.req.param('id'));
    const actor = await local.boardActor(c.get('localAccess'), id);
    const query = z.union([
      z.object({ scope: z.literal('project'), project_id: z.literal(id) }).strict(),
      z.object({ scope: z.literal('change'), change_id: uuidSchema }).strict(),
    ]).parse(c.req.query());
    if (query.scope === 'change' && await resolveProjectIdForResource(query) !== id) {
      throw new DomainError('NOT_FOUND', 'Resource was not found', 404);
    }
    return c.json({ data: await options.service.readFindings(actor, query), meta: { request_id: c.get('requestId') } });
  });

  app.get('/api/v1/atlas', async c => {
    const query = schemas.switchboard_get_project.parse(c.req.query());
    let actor: Actor;
    if (authMode === 'accounts') {
      const { projectAccess: pa, web } = requireAccountsMode(c);
      if (!query.project_id) {
        throw new DomainError('VALIDATION_ERROR', 'project_id is required in accounts mode', 400);
      }
      actor = await pa.resolveWebActorForProject(web.user.id, query.project_id);
    } else {
      actor = c.get('actor')!;
    }
    // Never cache an older snapshot under a fingerprint observed after it.
    const etag = await options.service.atlasFingerprint(actor, query.project_id);
    c.header('ETag', etag);
    if (c.req.header('if-none-match') === etag) return c.body(null, 304);
    const data = await options.service.execute(actor, 'switchboard_get_project', query);
    return c.json({ data, meta: { request_id: c.get('requestId') } });
  });

  app.get('/api/v1/findings', async c => {
    if (Object.values(c.req.queries()).some(values => values.length !== 1)) {
      throw new DomainError('VALIDATION_ERROR', 'Query parameters must occur once');
    }
    const q = c.req.query();
    let actor: Actor;
    if (authMode === 'accounts') {
      const { projectAccess: pa, web } = requireAccountsMode(c);
      if (q.scope === 'repo') {
        throw new DomainError('VALIDATION_ERROR', 'scope=repo is not allowed in accounts mode; use scope=project or scope=change', 400);
      }
      const targetProjectId = q.scope === 'project'
        ? (q.project_id ? uuidSchema.parse(q.project_id) : null)
        : q.scope === 'change'
          ? await resolveProjectIdForResource({ change_id: q.change_id ? uuidSchema.parse(q.change_id) : undefined })
          : null;
      if (!targetProjectId) throw new DomainError('NOT_FOUND', 'Resource was not found', 404);
      actor = await pa.resolveWebActorForProject(web.user.id, targetProjectId);
    } else {
      actor = c.get('actor')!;
    }
    return c.json({ data: await options.service.readFindings(actor, q), meta: { request_id: c.get('requestId') } });
  });

  const resolveProjectActor = async (c: Context<AppEnvironment>, projectId: string): Promise<Actor> => {
    if (local && c.get('localAccess')) return local.boardActor(c.get('localAccess'), projectId);
    if (authMode === 'accounts') {
      const { projectAccess: pa, web } = requireAccountsMode(c);
      return pa.resolveWebActorForProject(web.user.id, projectId);
    }
    return c.get('actor')!;
  };

  if (local && options.soloState) {
    const state = options.soloState;
    // Historical private drafts remain readable, but new decisions have a single write path.
    app.get('/api/v1/local/projects/:id/runs/:runId/reply', async c => {
      const projectId = uuidSchema.parse(c.req.param('id'));
      const runId = uuidSchema.parse(c.req.param('runId'));
      const access = c.get('localAccess');
      const actor = c.req.query('folder') === '1' ? await local.boardActor(access, projectId) : c.get('actor')!;
      const { etag, data } = await getProjectRunDetail(options.service.db, actor, projectId, runId);
      if (data?.run.state !== 'waiting_input' || c.req.header('if-match') !== etag) {
        throw new DomainError('RUN_CHANGED', '运行已更新，请重新打开执行历史', 409);
      }
      const { admin } = access.current();
      const reply = await localReply(state, admin.member, projectId, runId, etag);
      c.header('Cache-Control', 'no-store');
      return c.json({ data: reply, meta: { request_id: c.get('requestId') } });
    });
  }

  const retention = z.coerce.number().int().min(1).max(3650).default(30).parse(process.env.SWITCHBOARD_TRASH_DAYS);
  if (folders || projectAccess) {
    const base = folders ? '/api/v1/local/admin' : '/api/v1/admin';
    const scopeFor = (c: Context<AppEnvironment>): AdminScope => {
      if (projectAccess) {
        const { web } = requireAccountsMode(c);
        return { member: web.user.username, userId: web.user.id };
      }
      const access = c.get('localAccess');
      const { admin } = access.current();
      const folder = uuidSchema.optional().parse(c.req.header('x-admin-folder'));
      if (folder && !local) throw new DomainError('FORBIDDEN','目录未授权',403);
      return { member: admin.member, repo: folder && local ? local.adminGrant(access, folder).grant.repo : admin.repo, folder };
    };
    app.get(base, async c => {
      const scope = scopeFor(c);
      const query = adminQuery.parse(c.req.query());
      if (local && !scope.folder) {
        scope.additional = local.adminFolders(c.get('localAccess')).filter(g => !g.recoveryOnly || query.view === 'trash');
      }
      const data = await listAdmin(options.service.db, scope, query);
      return c.json({data,meta:{request_id:c.get('requestId')}});
    });
    app.post(base + '/lifecycle', async c => {
      const body = lifecycleInput.parse(await c.req.json());
      const scope = scopeFor(c);
      if (local && !scope.folder && body.op === 'restore' && body.kind === 'project') {
        const grants = local.adminFolders(c.get('localAccess')).filter(g => body.ids.includes(g.id) && g.repo !== scope.repo);
        if (grants.length) {
          if (body.ids.length !== 1) throw new DomainError('ADMIN_CONFLICT','请按授权目录分别恢复',409);
          scope.repo = grants[0]!.repo;
          scope.folder = grants[0]!.id;
        }
      }
      const data = await lifecycle(options.service.db,scope,body,retention);
      return c.json({data,meta:{request_id:c.get('requestId')}});
    });
    app.post(base + '/decision', async c => {
      const input=decisionInput.parse(await c.req.json());
      const data=await decideRun(options.service.db,scopeFor(c),input);
      c.header('Cache-Control','no-store');
      return c.json({data,meta:{request_id:c.get('requestId')}});
    });
    app.post(base + '/control', async c => {
      const input = controlInput.parse(await c.req.json());
      const data = await requestControl(options.service.db,scopeFor(c),input);
      return c.json({data,meta:{request_id:c.get('requestId')}},202);
    });
    app.post(base + '/action', async c => {
      const body = actionInput.parse(await c.req.json());
      const scope = scopeFor(c);
      const actor = projectAccess ? await projectAccess.resolveWebActorForProject(scope.userId!,uuidSchema.parse(body.project))
        : { member:scope.member,repo:scope.repo!,role:'human' as const };
      const data = await adminAction(options.service,scope,actor,body,clock);
      return c.json({data,meta:{request_id:c.get('requestId')}});
    });
  }

  const projectReads = new Hono<AppEnvironment>();
  projectReads.get('/:id/runs', async c => {
    const projectId = uuidSchema.parse(c.req.param('id'));
    const actor = await resolveProjectActor(c, projectId);
    if (Object.values(c.req.queries()).some(values => values.length !== 1)) {
      throw new DomainError('VALIDATION_ERROR', 'Query parameters must occur once');
    }
    const query = z.object({ before: uuidSchema.optional(), change_id: uuidSchema.optional() }).strict().parse(c.req.query());
    const data = await listProjectRuns(options.service.db, actor, projectId, query);
    return c.json({ data, meta: { request_id: c.get('requestId') } });
  });

  projectReads.get('/:id/runs/:runId', async c => {
    const projectId = uuidSchema.parse(c.req.param('id'));
    const runId = uuidSchema.parse(c.req.param('runId'));
    const actor = await resolveProjectActor(c, projectId);
    const { etag, data } = await getProjectRunDetail(options.service.db, actor, projectId, runId, c.req.header('if-none-match'));
    c.header('ETag', etag);
    if (c.req.header('if-none-match') === etag) return c.body(null, 304);
    return c.json({ data, meta: { request_id: c.get('requestId') } });
  });

  projectReads.get('/:id/orchestration/stats', async c => {
    const projectId = uuidSchema.parse(c.req.param('id'));
    const actor = await resolveProjectActor(c, projectId);
    const stats = await computeOrchestrationStats(options.service.db, actor, projectId);
    return c.json({ data: stats, meta: { request_id: c.get('requestId') } });
  });

  app.route('/api/v1/projects', projectReads);
  if (local) app.route('/api/v1/local/projects', projectReads);

  app.get('/api/v1/context', async c => {
    const q = c.req.query();
    let actor: Actor;
    if (authMode === 'accounts') {
      const { projectAccess: pa, web } = requireAccountsMode(c);
      const targetProjectId = await resolveProjectIdForResource({
        goal_id: q.goal_id ? uuidSchema.parse(q.goal_id) : undefined,
        change_id: q.change_id ? uuidSchema.parse(q.change_id) : undefined,
      });
      if (!targetProjectId) throw new DomainError('NOT_FOUND', 'Resource was not found', 404);
      actor = await pa.resolveWebActorForProject(web.user.id, targetProjectId);
    } else {
      actor = c.get('actor')!;
    }
    return c.json({ data: await options.service.execute(actor, 'switchboard_get_context', q), meta: { request_id: c.get('requestId') } });
  });

  app.post('/api/v1/tools/:action', async c => {
    const action = c.req.param('action');
    if (!Object.hasOwn(schemas, action) || action === 'resolve_decision') {
      throw new DomainError('NOT_FOUND', 'Tool not found', 404);
    }
    const body = z.record(z.string(), z.unknown()).parse(await c.req.json());
    const key = c.req.header('Idempotency-Key');
    if (key && body.request_id && key !== body.request_id) {
      throw new DomainError('IDEMPOTENCY_CONFLICT', 'Header and body request IDs disagree', 409);
    }
    const input = key ? { ...body, request_id: key } : body;

    let actor: Actor;
    if (authMode === 'accounts') {
      const { projectAccess: pa, web } = requireAccountsMode(c);
      const policy = ACTION_POLICIES[action as Action];
      if (!policy.exposedOnWebTools || !policy.accountModeEnabled) {
        throw new DomainError('FORBIDDEN', 'This tool is not available via the web tools endpoint in accounts mode', 403);
      }
      const targetProjectId = await resolveProjectIdForResource({
        project_id: typeof input.project_id === 'string' ? uuidSchema.parse(input.project_id) : undefined,
        goal_id: typeof input.goal_id === 'string' ? uuidSchema.parse(input.goal_id) : undefined,
        change_id: typeof input.change_id === 'string' ? uuidSchema.parse(input.change_id) : undefined,
      });
      if (!targetProjectId) throw new DomainError('NOT_FOUND', 'Resource was not found', 404);
      actor = await pa.resolveWebActorForProject(web.user.id, targetProjectId);
      if (actor.account?.project_role !== 'owner') {
        throw new DomainError('FORBIDDEN', 'Only the project owner may execute this management action', 403);
      }
    } else {
      actor = c.get('actor')!;
    }

    const data = await options.service.execute(actor, action as Action, input);
    return c.json({ data, meta: { request_id: c.get('requestId') } });
  });

  app.post('/api/v1/decisions/:id/resolve', async c => {
    const body = z.record(z.string(), z.unknown()).parse(await c.req.json());
    const key = c.req.header('Idempotency-Key');
    if (key && body.request_id && key !== body.request_id) {
      throw new DomainError('IDEMPOTENCY_CONFLICT', 'Header and body request IDs disagree', 409);
    }
    const decisionId = uuidSchema.parse(c.req.param('id'));

    let actor: Actor;
    if (authMode === 'accounts') {
      const { projectAccess: pa, web } = requireAccountsMode(c);
      const targetProjectId = await resolveProjectIdForResource({ decision_id: decisionId });
      if (!targetProjectId) throw new DomainError('DECISION_NOT_FOUND', 'Decision was not found', 404);
      actor = await pa.resolveWebActorForProject(web.user.id, targetProjectId);
      if (actor.account?.project_role !== 'owner') {
        throw new DomainError('FORBIDDEN', 'Only the project owner may resolve exception decisions', 403);
      }
    } else {
      actor = c.get('actor')!;
    }

    const data = await options.service.execute(actor, 'resolve_decision', {
      ...body,
      request_id: key ?? body.request_id,
      decision_id: decisionId,
    });
    if (authMode === 'accounts' && actor.account) {
      await recordAudit(options.service.db, {
        actorUserId: actor.account.user_id,
        actorLabel: actor.account.username,
        projectId: actor.account.project_id,
        action: 'decision.human_resolved',
        targetType: 'decision',
        targetId: decisionId,
        outcome: 'success',
        requestId: c.get('requestId'),
        nowIso: clock().toISOString(),
      });
    }
    return c.json({ data, meta: { request_id: c.get('requestId') } });
  });

  app.post('/mcp', async c => handleMcp(c.req.raw, c.get('actor')!, options.service));
  app.on(['GET', 'DELETE'], '/mcp', c => {
    c.header('Allow', 'POST');
    return c.json({ error: { code: 'METHOD_NOT_ALLOWED', message: 'Stateless MCP supports POST only' } }, 405);
  });
  app.notFound(c => c.json({ error: { code: 'NOT_FOUND', message: 'Route was not found' } }, 404));
  return app;
}
