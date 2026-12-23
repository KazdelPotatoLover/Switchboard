import type { Action } from './contracts.js';

export type AccessRole =
  | 'local_admin'
  | 'authenticated_user'
  | 'project_owner'
  | 'project_member'
  | 'project_agent'
  | 'project_planning_agent';

export type ResourceScope =
  | 'account'
  | 'project'
  | 'project_goal'
  | 'project_change'
  | 'project_decision'
  | 'project_session'
  | 'project_finding';

export type ActionPermissionPolicy = {
  action: Action;
  exposedOnMcp: boolean;
  exposedOnWebTools: boolean;
  accountModeEnabled: boolean;
  allowedWebRoles: AccessRole[];
  allowedAgentRoles: AccessRole[];
  resourceScope: ResourceScope;
  ownershipRule: string;
  lockScope: 'project' | 'none';
  legacyRepoCoupling: string;
};

/**
 * Authoritative permission and isolation policy for every domain action in `schemas`.
 * Adding a new action to `contracts.ts` without registering a policy here fails `tests/permissions.test.ts`.
 */
export const ACTION_POLICIES: Record<Action, ActionPermissionPolicy> = {
  switchboard_begin_work: {
    action: 'switchboard_begin_work',
    exposedOnMcp: true,
    exposedOnWebTools: false,
    accountModeEnabled: true,
    allowedWebRoles: [],
    allowedAgentRoles: ['project_agent'],
    resourceScope: 'project',
    ownershipRule: 'Credential must be bound to target project_id; conversation intent keyed by (project_id, origin_user_id, conversation_key, intent_key).',
    lockScope: 'project',
    legacyRepoCoupling: 'Locked by repo; intent keyed by origin_member; session matched by repo+member.',
  },
  switchboard_update_intent: {
    action: 'switchboard_update_intent',
    exposedOnMcp: true,
    exposedOnWebTools: false,
    accountModeEnabled: true,
    allowedWebRoles: [],
    allowedAgentRoles: ['project_agent'],
    resourceScope: 'project_goal',
    ownershipRule: 'Goal must belong to credential project_id and origin_user_id must match credential user_id.',
    lockScope: 'project',
    legacyRepoCoupling: 'Checked origin_member === actor.member and repo === actor.repo.',
  },
  switchboard_register_goal: {
    action: 'switchboard_register_goal',
    exposedOnMcp: true,
    exposedOnWebTools: false,
    accountModeEnabled: true,
    allowedWebRoles: ['project_owner'],
    allowedAgentRoles: ['project_agent', 'project_planning_agent'],
    resourceScope: 'project',
    ownershipRule: 'Explicit project_id required (no implicit default project); planning fields require project_planning_agent or project_owner.',
    lockScope: 'project',
    legacyRepoCoupling: 'Fell back to defaultProject() by repo; planning check used planning_agents string list.',
  },
  switchboard_start_work: {
    action: 'switchboard_start_work',
    exposedOnMcp: true,
    exposedOnWebTools: false,
    accountModeEnabled: true,
    allowedWebRoles: [],
    allowedAgentRoles: ['project_agent'],
    resourceScope: 'project_goal',
    ownershipRule: 'Goal, existing_change_id, session_id, and depends_on_change_ids must belong to credential project_id; managed mode required in account mode.',
    lockScope: 'project',
    legacyRepoCoupling: 'Checked repo only on goal/change/session; allowed legacy mode on is_default project.',
  },
  switchboard_get_context: {
    action: 'switchboard_get_context',
    exposedOnMcp: true,
    exposedOnWebTools: false,
    accountModeEnabled: true,
    allowedWebRoles: ['project_owner', 'project_member'],
    allowedAgentRoles: ['project_agent'],
    resourceScope: 'project_change',
    ownershipRule: 'Goal or change+session must belong to authorized project_id; agent session must belong to same credential/membership.',
    lockScope: 'none',
    legacyRepoCoupling: 'Filtered findings, decisions, feedback, and sessions by repo; participant checked member name.',
  },
  switchboard_report_progress: {
    action: 'switchboard_report_progress',
    exposedOnMcp: true,
    exposedOnWebTools: false,
    accountModeEnabled: true,
    allowedWebRoles: [],
    allowedAgentRoles: ['project_agent'],
    resourceScope: 'project_change',
    ownershipRule: 'Change, session, lease, and optional feedback.change_id must all belong to credential project_id and current session/credential.',
    lockScope: 'project',
    legacyRepoCoupling: 'feedback.change_id only verified repo (not project_id); lease checked member name.',
  },
  switchboard_publish_findings: {
    action: 'switchboard_publish_findings',
    exposedOnMcp: true,
    exposedOnWebTools: false,
    accountModeEnabled: true,
    allowedWebRoles: [],
    allowedAgentRoles: ['project_agent'],
    resourceScope: 'project_change',
    ownershipRule: 'Change, session, refutes_id, and supersedes_id must belong to credential project_id; supersedes_id requires same author user_id.',
    lockScope: 'project',
    legacyRepoCoupling: 'Author match used sessions.member string; filtered by repo.',
  },
  switchboard_record_feedback: {
    action: 'switchboard_record_feedback',
    exposedOnMcp: true,
    exposedOnWebTools: false,
    accountModeEnabled: true,
    allowedWebRoles: [],
    allowedAgentRoles: ['project_agent'],
    resourceScope: 'project_change',
    ownershipRule: 'Change, session, refutes_id, and supersedes_id must belong to credential project_id; supersedes_id requires same author user_id.',
    lockScope: 'project',
    legacyRepoCoupling: 'Author match used sessions.member string; filtered by repo.',
  },
  switchboard_record_relation: {
    action: 'switchboard_record_relation',
    exposedOnMcp: true,
    exposedOnWebTools: false,
    accountModeEnabled: true,
    allowedWebRoles: [],
    allowedAgentRoles: ['project_agent'],
    resourceScope: 'project_change',
    ownershipRule: 'change_id, other_change_id, and supersedes_id must belong to credential project_id; mutual confirmation checks distinct user_id; supersedes_id requires same user_id.',
    lockScope: 'project',
    legacyRepoCoupling: 'Used member string for mutual confirmation and supersede; queried work_relations by repo.',
  },
  switchboard_record_feedback_use: {
    action: 'switchboard_record_feedback_use',
    exposedOnMcp: true,
    exposedOnWebTools: false,
    accountModeEnabled: true,
    allowedWebRoles: [],
    allowedAgentRoles: ['project_agent'],
    resourceScope: 'project_finding',
    ownershipRule: 'change_id, session_id, and finding_id must belong to credential project_id.',
    lockScope: 'project',
    legacyRepoCoupling: 'Queried findings by repo; attributed by member string.',
  },
  switchboard_propose_decision: {
    action: 'switchboard_propose_decision',
    exposedOnMcp: true,
    exposedOnWebTools: false,
    accountModeEnabled: true,
    allowedWebRoles: [],
    allowedAgentRoles: ['project_agent'],
    resourceScope: 'project_decision',
    ownershipRule: 'change_id, session_id, and every affected_change_ids entry must belong to credential project_id; deduplication strictly scoped to project_id.',
    lockScope: 'project',
    legacyRepoCoupling: 'decisions lacked project_id; affected_change_ids and dedup checked repo only (cross-project leak).',
  },
  switchboard_review_decision: {
    action: 'switchboard_review_decision',
    exposedOnMcp: true,
    exposedOnWebTools: false,
    accountModeEnabled: true,
    allowedWebRoles: [],
    allowedAgentRoles: ['project_agent'],
    resourceScope: 'project_decision',
    ownershipRule: 'decision_id, change_id, session_id, and active lease must belong to credential project_id and current session.',
    lockScope: 'project',
    legacyRepoCoupling: 'Queried decisions and decision_reviews by repo.',
  },
  switchboard_manage_session: {
    action: 'switchboard_manage_session',
    exposedOnMcp: true,
    exposedOnWebTools: false,
    accountModeEnabled: true,
    allowedWebRoles: [],
    allowedAgentRoles: ['project_agent'],
    resourceScope: 'project_session',
    ownershipRule: 'Session and runtime are bound to credential_id, membership_id, user_id, and project_id; different clients of the same user cannot recover/heartbeat/close each other.',
    lockScope: 'project',
    legacyRepoCoupling: 'Sessions had no project_id or credential_id; matched by repo+member.',
  },
  switchboard_get_updates: {
    action: 'switchboard_get_updates',
    exposedOnMcp: true,
    exposedOnWebTools: false,
    accountModeEnabled: true,
    allowedWebRoles: [],
    allowedAgentRoles: ['project_agent'],
    resourceScope: 'project_session',
    ownershipRule: 'Session must belong to current credential_id, membership_id, and project_id; deliveries filtered by project_id and session_id.',
    lockScope: 'none',
    legacyRepoCoupling: 'Filtered deliveries by repo+session_id; publish excluded by member name.',
  },
  switchboard_ack_updates: {
    action: 'switchboard_ack_updates',
    exposedOnMcp: true,
    exposedOnWebTools: false,
    accountModeEnabled: true,
    allowedWebRoles: [],
    allowedAgentRoles: ['project_agent'],
    resourceScope: 'project_session',
    ownershipRule: 'Session and every delivery_id must belong to current credential_id and project_id.',
    lockScope: 'project',
    legacyRepoCoupling: 'Filtered deliveries by repo+session_id.',
  },
  switchboard_get_project: {
    action: 'switchboard_get_project',
    exposedOnMcp: true,
    exposedOnWebTools: false,
    accountModeEnabled: true,
    allowedWebRoles: ['project_owner', 'project_member'],
    allowedAgentRoles: ['project_agent'],
    resourceScope: 'project',
    ownershipRule: 'Account mode requires explicit project_id for web users (must be active member/owner) and returns only the credential-bound project for agents (rejecting conflicting project_id).',
    lockScope: 'none',
    legacyRepoCoupling: 'Returned all projects in repo; omitted project_id aggregated across all projects in repo.',
  },
  switchboard_manage_project: {
    action: 'switchboard_manage_project',
    exposedOnMcp: true,
    exposedOnWebTools: false,
    accountModeEnabled: false,
    allowedWebRoles: ['project_owner'],
    allowedAgentRoles: [],
    resourceScope: 'project',
    ownershipRule: 'Account mode replaces this with dedicated /api/v1/projects routes; disabled on MCP and generic /api/v1/tools in account mode.',
    lockScope: 'project',
    legacyRepoCoupling: 'Allowed any human token in repo to create/update any project in repo.',
  },
  switchboard_manage_milestone: {
    action: 'switchboard_manage_milestone',
    exposedOnMcp: true,
    exposedOnWebTools: true,
    accountModeEnabled: true,
    allowedWebRoles: ['project_owner'],
    allowedAgentRoles: ['project_planning_agent'],
    resourceScope: 'project',
    ownershipRule: 'Requires project_owner (web) or explicitly granted planning capability on credential (MCP) within project_id.',
    lockScope: 'project',
    legacyRepoCoupling: 'Checked planning_agents string list and repo.',
  },
  switchboard_manage_goal: {
    action: 'switchboard_manage_goal',
    exposedOnMcp: true,
    exposedOnWebTools: true,
    accountModeEnabled: true,
    allowedWebRoles: ['project_owner'],
    allowedAgentRoles: ['project_planning_agent'],
    resourceScope: 'project_goal',
    ownershipRule: 'Goal must belong to project_id; requires project_owner (web) or planning capability on credential (MCP).',
    lockScope: 'project',
    legacyRepoCoupling: 'Checked planning_agents string list and repo.',
  },
  switchboard_manage_work: {
    action: 'switchboard_manage_work',
    exposedOnMcp: true,
    exposedOnWebTools: true,
    accountModeEnabled: true,
    allowedWebRoles: ['project_owner'],
    allowedAgentRoles: ['project_agent', 'project_planning_agent'],
    resourceScope: 'project_change',
    ownershipRule: 'Change and dependencies must belong to project_id; active lease requires lease holder session/credential; unclaimed edit checks creator user_id, participant session, or owner/planner.',
    lockScope: 'project',
    legacyRepoCoupling: 'Cycle detection loaded all change_dependencies in repo; creator checked member name.',
  },
  switchboard_manage_claim: {
    action: 'switchboard_manage_claim',
    exposedOnMcp: true,
    exposedOnWebTools: false,
    accountModeEnabled: true,
    allowedWebRoles: [],
    allowedAgentRoles: ['project_agent'],
    resourceScope: 'project_change',
    ownershipRule: 'Change, session, and lease must belong to credential project_id and current credential/session; peer duplicate checks compare user_id/session_id.',
    lockScope: 'project',
    legacyRepoCoupling: 'Filtered claims and relations by repo; peer check compared member name.',
  },
  switchboard_search_findings: {
    action: 'switchboard_search_findings',
    exposedOnMcp: true,
    exposedOnWebTools: false,
    accountModeEnabled: true,
    allowedWebRoles: ['project_owner', 'project_member'],
    allowedAgentRoles: ['project_agent'],
    resourceScope: 'project_finding',
    ownershipRule: 'Strictly scoped to authorized project_id (derived from credential for agents, required for web); amendments and cursor filtered within project_id.',
    lockScope: 'none',
    legacyRepoCoupling: 'Omitted project_id searched entire repo; amendments query lacked project_id.',
  },
  switchboard_report_run: {
    action: 'switchboard_report_run',
    exposedOnMcp: true,
    exposedOnWebTools: false,
    accountModeEnabled: true,
    allowedWebRoles: [],
    allowedAgentRoles: ['project_agent'],
    resourceScope: 'project_change',
    ownershipRule: 'Local executor reports sanitized workflow run state, per-step actual model attribution, and epoch/sequence-fenced events; enforces single active run per change, lease/session ownership, and atomic completion.',
    lockScope: 'project',
    legacyRepoCoupling: 'None; project-scoped from inception.',
  },
  resolve_decision: {
    action: 'resolve_decision',
    exposedOnMcp: false,
    exposedOnWebTools: false,
    accountModeEnabled: true,
    allowedWebRoles: ['project_owner'],
    allowedAgentRoles: [],
    resourceScope: 'project_decision',
    ownershipRule: 'Exception-only human resolution via /api/v1/decisions/:id/resolve; restricted to project_owner of decision.project_id with security audit log.',
    lockScope: 'project',
    legacyRepoCoupling: 'Allowed any human token in repo to resolve any decision in repo.',
  },
};

