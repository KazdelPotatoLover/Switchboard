import { randomUUID } from 'node:crypto';
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { withDirectory } from '../src/local/directories.js';
import { bridgeFiles, bridgeTarget } from '../src/local/bridge-files.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fixture() {
  const base = mkdtempSync(join(tmpdir(), 'solo-bridge-'));
  roots.push(base);
  const root = join(base, '应用 one');
  mkdirSync(root);
  const target = bridgeTarget(base, root, randomUUID());
  const files = (snapshot?: string) => withDirectory(null, root, d => bridgeFiles(d, target, snapshot && { snapshot, authorize() {} } || undefined));
  return { root, files, toml: join(root, '.codex/config.toml'), agents: join(root, 'AGENTS.md') };
}

it('可从无文件开始，部分写入后只补缺失项，重试不重复追加规则', async () => {
  const { root, files, agents, toml } = fixture();
  const preview = await files();
  expect(readdirSync(root)).toEqual([]);
  await files(preview.snapshot);
  const original = readFileSync(agents, 'utf8');
  const config = readFileSync(toml, 'utf8');
  rmSync(toml);
  const recovery = await files();
  expect(recovery.files).toEqual(['.codex/config.toml']);
  await files(recovery.snapshot);
  expect(readFileSync(agents, 'utf8')).toBe(original);
  expect(readFileSync(toml, 'utf8')).toBe(config);
  expect((await files()).files).toEqual([]);
});

it('不接受损坏或已有同名服务的 TOML，也不覆盖嵌套表或自定义指令', async () => {
  const { root, files, agents, toml } = fixture();
  mkdirSync(join(root, '.codex'));
  for (const data of ['[broken', '[mcp_servers."switchboard"]\ncommand = "/never"',
    'mcp_servers = {switchboard = {url="http://example.invalid"}}', '[mcp_servers.switchboard.env]\nX="other"',
    '[[mcp_servers]]\nname="other"']) {
    writeFileSync(toml, data);
    await expect(files()).rejects.toThrow();
    expect(readFileSync(toml,'utf8')).toBe(data);
  }
  writeFileSync(toml, '');
  for (const data of ['<!-- SWITCHBOARD:MANAGED:END -->', '<!-- SWITCHBOARD:MANAGED:START -->\n自定义\n<!-- SWITCHBOARD:MANAGED:END -->', Buffer.from([255])]) {
    writeFileSync(agents, data);
    await expect(files()).rejects.toThrow();
  }
});

it('目录或文件替换、只读、硬链接、越界链接均不能覆盖已有内容', async () => {
  const { root, files, agents, toml } = fixture();
  mkdirSync(join(root, '.codex'));
  writeFileSync(toml, '# old');
  const { snapshot } = await files();
  writeFileSync(toml, '# new');
  await expect(files(snapshot)).rejects.toThrow();
  expect(readdirSync(root)).toEqual(['.codex']);
  chmodSync(toml, 0o400);
  await expect(files()).rejects.toThrow();
  chmodSync(toml, 0o600);
  linkSync(toml, agents);
  await expect(files()).rejects.toThrow();
  rmSync(agents);
  symlinkSync(toml, agents);
  await expect(files()).rejects.toThrow();
  expect(readFileSync(toml,'utf8')).toBe('# new');
  rmSync(agents);
  rmSync(join(root, '.codex'), {recursive:true});
  symlinkSync(tmpdir(), join(root, '.codex'));
  await expect(files()).rejects.toThrow();
});
