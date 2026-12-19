import { describe, it, expect, beforeEach } from 'vitest';
import {
  MemoryNamespace,
  MemoryAccessControlList,
} from '../../src/core/memory-isolation/index.js';
import type { MemoryAccessRequest } from '../../src/core/memory-isolation/index.js';

// Regressions in MemoryAccessControlList.evaluate:
// 1. The condition-less "evaluated programmatically" marker rules matched every
//    request, so block-cross-tenant (deny, priority 1000) shadowed every other
//    rule: admin purge and any custom allow rule could never take effect.
// 2. A post-rule "self access is always allowed" step overrode explicit deny
//    rules, so a deny rule could never restrict a namespace owner.

describe('MemoryAccessControlList rule evaluation', () => {
  let acl: MemoryAccessControlList;
  let namespace: MemoryNamespace;

  const request = (overrides: Partial<MemoryAccessRequest>): MemoryAccessRequest => ({
    requestId: 'req-1',
    namespaceId: namespace.namespaceId,
    operation: 'read',
    key: 'data',
    actorId: 'user-1',
    actorRoles: ['user'],
    timestamp: new Date().toISOString(),
    ...overrides,
  });

  beforeEach(() => {
    acl = new MemoryAccessControlList();
    namespace = new MemoryNamespace({ tenantId: 'tenant-1', userId: 'user-1', sessionId: 'session-1' });
  });

  it('lets an admin purge but not read, write or delete another user namespace', () => {
    const admin = { actorId: 'admin-user', actorRoles: ['admin'] };
    expect(acl.evaluate(request({ ...admin, operation: 'purge' }), namespace, 'tenant-1').allowed).toBe(true);
    for (const operation of ['read', 'write', 'delete'] as const) {
      expect(acl.evaluate(request({ ...admin, operation }), namespace, 'tenant-1').allowed).toBe(false);
    }
  });

  it('denies purge to non-admins', () => {
    expect(acl.evaluate(request({ actorId: 'user-2', operation: 'purge' }), namespace, 'tenant-1').allowed).toBe(false);
  });

  it('applies a custom allow rule', () => {
    acl.addRule({
      ruleId: 'auditor-list',
      name: 'Auditor list',
      description: 'Auditors may list namespaces',
      priority: 60,
      enabled: true,
      conditions: [
        { field: 'actorRoles', operator: 'contains', value: 'auditor' },
        { field: 'operation', operator: 'equals', value: 'list' },
      ],
      effect: 'allow',
      auditRequired: true,
    });
    const decision = acl.evaluate(
      request({ actorId: 'auditor-1', actorRoles: ['auditor'], operation: 'list' }),
      namespace,
      'tenant-1'
    );
    expect(decision.allowed).toBe(true);
    expect(decision.matchedRules).toContain('auditor-list');
  });

  it('lets an explicit deny rule restrict the namespace owner', () => {
    acl.addRule({
      ruleId: 'suspend-user-1',
      name: 'Suspended user',
      description: 'user-1 is suspended',
      priority: 2000,
      enabled: true,
      conditions: [{ field: 'actorId', operator: 'equals', value: 'user-1' }],
      effect: 'deny',
      auditRequired: true,
    });
    const decision = acl.evaluate(request({}), namespace, 'tenant-1');
    expect(decision.allowed).toBe(false);
    expect(decision.matchedRules).toContain('suspend-user-1');
  });

  it('still treats a user-added rule with no conditions as match-all', () => {
    acl.addRule({
      ruleId: 'lockdown',
      name: 'Lockdown',
      description: 'Deny everything',
      priority: 5000,
      enabled: true,
      conditions: [],
      effect: 'deny',
      auditRequired: true,
    });
    expect(acl.evaluate(request({}), namespace, 'tenant-1').allowed).toBe(false);
    expect(acl.evaluate(request({ actorId: 'admin-user', actorRoles: ['admin'], operation: 'purge' }), namespace, 'tenant-1').allowed).toBe(false);
  });

  it('keeps owner self-access and the cross-tenant hard block', () => {
    expect(acl.evaluate(request({}), namespace, 'tenant-1').allowed).toBe(true);
    const crossTenant = acl.evaluate(request({ actorRoles: ['admin'] }), namespace, 'tenant-2');
    expect(crossTenant.allowed).toBe(false);
    expect(crossTenant.reason).toContain('HARD_BLOCK');
  });
});
