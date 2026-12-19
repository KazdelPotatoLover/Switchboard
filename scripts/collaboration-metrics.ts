import { connectDatabase } from '../src/db/client.js';
import { collaborationMetrics } from '../src/domain/metrics.js';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL is required');
const repoFilter = process.argv[2];
const projectFilter = process.argv[3];

const conn = connectDatabase(url);
try {
  const report = await collaborationMetrics(conn.db, repoFilter, projectFilter);
  console.log(JSON.stringify(report, null, 2));
} finally {
  await conn.client.end();
}
