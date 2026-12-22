import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { isPathWithinAllowedScopes, normalizeRepoRelativePath } from '../adapter/env.js';

const binary = '/usr/bin/bwrap';
const confined = ['--unshare-all','--die-with-parent','--new-session','--clearenv','--cap-drop','ALL'];
const runtime = ['--symlink','usr/lib','lib','--symlink','usr/lib64','lib64','--symlink','usr/bin','bin',
  '--proc','/proc','--dev','/dev','--tmpfs','/tmp','--setenv','PATH','/usr/bin','--setenv','HOME','/tmp',
  '--setenv','SWITCHBOARD_ORCHESTRATION_SUBAGENT','1','--setenv','SWITCHBOARD_ISOLATED','1'];
const base = [...confined,'--ro-bind','/usr','/usr',...runtime];

/** Diagnostics only. No repository, inherited login, network route or persistent HOME. */
export function offlineProbe(client: string, argv: string[]) {
  if (!client.startsWith('/') || !lstatSync(client).isFile()) throw new Error('Expected a regular probe binary');
  const paths = ['/usr/lib','/usr/lib64'];
  if (argv[0] === '/usr/bin/node') {
    paths.push('/usr/bin/node');
    if (existsSync('/usr/share/nodejs')) paths.push('/usr/share/nodejs');
  }
  const libs = paths.flatMap(p => ['--ro-bind',p,p]);
  return { binary, args:[...confined,...libs,...runtime,'--tmpfs','/profile','--setenv','HOME','/profile',
    '--ro-bind',client,'/client','--chdir','/tmp','--',...argv] };
}

export function boundaryReady(module?: string) {
  try {
    if (!module?.startsWith('/') || !lstatSync(module).isFile()) return false;
    execFileSync(binary,[...base,'/usr/bin/node','-v'],{ timeout:3000,stdio:'ignore',env:{} });
    return true;
  } catch { return false; }
}

export function assertGitBoundary(cwd: string, branch?: string) {
  const git = (...args: string[]) => execFileSync('git',args,{cwd,encoding:'utf8',timeout:3000}).trim();
  if (branch && git('symbolic-ref','--short','HEAD') !== branch) throw new Error('候选分支已改变');
  const hooks = resolve(cwd,git('rev-parse','--git-path','hooks'));
  if (existsSync(hooks) && readdirSync(hooks).some(f=>!f.endsWith('.sample'))) throw new Error('受限运行不支持活动 Git 钩子');
  const keys = git('config','--name-only','--list').split('\n');
  if (keys.some(k=>/^(core\.(hookspath|fsmonitor|sshcommand)|filter\.|diff\.external|commit\.gpgsign)/i.test(k))) throw new Error('受限运行不支持自定义 Git 处理器');
}

