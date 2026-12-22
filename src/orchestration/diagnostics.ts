import { execFile } from 'node:child_process';
import { boundaryReady } from './isolation.js';
import { existsSync, statSync } from 'node:fs';
import { release, platform } from 'node:os';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { readConnection, CONNECTION_RELATIVE_PATH } from '../client/connection.js';
import { loadOrchestrationConfig, ORCHESTRATION_CONFIG_RELATIVE_PATH, type OrchestrationConfig } from './config.js';
import type { DiscoveredModel, WorkflowTemplateName } from './types.js';
import type { RestrictedTransport } from './config.js';
import { restrictedPreflight } from './online-capability.js';

const execFileAsync = promisify(execFile);

export type DiagnosticCheck = {
  id: string;
  label: string;
  status: 'ok' | 'warn' | 'fail' | 'unverified';
  summary: string;
  remediation?: string;
};

export type ProviderCapabilitySummary = {
  provider_id: string;
  kind: string;
  enabled: boolean;
  installed: boolean;
  version?: string;
  online_probed: boolean;
  authenticated?: boolean;
  discovered_models: DiscoveredModel[];
  limitations: string[];
  status: 'ready' | 'missing_cli' | 'disabled' | 'unverified_offline' | 'unavailable';
  remediation?: string;
};

export type DiagnosticReport = {
  mode: 'offline' | 'online';
  timestamp: string;
  environment: {
    platform: string;
    release: string;
    is_wsl: boolean;
    node_version: string;
    git_version: string | null;
    flock_available: boolean;
  };
  checks: DiagnosticCheck[];
  providers: ProviderCapabilitySummary[];
  role_matrix: {
    role: string;
    model_profile: string;
    provider: string;
    requested_model: string;
    access_mode: string;
    readiness: 'ready_offline' | 'verified_online' | 'blocked';
    reason?: string;
  }[];
  overall_ready_offline: boolean;
  restricted_dispatch?: ReturnType<typeof restrictedPreflight>;
};

async function findExecutable(binary: string): Promise<string | null> {
  if (binary.includes('/')) {
    return existsSync(binary) ? binary : null;
  }
  try {
    const { stdout } = await execFileAsync('which', [binary], { timeout: 3000 });
    const found = stdout.trim().split('\n')[0]?.trim();
    return found || null;
  } catch {
    return null;
  }
}

