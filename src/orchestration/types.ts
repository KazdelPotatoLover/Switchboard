import { z } from 'zod';
import { contractSchema, ruleId } from '../domain/acceptance.js';

export const PROVIDER_KINDS = ['antigravity_acp', 'codex_app_server', 'company_gpt_api'] as const;
export type ProviderKind = (typeof PROVIDER_KINDS)[number];

export const ACCESS_MODES = ['read_only', 'workspace_write'] as const;
export type AccessMode = (typeof ACCESS_MODES)[number];

export const WORKFLOW_TEMPLATES = ['standard', 'quick_fix', 'audit_only', 'parallel_split'] as const;
export type WorkflowTemplateName = (typeof WORKFLOW_TEMPLATES)[number];

export const WORKFLOW_RUN_STATES = [
  'queued',
  'planning',
  'plan_review',
  'implementing',
  'testing',
  'code_review',
  'finalizing',
  'completed',
  'waiting_input',
  'paused',
  'cancelling',
  'cancelled',
  'failed',
  'recovery_required',
] as const;
export type WorkflowRunState = (typeof WORKFLOW_RUN_STATES)[number];

export const TERMINAL_RUN_STATES = new Set<WorkflowRunState>(['completed', 'cancelled', 'failed']);

export const WORKFLOW_STEP_PHASES = [
  'intake',
  'planning',
  'plan_review',
  'implementing',
  'integrating',
  'testing',
  'code_review',
  'repairing',
  'finalizing',
] as const;
export type WorkflowStepPhase = (typeof WORKFLOW_STEP_PHASES)[number];

export const ADAPTER_ERROR_CODES = [
  'cli_not_installed',
  'not_authenticated',
  'quota_exhausted',
  'rate_limited',
  'model_unavailable',
  'model_mismatch',
  'permission_denied',
  'protocol_error',
  'invalid_output',
  'empty_response',
  'stream_eof',
  'tool_failed',
  'startup_timeout',
  'initialize_timeout',
  'session_timeout',
  'first_response_timeout',
  'idle_timeout',
  'step_timeout',
  'workflow_timeout',
  'timeout',
  'interrupted',
  'process_crashed',
  'unsupported_operation',
  'policy_blocked',
  'network_error',
  'unknown',
] as const;
export type AdapterErrorCode = (typeof ADAPTER_ERROR_CODES)[number];

export class AdapterError extends Error {
  constructor(
    public readonly code: AdapterErrorCode,
    message: string,
    public readonly retryable = false,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'AdapterError';
  }
}

export type AdapterUsage = {
  input_tokens?: number;
  output_tokens?: number;
  total_tokens?: number;
  cost_usd?: number | null;
  billing_mode: 'subscription' | 'api' | 'unknown';
};

export type DiscoveredModel = {
  id: string;
  name: string;
  description?: string;
  reasoning_efforts?: string[];
  available: boolean;
};

export type AdapterCapabilities = {
  provider_id: string;
  kind: ProviderKind;
  protocol: string;
  supports_model_discovery: boolean;
  supports_model_selection: boolean;
  supports_reasoning_effort: boolean;
  supports_read_only_enforcement: boolean;
  supports_permission_callbacks: boolean;
  supports_interrupt: boolean;
  supports_session_resume: boolean;
  supports_usage_reporting: boolean;
  supports_workspace_write: boolean;
  limitations: string[];
};

export type AdapterInstallStatus = {
  installed: boolean;
  binary_path?: string;
  version?: string;
  reason?: string;
};

export type AdapterAvailability = {
  available: boolean;
  authenticated?: boolean;
  reason?: string;
  models?: DiscoveredModel[];
};

export type PermissionActionKind = 'read' | 'write' | 'delete' | 'shell' | 'network' | 'mcp_tool' | 'other';

export type PermissionRequest = {
  request_id: string;
  action: PermissionActionKind;
  tool_name?: string;
  target_paths?: string[];
  command?: string;
  summary: string;
  raw_options?: { option_id: string; label: string; kind?: string }[];
};

export type PermissionDecision =
  | { decision: 'allow_once'; option_id?: string; reason: string }
  | { decision: 'deny'; option_id?: string; reason: string }
  | { decision: 'require_user'; reason: string };

export type AdapterEvent = {
  usage?: AdapterUsage;
  timestamp: string;
  type:
    | 'session_started'
    | 'model_selected'
    | 'status'
    | 'message_delta'
    | 'tool_call'
    | 'permission_request'
    | 'permission_decision'
    | 'usage'
    | 'completed'
    | 'interrupted'
    | 'error';
  summary: string;
  data?: Record<string, unknown>;
};

