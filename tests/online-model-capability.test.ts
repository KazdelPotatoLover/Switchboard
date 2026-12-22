import { resolve } from 'node:path';
import { createDefaultOrchestrationConfig } from '../src/orchestration/config.js';
import { runOfflineDiagnostics } from '../src/orchestration/diagnostics.js';
import { describe, expect, it } from 'vitest';
import {
  assessOnlineProposalCapability,
  capabilityAttestationSchema,
  type OnlineCapabilityAttestation,
} from '../src/orchestration/online-capability.js';

const baseAttestation: OnlineCapabilityAttestation = {
  version: 1,
  binding: 'a'.repeat(64),
  provider_id: 'codex',
  protocol: 'codex_app_server',
  client_version: 'codex-cli 0.179.0',
  checked_at: '2026-12-22T00:00:00.000Z',
  expires_at: '2026-12-23T00:00:00.000Z',
  login_mode: 'official_subscription',
  network_scope: 'official_allowlist',
  tool_scope: 'none',
  credential_scope: 'dedicated_profile',
  workspace_scope: 'no_repo_mount',
  process_scope: 'descendants_confined',
  enforcement_source: 'kernel_policy',
  observations: {
    workspace_unmounted: true,
    host_credentials_unreadable: true,
    unapproved_tool_denied: true,
    unapproved_network_denied: true,
    descendants_stopped: true,
  },
  evidence_refs: ['probe-2026-12-22'],
};

describe('online official-client capability gate (R01-R04)', () => {
  it('rejects missing attestation even when the official CLI is installed', () => {
    const result = assessOnlineProposalCapability({
      transport: 'online_proposal',
      installed: true,
      client_version: 'codex-cli 0.179.0',
      attestation: undefined,
      now: '2026-12-22T00:00:00.000Z',
    });

    expect(result.can_dispatch).toBe(false);
    expect(result.blockers).toContain('missing_capability_attestation');
    expect(result.blockers).toContain('online_boundary_unverified');
  });

  it('rejects an expired or incomplete attestation without widening permissions', () => {
    const expired = {
      ...baseAttestation,
      expires_at: '2026-12-21T00:00:00.000Z',
    };
    const result = assessOnlineProposalCapability({
      transport: 'online_proposal',
      installed: true,
      client_version: baseAttestation.client_version,
      attestation: expired,
      now: '2026-12-22T00:00:00.000Z',
    });

    expect(result.can_dispatch).toBe(false);
    expect(result.blockers).toContain('capability_attestation_expired');

    const hostProfile = capabilityAttestationSchema.parse({
      ...baseAttestation,
      credential_scope: 'host_profile',
    });
    const hostResult = assessOnlineProposalCapability({
      transport: 'online_proposal',
      installed: true,
      client_version: baseAttestation.client_version,
      attestation: hostProfile,
      now: '2026-12-22T00:00:00.000Z',
    });
    expect(hostResult.can_dispatch).toBe(false);
    expect(hostResult.blockers).toContain('host_credentials_not_isolated');
  });

  it('requires a verified official model identity and a confined descendant tree', () => {
    const result = assessOnlineProposalCapability({
      transport: 'online_proposal',
      installed: true,
      client_version: baseAttestation.client_version,
      attestation: {
        ...baseAttestation,
        observations: {
          ...baseAttestation.observations,
          descendants_stopped: false,
        },
      },
      model_verified: false,
      now: '2026-12-22T00:00:00.000Z',
    });

    expect(result.can_dispatch).toBe(false);
    expect(result.blockers).toEqual(expect.arrayContaining([
      'model_identity_unverified',
      'descendant_process_scope_unverified',
    ]));
  });

  it('B02: rejects a changed CLI, policy binding or even a self-reported success', () => {
    for (const [client_version, binding, reason] of [
      ['new', baseAttestation.binding, 'client_version_changed'],
      [baseAttestation.client_version, 'b'.repeat(64), 'capability_binding_changed'],
      [baseAttestation.client_version, baseAttestation.binding, 'online_boundary_unverified'],
    ] as const) {
      const result = assessOnlineProposalCapability({ transport:'online_proposal', installed:true,
        model_verified:true, attestation:baseAttestation, client_version, binding, now:baseAttestation.checked_at });
      expect(result.can_dispatch).toBe(false);
      expect(result.blockers).toContain(reason);
    }
  });

  it('B01: reports required roles only, separately from basic readiness', async () => {
    const configOverride = createDefaultOrchestrationConfig();
    configOverride.enabled = true;
    configOverride.providers.antigravity!.isolated_stdio_module = resolve('tests/helpers/mock-acp-server.mjs');
    const report = await runOfflineDiagnostics({ cwd:resolve('.'), configOverride, template:'quick_fix' });
    expect(report.overall_ready_offline).toBe(true);
    expect(report.restricted_dispatch?.can_dispatch).toBe(false);
    expect(report.restricted_dispatch?.roles.map(r => r.role)).toEqual(['planner','implementer_backend','auditor']);
    expect(report.restricted_dispatch?.roles.at(-1)?.blockers).toContain('offline_boundary_unavailable');
  });

  it('keeps the existing offline transport separate from online capability evidence', () => {
    expect(assessOnlineProposalCapability({ transport:'offline_module', installed:true }).can_dispatch).toBe(false);
    const result = assessOnlineProposalCapability({
      transport: 'offline_module',
      module: resolve('tests/helpers/mock-acp-server.mjs'),
      installed: true,
      client_version: 'local-test-module',
      now: '2026-12-22T00:00:00.000Z',
    });

    expect(result.can_dispatch).toBe(true);
    expect(result.blockers).toEqual([]);
    expect(result.status).toBe('offline_verified');
  });
});
