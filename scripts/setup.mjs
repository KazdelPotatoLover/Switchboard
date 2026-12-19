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

if (existsSync('.env') || (mode === 'local' && existsSync('.preflight/auth.json'))) {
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
      'PREFLIGHT_AUTH_MODE=accounts',
      `DATABASE_URL=postgres://preflight:${password}@127.0.0.1:55432/preflight`,
      `POSTGRES_PASSWORD=${password}`,
      'POSTGRES_PORT=55432',
      'PREFLIGHT_PORT=3000',
      'PREFLIGHT_HOST=127.0.0.1',
      `PREFLIGHT_PUBLIC_URL=${parsed.origin}`,
      `PREFLIGHT_ALLOWED_HOSTS=${parsed.hostname}`,
      `PREFLIGHT_INSTANCE_ID=${instanceId}`,
      `PREFLIGHT_SECURE_COOKIES=${secureCookies}`,
      'PREFLIGHT_TRUST_PROXY=false',
      '',
    ].join('\n'),
    { mode: 0o600 },
  );
  console.log(`Created .env for accounts mode (instance_id=${instanceId}). No file tokens were generated.`);
  console.log('Next: docker compose up -d --wait, npm run db:migrate, create an invite ticket with npm run admin -- create-invite, then npm run dev.');
  process.exit(0);
}

const repo = positional[0] ?? 'KazdelPotatoLover/preflight';
const clients = [
  { member: 'kazdelpotatolover', role: 'human', token: secret() },
  { member: 'alice', role: 'agent', token: secret() },
  { member: 'bob', role: 'agent', token: secret() },
];
mkdirSync('.preflight', { recursive: true, mode: 0o700 });
writeFileSync('.preflight/auth.json', JSON.stringify(clients.map(({ token, ...actor }) => ({
  ...actor, repo, token_hash: createHash('sha256').update(token).digest('hex'),
  expires_at: new Date(Date.now() + 90 * 86400000).toISOString(),
})), null, 2), { mode: 0o600 });
writeFileSync('.preflight/client-tokens.json', JSON.stringify({ repo, clients }, null, 2), { mode: 0o600 });
writeFileSync('.env', `PREFLIGHT_AUTH_MODE=local\nDATABASE_URL=postgres://preflight:${password}@127.0.0.1:55432/preflight\nPOSTGRES_PASSWORD=${password}\nPOSTGRES_PORT=55432\nPREFLIGHT_PORT=3000\nPREFLIGHT_HOST=127.0.0.1\nPREFLIGHT_AUTH_FILE=.preflight/auth.json\nPREFLIGHT_ALLOWED_HOSTS=127.0.0.1,localhost\n`, { mode: 0o600 });
console.log('Created .env and .preflight/auth.json. Client tokens are in .preflight/client-tokens.json.');
console.log('Next: docker compose up -d --wait, npm run db:migrate, npm run dev.');
