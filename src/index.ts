import { serve } from '@hono/node-server';
import { createApp } from './app.js';
import { AccountService } from './auth/accounts.js';
import { loadCredentials, resolveServerConfig, resolveSoloRoot, resolveSoloState } from './config.js';
import { connectDatabase } from './db/client.js';
import { CollaborationService } from './domain/service.js';
import { SoloBridgeHost } from './local/bridge-host.js';

const config = resolveServerConfig(process.env);
const soloRoot = resolveSoloRoot(config, process.argv.slice(2));
const soloState = resolveSoloState(soloRoot, process.argv.slice(2));
const soloBridge = process.argv.slice(2).includes('--solo-bridge') ? new SoloBridgeHost() : undefined;
if (soloBridge && !soloState) throw new Error('--solo-bridge 需要显式开启本机工作台和私有索引');
if (config.authMode === 'local') {
  loadCredentials(config.authFile);
}

const connection = connectDatabase(config.databaseUrl);
if (config.authMode === 'accounts') {
  const accounts = new AccountService(connection.db);
  await accounts.verifyInstanceMode('accounts', config.instanceId);
}
const service = new CollaborationService(connection.db);
let maintaining = false;
const worker = setInterval(() => {
  if (maintaining) return;
  maintaining = true;
  void service.maintain().catch(() => console.error('Switchboard maintenance failed; will retry')).finally(() => { maintaining = false; });
}, 5000).unref();

const app = createApp(
  config.authMode === 'local'
    ? {
      authMode: 'local',
      soloRoot,
      soloState,
      soloBridge,
      localToken: name => process.env[name],
      service,
      credentials: () => loadCredentials(config.authFile),
      allowedHosts: config.allowedHosts,
      secureCookies: config.secureCookies,
      trustProxy: config.trustProxy,
    }
    : {
      authMode: 'accounts',
      service,
      publicOrigin: config.publicOrigin,
      instanceId: config.instanceId,
      allowedHosts: config.allowedHosts,
      secureCookies: config.secureCookies,
      trustProxy: config.trustProxy,
    },
);

const server = serve({ fetch: app.fetch, port: config.port, hostname: config.host }, () =>
  console.log(`Switchboard (${config.authMode}) board: http://${config.host}:${config.port} · MCP: /mcp`),
);

let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  clearInterval(worker);
  const timer = setTimeout(() => process.exit(1), 10000).unref();
  await soloBridge?.close();
  await new Promise<void>(resolve => server.close(() => resolve()));
  await connection.client.end({ timeout: 5 });
  clearTimeout(timer);
}
process.once('SIGINT', () => { void shutdown(); });
process.once('SIGTERM', () => { void shutdown(); });
