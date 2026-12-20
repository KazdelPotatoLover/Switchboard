import { resolve } from 'node:path';
import { runClientCheck, runClientRevoke, runClientSetup } from '../src/client/setup.js';
import { applyLegacyEnv } from '../src/legacy.js';

applyLegacyEnv();

function parseArgs(argv: string[]) {
  const args = [...argv];
  let subcommand: 'setup' | 'check' | 'revoke' = 'setup';
  if (args[0] === 'setup' || args[0] === 'check' || args[0] === 'revoke') {
    subcommand = args.shift() as 'setup' | 'check' | 'revoke';
  }
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith('--')) continue;
    const key = arg.slice(2);
    const next = args[i + 1];
    if (!next || next.startsWith('--')) {
      flags[key] = true;
    } else {
      flags[key] = next;
      i++;
    }
  }
  return { subcommand, flags };
}

function usage() {
  console.log(`Usage:
  npm run client:setup -- --server <http://.../mcp> [--project <uuid>] [--member <name>] [--repo <owner/repo>] [--token-env SWITCHBOARD_AGENT_TOKEN] [--cwd <dir>] [--force] [--no-agents]
  npm run client:setup -- check [--cwd <dir>]
  npm run client:setup -- revoke [--cwd <dir>]`);
}

async function main() {
  const { subcommand, flags } = parseArgs(process.argv.slice(2));
  if (flags.help) {
    usage();
    return;
  }
  const cwd = resolve(typeof flags.cwd === 'string' ? flags.cwd : process.cwd());

  if (subcommand === 'revoke') {
    const res = runClientRevoke(cwd);
    console.log(`Switchboard client revoked: connection=${res.connectionRemoved ? 'removed' : 'none'}, agents_block=${res.agentsBlockRemoved ? 'removed' : 'none'}`);
    return;
  }

  if (subcommand === 'check') {
    const res = await runClientCheck(cwd);
    console.log(`Switchboard connection OK: ${res.connection.member}@${res.connection.repo} -> project ${res.connection.project_id}`);
    console.log(`Tools: ${res.probe.tools.length} (structured_feedback=${res.probe.capabilities.structured_feedback}), agents_block=${res.agentsBlockPresent}, git_ignored=${res.gitIgnored}`);
    return;
  }

  const serverUrl = typeof flags.server === 'string' ? flags.server : '';
  if (!serverUrl) {
    usage();
    throw new Error('--server <http://.../mcp> is required');
  }
  const tokenEnvVar = typeof flags['token-env'] === 'string' ? flags['token-env'] : 'SWITCHBOARD_AGENT_TOKEN';
  const token = process.env[tokenEnvVar] ?? '';
  if (!token) {
    throw new Error(`Set your agent token in environment variable ${tokenEnvVar} before running client:setup (never pass tokens as CLI flags)`);
  }

  const res = await runClientSetup({
    cwd,
    serverUrl,
    token,
    tokenEnvVar,
    projectId: typeof flags.project === 'string' ? flags.project : undefined,
    repo: typeof flags.repo === 'string' ? flags.repo : undefined,
    member: typeof flags.member === 'string' ? flags.member : undefined,
    force: Boolean(flags.force),
    installAgents: !flags['no-agents'],
  });

  console.log(`Connected as ${res.connection.member} (${res.connection.repo}), project ${res.connection.project_id}`);
  console.log(`Wrote ${res.connectionFile} (mode 0600, no token stored)`);
  console.log(`Wrote Codex MCP snippet to ${res.codexSnippetFile}`);
  if (res.agentsUpdated) console.log('Updated managed Switchboard block in AGENTS.md');
  if (!res.gitIgnored) console.log('Warning: ensure .switchboard/ is in your repository .gitignore');
  console.log(`\nRegister with Codex CLI (one-time):\n  ${res.codexAddCommand}`);
  console.log(`Capability note: direct HTTP mode relies on model adherence to AGENTS.md rules; server does not automatically read raw chat messages.`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
