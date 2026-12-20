import { resolve } from 'node:path';
import { readConnection } from '../src/client/connection.js';
import { SwitchboardStdioBridge } from '../src/client/bridge.js';
import { applyLegacyEnv } from '../src/legacy.js';

applyLegacyEnv();

function parseFlags(argv: string[]) {
  const flags: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg.startsWith('--') && argv[i + 1] && !argv[i + 1]!.startsWith('--')) {
      flags[arg.slice(2)] = argv[i + 1]!;
      i++;
    }
  }
  return flags;
}

async function main() {
  const flags = parseFlags(process.argv.slice(2));
  const cwd = resolve(flags.cwd ?? process.cwd());
  const conn = readConnection(cwd);
  const token = process.env[conn.token_env_var] ?? '';
  if (!token) {
    process.stderr.write(`[switchboard-bridge] Missing token in environment variable ${conn.token_env_var}\n`);
    process.exit(1);
  }
  const bridge = new SwitchboardStdioBridge({
    cwd,
    token,
    clientId: flags['client-id'],
    modelName: flags.model ?? process.env.SWITCHBOARD_MODEL_NAME,
    heartbeatMs: flags['heartbeat-ms'] ? Number(flags['heartbeat-ms']) : undefined,
    inactivityTimeoutMs: flags['idle-ms'] ? Number(flags['idle-ms']) : undefined,
  });
  await bridge.startStdio();
}

main().catch((error) => {
  process.stderr.write(`[switchboard-bridge] fatal: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
