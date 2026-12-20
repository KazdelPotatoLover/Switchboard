import { fileURLToPath } from 'node:url';
import { AccountService } from '../auth/accounts.js';
import { connectDatabase } from '../db/client.js';
import { applyLegacyEnv } from '../legacy.js';

applyLegacyEnv();

function parseFlags(argv: string[]) {
  const command = argv[0];
  const flags: Record<string, string | boolean> = {};
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith('--')) continue;
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (!next || next.startsWith('--')) {
      flags[key] = true;
    } else {
      flags[key] = next;
      i++;
    }
  }
  return { command, flags };
}

function usage() {
  console.log(`Switchboard Admin CLI (run on server with DATABASE_URL)

Commands:
  create-invite [--username <reserved>] [--hours 24] [--note <text>]
  create-reset --username <username> [--minutes 15] [--note <text>]
  revoke-ticket --id <ticket-uuid>
  list-tickets
  list-users
  disable-user --username <username> [--reason <text>]
  enable-user --username <username>
  transfer-owner --project <project-uuid> --to <username>
`);
}

async function main() {
  const { command, flags } = parseFlags(process.argv.slice(2));
  if (!command || flags.help) {
    usage();
    return;
  }
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is required');

  const conn = connectDatabase(url);
  const accounts = new AccountService(conn.db);
  try {
    switch (command) {
      case 'create-invite': {
        const res = await accounts.createInviteTicket({
          reservedUsername: typeof flags.username === 'string' ? flags.username : undefined,
          expiresInHours: typeof flags.hours === 'string' ? Number(flags.hours) : undefined,
          note: typeof flags.note === 'string' ? flags.note : undefined,
        });
        console.log(JSON.stringify(res, null, 2));
        console.error('Deliver this one-time ticket over a trusted private channel. Never paste it into URLs or logs.');
        break;
      }
      case 'create-reset': {
        if (typeof flags.username !== 'string') throw new Error('--username is required');
        const res = await accounts.createResetTicket({
          username: flags.username,
          expiresInMinutes: typeof flags.minutes === 'string' ? Number(flags.minutes) : undefined,
          note: typeof flags.note === 'string' ? flags.note : undefined,
        });
        console.log(JSON.stringify(res, null, 2));
        console.error('Verify the user identity out-of-band before sharing this 15-minute recovery ticket.');
        break;
      }
      case 'revoke-ticket': {
        if (typeof flags.id !== 'string') throw new Error('--id is required');
        const res = await accounts.revokeTicket(flags.id);
        console.log(JSON.stringify({ revoked: true, id: res.id }, null, 2));
        break;
      }
      case 'list-tickets': {
        console.log(JSON.stringify(await accounts.listTickets(), null, 2));
        break;
      }
      case 'list-users': {
        console.log(JSON.stringify(await accounts.listUsers(), null, 2));
        break;
      }
      case 'disable-user': {
        if (typeof flags.username !== 'string') throw new Error('--username is required');
        const res = await accounts.disableUser(flags.username, typeof flags.reason === 'string' ? flags.reason : 'admin_disabled');
        console.log(JSON.stringify(res, null, 2));
        break;
      }
      case 'enable-user': {
        if (typeof flags.username !== 'string') throw new Error('--username is required');
        const res = await accounts.enableUser(flags.username);
        console.log(JSON.stringify(res, null, 2));
        break;
      }
      case 'transfer-owner': {
        if (typeof flags.project !== 'string' || typeof flags.to !== 'string') {
          throw new Error('--project <uuid> and --to <username> are required');
        }
        const res = await accounts.adminTransferOwner(flags.project, flags.to);
        console.log(JSON.stringify(res, null, 2));
        break;
      }
      default:
        usage();
        throw new Error(`Unknown admin command: ${command}`);
    }
  } finally {
    await conn.client.end();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch(err => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