export type AdapterSessionHandle = {
  session_id: string;
  provider_id: string;
  kind: ProviderKind;
  role: string;
  access_mode: AccessMode;
  cwd: string;
  requested_model: string;
  actual_model: string | null;
  model_verified: boolean;
  resumable: boolean;
  created_at: string;
  metadata?: Record<string, unknown>;
};

export type CreateSessionOptions = {
  timing?: Pick<import('./config.js').Resilience, 'startup_ms' | 'initialize_ms' | 'session_ms'>;
  onPhase?: (phase: 'startup' | 'initialize' | 'session') => void;
  role: string;
  cwd: string;
  access_mode: AccessMode;
  requested_model: string;
  reasoning_effort?: string;
  instructions?: string;
  allowed_write_paths?: string[];
  deny_write_paths?: string[];
  project_id?: string;
  run_id?: string;
  env_strip_keys?: string[];
};

export type RunTaskInput = {
  prompt: string;
  timeout_ms: number;
  output_schema_hint?: string;
};

export type RunTaskHandlers = {
  onEvent?: (event: AdapterEvent) => void;
  onPermissionRequest?: (request: PermissionRequest) => Promise<PermissionDecision>;
};

export type RunTaskResult = {
  status: 'completed' | 'interrupted';
  final_text: string;
  actual_model: string | null;
  model_verified: boolean;
  usage: AdapterUsage | null;
  duration_ms: number;
  stop_reason?: string;
  events_count: number;
};

export interface AgentAdapter {
  readonly providerId: string;
  readonly kind: ProviderKind;
  detectInstalled(): Promise<AdapterInstallStatus>;
  checkAvailability(): Promise<AdapterAvailability>;
  listModels(): Promise<DiscoveredModel[]>;
  getCapabilities(): AdapterCapabilities;
  createSession(options: CreateSessionOptions): Promise<AdapterSessionHandle>;
  selectModel(session: AdapterSessionHandle, modelId: string, reasoningEffort?: string): Promise<AdapterSessionHandle>;
  runTask(session: AdapterSessionHandle, input: RunTaskInput, handlers?: RunTaskHandlers): Promise<RunTaskResult>;
  interrupt(session: AdapterSessionHandle): Promise<void>;
  resumeSession(session: AdapterSessionHandle, options: Partial<CreateSessionOptions>): Promise<AdapterSessionHandle>;
  closeSession(session: AdapterSessionHandle): Promise<void>;
  dispose(): Promise<void>;
}

// ============================================================================
// Structured Handoff Artifacts (Section 4.3)
// ============================================================================

export const artifactHeaderSchema = z.object({
  run_id: z.uuid(),
  step_id: z.string().min(1).max(120),
  attempt: z.number().int().positive(),
  requirement_version: z.number().int().positive(),
  source: z.enum(['switchboard_server', 'local_executor', 'model_output', 'git_fact', 'test_fact']),
});

export const requirementSnapshotSchema = z.object({
  acceptance_contract: contractSchema.optional(),
  project_id: z.uuid(),
  goal_id: z.uuid(),
  change_id: z.uuid(),
  title: z.string().min(1).max(300),
  task_title: z.string().min(1).max(300).optional(),
  parent_goal_title: z.string().min(1).max(300).optional(),
  objective: z.string().min(1).max(4000),
  acceptance: z.array(z.object({
    index: z.number().int().min(0),
    text: z.string().min(1).max(1000),
    goal_criterion_index: z.number().int().min(0).optional(),
  })).min(1),
  prohibited_changes: z.array(z.string().min(1).max(500)).default([]),
  allowed_write_paths: z.array(z.string().min(1).max(300)).default([]),
  hint_scope: z.array(z.string().min(1).max(300)).optional(),
  requirement_version: z.number().int().positive(),
  task_definition_version: z.number().int().positive().optional(),
  goal_definition_version: z.number().int().positive().optional(),
  related_work_ids: z.array(z.uuid()).default([]),
  relevant_feedback: z.array(z.object({
    finding_id: z.uuid(),
    kind: z.string().min(1).max(64),
    content: z.string().min(1).max(1000),
    conditions: z.string().max(1000).nullable().optional(),
    reason: z.string().max(1000).nullable().optional(),
    source_type: z.string().max(64).optional(),
  })).default([]),
}).strict();
export type RequirementSnapshot = z.infer<typeof requirementSnapshotSchema>;

