import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { credentialSchema, resolveServerConfig, resolveSoloRoot, resolveSoloState } from '../src/config.js';

const dbUrl = 'postgres://switchboard:secret@127.0.0.1:55432/switchboard';

describe('A3 server configuration mode separation', () => {
  it('仅显式指定本机范围时允许单人目录功能', () => {
    const base = { DATABASE_URL: dbUrl, SWITCHBOARD_AUTH_MODE: 'local', SWITCHBOARD_AUTH_FILE: 'fixture.json' };
    const local = resolveServerConfig(base);
    const args = ['--solo-workspace', '--folder-root=/tmp/projects'];
    expect(resolveSoloRoot(local, [])).toBeUndefined();
    expect(resolveSoloRoot(local, args)).toBe('/tmp/projects');
    expect(resolveSoloState('/tmp/projects', args)).toBeUndefined();
    expect(resolveSoloState('/tmp/projects', [...args, '--solo-state=/tmp/state'])).toBe('/tmp/state');
    expect(() => resolveSoloState(undefined, ['--solo-state=/tmp/state'])).toThrow();
    expect(() => resolveSoloState('/tmp/projects', ['--solo-state=relative'])).toThrow();
    for (const bad of [args.slice(0, 1), args.slice(1), [...args, args[1]!], ['--solo-workspace', '--folder-root=/'],
      ['--solo-workspace', '--folder-root=relative']]) expect(() => resolveSoloRoot(local, bad)).toThrow();
    for (const override of [{ SWITCHBOARD_HOST: '0.0.0.0' }, { SWITCHBOARD_TRUST_PROXY: 'true' },
      { SWITCHBOARD_ALLOWED_HOSTS: 'localhost,external.example' }]) {
      expect(() => resolveSoloRoot(resolveServerConfig({ ...base, ...override }), args)).toThrow();
    }
    const accounts = resolveServerConfig({ DATABASE_URL: dbUrl, SWITCHBOARD_AUTH_MODE: 'accounts',
      SWITCHBOARD_INSTANCE_ID: randomUUID(), SWITCHBOARD_PUBLIC_URL: 'http://127.0.0.1:3000' });
    expect(() => resolveSoloRoot(accounts, args)).toThrow();
  });

  it('只接受管理员明确授权的项目、真实主机及凭据引用', () => {
    const project = { project_id: randomUUID(), agent_member: 'codex', repo: 'org/app', remote: 'example.invalid/org/app', token_env_var: 'SWITCHBOARD_AGENT_TOKEN' };
    const admin = { member: 'owner', role: 'human', repo: 'org/home', token_hash: '1'.repeat(64), expires_at: new Date().toISOString(),
      local_admin: true, local_workspace: { instance_id: randomUUID(), projects: [project] } };
    expect(credentialSchema.parse(admin)).toEqual(admin);
    for (const projects of [[project, project], [{ ...project, remote: 'org/app' }], [{ ...project, remote: 'host.invalid/org/other' }],
      [{ ...project, token_env_var: 'PATH' }], [{ ...project, token: 'not-stored' }]]) {
      expect(credentialSchema.safeParse({ ...admin, local_workspace: { ...admin.local_workspace, projects } }).success).toBe(false);
    }
    expect(credentialSchema.safeParse({ ...admin, role: 'agent' }).success).toBe(false);
    expect(credentialSchema.safeParse({ ...admin, local_admin: false }).success).toBe(false);
  });

  it('首次接入仅接受明确且唯一的 Git 来源与本机 Agent 引用', () => {
    const scope = { repo: 'team/demo', remote: 'example.invalid/team/demo', agent_member: 'codex', token_env_var: 'SWITCHBOARD_TEAM_TOKEN' };
    const parse = (rules: unknown[]) => credentialSchema.safeParse({ member: 'admin', repo: 'home/base', role: 'human', local_admin: true,
      token_hash: '0'.repeat(64), expires_at: new Date().toISOString(),
      local_workspace: { instance_id: randomUUID(), projects: [], new_projects: rules } });
    const local = { ...scope, remote: null, repo: 'local/demo', token_env_var: 'SWITCHBOARD_LOCAL_TOKEN' };
    expect(parse([scope, local]).success).toBe(true);
    for (const rules of [[scope, scope], [local, local], [{ ...scope, project_id: randomUUID() }],
      [{ ...scope, remote: 'team/demo' }], [{ ...scope, repo: 'somewhere/else' }], [{ ...local, token_env_var: 'PATH' }],
      [{ ...local, remote: undefined }], [{ ...scope, token: 'no' }]]) expect(parse(rules).success).toBe(false);
  });

  it('resolves legacy local mode when SWITCHBOARD_AUTH_FILE is provided', () => {
    const cfg = resolveServerConfig({
      DATABASE_URL: dbUrl,
      SWITCHBOARD_AUTH_FILE: '.switchboard/auth.json',
    });
    expect(cfg.authMode).toBe('local');
    if (cfg.authMode === 'local') {
      expect(cfg.authFile).toBe('.switchboard/auth.json');
      expect(cfg.allowedHosts).toEqual(['127.0.0.1', 'localhost']);
    }
  });

  it('resolves accounts mode with required production settings', () => {
    const instanceId = randomUUID();
    const cfg = resolveServerConfig({
      NODE_ENV: 'production',
      SWITCHBOARD_AUTH_MODE: 'accounts',
      DATABASE_URL: dbUrl,
      SWITCHBOARD_PUBLIC_URL: 'https://switchboard.example.com',
      SWITCHBOARD_INSTANCE_ID: instanceId,
      SWITCHBOARD_SECURE_COOKIES: 'true',
      SWITCHBOARD_TRUST_PROXY: 'true',
    });
    expect(cfg.authMode).toBe('accounts');
    if (cfg.authMode === 'accounts') {
      expect(cfg.publicOrigin).toBe('https://switchboard.example.com');
      expect(cfg.allowedHosts).toEqual(['switchboard.example.com']);
      expect(cfg.secureCookies).toBe(true);
      expect(cfg.trustProxy).toBe(true);
      expect(cfg.instanceId).toBe(instanceId);
    }
  });

  it('fails fast when accounts mode is missing required config or mixes SWITCHBOARD_AUTH_FILE', () => {
    const instanceId = randomUUID();
    expect(() => resolveServerConfig({
      SWITCHBOARD_AUTH_MODE: 'accounts',
      DATABASE_URL: dbUrl,
      SWITCHBOARD_AUTH_FILE: '.switchboard/auth.json',
      SWITCHBOARD_PUBLIC_URL: 'https://switchboard.example.com',
      SWITCHBOARD_INSTANCE_ID: instanceId,
    })).toThrow(/Mixed configuration/);

    expect(() => resolveServerConfig({
      SWITCHBOARD_AUTH_MODE: 'accounts',
      DATABASE_URL: dbUrl,
      SWITCHBOARD_INSTANCE_ID: instanceId,
    })).toThrow(/SWITCHBOARD_PUBLIC_URL/);

    expect(() => resolveServerConfig({
      SWITCHBOARD_AUTH_MODE: 'accounts',
      DATABASE_URL: dbUrl,
      SWITCHBOARD_PUBLIC_URL: 'https://switchboard.example.com',
    })).toThrow(/SWITCHBOARD_INSTANCE_ID/);

    expect(() => resolveServerConfig({
      NODE_ENV: 'production',
      DATABASE_URL: dbUrl,
      SWITCHBOARD_AUTH_FILE: '.switchboard/auth.json',
    })).toThrow(/SWITCHBOARD_AUTH_MODE must be explicitly set/);

    expect(() => resolveServerConfig({
      NODE_ENV: 'production',
      SWITCHBOARD_AUTH_MODE: 'accounts',
      DATABASE_URL: dbUrl,
      SWITCHBOARD_PUBLIC_URL: 'http://switchboard.example.com',
      SWITCHBOARD_INSTANCE_ID: instanceId,
    })).toThrow(/https:\/\//);

    expect(() => resolveServerConfig({
      SWITCHBOARD_AUTH_MODE: 'accounts',
      DATABASE_URL: dbUrl,
      SWITCHBOARD_PUBLIC_URL: 'https://switchboard.example.com',
      SWITCHBOARD_ALLOWED_HOSTS: 'other.example.com',
      SWITCHBOARD_INSTANCE_ID: instanceId,
    })).toThrow(/SWITCHBOARD_ALLOWED_HOSTS must include/);
  });

  it('rejects unknown auth mode and mixed local config', () => {
    expect(() => resolveServerConfig({
      SWITCHBOARD_AUTH_MODE: 'hybrid',
      DATABASE_URL: dbUrl,
    })).toThrow(/Invalid SWITCHBOARD_AUTH_MODE/);

    expect(() => resolveServerConfig({
      SWITCHBOARD_AUTH_MODE: 'local',
      DATABASE_URL: dbUrl,
      SWITCHBOARD_AUTH_FILE: '.switchboard/auth.json',
      SWITCHBOARD_PUBLIC_URL: 'https://switchboard.example.com',
    })).toThrow(/Mixed configuration/);
  });
});