export async function runOfflineDiagnostics(opts: {
  template?: WorkflowTemplateName;
  implementer?: string;
  transport?: RestrictedTransport;
  cwd: string;
  configPath?: string;
  configOverride?: OrchestrationConfig;
}): Promise<DiagnosticReport> {
  const cwd = resolve(opts.cwd);
  const rel = release();
  const isWsl = /microsoft|wsl/i.test(rel);
  const checks: DiagnosticCheck[] = [];

  // 1. Git & Repo root check
  let gitVersion: string | null = null;
  let repoRoot: string | null = null;
  try {
    gitVersion = (await execFileAsync('git', ['--version'], { timeout: 3000 })).stdout.trim();
    checks.push({ id: 'git', label: 'Git CLI', status: 'ok', summary: gitVersion });
  } catch {
    checks.push({ id: 'git', label: 'Git CLI', status: 'fail', summary: 'git not found in PATH', remediation: 'Install git 2.25+ in the same OS environment as the local executor.' });
  }

  if (gitVersion) {
    try {
      repoRoot = (await execFileAsync('git', ['rev-parse', '--show-toplevel'], { cwd, timeout: 3000 })).stdout.trim();
      const statusOut = (await execFileAsync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', 'status', '--porcelain'], { cwd: repoRoot, timeout: 5000 })).stdout.trim();
      checks.push({
        id: 'repo',
        label: 'Git Repository',
        status: statusOut ? 'warn' : 'ok',
        summary: statusOut ? `Repo detected (uncommitted changes present; worktree start will require explicit clean base or handling)` : 'Clean Git repository detected',
        ...(statusOut ? { remediation: 'Commit or stash local edits before starting multi-model runs, or note that uncommitted edits will not be included in isolated worktrees.' } : {}),
      });
    } catch {
      checks.push({ id: 'repo', label: 'Git Repository', status: 'fail', summary: 'Target directory is not inside a Git repository', remediation: 'Run diagnostics inside a valid Git repository.' });
    }
  }

  // 2. flock availability
  const flockPath = await findExecutable('flock');
  checks.push({
    id: 'flock',
    label: 'Process Lock (flock)',
    status: flockPath ? 'ok' : 'fail',
    summary: flockPath ? 'flock available for single-owner run journals' : 'flock not found in PATH',
    ...(flockPath ? {} : { remediation: 'Install util-linux (flock) so local execution journals can enforce single-owner locks.' }),
  });

  // 3. Private .switchboard dir & connection.json
  const switchboardDir = resolve(cwd, '.switchboard');
  if (existsSync(switchboardDir)) {
    const mode = statSync(switchboardDir).mode & 0o777;
    checks.push({
      id: 'private_dir',
      label: 'Private .switchboard directory',
      status: (mode & 0o077) === 0 ? 'ok' : 'warn',
      summary: `Permissions ${mode.toString(8).padStart(4, '0')}`,
      ...((mode & 0o077) === 0 ? {} : { remediation: 'Run chmod 700 .switchboard to restrict access to the current user.' }),
    });
  } else {
    checks.push({
      id: 'private_dir',
      label: 'Private .switchboard directory',
      status: 'warn',
      summary: 'Directory not yet created (will be created with mode 0700 on setup)',
    });
  }

  const connPath = resolve(cwd, CONNECTION_RELATIVE_PATH);
  if (existsSync(connPath)) {
    try {
      const conn = readConnection(cwd);
      checks.push({
        id: 'connection',
        label: 'Switchboard Connection',
        status: 'ok',
        summary: `Connected to project ${conn.project_id} (repo: ${conn.repo}, member: ${conn.member})`,
      });
    } catch (err) {
      checks.push({
        id: 'connection',
        label: 'Switchboard Connection',
        status: 'fail',
        summary: `Invalid connection.json: ${err instanceof Error ? err.message : String(err)}`,
        remediation: 'Re-run npm run client:setup -- --cwd <repo> --server <url> --force',
      });
    }
  } else {
    checks.push({
      id: 'connection',
      label: 'Switchboard Connection',
      status: 'warn',
      summary: 'No .switchboard/connection.json found (offline local-only simulation still possible)',
      remediation: 'Run npm run client:setup -- --cwd <repo> --server <url> to bind this repository to a Switchboard project.',
    });
  }

  // 4. Orchestration config validation
  let config: OrchestrationConfig;
  try {
    config = opts.configOverride ?? loadOrchestrationConfig(cwd, opts.configPath);
    const hasCustomFile = Boolean(opts.configPath) || existsSync(resolve(cwd, ORCHESTRATION_CONFIG_RELATIVE_PATH));
    checks.push({
      id: 'orchestration_config',
      label: 'Orchestration Config',
      status: 'ok',
      summary: hasCustomFile
        ? `Valid config loaded (enabled=${config.enabled}, default_template=${config.default_template})`
        : `Using built-in safe default config (enabled=${config.enabled}; create ${ORCHESTRATION_CONFIG_RELATIVE_PATH} to enable)`,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    checks.push({
      id: 'orchestration_config',
      label: 'Orchestration Config',
      status: 'fail',
      summary: `Invalid orchestration config: ${msg}`,
      remediation: `Fix ${ORCHESTRATION_CONFIG_RELATIVE_PATH} based on templates/orchestration/config.example.json`,
    });
    return {
      mode: 'offline',
      timestamp: new Date().toISOString(),
      environment: { platform: platform(), release: rel, is_wsl: isWsl, node_version: process.version, git_version: gitVersion, flock_available: Boolean(flockPath) },
      checks,
      providers: [],
      role_matrix: [],
      overall_ready_offline: false,
    };
  }

  // 5. Inspect providers offline (no network, no model calls, no credential extraction!)
  const providers: ProviderCapabilitySummary[] = [];
  for (const [providerId, provider] of Object.entries(config.providers)) {
    if (!provider.enabled) {
      providers.push({
        provider_id: providerId,
        kind: provider.kind,
        enabled: false,
        installed: false,
        online_probed: false,
        discovered_models: [],
        limitations: provider.kind === 'company_gpt_api'
          ? ['Disabled by default; requires explicit allowlist and company approval before enabling.']
          : ['Disabled in orchestration config.'],
        status: 'disabled',
      });
      continue;
    }

    if (provider.kind === 'company_gpt_api') {
      const hasEnv = Boolean(provider.api_key_env && process.env[provider.api_key_env]?.trim());
      providers.push({
        provider_id: providerId,
        kind: provider.kind,
        enabled: true,
        installed: true,
        online_probed: false,
        authenticated: hasEnv,
        discovered_models: provider.allowed_models.map(m => ({ id: m, name: m, available: hasEnv })),
        limitations: ['Read-only review only; zero filesystem, shell, or personal credential access.'],
        status: hasEnv ? 'unverified_offline' : 'unavailable',
        ...(hasEnv ? {} : { remediation: `Export ${provider.api_key_env ?? 'COMPANY_GPT_API_KEY'} only after confirming project authorization.` }),
      });
      continue;
    }

    const binary = provider.binary ?? (provider.kind === 'antigravity_acp' ? 'agy' : 'codex');
    checks.push({ id: 'isolation_'+providerId, label: '本地候选隔离：'+providerId,
      ...(boundaryReady(provider.isolated_stdio_module) ? { status:'ok' as const, summary:'可用：离线标准流、独立网络/PID 和文件副本；未核实模型' }
        : { status:'warn' as const, summary:'不支持受限写入：需要 bubblewrap、用户命名空间和离线 stdio 模块，普通 CLI 不可替代' }) });
    const binaryPath = await findExecutable(binary);
    if (!binaryPath) {
      const winBinaryPath = isWsl ? await findExecutable(`${binary}.exe`) : null;
      providers.push({
        provider_id: providerId,
        kind: provider.kind,
        enabled: true,
        installed: false,
        online_probed: false,
        discovered_models: [],
        limitations: winBinaryPath
          ? ['Found Windows executable in WSL PATH; cross-OS execution and credential sharing are disabled by policy.']
          : [`${binary} CLI not found in PATH.`],
        status: 'missing_cli',
        remediation: winBinaryPath
          ? `Install Linux ${binary} inside WSL, or run Switchboard executor on Windows so CLI and repository share the same OS environment.`
          : `Install official ${binary} CLI and sign in using its official login flow.`,
      });
      continue;
    }

    // A repository-configured executable may open a session even for --version.
    providers.push({
      provider_id: providerId,
      kind: provider.kind,
      enabled: true,
      installed: true,
      online_probed: false,
      discovered_models: [],
      limitations: [
        'Offline check verified CLI presence only. Run with --online to verify official handshake & available models without inferring.',
      ],
      status: 'unverified_offline',
    });
  }

  const providerMap = new Map(providers.map(p => [p.provider_id, p]));
  const roleMatrix = Object.entries(config.roles).map(([roleId, role]) => {
    const profile = config.models[role.model_profile]!;
    const prov = providerMap.get(profile.provider);
    const blocked = !prov || prov.status === 'missing_cli' || prov.status === 'disabled' || prov.status === 'unavailable';
    return {
      role: roleId,
      model_profile: role.model_profile,
      provider: profile.provider,
      requested_model: profile.model_id,
      access_mode: role.access_mode,
      readiness: blocked ? 'blocked' as const : 'ready_offline' as const,
      ...(blocked ? { reason: prov?.remediation ?? prov?.limitations[0] ?? 'Provider unavailable' } : {}),
    };
  });

  const overallReadyOffline = checks.every(c => c.status !== 'fail');
  return {
    mode: 'offline',
    timestamp: new Date().toISOString(),
    environment: {
      platform: platform(),
      release: rel,
      is_wsl: isWsl,
      node_version: process.version,
      git_version: gitVersion,
      flock_available: Boolean(flockPath),
    },
    checks,
    providers,
    role_matrix: roleMatrix,
    overall_ready_offline: overallReadyOffline,
    restricted_dispatch: restrictedPreflight(config, {
      template:opts.template, implementer:opts.implementer, transport:opts.transport,
      installed:new Set(providers.filter(p => p.installed).map(p => p.provider_id)),
      environmentReady:overallReadyOffline, connectionReady:checks.some(c => c.id === 'connection' && c.status === 'ok'),
      // A standalone doctor has no work-specific grant or acceptance contract.
      authorized:false,
    }),
  };
}
