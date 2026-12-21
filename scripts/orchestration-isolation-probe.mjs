import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'sb-boundary-'));
try {
  execFileSync('git', ['init', '-q', root]);
  const copy = join(root, 'copy');
  mkdirSync(copy);
  const check = 'const fs=require("node:fs");' +
    'if (fs.existsSync(process.argv[1]) || fs.existsSync(".git") || process.env.PROBE_TOKEN) process.exit(10);' +
    'if (Object.keys(require("node:os").networkInterfaces()).some(k=>k!=="lo")) process.exit(11);';
  const out = execFileSync('/usr/bin/bwrap', ['--unshare-all','--die-with-parent','--new-session','--clearenv',
    '--ro-bind','/usr','/usr','--symlink','usr/lib','lib','--symlink','usr/lib64','lib64','--proc','/proc','--dev','/dev',
    '--bind',copy,'/work','--chdir','/work','/usr/bin/node','-e',
    check + 'require("node:child_process").execFileSync(process.execPath,["-e",process.argv[2],process.argv[1]]);' +
    'fs.writeFileSync("answer",fs.readFileSync(0));console.log("ok");', join(root,'.git'), check],
  { env: { PROBE_TOKEN: 'synthetic' }, input: 'stdio', timeout: 5000 });
  assert.equal(out.toString().trim(), 'ok');
  assert.equal(readFileSync(join(copy,'answer'),'utf8'), 'stdio');
  console.log('隔离原型通过：标准输入输出可用，父子进程均不可见宿主仓库、模拟令牌和外部网卡');
} finally { rmSync(root, { recursive: true, force: true }); }
