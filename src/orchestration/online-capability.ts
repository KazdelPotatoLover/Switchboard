import { createHash } from 'node:crypto';
import { platform, release } from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { DEFAULT_TEMPLATES, type OrchestrationConfig, type RestrictedTransport } from './config.js';
import { boundaryReady } from './isolation.js';
import type { WorkflowTemplateName } from './types.js';

// Probe receipts are diagnostic data, never authority to open a network namespace.
export const capabilityAttestationSchema = z.object({
  version: z.literal(1), binding: z.string().regex(/^[0-9a-f]{64}$/),
  provider_id: z.string().min(1), protocol: z.enum(['codex_app_server','antigravity_acp']),
  client_version: z.string().min(1), checked_at: z.iso.datetime(), expires_at: z.iso.datetime(),
  login_mode: z.literal('official_subscription'), network_scope: z.literal('official_allowlist'),
  tool_scope: z.literal('none'), credential_scope: z.enum(['dedicated_profile','host_profile']),
  workspace_scope: z.literal('no_repo_mount'), process_scope: z.literal('descendants_confined'),
  enforcement_source: z.literal('kernel_policy'),
  observations: z.object({
    workspace_unmounted: z.boolean(), host_credentials_unreadable: z.boolean(),
    unapproved_tool_denied: z.boolean(), unapproved_network_denied: z.boolean(), descendants_stopped: z.boolean(),
  }).strict(),
  evidence_refs: z.array(z.string().min(1)).min(1),
}).strict();
export type OnlineCapabilityAttestation = z.infer<typeof capabilityAttestationSchema>;

export function assessOnlineProposalCapability(input: {
  transport: RestrictedTransport; installed?: boolean; module?: string; client_version?: string;
  attestation?: unknown; now?: string; binding?: string; model_verified?: boolean;
}) {
  const blockers: string[] = [];
  if (input.transport === 'offline_module') {
    const ready = boundaryReady(input.module);
    if (!ready) blockers.push('offline_boundary_unavailable');
    return { can_dispatch: ready, status: ready ? 'offline_verified' : 'unsupported', blockers };
  }
  // No verified official-only egress controller or independent tool confinement yet.
  blockers.push('online_boundary_unverified', 'egress_policy_unavailable', 'tool_isolation_unverified');
  if (input.installed === false) blockers.push('missing_cli');
  if (input.installed === undefined) blockers.push('cli_unverified');
  if (!input.model_verified) blockers.push('model_identity_unverified');
  const receipt = capabilityAttestationSchema.safeParse(input.attestation);
  if (!receipt.success) {
    blockers.push(input.attestation === undefined ? 'missing_capability_attestation' : 'invalid_capability_attestation');
  } else {
    const record = receipt.data, obs = record.observations;
    const now = input.now === undefined ? Date.now() : Date.parse(input.now);
    if (!(Date.parse(record.checked_at) <= now && now < Date.parse(record.expires_at))) blockers.push('capability_attestation_expired');
    if (record.client_version !== input.client_version) blockers.push('client_version_changed');
    if (record.binding !== input.binding) blockers.push('capability_binding_changed');
    if (record.credential_scope !== 'dedicated_profile' || !obs.host_credentials_unreadable) blockers.push('host_credentials_not_isolated');
    if (!obs.workspace_unmounted) blockers.push('workspace_exposed');
    if (!obs.unapproved_tool_denied || !obs.unapproved_network_denied) blockers.push('unapproved_access');
    if (!obs.descendants_stopped) blockers.push('descendant_process_scope_unverified');
  }
  return { can_dispatch:false, status:'unsupported', blockers };
}

export function restrictedPreflight(config: OrchestrationConfig, opts: {
  template?: WorkflowTemplateName; implementer?: string; overrides?: Record<string,string>;
  transport?: RestrictedTransport; installed?: Set<string>; environmentReady: boolean;
  connectionReady: boolean; authorized: boolean;
}) {
  const transport = opts.transport ?? config.restricted_transport ?? 'offline_module';
  const online = transport === 'online_proposal';
  const name = opts.template ?? config.default_template;
  const template = config.templates?.[name] ?? DEFAULT_TEMPLATES[name];
  const supported = name !== 'parallel_split' && (!online || name === 'standard') &&
    isDeepStrictEqual(template.steps, DEFAULT_TEMPLATES[name].steps);
  const blockers: string[] = [];
  if (!config.enabled) blockers.push('orchestration_disabled');
  if (online && process.env.SWITCHBOARD_RESTRICTED_TRANSPORT !== transport) blockers.push('local_opt_in_required');
  if (config.restricted_transport && config.restricted_transport !== transport) blockers.push('transport_mismatch');
  if (!supported) blockers.push('unsupported_template');
  if (!opts.environmentReady) blockers.push('environment_unavailable');
  if (!opts.connectionReady) blockers.push('connection_unverified');
  const authorized = !online && opts.authorized;
  if (!authorized) blockers.push('materials_not_authorized');
  const roles = DEFAULT_TEMPLATES[name].steps.filter(step => step !== 'testing').map(step => {
    const writer = step === 'implementing' || step === 'parallel_implementing';
    const role = writer ? opts.implementer ?? template.default_implementer_role :
      step === 'planning' ? 'planner' : step === 'plan_review' ? 'plan_reviewer' : 'auditor';
    const policy = config.roles[role];
    const profile = opts.overrides?.[role] ?? policy?.model_profile;
    const model = profile && config.models[profile];
    const provider = model ? config.providers[model.provider] : undefined;
    const binding = createHash('sha256').update(JSON.stringify([platform(),release(),transport,name,role,profile,config])).digest('hex');
    const capability = assessOnlineProposalCapability({transport, binding, module:provider?.isolated_stdio_module,
      installed:model ? opts.installed?.has(model.provider) : false });
    const reasons = [...capability.blockers];
    if (!provider?.enabled || provider.kind === 'company_gpt_api' || (online && provider.billing_mode !== 'subscription')) reasons.push('provider_unavailable');
    if (!policy || !model || (writer ? policy.access_mode !== 'workspace_write' || !model.supports_write :
      policy.access_mode !== 'read_only' || !model.supports_read_only)) reasons.push('role_unavailable');
    blockers.push(...reasons.map(reason => role + ':' + reason));
    return {role, provider:model ? model.provider : null, requested_model:model ? model.model_id : null,
      binding, isolation:capability.status, blockers:reasons};
  });
  return { transport, template:name, template_supported:supported, environment_ready:opts.environmentReady,
    connection_ready:opts.connectionReady, materials_authorized:authorized, roles, blockers, can_dispatch:!blockers.length };
}
