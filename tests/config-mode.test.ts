import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { resolveServerConfig } from '../src/config.js';

const dbUrl = 'postgres://preflight:secret@127.0.0.1:55432/preflight';

describe('A3 server configuration mode separation', () => {
  it('resolves legacy local mode when PREFLIGHT_AUTH_FILE is provided', () => {
    const cfg = resolveServerConfig({
      DATABASE_URL: dbUrl,
      PREFLIGHT_AUTH_FILE: '.preflight/auth.json',
    });
    expect(cfg.authMode).toBe('local');
    if (cfg.authMode === 'local') {
      expect(cfg.authFile).toBe('.preflight/auth.json');
      expect(cfg.allowedHosts).toEqual(['127.0.0.1', 'localhost']);
    }
  });

  it('resolves accounts mode with required production settings', () => {
    const instanceId = randomUUID();
    const cfg = resolveServerConfig({
      NODE_ENV: 'production',
      PREFLIGHT_AUTH_MODE: 'accounts',
      DATABASE_URL: dbUrl,
      PREFLIGHT_PUBLIC_URL: 'https://preflight.example.com',
      PREFLIGHT_INSTANCE_ID: instanceId,
      PREFLIGHT_SECURE_COOKIES: 'true',
      PREFLIGHT_TRUST_PROXY: 'true',
    });
    expect(cfg.authMode).toBe('accounts');
    if (cfg.authMode === 'accounts') {
      expect(cfg.publicOrigin).toBe('https://preflight.example.com');
      expect(cfg.allowedHosts).toEqual(['preflight.example.com']);
      expect(cfg.secureCookies).toBe(true);
      expect(cfg.trustProxy).toBe(true);
      expect(cfg.instanceId).toBe(instanceId);
    }
  });

  it('fails fast when accounts mode is missing required config or mixes PREFLIGHT_AUTH_FILE', () => {
    const instanceId = randomUUID();
    expect(() => resolveServerConfig({
      PREFLIGHT_AUTH_MODE: 'accounts',
      DATABASE_URL: dbUrl,
      PREFLIGHT_AUTH_FILE: '.preflight/auth.json',
      PREFLIGHT_PUBLIC_URL: 'https://preflight.example.com',
      PREFLIGHT_INSTANCE_ID: instanceId,
    })).toThrow(/Mixed configuration/);

    expect(() => resolveServerConfig({
      PREFLIGHT_AUTH_MODE: 'accounts',
      DATABASE_URL: dbUrl,
      PREFLIGHT_INSTANCE_ID: instanceId,
    })).toThrow(/PREFLIGHT_PUBLIC_URL/);

    expect(() => resolveServerConfig({
      PREFLIGHT_AUTH_MODE: 'accounts',
      DATABASE_URL: dbUrl,
      PREFLIGHT_PUBLIC_URL: 'https://preflight.example.com',
    })).toThrow(/PREFLIGHT_INSTANCE_ID/);

    expect(() => resolveServerConfig({
      NODE_ENV: 'production',
      DATABASE_URL: dbUrl,
      PREFLIGHT_AUTH_FILE: '.preflight/auth.json',
    })).toThrow(/PREFLIGHT_AUTH_MODE must be explicitly set/);

    expect(() => resolveServerConfig({
      NODE_ENV: 'production',
      PREFLIGHT_AUTH_MODE: 'accounts',
      DATABASE_URL: dbUrl,
      PREFLIGHT_PUBLIC_URL: 'http://preflight.example.com',
      PREFLIGHT_INSTANCE_ID: instanceId,
    })).toThrow(/https:\/\//);

    expect(() => resolveServerConfig({
      PREFLIGHT_AUTH_MODE: 'accounts',
      DATABASE_URL: dbUrl,
      PREFLIGHT_PUBLIC_URL: 'https://preflight.example.com',
      PREFLIGHT_ALLOWED_HOSTS: 'other.example.com',
      PREFLIGHT_INSTANCE_ID: instanceId,
    })).toThrow(/PREFLIGHT_ALLOWED_HOSTS must include/);
  });

  it('rejects unknown auth mode and mixed local config', () => {
    expect(() => resolveServerConfig({
      PREFLIGHT_AUTH_MODE: 'hybrid',
      DATABASE_URL: dbUrl,
    })).toThrow(/Invalid PREFLIGHT_AUTH_MODE/);

    expect(() => resolveServerConfig({
      PREFLIGHT_AUTH_MODE: 'local',
      DATABASE_URL: dbUrl,
      PREFLIGHT_AUTH_FILE: '.preflight/auth.json',
      PREFLIGHT_PUBLIC_URL: 'https://preflight.example.com',
    })).toThrow(/Mixed configuration/);
  });
});