export const planArtifactSchema = z.object({
  summary: z.string().min(1).max(2000),
  steps: z.array(z.object({
    id: z.string().min(1).max(64),
    title: z.string().min(1).max(200),
    description: z.string().min(1).max(1500),
    expected_files: z.array(z.string().min(1).max(300)).default([]),
    depends_on: z.array(z.string().min(1).max(64)).default([]),
  })).min(1).max(30),
  expected_files: z.array(z.string().min(1).max(300)).max(100),
  risks: z.array(z.string().min(1).max(500)).max(20).default([]),
  verification_plan: z.array(z.object({
    criterion_index: z.number().int().min(0),
    method: z.string().min(1).max(500),
    test_command_id: z.string().min(1).max(64).optional(),
  })).min(1),
  referenced_feedback_ids: z.array(z.uuid()).default([]),
  open_questions: z.array(z.string().min(1).max(500)).default([]),
}).strict();
export type PlanArtifact = z.infer<typeof planArtifactSchema>;

export const planReviewIssueSchema = z.object({
  id: z.string().min(1).max(64),
  severity: z.enum(['blocking', 'major', 'minor']),
  summary: z.string().min(1).max(500),
  rationale: z.string().min(1).max(1500),
  affected_criteria: z.array(z.number().int().min(0)).default([]),
  suggested_fix: z.string().min(1).max(1000),
}).strict();

export const decisionOptions = z.array(z.object({
  kind: z.enum(['evidence', 'minimal', 'revise', 'clarify', 'defer']),
  label: z.string().trim().min(1).max(100),
  impact: z.string().trim().min(1).max(240),
}).strict()).min(2).max(4);

export const planReviewArtifactSchema = z.object({
  decision_type: z.enum(['business','authorization']).optional(),
  decision_options: decisionOptions.optional(),
  verdict: z.enum(['approve', 'revise', 'needs_input']),
  summary: z.string().min(1).max(2000),
  issues: z.array(planReviewIssueSchema).default([]),
  questions_for_user: z.array(z.string().min(1).max(500)).default([]),
}).strict();
export type PlanReviewArtifact = z.infer<typeof planReviewArtifactSchema>;

export const fileProposalSchema = z.object({
  version:z.literal(1), snapshot_id:z.string().regex(/^[0-9a-f]{64}$/),
  summary:z.string().trim().min(1).max(2000),
  replacements:z.array(z.object({
    file_id:z.string().regex(/^[0-9a-f]{64}$/),
    content:z.string().refine(v => !!v.trim() && Buffer.byteLength(v,'utf8') <= 65536),
  }).strict()).min(1).max(2),
}).strict();
export type FileProposal = z.infer<typeof fileProposalSchema>;

export const implementationArtifactSchema = z.object({
  summary: z.string().min(1).max(2000),
  changed_files_claimed: z.array(z.string().min(1).max(300)).default([]),
  unresolved_items: z.array(z.string().min(1).max(500)).default([]),
  used_feedback: z.array(z.object({
    finding_id: z.uuid(),
    outcome: z.enum(['adopted', 'not_applicable', 'retest', 'refuted']),
    reason: z.string().min(1).max(500),
  })).default([]),
  recommended_test_ids: z.array(z.string().min(1).max(64)).default([]),
  addressed_issue_ids: z.array(z.string().min(1).max(64)).default([]),
}).strict();
export type ImplementationArtifact = z.infer<typeof implementationArtifactSchema>;

export const testCommandOutcomeSchema = z.object({
  command_id: z.string().min(1).max(64),
  command_display: z.string().min(1).max(300),
  exit_code: z.number().int().nullable(),
  timed_out: z.boolean(),
  passed: z.boolean(),
  duration_ms: z.number().int().min(0),
  output_excerpt: z.string().max(4000),
  truncated: z.boolean(),
  failure_category: z.enum(['none', 'assertion', 'compile', 'timeout', 'spawn_error', 'missing_command', 'test_environment', 'nonzero_exit']),
}).strict();

export function isTestEnvironmentFailure(code: string | null): boolean {
  return code === 'test_environment' || code === 'spawn_error' || code === 'missing_command';
}

export const testReportArtifactSchema = z.object({
  rule_results: z.array(z.object({ rule_id: ruleId, status: z.enum(['passed','failed','unmapped','not_run']), command_ids: z.array(z.string().max(64)) }).strict()).optional(),
  candidate_sha: z.string().min(7).max(64),
  worktree_dirty: z.boolean(),
  worktree_fingerprint: z.string().min(7).max(80).optional(),
  overall_passed: z.boolean(),
  missing_criteria_indices: z.array(z.number().int().min(0)).default([]),
  commands: z.array(testCommandOutcomeSchema).min(1),
  criteria_evidence: z.array(z.object({
    criterion_index: z.number().int().min(0),
    passed: z.boolean(),
    command_id: z.string().min(1).max(64),
    evidence: z.string().min(1).max(1000),
  })),
  executed_at: z.string(),
}).strict();
export type TestReportArtifact = z.infer<typeof testReportArtifactSchema>;

