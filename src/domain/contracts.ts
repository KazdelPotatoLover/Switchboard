import { z } from 'zod';
import { contractSchema } from './acceptance.js';
import { boundEvidenceSchema } from '../orchestration/types.js';
import { ruleId } from './acceptance.js';

const id = z.uuid();
const text = z.string().trim().min(1).max(2000);
const scope = z.array(z.string().trim().min(1).max(300).refine(p =>
  !p.startsWith('/') && !p.includes('..') && !/(^|\/)\.env($|\.)|\.pem$/i.test(p),
'Use repository-relative, non-sensitive paths')).max(100);
const runtime = { runtime_id: id.optional(), runtime_epoch: z.number().int().positive().optional() };
export const modelNameSchema = z.string().trim().min(1).max(100).regex(/^[^\r\n\t]+$/)
  .describe('Actual model name or ID reported by the client. Omit when unknown. Never use the harness or member name.');
const mutation = { request_id: id, model_name: modelNameSchema.optional(), ...runtime };
export const statusSchema = z.enum(['probable', 'implementing', 'verifying', 'completed', 'abandoned']);
export const evidenceItemSchema = z.object({
  description: text,
  head_sha: z.string().regex(/^[0-9a-f]{40}$/i).optional(),
  command: text.optional(),
  result: z.enum(['passed', 'failed']).optional(),
}).strict();
const findingKind = z.enum(['observation', 'hypothesis', 'root_cause', 'constraint', 'test_result', 'failed_attempt', 'patch_summary', 'user_feedback']);
export const findingSchema = z.object({
  kind: findingKind.exclude(['user_feedback']),
  content: text, confidence: z.number().min(0).max(1),
  detail: text.max(2000).optional(), conditions: text.optional(),
  evidence: z.array(evidenceItemSchema).max(10).default([]),
  refutes_id: id.optional(), supersedes_id: id.optional(),
});
export type FeedbackMeta = {
  basis: 'user_feedback' | 'test_failure' | 'agent_hypothesis';
  disposition: 'rejected' | 'failed' | 'retracted' | 'superseded';
  reason: string | null;
  conditions: string;
  head_sha: string | null;
  report_source: 'agent_report';
  reported_by: string;
};
const ruleRefs=z.array(z.object({rule_id:ruleId,evidence_id:id}).strict()).min(1).max(128);
const integrationProof=z.object({
  run_id:id,change_id:id,subtask_id:text.max(100),test_step_id:id,subtask_sha:z.string().regex(/^[0-9a-f]{40}$/i),
}).strict();
export type IntegrationProof=z.infer<typeof integrationProof>;
export const verificationSchema = z.object({
  rule_refs:ruleRefs.optional(),
  head_sha: z.string().regex(/^[0-9a-f]{40}$/i),
  command: text, result: z.enum(['passed', 'failed']),
  criteria: z.array(z.object({ index: z.number().int().min(0), passed: z.boolean(), evidence: text, rule_refs:ruleRefs.optional() })).min(1).max(30),
  definition_version: z.number().int().positive().optional(), goal_definition_version: z.number().int().positive().optional(),
  isolated_decisions: z.array(z.object({ decision_id: id, mitigation: text, evidence: text }).strict()).max(100).optional(),
});
export const decisionEvidenceSchema = z.object({ goal_alignment: text, constraints_check: text, verification: text }).strict();
export const collaborationEffectSchema = z.object({
  extra_user_actions: z.number().int().nonnegative().max(10000).optional(),
  avoided_work: z.array(z.object({
    step: z.enum(['investigation', 'implementation']),
    evidence: evidenceItemSchema,
  }).strict()).min(1).max(10).optional(),
}).strict().refine(d => d.extra_user_actions !== undefined || d.avoided_work !== undefined, 'Provide observed actions or avoided work');