/** Only regular files enter the disposable mount. No host Git, home, sockets or credentials. */
export function capsule(cwd: string, allow: string[], deny: string[], module?: string) {
  const root = mkdtempSync('/tmp/sb-copy-');
  const close = () => rmSync(root,{recursive:true,force:true});
  const protectedPaths = [...deny,'.git','.switchboard','.env'];
  const canonical = (p:string) => {
    const path = normalizeRepoRelativePath(cwd,p);
    return path.ok && path.relPath===p;
  };
  const safe = (p:string) => canonical(p) && isPathWithinAllowedScopes(p,['.'],protectedPaths)
    && !/(^|\/)(\.env[^/]*|\.npmrc|\.netrc|\.git[^/]*|\.ssh|.*\.(pem|key))($|\/)/i.test(p);
  try {
    const original = new Map<string,Buffer>();
    const placeholders = new Set<string>();
    const paths = execFileSync('git',['ls-files','--cached','--others','--exclude-standard','-z'],{cwd,encoding:'utf8',timeout:5000}).split('\0');
    for (const p of paths) {
      if (!p || !safe(p) || !existsSync(join(cwd,p))) continue;
      if (!lstatSync(join(cwd,p)).isFile()) throw new Error('隔离副本仅接受普通文件');
      const bytes = readFileSync(join(cwd,p));
      original.set(p,bytes);
      mkdirSync(dirname(join(root,p)),{recursive:true});
      writeFileSync(join(root,p),bytes);
    }
    const args = [...base,'--ro-bind',root,cwd,'--chdir',cwd];
    for (const p of allow) {
      if (!safe(p) || p==='.' || protectedPaths.some(d=>d.startsWith(p+'/'))) throw new Error('写入路径不安全或包含禁写路径');
      const target = join(root,p);
      if (!existsSync(target)) {
        mkdirSync(dirname(target),{recursive:true});
        writeFileSync(target,'');
        placeholders.add(p);
      }
      args.push('--bind',target,join(cwd,p));
    }
    if (module) args.push('--ro-bind',module,'/provider.mjs','/usr/bin/node','/provider.mjs');
    function importFiles() {
      const changes = new Map<string,Buffer>();
      function visit(dir:string) {
        for (const item of readdirSync(join(root,dir),{withFileTypes:true})) {
          const p = join(dir,item.name);
          if (item.isDirectory()) { visit(p); continue; }
          if (!item.isFile() || lstatSync(join(root,p)).nlink!==1) throw new Error('拒绝链接及特殊文件');
          const bytes = readFileSync(join(root,p));
          if (original.get(p)?.equals(bytes) || (placeholders.has(p) && !bytes.length)) continue;
          if (!safe(p) || !isPathWithinAllowedScopes(p,allow,protectedPaths)) throw new Error('拒绝越界差异');
          changes.set(p,bytes);
        }
      }
      visit('');
      for (const [p,bytes] of original) {
        if (!existsSync(join(root,p)) || !canonical(p) || !lstatSync(join(cwd,p)).isFile() || !readFileSync(join(cwd,p)).equals(bytes)) throw new Error('源文件已变化或请求删除，不导入');
      }
      for (const [p,bytes] of changes) {
        const target = join(cwd,p);
        mkdirSync(dirname(target),{recursive:true});
        if (original.has(p) && lstatSync(target).nlink!==1) throw new Error('拒绝覆盖硬链接');
        writeFileSync(target,bytes,{flag:original.has(p)?'w':'wx'});
      }
    }
    return { binary,args,close,importFiles };
  } catch (err) { close(); throw err; }
}

/** Rehearsal only. Constant program; text enters on stdin and never as code. */
export function applyInCopy(files: {before:string; after:string}[]) {
  if (!files.length || files.length > 2) throw new Error('invalid_file_count');
  const root = mkdtempSync('/tmp/sb-proposal-');
  try {
    files.forEach((file,i)=>writeFileSync(join(root,String(i)),file.before,{mode:0o600,flag:'wx'}));
    const program = 'const fs=require("node:fs"); JSON.parse(fs.readFileSync(0,"utf8")).forEach((text,i)=>fs.writeFileSync("/data/"+i,text));';
    execFileSync(binary,[...base,'--bind',root,'/data','--chdir','/data','/usr/bin/node','-e',program],
      {env:{},timeout:5000,killSignal:'SIGKILL',stdio:['pipe','ignore','ignore'],input:JSON.stringify(files.map(f=>f.after))});
    if (readdirSync(root).length !== files.length) throw new Error('unexpected_changes');
    return files.map(({after},i)=>{
      const path=join(root,String(i)), stat=lstatSync(path);
      if (!stat.isFile() || stat.nlink!==1 || (stat.mode & 0o7777)!==0o600 || stat.size!==Buffer.byteLength(after)) throw new Error('unexpected_changes');
      const bytes=readFileSync(path);
      if (!bytes.equals(Buffer.from(after))) throw new Error('unexpected_changes');
      return bytes;
    });
  } finally { rmSync(root,{recursive:true,force:true}); }
}