/**
 * Stable, redacted evidence envelope shared by local execution and server
 * reporting. Evidence is append-only and is never reconstructed from a final
 * status snapshot, so a missing observation cannot be mistaken for a pass.
 */
export const evidenceRecordSchema = z.object({
  evidence_id: z.uuid(),
  rule_id: z.string().min(1).max(120),
  source: z.enum(['local_executor', 'test_runner', 'git_fact', 'server_report', 'model_report']),
  judgment: z.enum(['enforced', 'verified', 'violated', 'unknown']),
  summary: z.string().min(1).max(2000),
  collected_at: z.iso.datetime(),
  project_id: z.uuid().optional(),
  run_id: z.uuid().optional(),
  step_id: z.uuid().optional(),
  requirement_version: z.number().int().positive().optional(),
  task_definition_version: z.number().int().positive().optional(),
  policy_version: z.number().int().positive().optional(),
  base_sha: z.string().regex(/^[0-9a-f]{7,64}$/i).optional(),
  candidate_sha: z.string().regex(/^[0-9a-f]{7,64}$/i).optional(),
  worktree_fingerprint: z.string().regex(/^[0-9a-f]{7,128}$/i).optional(),
  coverage: z.array(z.number().int().min(0)).max(100).default([]),
}).strict();
export type EvidenceRecord = z.infer<typeof evidenceRecordSchema>;

export const evidenceRequestSchema = z.object({ rule_id: ruleId, type: z.enum(['file_manifest','policy_interval']), reason: z.string().trim().min(1).max(300) }).strict();
export const collectionResultSchema = z.object({ key: z.string().length(64), round: z.number().int().min(1).max(2),
  requests: z.array(evidenceRequestSchema).min(1).max(30), result: z.enum(['pending','added','unavailable','unchanged']),
  started_at:z.iso.datetime().optional(), material: z.string().length(64).optional() }).strict();
export const boundEvidenceSchema = evidenceRecordSchema.extend({
  material:z.string().regex(/^[a-f0-9]{64}$/).optional(),
  version: z.literal(2), rule_id: ruleId, project_id: z.uuid(), change_id: z.uuid(), run_id: z.uuid(), run_epoch: z.number().int().positive(),
  subtask_id: z.string().max(64), requirement_version: z.number().int().positive(), task_definition_version: z.number().int().positive(),
  policy_version: z.number().int().positive(), base_sha: z.string().regex(/^[a-f0-9]{40}$/), candidate_sha: z.string().regex(/^[a-f0-9]{40}$/),
  worktree_fingerprint: z.string().regex(/^[a-f0-9]{32}$/), start: z.iso.datetime(), end: z.iso.datetime(),
  source: z.enum(['local_executor','test_runner']), summary: z.enum(['no_push','no_merge','write_scope','functional','file_manifest']),
}).strict().refine(e => Date.parse(e.start)<=Date.parse(e.end) && Date.parse(e.end)<=Date.parse(e.collected_at));
export type BoundEvidence = z.infer<typeof boundEvidenceSchema>;

export function validateEvidenceCoverage(records: EvidenceRecord[], requiredRuleIds: string[]): {
  ok: boolean;
  missing: string[];
  unknown: string[];
} {
  const byRule = new Map<string, EvidenceRecord[]>();
  for (const record of records) byRule.set(record.rule_id, [...(byRule.get(record.rule_id) ?? []), record]);
  const missing = requiredRuleIds.filter(ruleId => !byRule.has(ruleId));
  const unknown = records.filter(record => record.judgment === 'unknown').map(record => record.rule_id);
  const ok = requiredRuleIds.length > 0 && !missing.length && !unknown.length && records.every(r =>
    r.judgment !== 'violated' && (r.source === 'local_executor' || r.source === 'test_runner' || r.source === 'git_fact'));
  return { ok, missing, unknown };
}

export const auditIssueSchema = z.object({
  id: z.string().min(1).max(64),
  severity: z.enum(['blocking', 'major', 'minor']),
  file: z.string().min(1).max(300),
  line: z.number().int().positive().nullable().optional(),
  summary: z.string().min(1).max(500),
  rationale: z.string().min(1).max(1500),
  reproduction: z.string().max(1000).optional(),
  affected_criteria: z.array(z.number().int().min(0)).default([]),
  verification_method: z.string().min(1).max(500),
  evidence: z.string().min(1).max(1000),
}).strict();
export type AuditIssue = z.infer<typeof auditIssueSchema>;

