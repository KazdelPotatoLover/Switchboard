import { pgTable, uuid, text, boolean, integer, jsonb, timestamp, primaryKey, index, uniqueIndex, foreignKey, type AnyPgColumn } from 'drizzle-orm/pg-core';
import type { FeedbackMeta, Verification, decisionEvidenceSchema } from '../domain/contracts.js';
import type { z } from 'zod';
import type { AcceptanceContract } from '../domain/acceptance.js';
import type { BoundEvidence } from '../orchestration/types.js';
const identity = () => ({ id: uuid('id').primaryKey(), repo: text('repo').notNull(), created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow() });
export const instanceSettings = pgTable('instance_settings', {
  id: boolean('id').primaryKey().default(true),
  auth_mode: text('auth_mode').notNull(),
  instance_id: uuid('instance_id'),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
});

export const users = pgTable('users', {
  id: uuid('id').primaryKey(),
  username: text('username').notNull().unique(),
  display_name: text('display_name').notNull(),
  password_hash: text('password_hash').notNull(),
  status: text('status').notNull().default('active'),
  token_version: integer('token_version').notNull().default(1),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
  disabled_at: timestamp('disabled_at', { withTimezone: true, mode: 'string' }),
});

export const webSessions = pgTable('web_sessions', {
  id: uuid('id').primaryKey(),
  user_id: uuid('user_id').notNull().references(() => users.id),
  token_hash: text('token_hash').notNull().unique(),
  csrf_token: text('csrf_token').notNull(),
  user_agent: text('user_agent'),
  ip_hint: text('ip_hint'),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
  last_active_at: timestamp('last_active_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
  last_auth_at: timestamp('last_auth_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
  idle_expires_at: timestamp('idle_expires_at', { withTimezone: true, mode: 'string' }).notNull(),
  absolute_expires_at: timestamp('absolute_expires_at', { withTimezone: true, mode: 'string' }).notNull(),
  revoked_at: timestamp('revoked_at', { withTimezone: true, mode: 'string' }),
});

export const accountTickets = pgTable('account_tickets', {
  id: uuid('id').primaryKey(),
  purpose: text('purpose').notNull(),
  target_user_id: uuid('target_user_id').references(() => users.id),
  reserved_username: text('reserved_username'),
  token_hash: text('token_hash').notNull().unique(),
  note: text('note'),
  created_by: text('created_by').notNull().default('admin-cli'),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
  expires_at: timestamp('expires_at', { withTimezone: true, mode: 'string' }).notNull(),
  consumed_at: timestamp('consumed_at', { withTimezone: true, mode: 'string' }),
  consumed_by_user_id: uuid('consumed_by_user_id').references(() => users.id),
  revoked_at: timestamp('revoked_at', { withTimezone: true, mode: 'string' }),
});

// Migration 018: simple updatable views keep soft-deleted rows out of all domain paths.
export const projects = pgTable('live_projects', {
  ...identity(), title: text('title').notNull(), description: text('description').notNull().default(''),
  state: text('state').notNull().default('active'), planning_agents: jsonb('planning_agents').$type<string[]>().notNull().default([]),
  is_default: boolean('is_default').notNull().default(false), version: integer('version').notNull().default(1),
  repo_normalized: text('repo_normalized'),
  repo_binding_version: integer('repo_binding_version').notNull().default(0),
  authz_version: integer('authz_version').notNull().default(1),
  created_by_user_id: uuid('created_by_user_id').references(() => users.id),
  pending_transfer_to_user_id: uuid('pending_transfer_to_user_id').references(() => users.id),
  pending_transfer_initiated_at: timestamp('pending_transfer_initiated_at', { withTimezone: true, mode: 'string' }),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
});

export const projectMemberships = pgTable('project_memberships', {
  id: uuid('id').primaryKey(),
  project_id: uuid('project_id').notNull().references(() => projects.id),
  user_id: uuid('user_id').notNull().references(() => users.id),
  role: text('role').notNull(),
  joined_at: timestamp('joined_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
  left_at: timestamp('left_at', { withTimezone: true, mode: 'string' }),
  leave_reason: text('leave_reason'),
});

export const projectInvitations = pgTable('project_invitations', {
  id: uuid('id').primaryKey(),
  project_id: uuid('project_id').notNull().references(() => projects.id),
  invited_by_user_id: uuid('invited_by_user_id').notNull().references(() => users.id),
  invitee_user_id: uuid('invitee_user_id').notNull().references(() => users.id),
  status: text('status').notNull().default('pending'),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
  expires_at: timestamp('expires_at', { withTimezone: true, mode: 'string' }).notNull(),
  responded_at: timestamp('responded_at', { withTimezone: true, mode: 'string' }),
});

export const agentCredentials = pgTable('agent_credentials', {
  id: uuid('id').primaryKey(),
  project_id: uuid('project_id').notNull().references(() => projects.id),
  membership_id: uuid('membership_id').notNull().references(() => projectMemberships.id),
  user_id: uuid('user_id').notNull().references(() => users.id),
  repo_binding_version: integer('repo_binding_version').notNull(),
  label: text('label').notNull(),
  public_id: text('public_id').notNull().unique(),
  token_last4: text('token_last4').notNull(),
  token_hash: text('token_hash').notNull().unique(),
  can_plan: boolean('can_plan').notNull().default(false),
  planning_granted_by_user_id: uuid('planning_granted_by_user_id').references(() => users.id),
  planning_granted_at: timestamp('planning_granted_at', { withTimezone: true, mode: 'string' }),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
  expires_at: timestamp('expires_at', { withTimezone: true, mode: 'string' }).notNull(),
  last_used_at: timestamp('last_used_at', { withTimezone: true, mode: 'string' }),
  revoked_at: timestamp('revoked_at', { withTimezone: true, mode: 'string' }),
  revoked_by_user_id: uuid('revoked_by_user_id').references(() => users.id),
  revoke_reason: text('revoke_reason'),
});

export const auditEvents = pgTable('audit_events', {
  id: uuid('id').primaryKey(),
  actor_user_id: uuid('actor_user_id').references(() => users.id),
  actor_label: text('actor_label').notNull(),
  project_id: uuid('project_id').references(() => projects.id),
  action: text('action').notNull(),
  target_type: text('target_type'),
  target_id: text('target_id'),
  outcome: text('outcome').notNull(),
  request_id: text('request_id'),
  metadata: jsonb('metadata').$type<Record<string, unknown>>().notNull().default({}),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
});
export const milestones = pgTable('live_milestones', {
  ...identity(), project_id: uuid('project_id').notNull().references(() => projects.id), title: text('title').notNull(),
  due_date: text('due_date'), state: text('state').notNull().default('planned'), version: integer('version').notNull().default(1),
});
export const goals = pgTable('live_goals', {
  acceptance_contract: jsonb('acceptance_contract').$type<AcceptanceContract>(),
  model_name: text('model_name'),
  ...identity(), title: text('title').notNull(), objective: text('objective').notNull(),
  acceptance: jsonb('acceptance').$type<string[]>().notNull(), created_by: text('created_by').notNull(),
  created_by_user_id: uuid('created_by_user_id').references(() => users.id),
  project_id: uuid('project_id').notNull().references(() => projects.id), milestone_id: uuid('milestone_id').references(() => milestones.id),
  plan_state: text('plan_state').notNull().default('ready'), priority: integer('priority').notNull().default(2), rank: integer('rank').notNull().default(0),
  due_date: text('due_date'), owner: text('owner'), kind: text('kind').notNull().default('requirement'),
  version: integer('version').notNull().default(1), definition_version: integer('definition_version').notNull().default(1),
  origin_source: text('origin_source'), origin_member: text('origin_member'),
  origin_user_id: uuid('origin_user_id').references(() => users.id),
  conversation_key: uuid('conversation_key'), intent_key: uuid('intent_key'),
});
export const sessions = pgTable('sessions', {
  model_name: text('model_name'),
  ...identity(), member: text('member').notNull(), agent_type: text('agent_type').notNull(),
  last_seen_at: timestamp('last_seen_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
  project_id: uuid('project_id').references(() => projects.id),
  user_id: uuid('user_id').references(() => users.id),
  membership_id: uuid('membership_id').references(() => projectMemberships.id),
  credential_id: uuid('credential_id').references(() => agentCredentials.id),
});
export const changes = pgTable('live_changes', {
  model_name: text('model_name'),
  ...identity(), project_id: uuid('project_id').notNull().references(() => projects.id),
  goal_id: uuid('goal_id').notNull().references(() => goals.id), title: text('title').notNull(),
  status: text('status').notNull(), created_by: text('created_by').notNull(),
  created_by_user_id: uuid('created_by_user_id').references(() => users.id),
  version: integer('version').notNull().default(1),
  likely_scope: jsonb('likely_scope').$type<string[]>().notNull(),
  error_fingerprints: jsonb('error_fingerprints').$type<string[]>().notNull(), branch: text('branch'),
  summary: text('summary').notNull(), verification: jsonb('verification').$type<Verification>(), pr_url: text('pr_url'),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
  lifecycle: text('lifecycle').notNull().default('legacy'), task_acceptance: jsonb('task_acceptance').$type<string[]>().notNull().default([]),
  goal_criteria_indices: jsonb('goal_criteria_indices').$type<number[]>().notNull().default([]),
  acceptance_contract: jsonb('acceptance_contract').$type<AcceptanceContract>(),
  definition_version: integer('definition_version').notNull().default(1), goal_definition_version: integer('goal_definition_version').notNull().default(1),
  claim_epoch: integer('claim_epoch').notNull().default(0),
  parent_run_id: uuid('parent_run_id'),
}, t => [
  index('changes_repo_idx').on(t.repo, t.updated_at),
  foreignKey({
    name: 'changes_project_parent_run_fk',
    columns: [t.project_id, t.parent_run_id],
    foreignColumns: [workflowRuns.project_id, workflowRuns.id],
  }),
]);
export const dependencies = pgTable('change_dependencies', {
  project_id: uuid('project_id').notNull().references(() => projects.id),
  change_id: uuid('change_id').notNull().references((): AnyPgColumn => changes.id), depends_on_id: uuid('depends_on_id').notNull().references(() => changes.id),
}, t => [primaryKey({ columns: [t.change_id, t.depends_on_id] })]);
export const claims = pgTable('work_claims', {
  ...identity(), project_id: uuid('project_id').notNull().references(() => projects.id),
  change_id: uuid('change_id').notNull().references((): AnyPgColumn => changes.id), session_id: uuid('session_id').notNull().references(() => sessions.id),
  member: text('member').notNull(),
  user_id: uuid('user_id').references(() => users.id),
  membership_id: uuid('membership_id').references(() => projectMemberships.id),
  credential_id: uuid('credential_id').references(() => agentCredentials.id),
  epoch: integer('epoch').notNull(),
  expires_at: timestamp('expires_at', { withTimezone: true, mode: 'string' }).notNull(), released_at: timestamp('released_at', { withTimezone: true, mode: 'string' }), release_reason: text('release_reason'),
});
export const changeSessions = pgTable('change_sessions', {
  project_id: uuid('project_id').notNull().references(() => projects.id),
  change_id: uuid('change_id').notNull().references((): AnyPgColumn => changes.id), session_id: uuid('session_id').notNull().references(() => sessions.id),
}, t => [primaryKey({ columns: [t.change_id, t.session_id] })]);
export const findings = pgTable('live_findings', {
  model_name: text('model_name'),
  ...identity(), project_id: uuid('project_id').notNull().references(() => projects.id),
  change_id: uuid('change_id').notNull().references((): AnyPgColumn => changes.id),
  session_id: uuid('session_id').notNull().references(() => sessions.id),
  author_user_id: uuid('author_user_id').references(() => users.id),
  kind: text('kind').notNull(), content: text('content').notNull(), confidence: jsonb('confidence').$type<number>().notNull(),
  detail: text('detail'), conditions: text('conditions'), evidence: jsonb('evidence').$type<{ description: string; head_sha?: string; command?: string; result?: string }[]>().notNull().default([]),
  refutes_id: uuid('refutes_id'), supersedes_id: uuid('supersedes_id'),
  feedback: jsonb('feedback').$type<FeedbackMeta | null>(),
}, t => [index('findings_change_idx').on(t.change_id)]);
export type DecisionOption = { id: string; label: string; description: string; pros: string[]; cons: string[] };
export const decisions = pgTable('live_decisions', {
  ...identity(), project_id: uuid('project_id').references(() => projects.id),
  question: text('question').notNull(), context: text('context').notNull(), category: text('category').notNull(),
  urgency: text('urgency').notNull(), status: text('status').notNull().default('negotiating'),
  authority: text('authority').notNull().default('within_goal'), review_round: integer('review_round').notNull().default(1),
  review_epoch: integer('review_epoch').notNull().default(1), round_deadline_at: timestamp('round_deadline_at', { withTimezone: true, mode: 'string' }), deferred_reason: text('deferred_reason'),
  options: jsonb('options').$type<DecisionOption[]>().notNull(), recommendation: text('recommendation'),
  raised_by: text('raised_by').notNull(), raised_by_user_id: uuid('raised_by_user_id').references(() => users.id),
  option_id: uuid('option_id'), resolution: text('resolution'),
  resolved_by: text('resolved_by'), resolved_by_user_id: uuid('resolved_by_user_id').references(() => users.id),
  resolved_at: timestamp('resolved_at', { withTimezone: true, mode: 'string' }), version: integer('version').notNull().default(1),
});
export const decisionReviews = pgTable('decision_reviews', {
  model_name: text('model_name'),
  ...identity(), project_id: uuid('project_id').notNull().references(() => projects.id),
  decision_id: uuid('decision_id').notNull().references(() => decisions.id),
  review_epoch: integer('review_epoch').notNull(), review_round: integer('review_round').notNull(),
  change_id: uuid('change_id').notNull().references((): AnyPgColumn => changes.id), session_id: uuid('session_id').notNull().references(() => sessions.id),
  member: text('member').notNull(), user_id: uuid('user_id').references(() => users.id),
  stance: text('stance').notNull(), option_id: uuid('option_id'),
  rationale: text('rationale').notNull(), evidence: jsonb('evidence').$type<z.infer<typeof decisionEvidenceSchema>>().notNull(),
}, t => [uniqueIndex('decision_reviews_round_change_idx').on(t.decision_id, t.review_epoch, t.review_round, t.change_id)]);
export const decisionImpacts = pgTable('decision_impacts', {
  project_id: uuid('project_id').notNull().references(() => projects.id),
  decision_id: uuid('decision_id').notNull().references(() => decisions.id), change_id: uuid('change_id').notNull().references(() => changes.id),
}, t => [primaryKey({ columns: [t.decision_id, t.change_id] })]);
export const feedback = pgTable('relation_feedback', {
  ...identity(), project_id: uuid('project_id').notNull().references(() => projects.id),
  from_change_id: uuid('from_change_id').notNull().references(() => changes.id),
  to_change_id: uuid('to_change_id').notNull().references(() => changes.id),
  member: text('member').notNull(), user_id: uuid('user_id').references(() => users.id),
  relation: text('relation').notNull(),
});
export const workRelations = pgTable('work_relations', {
  model_name: text('model_name'),
  ...identity(), project_id: uuid('project_id').notNull().references(() => projects.id),
  from_change_id: uuid('from_change_id').notNull().references(() => changes.id),
  to_change_id: uuid('to_change_id').notNull().references(() => changes.id),
  member: text('member').notNull(), user_id: uuid('user_id').references(() => users.id),
  relation: text('relation').notNull(), rationale: text('rationale').notNull(),
  evidence: jsonb('evidence').$type<{ description: string; head_sha?: string; command?: string; result?: string }[]>().notNull().default([]),
  status: text('status').notNull(), report_source: text('report_source').notNull().default('agent_report'),
  from_version: integer('from_version'), to_version: integer('to_version'),
  from_scope_hash: text('from_scope_hash'), to_scope_hash: text('to_scope_hash'),
  supersedes_id: uuid('supersedes_id'),
});
export const findingFeedbackUses = pgTable('finding_feedback_uses', {
  model_name: text('model_name'),
  ...identity(), project_id: uuid('project_id').notNull().references(() => projects.id),
  change_id: uuid('change_id').notNull().references((): AnyPgColumn => changes.id),
  session_id: uuid('session_id').notNull().references(() => sessions.id),
  finding_id: uuid('finding_id').notNull().references(() => findings.id),
  member: text('member').notNull(), user_id: uuid('user_id').references(() => users.id),
  outcome: text('outcome').notNull(), rationale: text('rationale').notNull(),
  evidence: jsonb('evidence').$type<{ description: string; head_sha?: string; command?: string; result?: string }[]>().notNull().default([]),
  report_source: text('report_source').notNull().default('agent_report'),
});
export const events = pgTable('domain_events', {
  ...identity(), project_id: uuid('project_id').references(() => projects.id),
  actor_user_id: uuid('actor_user_id').references(() => users.id),
  action: text('action').notNull(), actor: text('actor').notNull(), aggregate_id: uuid('aggregate_id'), data: jsonb('data').$type<Record<string, unknown>>().notNull(),
});
export const mutations = pgTable('mutation_requests', {
  id: uuid('id').primaryKey(), repo: text('repo').notNull(), actor: text('actor').notNull(), action: text('action').notNull(),
  request_id: uuid('request_id').notNull(), request_hash: text('request_hash').notNull(), response: jsonb('response').notNull(),
  project_id: uuid('project_id').references(() => projects.id),
  membership_id: uuid('membership_id').references(() => projectMemberships.id),
  user_id: uuid('user_id').references(() => users.id),
  credential_id: uuid('credential_id').references(() => agentCredentials.id),
}, t => [uniqueIndex('mutations_key_idx').on(t.repo, t.actor, t.action, t.request_id)]);
export type Change = typeof changes.$inferSelect;
export const runtimes = pgTable('session_runtimes', {
  session_id: uuid('session_id').primaryKey().references(() => sessions.id), repo: text('repo').notNull(), project_id: uuid('project_id').notNull().references(() => projects.id),
  user_id: uuid('user_id').references(() => users.id),
  membership_id: uuid('membership_id').references(() => projectMemberships.id),
  credential_id: uuid('credential_id').references(() => agentCredentials.id),
  instance_id: uuid('instance_id').notNull(), epoch: integer('epoch').notNull(), version: integer('version').notNull(), state: text('state').notNull(),
  heartbeat_at: timestamp('heartbeat_at', { withTimezone: true, mode: 'string' }).notNull(), expires_at: timestamp('expires_at', { withTimezone: true, mode: 'string' }).notNull(),
  missing_notified: boolean('missing_notified').notNull().default(false), capabilities: jsonb('capabilities').$type<Record<string, boolean>>().notNull(),
});
export const coordinationEvents = pgTable('coordination_events', {
  id: uuid('id').primaryKey().references(() => events.id), repo: text('repo').notNull(), project_id: uuid('project_id').notNull().references(() => projects.id),
  action: text('action').notNull(), aggregate_id: uuid('aggregate_id').notNull(), entity_version: integer('entity_version'), payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull(), priority: integer('priority').notNull(),
});
export const deliveries = pgTable('event_deliveries', {
  id: uuid('id').primaryKey(), repo: text('repo').notNull(), project_id: uuid('project_id').notNull().references(() => projects.id),
  event_id: uuid('event_id').notNull().references(() => coordinationEvents.id), session_id: uuid('session_id').notNull().references(() => sessions.id),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull(), acked_at: timestamp('acked_at', { withTimezone: true, mode: 'string' }), outcome: text('outcome'), observed_version: integer('observed_version'),
});

export const workflowRuns = pgTable('workflow_runs', {
  policy_history: jsonb('policy_history').$type<{ goal: number; task: number; contract: AcceptanceContract }[]>(),
  id: uuid('id').primaryKey(),
  repo: text('repo').notNull(),
  project_id: uuid('project_id').notNull().references(() => projects.id),
  change_id: uuid('change_id').notNull().references((): AnyPgColumn => changes.id),
  goal_id: uuid('goal_id').notNull().references(() => goals.id),
  initiator_member: text('initiator_member').notNull(),
  initiator_user_id: uuid('initiator_user_id').references(() => users.id),
  membership_id: uuid('membership_id').references(() => projectMemberships.id),
  credential_id: uuid('credential_id').references(() => agentCredentials.id),
  executor_session_id: uuid('executor_session_id'),
  template: text('template').notNull(),
  template_version: integer('template_version').notNull().default(1),
  base_sha: text('base_sha').notNull(),
  candidate_branch: text('candidate_branch'),
  candidate_sha: text('candidate_sha'),
  requirement_version: integer('requirement_version').notNull().default(1),
  task_definition_version: integer('task_definition_version').notNull().default(1),
  state: text('state').notNull(),
  run_epoch: integer('run_epoch').notNull().default(1),
  control_version: integer('control_version').notNull().default(1),
  last_event_seq: integer('last_event_seq').notNull().default(0),
  waiting_reason: text('waiting_reason'),
  failure_reason: text('failure_reason'),
  budget: jsonb('budget').$type<Record<string, unknown>>().notNull().default({}),
  budget_usage: jsonb('budget_usage').$type<Record<string, unknown>>().notNull().default({}),
  config_snapshot: jsonb('config_snapshot').$type<Record<string, unknown>>().notNull().default({}),
  delivery_summary: jsonb('delivery_summary').$type<Record<string, unknown> | null>(),
  started_at: timestamp('started_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  completed_at: timestamp('completed_at', { withTimezone: true, mode: 'string' }),
});

export const workflowEvidence = pgTable('workflow_evidence', {
  project_id: uuid('project_id').notNull(), run_id: uuid('run_id').notNull(), rule_id: text('rule_id').notNull(),
  evidence_id: uuid('evidence_id').notNull(), record: jsonb('record').$type<BoundEvidence>().notNull(),
}, t => [primaryKey({ columns: [t.project_id,t.run_id,t.rule_id,t.evidence_id] }),
  foreignKey({ columns: [t.project_id,t.run_id], foreignColumns: [workflowRuns.project_id,workflowRuns.id] })]);

export const workflowSteps = pgTable('workflow_steps', {
  id: uuid('id').primaryKey(),
  project_id: uuid('project_id').notNull().references(() => projects.id),
  run_id: uuid('run_id').notNull().references(() => workflowRuns.id),
  run_epoch: integer('run_epoch').notNull().default(1),
  phase: text('phase').notNull(),
  attempt: integer('attempt').notNull(),
  subtask_id: text('subtask_id').notNull().default(''),
  role: text('role').notNull(),
  provider_id: text('provider_id').notNull(),
  runtime_kind: text('runtime_kind').notNull(),
  requested_model: text('requested_model').notNull(),
  actual_model: text('actual_model'),
  model_verified: boolean('model_verified').notNull().default(false),
  input_version: integer('input_version').notNull().default(1),
  task_definition_version: integer('task_definition_version').notNull().default(1),
  status: text('status').notNull(),
  artifact_summary: jsonb('artifact_summary').$type<Record<string, unknown>>().notNull().default({}),
  candidate_sha: text('candidate_sha'),
  duration_ms: integer('duration_ms'),
  usage: jsonb('usage').$type<Record<string, unknown> | null>(),
  failure_code: text('failure_code'),
  failure_message: text('failure_message'),
  started_at: timestamp('started_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  completed_at: timestamp('completed_at', { withTimezone: true, mode: 'string' }),
});

export const workflowEvents = pgTable('workflow_events', {
  id: uuid('id').primaryKey(),
  project_id: uuid('project_id').notNull().references(() => projects.id),
  run_id: uuid('run_id').notNull().references(() => workflowRuns.id),
  run_epoch: integer('run_epoch').notNull(),
  seq: integer('seq').notNull(),
  event_type: text('event_type').notNull(),
  source: text('source').notNull(),
  payload: jsonb('payload').$type<Record<string, unknown>>().notNull().default({}),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
});

export const workflowRunSubtasks = pgTable('workflow_run_subtasks', {
  id: uuid('id').primaryKey(),
  project_id: uuid('project_id').notNull().references(() => projects.id),
  run_id: uuid('run_id').notNull().references(() => workflowRuns.id),
  change_id: uuid('change_id').notNull().references((): AnyPgColumn => changes.id),
  subtask_id: text('subtask_id').notNull(),
  worker_session_id: uuid('worker_session_id'),
  status: text('status').notNull().default('bound'),
  subtask_sha: text('subtask_sha'),
  integrated_sha: text('integrated_sha'),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
}, t => [
  foreignKey({
    name: 'workflow_run_subtasks_project_worker_session_fk',
    columns: [t.project_id, t.worker_session_id],
    foreignColumns: [sessions.project_id, sessions.id],
  }),
]);

export type WorkflowRunRow = typeof workflowRuns.$inferSelect;
export type WorkflowStepRow = typeof workflowSteps.$inferSelect;
export type WorkflowEventRow = typeof workflowEvents.$inferSelect;
export type WorkflowRunSubtaskRow = typeof workflowRunSubtasks.$inferSelect;
