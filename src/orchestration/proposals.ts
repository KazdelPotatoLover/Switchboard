import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { canonical, redact } from '../domain/contracts.js';
import { assertGitBoundary } from './isolation.js';
import { fileProposalSchema, type FileProposal } from './types.js';

const pathSchema = z.string().max(240).regex(/^(?:[a-z0-9_-]+\/)*[a-z0-9_-][a-z0-9_.-]*\.(?:[cm]?[jt]sx?|txt|md)$/i)
  .refine(p => !/(?:^|[./_-])(?:env|auth|account|credentials?|private|logs?|chat|history|secrets?|tokens?|id_rsa|id_ed25519|password|switchboard)(?:$|[./_-])/i.test(p));
const grantSchema = z.object({
  provider:z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/),
  role:z.enum(['planner','plan_reviewer','implementer_backend','auditor']),
  send:z.array(pathSchema).min(1).max(2), write:z.array(pathSchema).max(2),
  requirement:z.string().trim().min(1).max(4000), interfaces:z.string().max(4000).optional(),
  test_notes:z.string().max(2000).optional(), diff:z.string().max(32768).optional(),
  evidence:z.array(z.object({id:z.uuid(),passed:z.boolean()}).strict()).max(32).optional(),
}).strict();
const digest = (value:string) => createHash('sha256').update(value).digest('hex');
function safeText(text:string) {
  return !/[\p{Cc}\p{Cs}]/u.test(text.replace(/[\t\r\n]/g,'')) && redact(text) === text &&
    !/(?:\/(?:home|Users|root|mnt|private)\/|[A-Z]:[\\/]|~\/|\.switchboard[\\/]|BEGIN .*PRIVATE KEY|(?:^|\n)(?:user|assistant|system):)/i.test(text);
}
function decode(bytes:Uint8Array) {
  try { return new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes); }
  catch { throw new Error('invalid_utf8'); }
}

/** Input comes from a local grant, never from model output. Only payload is transferable. */
export function prepareMaterials(cwd:string, input:unknown) {
  const parsed = grantSchema.safeParse(input);
  if (!parsed.success) throw new Error('invalid_grant');
  const {provider,role,send,write,...notes} = parsed.data;
  if (new Set(send).size !== send.length || new Set(write).size !== write.length ||
      write.some(p => !send.includes(p)) || (role === 'implementer_backend') !== (write.length > 0) ||
      (role !== 'auditor' && (notes.diff !== undefined || notes.evidence !== undefined)) ||
      Object.values(notes).some(t => typeof t === 'string' && !safeText(t))) throw new Error('invalid_grant');
  assertGitBoundary(cwd);
  const git = (...args:string[]) => execFileSync('git',['--literal-pathspecs',...args],
    {cwd,timeout:3000,maxBuffer:65537,stdio:['ignore','pipe','ignore']});
  const base = git('rev-parse','HEAD').toString().trim();
  const snapshot_id = digest(canonical({base,provider,role,send,write,notes}));
  const targets = send.map((path,index) => {
    const entry = git('ls-tree','-z',base,'--',path).toString();
    const match = /^(100644) blob ([0-9a-f]{40,64})\t([^\0]+)\0$/.exec(entry);
    if (!match || match[3] !== path) throw new Error('not_tracked_regular_file');
    let current = cwd;
    for (const part of path.split('/')) {
      current = join(current,part);
      if (lstatSync(current).isSymbolicLink()) throw new Error('linked_path');
    }
    const stat = lstatSync(current);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 65536 || (stat.mode & 0o7111)) throw new Error('unsafe_file');
    const bytes = git('cat-file','blob',match[2]!);
    if (bytes.length > 65536 || !bytes.equals(readFileSync(current))) throw new Error('snapshot_conflict');
    const content = decode(bytes);
    if (!safeText(content)) throw new Error('private_material');
    return {file_id:digest(snapshot_id+':'+index),path,content,writable:write.includes(path),mode:stat.mode};
  });
  const files = targets.map(({file_id,content,writable}) => ({file_id,content,writable}));
  return {base,grant:parsed.data,targets,payload:{...notes,snapshot_id,files}};
}
export type Materials = ReturnType<typeof prepareMaterials>;

export function supplement(ctx:Materials, ids:string[]) {
  if (!ids.length || ids.length > 2 || new Set(ids).size !== ids.length) throw new Error('invalid_request');
  return ids.map(id => {
    const file = ctx.payload.files.find(f => f.file_id === id);
    if (!file) throw new Error('unknown_file_id');
    return file;
  });
}

// JSON.parse alone silently keeps only the last duplicate key. Inspect string tokens
// after grammar validation, including escaped keys. The replacement schema is shallow.
function uniqueKeys(text:string) {
  const stack:Set<string>[] = [];
  for (const match of text.matchAll(/"(?:[^"\\]|\\.)*"\s*:?|[{}]/g)) {
    const token = match[0];
    if (token === '{') stack.push(new Set());
    else if (token === '}') stack.pop();
    else if (token.endsWith(':')) {
      const key:string = JSON.parse(token.slice(0,-1));
      if (stack.at(-1)!.has(key)) throw new Error('duplicate_key');
      stack.at(-1)!.add(key);
    }
  }
}

export async function readProposal(ctx:Materials, stream:AsyncIterable<Uint8Array>|Iterable<Uint8Array>):Promise<FileProposal> {
  if (ctx.grant.role !== 'implementer_backend') throw new Error('read_only_role');
  const bytes = Buffer.alloc(256*1024);
  let length = 0;
  for await (const chunk of stream) {
    if (!(chunk instanceof Uint8Array) || length+chunk.byteLength > bytes.length) throw new Error('response_limit');
    bytes.set(chunk,length);
    length += chunk.byteLength;
  }
  const text = decode(bytes.subarray(0,length));
  let value:unknown;
  try { value = JSON.parse(text); } catch { throw new Error('invalid_json'); }
  uniqueKeys(text);
  const parsed = fileProposalSchema.safeParse(value);
  if (!parsed.success || !safeText(parsed.data.summary)) throw new Error('invalid_replacement');
  const proposal = parsed.data;
  if (proposal.snapshot_id !== ctx.payload.snapshot_id) throw new Error('stale_snapshot');
  const expected = new Set(ctx.targets.filter(t=>t.writable).map(t=>t.file_id));
  for (const item of proposal.replacements) {
    if (!expected.delete(item.file_id)) throw new Error('duplicate_or_unknown_id');
    if (!safeText(item.content)) throw new Error('unsafe_text');
  }
  if (expected.size) throw new Error('missing_target');
  return proposal;
}