export type RoutePermissionPolicy = {
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  path: string;
  auth: 'public' | 'web_cookie' | 'agent_bearer' | 'dual_legacy';
  csrfRequired: boolean;
  allowedRoles: AccessRole[] | ['public'];
  notes: string;
};

export const HTTP_ROUTE_POLICIES: RoutePermissionPolicy[] = [
  ...(['admin','local/admin'] as const).flatMap(prefix => ['', '/action', '/lifecycle', '/control'].map((suffix): RoutePermissionPolicy => ({
    method:suffix?'POST':'GET', path:'/api/v1/'+prefix+suffix,auth:'web_cookie',csrfRequired:!!suffix || prefix==='local/admin',
    allowedRoles:[prefix==='admin'?'project_owner':'local_admin'], notes:'Owner scope; account run controls require the initiating user',
  }))),
  { method:'POST',path:'/executor/control',auth:'agent_bearer',csrfRequired:false,allowedRoles:['project_agent'],notes:'Only the original run identity; control pickup is not a runtime acknowledgement' },
  { method: 'GET', path: '/api/v1/local/session', auth: 'web_cookie', csrfRequired: false, allowedRoles: ['local_admin'], notes: 'Explicit loopback-only launcher, same-origin local administrator session only' },
  { method: 'GET', path: '/api/v1/local/folders', auth: 'web_cookie', csrfRequired: true, allowedRoles: ['local_admin'], notes: 'One level under the authorized root, session-bound references only' },
  { method: 'POST', path: '/api/v1/local/projects/inspect', auth: 'web_cookie', csrfRequired: true, allowedRoles: ['local_admin'], notes: 'Read-only local Git metadata preview; no project or credential writes' },
  { method: 'POST', path: '/api/v1/local/projects/open', auth: 'web_cookie', csrfRequired: true, allowedRoles: ['local_admin'], notes: 'Revalidate the session-bound confirmation and trusted grant before updating the private index' },
  { method: 'GET', path: '/api/v1/local/projects/recent', auth: 'web_cookie', csrfRequired: true, allowedRoles: ['local_admin'], notes: 'Private recent directories matching current workspace grants only' },
  { method: 'DELETE', path: '/api/v1/local/projects/recent/:id', auth: 'web_cookie', csrfRequired: true, allowedRoles: ['local_admin'], notes: 'Hide one recent entry without removing its binding or project' },
  { method: 'GET', path: '/api/v1/local/projects/:id/atlas', auth: 'web_cookie', csrfRequired: true, allowedRoles: ['local_admin'], notes: 'Board scoped to the opened project and active local grant' },
  { method: 'GET', path: '/api/v1/local/projects/:id/findings', auth: 'web_cookie', csrfRequired: true, allowedRoles: ['local_admin'], notes: 'Findings scoped to the opened project or its changes' },
  { method: 'GET', path: '/api/v1/local/projects/:id/runs', auth: 'web_cookie', csrfRequired: true, allowedRoles: ['local_admin'], notes: 'Read run summaries of the opened project only' },
  { method: 'GET', path: '/api/v1/local/projects/:id/runs/:runId', auth: 'web_cookie', csrfRequired: true, allowedRoles: ['local_admin'], notes: 'Read a run of the opened project after checking its grant' },
  { method: 'GET', path: '/api/v1/local/projects/:id/orchestration/stats', auth: 'web_cookie', csrfRequired: true, allowedRoles: ['local_admin'], notes: 'Read aggregate statistics of the opened project only' },
  { method: 'GET', path: '/api/v1/projects/:id/runs', auth: 'web_cookie', csrfRequired: false, allowedRoles: ['project_owner', 'project_member'], notes: 'Project-scoped run summaries and cursors; private fields only for the initiator' },
  { method: 'GET', path: '/api/v1/projects/:id/runs/:runId', auth: 'web_cookie', csrfRequired: false, allowedRoles: ['project_owner', 'project_member'], notes: 'Verified project membership and initiating user in accounts mode' },
  { method: 'GET', path: '/health', auth: 'public', csrfRequired: false, allowedRoles: ['public'], notes: 'Liveness probe only' },
  { method: 'GET', path: '/ready', auth: 'public', csrfRequired: false, allowedRoles: ['public'], notes: 'Readiness probe (DB, migrations, mode check)' },
  { method: 'GET', path: '/auth/mode', auth: 'public', csrfRequired: false, allowedRoles: ['public'], notes: 'Expose auth mode (local vs accounts) without secrets' },
  { method: 'POST', path: '/auth/register', auth: 'public', csrfRequired: false, allowedRoles: ['public'], notes: 'One-time invite ticket + username/password; rate-limited' },
  { method: 'POST', path: '/auth/login', auth: 'public', csrfRequired: false, allowedRoles: ['public'], notes: 'Account mode: username+password; local mode: human bearer token' },
  { method: 'POST', path: '/auth/reset', auth: 'public', csrfRequired: false, allowedRoles: ['public'], notes: 'One-time recovery ticket + new password; revokes all sessions & credentials' },
  { method: 'POST', path: '/auth/logout', auth: 'web_cookie', csrfRequired: true, allowedRoles: ['authenticated_user'], notes: 'Revokes current web session immediately' },
  { method: 'GET', path: '/api/v1/me', auth: 'web_cookie', csrfRequired: false, allowedRoles: ['authenticated_user'], notes: 'Current user profile + CSRF token' },
  { method: 'PATCH', path: '/api/v1/me', auth: 'web_cookie', csrfRequired: true, allowedRoles: ['authenticated_user'], notes: 'Update display name' },
  { method: 'POST', path: '/api/v1/me/password', auth: 'web_cookie', csrfRequired: true, allowedRoles: ['authenticated_user'], notes: 'Change password (verifies current password, revokes other sessions)' },
  { method: 'GET', path: '/api/v1/me/sessions', auth: 'web_cookie', csrfRequired: false, allowedRoles: ['authenticated_user'], notes: 'List own active web sessions' },
  { method: 'DELETE', path: '/api/v1/me/sessions/:id', auth: 'web_cookie', csrfRequired: true, allowedRoles: ['authenticated_user'], notes: 'Revoke specific own web session' },
  { method: 'POST', path: '/api/v1/me/sessions/revoke-others', auth: 'web_cookie', csrfRequired: true, allowedRoles: ['authenticated_user'], notes: 'Revoke all other own web sessions' },
  { method: 'GET', path: '/api/v1/me/invitations', auth: 'web_cookie', csrfRequired: false, allowedRoles: ['authenticated_user'], notes: 'Pending invitations addressed to current user_id' },
  { method: 'POST', path: '/api/v1/me/invitations/:id/accept', auth: 'web_cookie', csrfRequired: true, allowedRoles: ['authenticated_user'], notes: 'Accept invitation atomically' },
  { method: 'POST', path: '/api/v1/me/invitations/:id/decline', auth: 'web_cookie', csrfRequired: true, allowedRoles: ['authenticated_user'], notes: 'Decline invitation' },
  { method: 'GET', path: '/api/v1/projects', auth: 'web_cookie', csrfRequired: false, allowedRoles: ['authenticated_user'], notes: 'Owned + joined projects for current user_id only' },
  { method: 'POST', path: '/api/v1/projects', auth: 'web_cookie', csrfRequired: true, allowedRoles: ['authenticated_user'], notes: 'Create private project + owner membership atomically' },
  { method: 'GET', path: '/api/v1/projects/:id', auth: 'web_cookie', csrfRequired: false, allowedRoles: ['project_owner', 'project_member'], notes: 'Project detail & role; 404 for non-members' },
  { method: 'PATCH', path: '/api/v1/projects/:id', auth: 'web_cookie', csrfRequired: true, allowedRoles: ['project_owner'], notes: 'Update project title/description' },
  { method: 'POST', path: '/api/v1/projects/:id/repository', auth: 'web_cookie', csrfRequired: true, allowedRoles: ['project_owner'], notes: 'Bind repository (blocks rebind when collaboration data exists)' },
  { method: 'POST', path: '/api/v1/projects/:id/archive', auth: 'web_cookie', csrfRequired: true, allowedRoles: ['project_owner'], notes: 'Archive or restore project' },
  { method: 'GET', path: '/api/v1/projects/:id/members', auth: 'web_cookie', csrfRequired: false, allowedRoles: ['project_owner', 'project_member'], notes: 'List active members and pending invitations (owner sees invites)' },
  { method: 'POST', path: '/api/v1/projects/:id/invitations', auth: 'web_cookie', csrfRequired: true, allowedRoles: ['project_owner'], notes: 'Invite existing user by exact username (rate-limited, no directory)' },
  { method: 'DELETE', path: '/api/v1/projects/:id/invitations/:invitationId', auth: 'web_cookie', csrfRequired: true, allowedRoles: ['project_owner'], notes: 'Revoke pending invitation' },
  { method: 'DELETE', path: '/api/v1/projects/:id/members/:membershipId', auth: 'web_cookie', csrfRequired: true, allowedRoles: ['project_owner'], notes: 'Remove member & revoke their credentials/leases/runtimes' },
  { method: 'POST', path: '/api/v1/projects/:id/leave', auth: 'web_cookie', csrfRequired: true, allowedRoles: ['project_member'], notes: 'Leave project (sole owner must transfer first)' },
  { method: 'POST', path: '/api/v1/projects/:id/transfer', auth: 'web_cookie', csrfRequired: true, allowedRoles: ['project_owner'], notes: 'Initiate ownership transfer to active member (recent auth required)' },
  { method: 'POST', path: '/api/v1/projects/:id/transfer/accept', auth: 'web_cookie', csrfRequired: true, allowedRoles: ['project_member'], notes: 'Target member accepts ownership transfer atomically' },
  { method: 'GET', path: '/api/v1/projects/:id/credentials', auth: 'web_cookie', csrfRequired: false, allowedRoles: ['project_owner', 'project_member'], notes: 'Own credentials; owner can also list member credentials metadata' },
  { method: 'POST', path: '/api/v1/projects/:id/credentials', auth: 'web_cookie', csrfRequired: true, allowedRoles: ['project_owner', 'project_member'], notes: 'Issue own Agent credential after repo binding; plaintext returned once' },
  { method: 'DELETE', path: '/api/v1/projects/:id/credentials/:credentialId', auth: 'web_cookie', csrfRequired: true, allowedRoles: ['project_owner', 'project_member'], notes: 'Revoke own credential (owner can revoke any project credential)' },
  { method: 'PATCH', path: '/api/v1/projects/:id/credentials/:credentialId/planning', auth: 'web_cookie', csrfRequired: true, allowedRoles: ['project_owner'], notes: 'Grant/revoke explicit planning capability on a project credential' },
  { method: 'GET', path: '/api/v1/atlas', auth: 'web_cookie', csrfRequired: false, allowedRoles: ['project_owner', 'project_member'], notes: 'Account mode requires explicit project_id; ETag scoped to project+principal+authz_version' },
  { method: 'GET', path: '/api/v1/findings', auth: 'web_cookie', csrfRequired: false, allowedRoles: ['project_owner', 'project_member'], notes: 'Account mode allows scope=project or scope=change only (rejects scope=repo)' },
  { method: 'GET', path: '/api/v1/context', auth: 'web_cookie', csrfRequired: false, allowedRoles: ['project_owner', 'project_member'], notes: 'Verified membership in goal/change project' },
  { method: 'POST', path: '/api/v1/tools/:action', auth: 'web_cookie', csrfRequired: true, allowedRoles: ['project_owner'], notes: 'Account mode allowlists only exposedOnWebTools actions; blocks bypassing project management' },
  { method: 'POST', path: '/api/v1/decisions/:id/resolve', auth: 'web_cookie', csrfRequired: true, allowedRoles: ['project_owner'], notes: 'Owner-only exception resolution with audit event' },
  { method: 'POST', path: '/mcp', auth: 'agent_bearer', csrfRequired: false, allowedRoles: ['project_agent', 'project_planning_agent'], notes: 'Account mode accepts project-bound Agent Bearer only; rejects web cookies and file tokens' },
];