export const auditArtifactSchema = z.object({
  decision_type: z.enum(['business','authorization']).optional(),
  decision_options: decisionOptions.optional(),
  evidence_requests:z.array(evidenceRequestSchema).min(1).max(30).optional(),
  evidence_ids:z.array(z.uuid()).min(1).max(256).optional(),
  verdict: z.enum(['pass', 'changes_requested', 'missing_evidence', 'policy_violation', 'needs_input']),
  reviewed_sha: z.string().min(7).max(64),
  summary: z.string().min(1).max(2000),
  issues: z.array(auditIssueSchema).default([]),
  resolved_previous_issue_ids: z.array(z.string().min(1).max(64)).default([]),
  questions_for_user: z.array(z.string().min(1).max(500)).default([]),
}).strict().refine(a=>(a.verdict==='missing_evidence')===!!a.evidence_requests &&
  (a.verdict!=='policy_violation' || !!a.evidence_ids),'缺少必要证明引用或请求格式错误');
export type AuditArtifact = z.infer<typeof auditArtifactSchema>;

export const parallelSubtaskSchema = z.object({
  subtask_id: z.string().min(1).max(64),
  role: z.string().min(1).max(64),
  title: z.string().min(1).max(200),
  objective: z.string().min(1).max(1500),
  allowed_write_paths: z.array(z.string().min(1).max(300)).min(1),
  interface_contracts: z.array(z.string().min(1).max(500)).default([]),
  depends_on: z.array(z.string().min(1).max(64)).default([]),
  criteria_indices: z.array(z.number().int().min(0)).min(1),
}).strict();

export const parallelSplitArtifactSchema = z.object({
  summary: z.string().min(1).max(2000),
  subtasks: z.array(parallelSubtaskSchema).min(2).max(4),
  integration_notes: z.string().max(1500).default(''),
}).strict();
export type ParallelSplitArtifact = z.infer<typeof parallelSplitArtifactSchema>;

export const deliveryReportArtifactSchema = z.object({
  run_id: z.uuid(),
  project_id: z.uuid(),
  change_id: z.uuid(),
  template: z.enum(WORKFLOW_TEMPLATES),
  status: z.enum(WORKFLOW_RUN_STATES),
  candidate_branch: z.string().nullable(),
  candidate_sha: z.string().nullable(),
  changed_files: z.array(z.string()),
  tests_passed: z.boolean(),
  audit_verdict: z.enum(['pass', 'changes_requested', 'missing_evidence', 'policy_violation', 'needs_input', 'not_run']),
  repair_rounds: z.number().int().min(0),
  remaining_risks: z.array(z.string()),
  feedback_outcomes: z.array(z.object({
    finding_id: z.uuid(),
    outcome: z.string(),
    reason: z.string(),
    source: z.enum(['user_feedback', 'test_fact', 'model_inference']),
  })),
  steps_summary: z.array(z.object({
    step_id: z.string(),
    phase: z.string(),
    attempt: z.number().int(),
    role: z.string(),
    provider_id: z.string(),
    requested_model: z.string(),
    actual_model: z.string().nullable(),
    status: z.string(),
    duration_ms: z.number().int().min(0),
  })),
  generated_at: z.string(),
}).strict();
export type DeliveryReportArtifact = z.infer<typeof deliveryReportArtifactSchema>;

/**
 * Extracts a JSON object from a model's final message (supporting fenced ```json blocks
 * or raw JSON) and validates it strictly with the provided Zod schema.
 */
export function extractAndParseStructuredJson<T>(rawText: string, schema: z.ZodType<T>): { ok: true; data: T } | { ok: false; error: string } {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return { ok: false, error: 'Model returned an empty response' };
  }
  const candidates: string[] = [];
  const fenceRegex = /```(?:json)?\s*([\s\S]*?)```/gi;
  let match: RegExpExecArray | null;
  while ((match = fenceRegex.exec(trimmed)) !== null) {
    if (match[1]?.trim()) candidates.push(match[1].trim());
  }
  candidates.push(trimmed);
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
  }

  let lastError = 'No valid JSON object found in model output';
  for (const candidate of candidates) {
    try {
      const parsed: unknown = JSON.parse(candidate);
      const checked = schema.safeParse(parsed);
      if (checked.success) return { ok: true, data: checked.data };
      lastError = checked.error.issues.slice(0, 6).map(i => i.path.join('.') + ': ' + i.code).join('; ');
    } catch {
      // Avoid exposing model text from JSON.parse exceptions.
      continue;
    }
  }
  return { ok: false, error: lastError };
}
