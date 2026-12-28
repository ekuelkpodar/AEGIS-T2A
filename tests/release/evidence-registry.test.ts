/**
 * Enterprise M2, last slice: the evidence package carries the tenant's
 * registry records, and the offline verifier checks them like the timeline.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getKeystore } from '../../src/core/crypto.js';
import {
  TenantRegistry, exportReleaseEvidence, verifyReleaseEvidence, type ReleaseEvidencePackage,
} from '../../src/release/index.js';
import { ALICE, BOB, startHarness, type Harness } from '../helpers/release-harness.js';

let h: Harness;
let registry: TenantRegistry;
let operationId: string;
const ADMIN = { sub: 'bob', roles: ['admin'] };
const trusted = () => getKeystore().verificationKeys();
const copy = (p: ReleaseEvidencePackage): ReleaseEvidencePackage => JSON.parse(JSON.stringify(p));
const tick = () => { h.clock.now = new Date(h.clock.now.getTime() + 1000); };
const AGENT = { principalId: 'release-agent', displayName: 'Release agent', ownerId: 'alice', scopes: ['release:deploy:billing-api:staging'], delegators: ['alice'] };

beforeEach(async () => {
  h = await startHarness('healthy');
  registry = new TenantRegistry(() => h.clock.now);
  registry.registerUser(ADMIN, { principalId: 'carol', displayName: 'Carol', roles: ['approver'] });
  tick();
  registry.putAgent(ADMIN, { ...AGENT, credentialRequired: true });
  tick();
  const { credential } = registry.issueAgentCredential(ADMIN, 'release-agent', {});
  tick();
  const { operation } = await h.request({ agentCredential: credential });
  operationId = operation.operationId;
  await h.service.decide({ sub: 'carol', roles: ['approver'] }, operationId, { decision: 'approved', planDigest: operation.planDigest });
  await h.service.execute(ALICE, operationId);
  void BOB;
});
afterEach(async () => { await h.close(); });

const exportNow = () => exportReleaseEvidence('tenant-a', operationId, h.clock.now.toISOString())!;

describe('registry records in the evidence package', () => {
  it('shows who was registered and what changed, and verifies with trusted keys', () => {
    const pkg = exportNow();
    expect(pkg.registry!.records.map((e) => [e.type, e.subject])).toEqual([
      ['user_registered', 'carol'], ['agent_updated', 'release-agent'], ['agent_credential_issued', 'release-agent'],
    ]);
    expect(pkg.registry!.records[0]!.payload).toMatchObject({ roles: ['approver'] });
    expect(pkg.registry!.subjects).toEqual(['alice', 'release-agent', 'carol', 'payments/billing-api/staging']);
    expect(pkg.registry!.chain).toEqual({ records: 3, headHash: pkg.registry!.records[2]!.recordHash });
    // The request names the credential the agent used; the registry shows when it was issued and by whom.
    expect(pkg.timeline[0]!.payload['agentProofId']).toBe(pkg.registry!.records[2]!.payload['proofId']);

    const result = verifyReleaseEvidence(copy(pkg), trusted());
    expect(result).toMatchObject({ ok: true, registryRecords: 3, completeness: 'not_established' });
    expect(result.signatures.verified).toBe(pkg.timeline.length + 1 + 3); // timeline, approval, registry
    expect(JSON.stringify(pkg)).not.toMatch(/aegis-agent\.v1\./); // no credential
  });

  it('leaves out registry changes made after the export time, and other tenants', () => {
    const at = h.clock.now.toISOString();
    tick();
    registry.setStatus(ADMIN, 'carol', 'suspended', { reason: 'later change' });
    new TenantRegistry(() => h.clock.now); // tenant-b has its own chain; nothing of it appears below
    const pkg = exportReleaseEvidence('tenant-a', operationId, at)!;
    expect(pkg.registry!.records).toHaveLength(3);
    expect(pkg.registry!.records.every((e) => e.tenantId === 'tenant-a')).toBe(true);
    expect(exportNow().registry!.records.at(-1)).toMatchObject({ type: 'principal_suspended', subject: 'carol' });
    expect(verifyReleaseEvidence(pkg, trusted()).ok).toBe(true);
  });

  it.each([
    ['an edited record', (p: ReleaseEvidencePackage) => { p.registry!.records[0]!.payload['roles'] = ['admin']; }, 'registry record 1: content does not match its hash'],
    ['a removed record', (p: ReleaseEvidencePackage) => { p.registry!.records.splice(1, 1); }, 'registry record 3: expected sequence number 2'],
    ['reordered records', (p: ReleaseEvidencePackage) => { p.registry!.records.reverse(); }, 'registry record 3: expected sequence number 1'],
    ['a record of another tenant', (p: ReleaseEvidencePackage) => { p.registry!.records[0]!.tenantId = 'tenant-b'; }, 'A registry record belongs to a different tenant than the package'],
    ['a wrong record count', (p: ReleaseEvidencePackage) => { p.registry!.chain.records = 2; }, 'The registry record count does not match its records'],
    ['a wrong head hash', (p: ReleaseEvidencePackage) => { p.registry!.chain.headHash = 'f'.repeat(64); }, 'The registry head hash does not match its last record'],
    ['a record dated after the export', (p: ReleaseEvidencePackage) => { p.exportedAt = '2020-01-01T00:00:00.000Z'; }, 'A registry record is dated after the export'],
    ['a malformed section', (p: ReleaseEvidencePackage) => { (p.registry as any).records = 'none'; }, 'The registry section is malformed'],
  ])('detects %s', (_name, tamper, problem) => {
    const pkg = copy(exportNow());
    tamper(pkg);
    const result = verifyReleaseEvidence(pkg, trusted());
    expect(result.ok).toBe(false);
    expect(result.integrity.problems.some((p) => p.startsWith(problem))).toBe(true);
  });

  it('detects a registry record signed by an unknown key or with a bad signature', () => {
    const forged = copy(exportNow());
    forged.registry!.records[1]!.signature = forged.registry!.records[0]!.signature;
    const bad = verifyReleaseEvidence(forged, trusted());
    expect(bad.ok).toBe(false);
    expect(bad.signatures.problems).toContain('registry record 2: signature does not verify');
    const none = verifyReleaseEvidence(exportNow(), []);
    expect(none).toMatchObject({ ok: false, signatures: { status: 'not_verified_no_trusted_keys' } });
  });

  it('a package without a registry section still verifies, and says it checked none', () => {
    const old = copy(exportNow());
    delete old.registry;
    expect(verifyReleaseEvidence(old, trusted())).toMatchObject({ ok: true, registryRecords: null });
  });
});