export type BackgroundAndClientPolicy = {
  component: string;
  scopeBoundary: string;
  legacyIssue: string;
  targetRequirement: string;
};

export const BACKGROUND_AND_CLIENT_POLICIES: BackgroundAndClientPolicy[] = [
  {
    component: 'service.maintain() / Reliability.maintain()',
    scopeBoundary: 'Per project_id (advisory lock per project_id)',
    legacyIssue: 'Iterated DISTINCT repo and locked hashtextextended(repo, 0); unbound projects have no repo.',
    targetRequirement: 'Iterate active projects by project_id, lock per project_id, scan claims/runtimes/decisions strictly within project_id.',
  },
  {
    component: 'publish() notification routing',
    scopeBoundary: 'Per project_id, excluding triggering session_id (not member)',
    legacyIssue: 'Excluded recipients by r.member !== actor.member, suppressing updates between two clients of the same user.',
    targetRequirement: 'Filter runtimes by project_id and exclude only triggering session_id (except plan controls which go to all project runtimes).',
  },
  {
    component: 'collaborationMetrics() / scripts/collaboration-metrics.ts',
    scopeBoundary: 'Explicit project_id required (no silent cross-project aggregation)',
    legacyIssue: 'Allowed omitting filters to aggregate across all repos/projects.',
    targetRequirement: 'Require explicit project_id (or explicit operator --all-projects flag) and scope all subqueries by project_id.',
  },
  {
    component: 'src/client/setup.ts & connection.ts',
    scopeBoundary: 'Server instance_id + user_id + membership_id + project_id + repo_binding_version',
    legacyIssue: 'Only stored server_url, project_id, repo, member; shared AGENTS.md embedded member/project.',
    targetRequirement: 'Bind connection to instance_id, user_id, membership_id, repo_binding_version; keep shared AGENTS.md generic.',
  },
  {
    component: 'src/client/bridge.ts & journal.ts (offline replay)',
    scopeBoundary: 'Server instance_id + user_id + membership_id + project_id + repo_binding_version + credential_id + client_id',
    legacyIssue: 'Journals validated only project_id/repo/member; switching account/credential/server could replay stale entries.',
    targetRequirement: 'Halt auto-replay on any context mismatch or missing identity fields; report pending count for manual review.',
  },
  {
    component: 'scripts/agent-runtime.ts',
    scopeBoundary: 'Per-user SWITCHBOARD_AGENT_TOKEN env var + project_id',
    legacyIssue: 'Read shared .switchboard/client-tokens.json file.',
    targetRequirement: 'Support SWITCHBOARD_AGENT_TOKEN without requiring client-tokens.json.',
  },
];
