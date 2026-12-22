import { describe, expect, it } from 'vitest';
import { schemas, type Action } from '../src/domain/contracts.js';
import { descriptions } from '../src/mcp/server.js';
import { ACTION_POLICIES, BACKGROUND_AND_CLIENT_POLICIES, HTTP_ROUTE_POLICIES } from '../src/domain/permissions.js';

describe('A1 permission policy coverage', () => {
  it('defines an explicit permission policy for every action in schemas', () => {
    const schemaActions = Object.keys(schemas).sort();
    const policyActions = Object.keys(ACTION_POLICIES).sort();
    expect(policyActions).toEqual(schemaActions);
  });

  it('matches MCP tool descriptions to exposedOnMcp policies', () => {
    const mcpToolNames = Object.keys(descriptions).sort();
    const policyMcpNames = (Object.keys(ACTION_POLICIES) as Action[])
      .filter(action => ACTION_POLICIES[action].exposedOnMcp)
      .sort();
    expect(policyMcpNames).toEqual(mcpToolNames);
  });

  it('requires every action policy to specify ownership, lock scope, and roles', () => {
    for (const [name, policy] of Object.entries(ACTION_POLICIES)) {
      expect(policy.action).toBe(name);
      expect(policy.ownershipRule.trim().length).toBeGreaterThan(10);
      expect(policy.legacyRepoCoupling.trim().length).toBeGreaterThan(5);
      expect(policy.allowedWebRoles.length + policy.allowedAgentRoles.length).toBeGreaterThan(0);
    }
  });

  it('requires an administrator web session and CSRF even for local project reads', () => {
    const prefix = '/api/v1/local/projects/';
    for (const [method, suffix] of [['POST', 'inspect'], ['POST', 'open'], ['GET', 'recent'], ['DELETE', 'recent/:id'],
      ['GET', ':id/atlas'], ['GET', ':id/findings'], ['GET', ':id/runs'], ['GET', ':id/runs/:runId'], ['GET', ':id/orchestration/stats']] as const) {
      expect(HTTP_ROUTE_POLICIES.find(route => route.path === prefix + suffix && route.method === method))
        .toMatchObject({ auth: 'web_cookie', csrfRequired: true, allowedRoles: ['local_admin'] });
    }
  });

  it('covers web auth, project management, collaboration, MCP, maintenance, metrics, and client replay', () => {
    const paths = new Set(HTTP_ROUTE_POLICIES.map(r => `${r.method} ${r.path}`));
    expect(paths.has('POST /auth/register')).toBe(true);
    expect(paths.has('POST /auth/login')).toBe(true);
    expect(paths.has('POST /auth/logout')).toBe(true);
    expect(paths.has('POST /auth/reset')).toBe(true);
    expect(paths.has('GET /api/v1/projects')).toBe(true);
    expect(paths.has('POST /api/v1/projects/:id/credentials')).toBe(true);
    expect(paths.has('GET /api/v1/atlas')).toBe(true);
    expect(paths.has('GET /api/v1/findings')).toBe(true);
    expect(paths.has('POST /api/v1/tools/:action')).toBe(true);
    expect(paths.has('POST /api/v1/decisions/:id/resolve')).toBe(true);
    expect(paths.has('POST /mcp')).toBe(true);

    // State-changing web cookie routes must require CSRF.
    for (const route of HTTP_ROUTE_POLICIES) {
      if (route.auth === 'web_cookie' && route.method !== 'GET') {
        expect(route.csrfRequired).toBe(true);
      }
    }

    expect(BACKGROUND_AND_CLIENT_POLICIES.length).toBeGreaterThanOrEqual(6);
  });
});
