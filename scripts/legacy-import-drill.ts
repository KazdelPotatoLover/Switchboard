import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { AccountService } from '../src/auth/accounts.js';
import { ProjectAccessService } from '../src/auth/projects.js';
import { importLegacyDatabase } from '../src/cli/import-legacy.js';
import { connectDatabase } from '../src/db/client.js';
import { migrate } from '../src/db/migrate.js';
import * as t from '../src/db/schema.js';
import { CollaborationService } from '../src/domain/service.js';

if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required');
const srcSchema = `switchboard_legacy_src_${randomUUID().replaceAll('-', '')}`;
const dstSchema = `switchboard_accounts_dst_${randomUUID().replaceAll('-', '')}`;
const admin = postgres(process.env.DATABASE_URL, { max: 1, onnotice: () => {} });

await admin.unsafe(`CREATE SCHEMA "${srcSchema}"`);
await admin.unsafe(`CREATE SCHEMA "${dstSchema}"`);

const srcConn = connectDatabase(process.env.DATABASE_URL, srcSchema);
const dstConn = connectDatabase(process.env.DATABASE_URL, dstSchema);

try {
  // 1. Seed a realistic legacy local-mode source schema with 2 projects (1 mapped, 1 unmapped/quarantined)
  await migrate(process.env.DATABASE_URL, srcSchema);
  await migrate(process.env.DATABASE_URL, dstSchema);

  const srcService = new CollaborationService(srcConn.db);
  const legacyRepo = 'org/legacy-repo';
  const lead = { member: 'lead', role: 'human' as const, repo: legacyRepo };
  const aliceLegacy = { member: 'alice', role: 'agent' as const, repo: legacyRepo };

  const mappedProj = (await srcService.execute(lead, 'switchboard_manage_project', {
    request_id: randomUUID(), operation: 'create', title: 'Legacy Mapped Project', description: 'Preserve history', planning_agents: ['alice'],
  }) as { project: { id: string } }).project;
  const unmappedProj = (await srcService.execute(lead, 'switchboard_manage_project', {
    request_id: randomUUID(), operation: 'create', title: 'Orphan Unmapped Project',
  }) as { project: { id: string } }).project;

  const wMapped = await srcService.execute(aliceLegacy, 'switchboard_begin_work', {
    request_id: randomUUID(), project_id: mappedProj.id, conversation_key: randomUUID(), intent_key: randomUUID(),
    title: 'Historical work in mapped project', objective: 'Preserve finding and model', acceptance: ['Preserved'],
    likely_scope: ['src/auth.ts'], model_name: 'GPT-5',
  }) as { change: { id: string; version: number }; session_id: string };
  await srcService.execute(aliceLegacy, 'switchboard_manage_claim', {
    request_id: randomUUID(), operation: 'claim', change_id: wMapped.change.id, expected_version: wMapped.change.version,
    session_id: wMapped.session_id, model_name: 'GPT-5',
  });
  await srcService.execute(aliceLegacy, 'switchboard_record_feedback', {
    request_id: randomUUID(), change_id: wMapped.change.id, session_id: wMapped.session_id,
    content: 'Historical rejection to preserve', reason: 'User rejected', conditions: 'Prod DB',
    basis: 'user_feedback', disposition: 'rejected', model_name: 'GPT-5',
  });
  await srcService.execute(aliceLegacy, 'switchboard_begin_work', {
    request_id: randomUUID(), project_id: unmappedProj.id, conversation_key: randomUUID(), intent_key: randomUUID(),
    title: 'Unmapped work that must be quarantined', objective: 'Must stay out of target', acceptance: ['Quarantined'],
  });

  // 2. Prepare accounts-mode target schema with registered user alice
  const instanceId = randomUUID();
  const accounts = new AccountService(dstConn.db);
  await accounts.verifyInstanceMode('accounts', instanceId);
  const ticketA = await accounts.createInviteTicket({ reservedUsername: 'alice' });
  const regA = await accounts.register({
    ticket: ticketA.ticket, username: 'alice', displayName: 'Alice Chen', password: 'Alice-Import-2026!',
  });

  const manifest = {
    version: 1 as const,
    projects: {
      [mappedProj.id]: { owner_username: 'alice', repo: 'https://github.com/org/legacy-repo.git', member_usernames: [] },
    },
    members: {
      [mappedProj.id]: { alice: 'alice' },
    },
  };

  // 3. Dry-run switchboard check (read-only)
  const dryReport = await importLegacyDatabase({
    sourceUrl: process.env.DATABASE_URL,
    sourceSchema: srcSchema,
    targetUrl: process.env.DATABASE_URL,
    targetSchema: dstSchema,
    manifest,
    dryRun: true,
  });
  assert.equal(dryReport.dry_run, true);
  assert.equal(dryReport.imported_counts.projects, 1);
  assert.ok(dryReport.quarantined.some(q => q.table === 'projects' && q.id === unmappedProj.id && q.reason === 'missing_owner_mapping'));
  // Target DB still empty after dry-run
  assert.equal((await dstConn.db.select().from(t.projects)).length, 0);

  // 4. Real import + idempotent repeat run
  const realReport = await importLegacyDatabase({
    sourceUrl: process.env.DATABASE_URL,
    sourceSchema: srcSchema,
    targetUrl: process.env.DATABASE_URL,
    targetSchema: dstSchema,
    manifest,
    dryRun: false,
  });
  assert.equal(realReport.imported_counts.projects, 1);
  assert.equal(realReport.imported_counts.goals, 1);
  assert.equal(realReport.imported_counts.changes, 1);
  assert.equal(realReport.imported_counts.findings, 1);

  // Repeat import is safely idempotent (0 duplicates inserted)
  const repeatReport = await importLegacyDatabase({
    sourceUrl: process.env.DATABASE_URL,
    sourceSchema: srcSchema,
    targetUrl: process.env.DATABASE_URL,
    targetSchema: dstSchema,
    manifest,
    dryRun: false,
  });
  assert.equal(repeatReport.imported_counts.projects, 0);
  assert.equal(repeatReport.imported_counts.goals, 0);

  // 5. Verify imported data invariants in target DB
  const dstProjects = await dstConn.db.select().from(t.projects);
  assert.equal(dstProjects.length, 1);
  assert.equal(dstProjects[0]!.id, mappedProj.id);
  assert.deepEqual(dstProjects[0]!.planning_agents, [], 'Legacy planning_agents grants must not be inherited');
  assert.equal((await dstConn.db.select().from(t.mutations)).length, 0, 'Legacy mutation_requests must not be inherited');

  const dstClaims = await dstConn.db.select().from(t.claims);
  assert.equal(dstClaims.length, 1);
  assert.equal(dstClaims[0]!.release_reason, 'legacy_import', 'Open legacy leases must be released on import');

  // Verify Alice can read imported history via accounts-mode CollaborationService!
  const projectAccess = new ProjectAccessService(dstConn.db, instanceId);
  const aliceActor = await projectAccess.resolveWebActorForProject(regA.user.id, mappedProj.id);
  const dstService = new CollaborationService(dstConn.db);
  const snap = await dstService.project(aliceActor, mappedProj.id);
  assert.equal(snap.changes.length, 1);
  assert.equal(snap.changes[0]!.model_name, 'GPT-5');
  assert.equal(snap.changes[0]!.claim, null, 'Imported work must be cleanly unclaimed and ready for re-claim');

  // 6. Simulate post-restore security invalidation SQL (as executed by deploy/restore.sh)
  const cred = await projectAccess.issueAgentCredential(regA.user.id, mappedProj.id, { label: 'pre-restore' });
  assert.ok(await projectAccess.authenticateAgentToken(cred.token));
  await dstConn.client.unsafe(`
    UPDATE web_sessions SET revoked_at = now() WHERE revoked_at IS NULL;
    UPDATE account_tickets SET revoked_at = now() WHERE consumed_at IS NULL AND revoked_at IS NULL;
    UPDATE agent_credentials SET revoked_at = now(), revoke_reason = 'post_restore_invalidation' WHERE revoked_at IS NULL;
  `);
  assert.equal(await accounts.authenticateWebSession(regA.sessionToken), null, 'Post-restore must invalidate web sessions');
  assert.equal(await projectAccess.authenticateAgentToken(cred.token), null, 'Post-restore must invalidate Agent credentials');

  console.log('✓ T08/E2: legacy dry-run, mapped import, unmapped quarantine, lease release, repeat idempotency, and post-restore invalidation verified');
} finally {
  await srcConn.client.end();
  await dstConn.client.end();
  await admin.unsafe(`DROP SCHEMA "${srcSchema}" CASCADE`);
  await admin.unsafe(`DROP SCHEMA "${dstSchema}" CASCADE`);
  await admin.end();
}
