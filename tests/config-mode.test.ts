import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { resolveServerConfig } from '../src/config.js';

const dbUrl = 'postgres://switchboard:secret@127.0.0.1:55432/switchboard';

describe('A3 server configuration mode separation', () => {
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
