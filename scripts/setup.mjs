import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { URL } from 'node:url';

const args = process.argv.slice(2);
let mode = 'local';
let publicUrl = 'http://127.0.0.1:3000';
const positional = [];

for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === '--mode' && args[i + 1]) {
    mode = args[++i];
  } else if (arg === '--public-url' && args[i + 1]) {
    publicUrl = args[++i];
  } else {
    positional.push(arg);
  }
}

if (mode !== 'local' && mode !== 'accounts') {
  console.error('Invalid --mode. Use --mode local or --mode accounts.');
  process.exit(1);
}

if (existsSync('.env') || (mode === 'local' && existsSync('.switchboard/auth.json'))) {
  console.error('Existing configuration found. Keep it or move it aside before initializing.');
  process.exit(1);
}

const secret = () => randomBytes(32).toString('hex');
const password = secret();

if (mode === 'accounts') {
  const parsed = new URL(publicUrl);
  const instanceId = randomUUID();
  const secureCookies = parsed.protocol === 'https:' ? 'true' : 'false';
  writeFileSync(
    '.env',
    [
      'SWITCHBOARD_AUTH_MODE=accounts',
      `DATABASE_URL=postgres://switchboard:${password}@127.0.0.1:55432/switchboard`,
      `POSTGRES_PASSWORD=${password}`,
      'POSTGRES_PORT=55432',
      'SWITCHBOARD_PORT=3000',
      'SWITCHBOARD_HOST=127.0.0.1',
      `SWITCHBOARD_PUBLIC_URL=${parsed.origin}`,
      `SWITCHBOARD_ALLOWED_HOSTS=${parsed.hostname}`,
      `SWITCHBOARD_INSTANCE_ID=${instanceId}`,
      `SWITCHBOARD_SECURE_COOKIES=${secureCookies}`,
      'SWITCHBOARD_TRUST_PROXY=false',
      '',
    ].join('\n'),
    { mode: 0o600 },
  );
  console.log(`Created .env for accounts mode (instance_id=${instanceId}). No file tokens were generated.`);
  console.log('Next: docker compose up -d --wait, npm run db:migrate, create an invite ticket with npm run admin -- create-invite, then npm run dev.');
  process.exit(0);
}

const repo = positional[0] ?? 'KazdelPotatoLover/switchboard';
const clients = [
  { member: 'kazdelpotatolover', role: 'human', token: secret() },
  { member: 'alice', role: 'agent', token: secret() },
  { member: 'bob', role: 'agent', token: secret() },
];
mkdirSync('.switchboard', { recursive: true, mode: 0o700 });
writeFileSync('.switchboard/auth.json', JSON.stringify(clients.map(({ token, ...actor }) => ({
  ...actor, repo, token_hash: createHash('sha256').update(token).digest('hex'),
  expires_at: new Date(Date.now() + 90 * 86400000).toISOString(),
})), null, 2), { mode: 0o600 });
writeFileSync('.switchboard/client-tokens.json', JSON.stringify({ repo, clients }, null, 2), { mode: 0o600 });
writeFileSync('.env', `SWITCHBOARD_AUTH_MODE=local\nDATABASE_URL=postgres://switchboard:${password}@127.0.0.1:55432/switchboard\nPOSTGRES_PASSWORD=${password}\nPOSTGRES_PORT=55432\nSWITCHBOARD_PORT=3000\nSWITCHBOARD_HOST=127.0.0.1\nSWITCHBOARD_AUTH_FILE=.switchboard/auth.json\nSWITCHBOARD_ALLOWED_HOSTS=127.0.0.1,localhost\n`, { mode: 0o600 });
console.log('Created .env and .switchboard/auth.json. Client tokens are in .switchboard/client-tokens.json.');
console.log('Next: docker compose up -d --wait, npm run db:migrate, npm run dev.');