export const schemas = {
  switchboard_begin_work: z.object({ ...mutation,
    project_id: id,
    conversation_key: id,
    intent_key: id,
    acceptance_contract: contractSchema.optional(),
    title: text.max(200),
    objective: text,
    acceptance: z.array(text.max(500)).min(1).max(30),
    task_title: text.max(200).optional(),
    likely_scope: scope.default([]),
    error_fingerprints: z.array(text.max(200)).max(20).default([]),
    agent_type: text.max(80).default('coding-agent'),
    session_id: id.optional(),
  }).strict(),
  switchboard_update_intent: z.object({ ...mutation,
    confirm_upgrade:z.literal(true).optional(),
    conversation_key: id.optional(), acceptance_contract: contractSchema.optional(), correction_reason: text.max(500).optional(),
    goal_id: id,
    expected_version: z.number().int().positive(),
    title: text.max(200).optional(),
    objective: text.optional(),
    acceptance: z.array(text.max(500)).min(1).max(30).optional(),
    plan_state: z.enum(['ready', 'paused', 'cancelled']).optional(),
  }).strict().refine(d => d.acceptance_contract || d.title !== undefined || d.objective !== undefined || d.acceptance !== undefined || d.plan_state !== undefined, 'Provide at least one intent field to update'),
  switchboard_register_goal: z.object({ ...mutation,
    title: text.max(200), objective: text, acceptance: z.array(text.max(500)).min(1).max(30),
    project_id: id.optional(), milestone_id: id.optional(), plan_state: z.enum(['backlog', 'ready']).optional(), priority: z.number().int().min(1).max(4).optional(),
    owner: text.max(100).optional(), due_date: z.iso.date().optional(), kind: z.enum(['requirement', 'bug']).default('requirement'),
  }).strict(),
  switchboard_start_work: z.object({ ...mutation,
    goal_id: id, title: text.max(200), agent_type: text.max(80),
    session_id: id.optional(), existing_change_id: id.optional(),
    likely_scope: scope.default([]), branch: z.string().max(200).optional(),
    error_fingerprints: z.array(text.max(200)).max(20).default([]),
    mode: z.enum(['propose', 'claim']).optional(), task_acceptance: z.array(text.max(500)).min(1).max(30).optional(),
    goal_criteria_indices: z.array(z.number().int().min(0)).min(1).max(30).optional(), depends_on_change_ids: z.array(id).max(50).default([]),
    workflow_run_id: id.optional(),
    subtask_id: z.string().trim().min(1).max(64).optional(),
  }).strict(),
  switchboard_get_context: z.object({ change_id: id.optional(), session_id: id.optional(), goal_id: id.optional() }).strict().refine(d => Boolean(d.goal_id) !== Boolean(d.change_id) && (!d.change_id || Boolean(d.session_id)), 'Use goal_id or change_id with session_id'),
  switchboard_report_progress: z.object({ ...mutation,
    change_id: id, session_id: id, expected_version: z.number().int().positive(),
    status: statusSchema, summary: text, likely_scope: scope.optional(),
    collaboration_effect: collaborationEffectSchema.optional(),
    error_fingerprints: z.array(text.max(200)).max(20).optional(),
    verification: verificationSchema.optional(), lease_id: id.optional(), lease_epoch: z.number().int().positive().optional(),
    workflow_run_id: id.optional(), workflow_run_epoch: z.number().int().positive().optional(),
    feedback: z.object({ change_id: id, relation: z.enum(['same_work', 'related_but_distinct', 'not_related', 'intentional_parallel']) }).optional(),
    pr_url: z.url().refine(url => new URL(url).protocol === 'https:', 'Use an HTTPS PR URL').optional(),
  }).strict(),
  switchboard_publish_findings: z.object({ ...mutation,
    change_id: id, session_id: id, findings: z.array(findingSchema).min(1).max(20),
  }).strict(),
  switchboard_record_feedback: z.object({ ...mutation,
    change_id: id,
    session_id: id,
    content: text,
    reason: text.nullable(),
    conditions: text,
    basis: z.enum(['user_feedback', 'test_failure', 'agent_hypothesis']),
    disposition: z.enum(['rejected', 'failed', 'retracted', 'superseded']),
    head_sha: z.string().regex(/^[0-9a-f]{40}$/i).optional(),
    evidence: z.array(evidenceItemSchema).max(10).default([]),
    refutes_id: id.optional(),
    supersedes_id: id.optional(),
  }).strict(),
  switchboard_record_relation: z.object({ ...mutation,
    change_id: id,
    session_id: id,
    expected_version: z.number().int().positive().optional(),
    lease_id: id.optional(), lease_epoch: z.number().int().positive().optional(),
    other_change_id: id,
    relation: z.enum(['same_work', 'related_but_distinct', 'not_related', 'intentional_parallel', 'depends_on', 'collaborates', 'reuses']),
    rationale: text,
    evidence: z.array(evidenceItemSchema).max(10).default([]),
    supersedes_id: id.optional(),
  }).strict(),
  switchboard_record_feedback_use: z.object({ ...mutation,
    change_id: id,
    session_id: id,
    finding_id: id,
    outcome: z.enum(['adopted', 'not_applicable', 'retest', 'refuted']),
    rationale: text,
    evidence: z.array(evidenceItemSchema).max(10).default([]),
  }).strict(),
  switchboard_propose_decision: z.object({ ...mutation,
    change_id: id, session_id: id, question: text.max(500), context: text,
    category: z.enum(['public_api_behavior', 'database_schema', 'auth_security', 'product_behavior', 'architecture_boundary', 'unknown']),
    authority: z.enum(['within_goal', 'goal_boundary', 'missing_information']).default('within_goal'),
    urgency: z.enum(['blocking', 'normal', 'low']),
    options: z.array(z.object({ label: text.max(80), description: text,
      pros: z.array(text.max(500)).max(10).default([]), cons: z.array(text.max(500)).max(10).default([]),
    })).min(2).max(5).refine(opts => new Set(opts.map(o => o.label)).size === opts.length, 'Option labels must be unique'),
    recommendation: z.string().max(80).optional(), affected_change_ids: z.array(id).max(20).default([]),
  }).strict(),
  switchboard_review_decision: z.object({ ...mutation,
    change_id: id, session_id: id, decision_id: id, expected_version: z.number().int().positive(),
    lease_id: id.optional(), lease_epoch: z.number().int().positive().optional(),
    stance: z.enum(['accept', 'object']), option_id: id.optional(), rationale: text, evidence: decisionEvidenceSchema,
  }).strict().refine(data => data.stance !== 'accept' || data.option_id !== undefined, 'Accept requires an option ID'),
  switchboard_manage_session: z.object({ ...mutation, operation: z.enum(['open','recover','heartbeat','close']), project_id: id.optional(), session_id: id.optional(), instance_id: id.optional(), expected_version: z.number().int().positive().optional(), agent_type: text.max(80).default('coding-agent'), state: z.enum(['waiting','running','stopped','error','budget_exhausted']).optional(), capabilities: z.record(z.string(), z.boolean()).optional() }).strict(),
  switchboard_get_updates: z.object({ ...runtime, session_id: id, limit: z.number().int().min(1).max(50).default(20) }).strict(),
  switchboard_ack_updates: z.object({ ...mutation, session_id: id, updates: z.array(z.object({ delivery_id: id, outcome: z.enum(['handled','waiting','stopped','superseded']), observed_version: z.number().int().positive().optional() }).strict()).min(1).max(50) }).strict(),
  switchboard_get_project: z.object({ project_id: id.optional() }).strict(),
  switchboard_manage_project: z.object({ ...mutation, operation: z.enum(['create','update']), project_id: id.optional(), expected_version: z.number().int().positive().optional(),
    title: text.max(200).optional(), description: z.string().trim().max(2000).optional(), state: z.enum(['active','archived']).optional(), planning_agents: z.array(text.max(100)).max(30).optional() }).strict(),
  switchboard_manage_milestone: z.object({ ...mutation, operation: z.enum(['create','update']), project_id: id, milestone_id: id.optional(), expected_version: z.number().int().positive().optional(),
    title: text.max(200).optional(), due_date: z.iso.date().nullable().optional(), state: z.enum(['planned','archived']).optional() }).strict(),
  switchboard_manage_goal: z.object({ ...mutation, goal_id: id, expected_version: z.number().int().positive(),
    title: text.max(200).optional(), objective: text.optional(), acceptance: z.array(text.max(500)).min(1).max(30).optional(),
    plan_state: z.enum(['backlog','ready','paused','cancelled','archived']).optional(), priority: z.number().int().min(1).max(4).optional(), rank: z.number().int().min(0).max(1000000).optional(),
    milestone_id: id.nullable().optional(), owner: text.max(100).nullable().optional(), due_date: z.iso.date().nullable().optional() }).strict(),
  switchboard_manage_work: z.object({ ...mutation, change_id: id, expected_version: z.number().int().positive(),
    title: text.max(200).optional(), task_acceptance: z.array(text.max(500)).min(1).max(30).optional(), goal_criteria_indices: z.array(z.number().int().min(0)).min(1).max(30).optional(),
    depends_on_change_ids: z.array(id).max(50).optional(), session_id: id.optional(), lease_id: id.optional(), lease_epoch: z.number().int().positive().optional() }).strict(),
  switchboard_manage_claim: z.object({ ...mutation, operation: z.enum(['claim','renew','release']), change_id: id, expected_version: z.number().int().positive().optional(),
    session_id: id.optional(), agent_type: text.max(80).default('coding-agent'), lease_id: id.optional(), lease_epoch: z.number().int().positive().optional() }).strict(),
  switchboard_search_findings: z.object({ query: z.string().trim().min(1).max(200).optional(), project_id: id.optional(), goal_id: id.optional(), change_id: id.optional(), finding_id: id.optional(),
    kind: findingKind.optional(), cursor: z.string().max(300).optional(), limit: z.number().int().min(1).max(50).default(20) }).strict(),
  switchboard_report_run: z.object({
    acceptance_protocol:z.literal(2).optional(),
    evidence:z.array(boundEvidenceSchema).min(1).max(256).optional(),
    ...mutation,
    operation: z.enum(['register', 'inspect', 'resume', 'update', 'complete', 'attach_memory_session']),
    run_id: id,
    change_id: id,
    session_id: id.optional(),
    lease_id: id.optional(),
    lease_epoch: z.number().int().positive().optional(),
    run_epoch: z.number().int().positive().default(1),
    control_version: z.number().int().positive().optional(),
    expected_requirement_version: z.number().int().positive().optional(),
    template: z.enum(['standard', 'quick_fix', 'audit_only', 'parallel_split']).optional(),
    template_version: z.number().int().positive().optional(),
    base_sha: z.string().regex(/^[0-9a-f]{7,40}$/i).optional(),
    candidate_branch: z.string().trim().min(1).max(120).nullable().optional(),
    candidate_sha: z.string().regex(/^[0-9a-f]{7,40}$/i).nullable().optional(),
    requirement_version: z.number().int().positive().optional(),
    task_definition_version: z.number().int().positive().optional(),
    state: z.enum([
      'queued', 'planning', 'plan_review', 'implementing', 'testing', 'code_review',
      'finalizing', 'completed', 'waiting_input', 'paused', 'cancelling', 'cancelled', 'failed', 'recovery_required',
    ]).optional(),
    waiting_reason: z.string().trim().max(500).nullable().optional(),
    failure_reason: z.string().trim().max(1000).nullable().optional(),
    budget: z.record(z.string(), z.unknown()).optional(),
    budget_usage: z.record(z.string(), z.unknown()).optional(),
    config_snapshot: z.record(z.string(), z.unknown()).optional(),
    delivery_summary: z.record(z.string(), z.unknown()).nullable().optional(),
    step: z.object({
      id: id.optional(),
      run_epoch: z.number().int().positive().optional(),
      phase: z.enum(['intake', 'planning', 'plan_review', 'implementing', 'integrating', 'testing', 'code_review', 'repairing', 'finalizing']),
      attempt: z.number().int().positive(),
      subtask_id: z.string().max(64).default(''),
      role: z.string().trim().min(1).max(64),
      provider_id: z.string().trim().min(1).max(64),
      runtime_kind: z.string().trim().min(1).max(64),
      requested_model: z.string().trim().min(1).max(120),
      actual_model: z.string().trim().min(1).max(120).nullable().optional(),
      model_verified: z.boolean().default(false),
      input_version: z.number().int().positive().default(1),
      task_definition_version: z.number().int().positive().optional(),
      status: z.enum(['running', 'completed', 'failed', 'interrupted', 'waiting_input', 'skipped']),
      artifact_summary: z.record(z.string(), z.unknown()).default({}),
      candidate_sha: z.string().regex(/^[0-9a-f]{7,40}$/i).nullable().optional(),
      duration_ms: z.number().int().min(0).nullable().optional(),
      usage: z.record(z.string(), z.unknown()).nullable().optional(),
      failure_code: z.string().max(64).nullable().optional(),
      failure_message: z.string().max(1000).nullable().optional(),
      started_at: z.string().optional(),
      completed_at: z.string().nullable().optional(),
    }).strict().optional(),
    events: z.array(z.object({
      seq: z.number().int().positive(),
      event_type: z.string().trim().min(1).max(80),
      source: z.string().trim().min(1).max(64),
      payload: z.record(z.string(), z.unknown()).default({}),
    }).strict()).max(50).optional(),
    prior_events: z.array(z.object({
      run_epoch: z.number().int().positive(),
      seq: z.number().int().positive(),
      event_type: z.string().trim().min(1).max(80),
      source: z.string().trim().min(1).max(64),
      payload: z.record(z.string(), z.unknown()).default({}),
    }).strict()).max(100).optional(),
    subtask_binding: z.object({
      subtask_id: z.string().trim().min(1).max(64),
      change_id: id,
      status: z.enum(['bound', 'verifying', 'integrated', 'abandoned']).default('bound'),
      subtask_sha: z.string().regex(/^[0-9a-f]{7,40}$/i).nullable().optional(),
      integrated_sha: z.string().regex(/^[0-9a-f]{7,40}$/i).nullable().optional(),
    }).strict().optional(),
    expected_change_version: z.number().int().positive().optional(),
    completion_summary: text.optional(),
    verification: verificationSchema.optional(),
    completed_subtasks: z.array(z.object({
      change_id: id,
      expected_version: z.number().int().positive(),
      subtask_sha: z.string().regex(/^[0-9a-f]{7,40}$/i),
      summary: text,
      verification: verificationSchema.extend({integration:integrationProof.optional()}),
    }).strict()).max(50).optional(),
  }).strict(),
  resolve_decision: z.object({ ...mutation, decision_id: id,
    expected_version: z.number().int().positive(), option_id: id, resolution: text,
  }).strict(),
};
export type Action = keyof typeof schemas;
export type ActorAuthContext = {
  mode: 'accounts';
  instance_id: string;
  user_id: string;
  username: string;
  display_name: string;
  project_id: string;
  membership_id: string;
  project_role: 'owner' | 'member';
  principal_type: 'web_user' | 'agent_credential';
  credential_id?: string;
  can_plan: boolean;
  repo_binding_version: number;
  authz_version: number;
  session_id?: string;
};
export type Actor = {
  localClientProject?: string;
  member: string;
  role: 'human' | 'agent';
  repo: string;
  model_name?: string;
  account?: ActorAuthContext;
};
export type Verification = z.infer<typeof verificationSchema> & { source: 'agent_report'; integration?: IntegrationProof };
export class DomainError extends Error {
  constructor(public code: string, message: string, public status: 400 | 401 | 403 | 404 | 409 | 413 | 503 = 400) {
    super(message);
  }
}

/** Secret filtering applies before persistence, including nested MCP/REST inputs. */
export function redact<T>(value: T): T {
  if (typeof value === 'string') return value
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/g, '[REDACTED PRIVATE KEY]')
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,}|AKIA[A-Z0-9]{16})\b/g, '[REDACTED TOKEN]')
    .replace(/\bBearer\s+[A-Za-z0-9._~-]+/gi, 'Bearer [REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[REDACTED JWT]')
    .replace(/\b(?:password|api[_-]?key|secret|token)\s*[:=]\s*["']?[^\s,"'\n]+/gi, '[REDACTED CREDENTIAL]') as T;
  if (Array.isArray(value)) return value.map(v => redact(v)) as T;
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redact(v)])) as T;
  return value;
}
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  return JSON.stringify(value);
}
