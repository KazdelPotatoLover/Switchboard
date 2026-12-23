import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { redact } from '../domain/contracts.js';

const replySchema = z.object({
  action: z.enum(['continue', 'defer', 'cancel']),
  answer: z.string().trim().min(1).max(1600),
}).strict();

// A reply is a private handoff for one snapshot, never an executor command or evidence.
export async function localReply(state: string, member: string, project: string, run: string, revision: string, input?: unknown) {
  const dir = join(state, 'run-replies');
  const key = createHash('sha256').update(JSON.stringify([member, project, run, revision])).digest('hex');
  const path = join(dir, key + '.json');
  if (input === undefined) {
    try { return replySchema.parse(JSON.parse(await readFile(path, 'utf8'))); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }
  const reply = redact(replySchema.parse(input));
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const temp = join(dir, randomUUID());
  try {
    await writeFile(temp, JSON.stringify(reply), { mode: 0o600, flag: 'wx' });
    await rename(temp, path);
  } finally { await rm(temp, { force: true }); }
  return reply;
}
