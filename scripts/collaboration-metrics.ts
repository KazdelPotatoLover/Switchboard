import { z } from 'zod';
import { connectDatabase } from '../src/db/client.js';
import { collaborationMetrics } from '../src/domain/metrics.js';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL is required');

const args = process.argv.slice(2);
let repoFilter: string | undefined;
let projectFilter: string | undefined;
let allProjects = false;

const positional: string[] = [];
for (let i = 0; i < args.length; i++) {
  const arg = args[i]!;
  if (arg === '--project' && args[i + 1]) {
    projectFilter = z.uuid().parse(args[++i]);
  } else if (arg === '--repo' && args[i + 1]) {
    repoFilter = args[++i];
  } else if (arg === '--all-projects') {
    allProjects = true;
  } else {
    positional.push(arg);
  }
}

if (!repoFilter && positional[0]) repoFilter = positional[0];
if (!projectFilter && positional[1]) projectFilter = z.uuid().parse(positional[1]);

if (!projectFilter && !allProjects) {
  console.error('Explicit scope required: pass --project <project-uuid> (or <repo> <project-uuid>), or --all-projects for an operator-wide report.');
  process.exit(1);
}

const conn = connectDatabase(url);
try {
  const report = await collaborationMetrics(conn.db, repoFilter, projectFilter);
  console.log(JSON.stringify(report, null, 2));
} finally {
  await conn.client.end();
}
