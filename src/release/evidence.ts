/**
 * Evidence for one governed release (Enterprise M1): a redacted export of
 * the decision timeline, the release receipt and the verification result,
 * and an offline verifier for it.
 *
 * What the verifier establishes, and what it does not:
 *   integrity     every record's hash matches its content, the records link
 *                 in sequence from the first, and the plan matches its digest.
 *   signatures    each record and the approval were signed by a key the
 *                 CALLER trusts. A key that only appears inside the package
 *                 proves nothing about who issued it; without trusted keys
 *                 the result says so.
 *   registry      when the package carries the tenant's registry records (who
 *                 was registered, with which roles, scopes and delegations,
 *                 and every change), they are checked the same way: hashes,
 *                 sequence from the first record, and signatures.
 *   completeness  not established. Nothing outside the package fixes its
 *                 last record, so truncation at the end is not detectable
 *                 here. Signed checkpoints are PLAN WS1 E1/E2.
 * It makes no statement about compliance with any framework.
 */

import { createPublicKey, verify as cryptoVerify } from 'node:crypto';
import { z } from 'zod';
import { canonicalJson, getKeystore, parseSignature, sha256 } from '../core/crypto.js';
import type { VerificationKey } from '../core/keystore.js';
import { RELEASE_SERVICE_MANIFEST } from './adapter.js';
import type { DeploymentCheck } from './deployment-check.js';
import { describePlan, planDigest } from './plan.js';
import { redact } from './redact.js';
import { checkRegistryChain, listRegistryEvents, type RegistryEvent } from './registry.js';
import * as store from './store.js';
import { OperationViewSchema } from './types.js';
import type {
  ApprovalRecord, OperationEvent, OperationState, PolicyRecord, ReasonCode, ReceiptRecord, RecoveryRecord,
  ReleasePlan, SimulationRecord, VerificationRecord,
} from './types.js';

export interface ReleaseEvidencePackage {
  schema: 'aegis.release-evidence/v1';
  exportedAt: string;
  operationId: string;
  tenantId: string;
  summary: {
    mode: 'live' | 'simulated';
    state: OperationState;
    reasonCode: ReasonCode | null;
    reasonDetail: string | null;
    requesterId: string;
    agentId: string;
    reviewerId: string | null;
    target: string;
    artifact: { version: string; digest: string };
    /** Provider writes AEGIS recorded an intent for, by status. */
    providerWrites: { kind: 'deploy' | 'restore'; providerKey: string; status: string }[];
    connectorMaturity: string;
  };
  plan: ReleasePlan;
  planDigest: string;
  diff: string[];
  policy: PolicyRecord;
  simulation: SimulationRecord;
  approval: ApprovalRecord | null;
  receipt: ReceiptRecord | null;
  verification: VerificationRecord | null;
  recovery: RecoveryRecord | null;
  /**
   * The comparison of the deployment the request named with the commit recorded for the artifact, as the
   * timeline's `deployment_checked` record holds it; null when none was made. Absent in older packages.
   */
  deploymentCheck?: DeploymentCheck | null;
  timeline: OperationEvent[];
  chain: { records: number; firstPrevHash: string; headHash: string };
  /**
   * The tenant's registry records up to the export, from the first one, so an
   * assessor can see who held which role, scope and delegation when the
   * release was requested, approved and dispatched. The whole chain is
   * included because a part of it could not be checked for links. Absent in
   * packages made before the registry was recorded.
   */
  registry?: {
    records: RegistryEvent[];
    chain: { records: number; headHash: string };
    /** The principals and target this operation involved, to find their records. */
    subjects: string[];
  };
  /** Public keys only, for convenience. Not a trust anchor: compare them with keys obtained separately. */
  publicKeys: VerificationKey[];
  limitations: string[];
}

const view = OperationViewSchema.shape;
const chainRecord = { seq: z.number(), type: z.string(), occurredAt: z.string(), payload: z.record(z.string(), z.unknown()), prevHash: z.string(), recordHash: z.string(), signature: z.string() };

/**
 * What `GET /operations/:operationId/evidence` answers, for the API reference. The plan, the policy decision,
 * the simulation, the approval, the receipt, the verification and the recovery are the same shapes a release
 * carries. Keys are public keys: the key object is strict and has no field for a private one. A record's
 * payload is described only as an object. A test parses the server's real answers with it.
 */
export const EvidenceAnswerSchema = z.object({
  evidence: z.object({
    schema: z.literal('aegis.release-evidence/v1'),
    exportedAt: z.string(),
    operationId: z.string(),
    tenantId: z.string(),
    summary: z.object({
      mode: view.mode, state: view.state, reasonCode: view.reasonCode, reasonDetail: z.string().nullable(), requesterId: z.string(), agentId: z.string(),
      reviewerId: z.string().nullable(), target: z.string(), artifact: z.object({ version: z.string(), digest: z.string() }).strict(),
      providerWrites: z.array(z.object({ kind: z.enum(['deploy', 'restore']), providerKey: z.string(), status: z.string() }).strict()),
      connectorMaturity: z.string(),
    }).strict(),
    plan: view.plan,
    planDigest: z.string(),
    diff: z.array(z.string()),
    policy: view.policy,
    simulation: view.simulation,
    approval: view.approval,
    receipt: view.receipt,
    verification: view.verification,
    recovery: view.recovery,
    deploymentCheck: view.deploymentCheck.optional(),
    timeline: z.array(z.object({ ...chainRecord, actor: z.object({ id: z.string(), type: z.enum(['user', 'agent', 'system']) }).strict() }).strict()),
    chain: z.object({ records: z.number(), firstPrevHash: z.string(), headHash: z.string() }).strict(),
    registry: z.object({
      records: z.array(z.object({ ...chainRecord, tenantId: z.string(), subject: z.string(), actor: z.object({ id: z.string(), type: z.enum(['user', 'host']) }).strict() }).strict()),
      chain: z.object({ records: z.number(), headHash: z.string() }).strict(),
      subjects: z.array(z.string()),
    }).strict().optional(),
    publicKeys: z.array(z.object({
      key_id: z.string(), algorithm: z.enum(['ed25519', 'ecdsa-p256']), created_at: z.string(), retired_at: z.string().nullable(), public_key_pem: z.string(),
    }).strict()),
    limitations: z.array(z.string()),
  }).strict(),
}).strict();

export function exportReleaseEvidence(tenantId: string, operationId: string, exportedAt: string): ReleaseEvidencePackage | null {
  const op = store.getOperation(tenantId, operationId);
  if (!op) return null;
  const timeline = store.listEvents(tenantId, operationId);
  const approval = store.getApproval(tenantId, operationId);
  const registry = listRegistryEvents(tenantId).filter((e) => e.occurredAt <= exportedAt);
  const used = new Set(
    [...timeline.map((e) => e.signature), ...(approval ? [approval.signature] : []), ...registry.map((e) => e.signature)]
      .map((s) => parseSignature(s)?.keyId)
      .filter((id): id is string => !!id),
  );
  const pkg: ReleaseEvidencePackage = {
    schema: 'aegis.release-evidence/v1',
    exportedAt,
    operationId,
    tenantId,
    summary: {
      mode: op.mode,
      state: op.state,
      reasonCode: op.reasonCode,
      reasonDetail: op.reasonDetail,
      requesterId: op.requesterId,
      agentId: op.agentId,
      reviewerId: approval?.reviewerId ?? null,
      target: `${op.plan.project}/${op.plan.target.service}/${op.plan.target.environment}`,
      artifact: op.plan.artifact,
      providerWrites: store.listAttempts(tenantId, operationId).map((a) => ({ kind: a.kind, providerKey: a.providerKey, status: a.status })),
      connectorMaturity: RELEASE_SERVICE_MANIFEST.maturity,
    },
    plan: op.plan,
    planDigest: op.planDigest,
    diff: describePlan(op.plan),
    policy: op.policy,
    simulation: op.simulation,
    approval,
    receipt: op.receipt,
    verification: op.verification,
    recovery: op.recovery,
    deploymentCheck: (timeline.filter((e) => e.type === 'deployment_checked').pop()?.payload['check'] as DeploymentCheck | undefined) ?? null,
    timeline,
    chain: {
      records: timeline.length,
      firstPrevHash: timeline[0]?.prevHash ?? store.GENESIS_HASH,
      headHash: timeline[timeline.length - 1]?.recordHash ?? store.GENESIS_HASH,
    },
    registry: {
      records: registry,
      chain: { records: registry.length, headHash: registry[registry.length - 1]?.recordHash ?? store.GENESIS_HASH },
      subjects: [...new Set([
        op.requesterId, op.agentId, ...(approval ? [approval.reviewerId] : []),
        `${op.plan.project}/${op.plan.target.service}/${op.plan.target.environment}`,
      ])],
    },
    publicKeys: getKeystore().verificationKeys().filter((k) => used.has(k.key_id)),
    limitations: [
      'The provider is a local release-service fixture (local integration tested). No sandbox or production system was involved.',
      'The public keys in this package are not a trust anchor. Verify with keys obtained separately.',
      'Completeness is not established: nothing outside this package fixes its last record.',
      'Registry records begin when the tenant was created through the registry. A principal or target seeded before that, or by the demonstration, has no record of its registration here.',
      'This is a record of one operation. It is not a statement of compliance with any framework.',
      ...(op.plan.deploymentId === undefined ? [] : [
        'The deployment comparison is about the deployment the requester named. "matches" says that deployment deployed the commit recorded for the artifact; it does not say the running artifact was built from that commit. "not_checked" is not a match.',
      ]),
    ],
  };
  // Records are redacted when written; redact again so nothing added here can carry a secret.
  return redact(pkg);
}

export interface EvidenceVerification {
  integrity: { ok: boolean; problems: string[] };
  signatures: {
    status: 'verified_with_trusted_keys' | 'not_verified_no_trusted_keys' | 'failed';
    verified: number;
    failed: number;
    unknownKey: number;
    problems: string[];
  };
  completeness: 'not_established';
  records: number;
  /** Registry records checked, or null when the package carries none. */
  registryRecords: number | null;
  /** What the package records about the named deployment, for the reader to see plainly; null when no deployment was named or compared. */
  deploymentCheck: { outcome: 'matches' | 'differs' | 'not_checked'; reason?: string } | null;
  /** True only when integrity holds and every signature verifies against a trusted key. */
  ok: boolean;
}

function verifyOne(data: string, signature: string, keys: Map<string, VerificationKey>): 'verified' | 'failed' | 'unknown_key' {
  const parsed = parseSignature(signature);
  if (!parsed) return 'failed';
  const key = keys.get(parsed.keyId);
  if (!key) return 'unknown_key';
  try {
    // Ed25519 signs the message itself; ECDSA P-256 signs its SHA-256.
    const digest = key.algorithm === 'ed25519' ? null : 'sha256';
    return cryptoVerify(digest, Buffer.from(data), createPublicKey(key.public_key_pem), parsed.signature) ? 'verified' : 'failed';
  } catch {
    return 'failed';
  }
}

/**
 * Verify a package without a database or a keystore. `trustedKeys` must come
 * from somewhere other than the package (for example `aegis keys list` on the
 * issuing system, kept by the reviewer).
 */
export function verifyReleaseEvidence(pkg: ReleaseEvidencePackage, trustedKeys: VerificationKey[] = []): EvidenceVerification {
  const problems: string[] = [];
  const timeline = Array.isArray(pkg.timeline) ? pkg.timeline : [];

  if (pkg.schema !== 'aegis.release-evidence/v1') problems.push(`Unknown package schema: ${String(pkg.schema)}`);
  if (planDigest(pkg.plan) !== pkg.planDigest) problems.push('The plan does not match the plan digest');
  if (pkg.plan?.tenantId !== pkg.tenantId) problems.push('The plan belongs to a different tenant than the package');
  if (timeline.length === 0) problems.push('The package has no timeline records');

  let prev = store.GENESIS_HASH;
  timeline.forEach((event, index) => {
    const label = `record ${event.seq}`;
    if (event.seq !== index + 1) problems.push(`${label}: expected sequence number ${index + 1} (a record is missing, repeated or out of order)`);
    if (event.prevHash !== prev) problems.push(`${label}: does not link to the record before it`);
    const hash = store.eventHash({
      operationId: pkg.operationId, tenantId: pkg.tenantId, seq: event.seq, type: event.type,
      occurredAt: event.occurredAt, actor: event.actor, payload: event.payload, prevHash: event.prevHash,
    });
    if (hash !== event.recordHash) problems.push(`${label}: content does not match its hash`);
    prev = event.recordHash;
  });
  if (pkg.chain?.records !== timeline.length) problems.push('The record count does not match the timeline');
  if (timeline.length > 0 && pkg.chain?.headHash !== timeline[timeline.length - 1]!.recordHash) problems.push('The head hash does not match the last record');

  // The timeline must carry the plan and, when there is an approval, the same binding.
  const built = timeline.find((e) => e.type === 'plan_built');
  if (built && built.payload['planDigest'] !== pkg.planDigest) problems.push('The timeline records a different plan digest');
  if (pkg.approval) {
    if (pkg.approval.planDigest !== pkg.planDigest) problems.push('The approval is for a different plan digest');
    if (pkg.approval.operationId !== pkg.operationId) problems.push('The approval is for a different operation');
    if (pkg.approval.decision === 'approved' && pkg.approval.reviewerId === pkg.approval.requesterId) problems.push('The approval was given by the requester');
    const granted = timeline.find((e) => e.type === 'approval_granted' || e.type === 'approval_rejected');
    if (!granted || granted.payload['approvalId'] !== pkg.approval.approvalId) problems.push('The timeline has no record of this approval');
  }
  const wrote = timeline.some((e) => e.type === 'provider_accepted' || e.type === 'reconciled_applied');
  const intent = timeline.findIndex((e) => e.type === 'dispatch_intent');
  const accepted = timeline.findIndex((e) => e.type === 'provider_accepted' || e.type === 'reconciled_applied');
  if (wrote && (intent === -1 || intent > accepted)) problems.push('A provider write is recorded without an earlier dispatch intent');
  if (wrote && !timeline.some((e) => e.type === 'approval_granted')) problems.push('A provider write is recorded without an approval');
  if (pkg.summary?.mode === 'simulated' && (wrote || intent !== -1)) problems.push('A simulated operation records a provider write');

  // The deployment comparison: what the package shows must be what the timeline records, about the plan's
  // own commit and deployment, and an operation whose deployment differs is not a verified one.
  const check = pkg.deploymentCheck ?? null;
  const checked = timeline.filter((e) => e.type === 'deployment_checked').pop();
  if (check && (!checked || canonicalJson(checked.payload['check']) !== canonicalJson(check))) problems.push('The package shows a deployment comparison that the timeline does not record');
  if (!check && checked) problems.push('The timeline records a deployment comparison that the package does not show');
  if (checked && pkg.plan?.deploymentId === undefined) problems.push('A deployment comparison is recorded although the plan names no deployment');
  if (check && (check.outcome === 'matches' || check.outcome === 'differs')) {
    if (check.expectedCommit !== pkg.plan?.sourceCommit) problems.push('The deployment comparison is against another commit than the plan records');
    if (check.deploymentId !== pkg.plan?.deploymentId) problems.push('The deployment comparison is about another deployment than the plan names');
    if ((check.outcome === 'matches') !== (check.deployedCommit === check.expectedCommit)) problems.push('The deployment comparison does not follow from the two commits it records');
    if (check.outcome === 'differs' && pkg.summary?.state === 'verified') problems.push('The operation is recorded as verified although the named deployment deployed another commit');
  }
  if (pkg.plan?.deploymentId !== undefined && pkg.summary?.state === 'verified' && !checked) problems.push('The plan names a deployment and the operation is verified, but no comparison is recorded');
  const verifiedAt = timeline.findIndex((e) => e.type === 'verification_passed');
  if (checked && (verifiedAt === -1 || timeline.indexOf(checked) < verifiedAt)) problems.push('A deployment comparison is recorded before the release was verified');

  // Registry records, when present: one tenant, linked from the first record, each matching its hash.
  const registry = pkg.registry && Array.isArray(pkg.registry.records) ? pkg.registry.records : null;
  if (pkg.registry && !registry) problems.push('The registry section is malformed');
  if (registry) {
    for (const p of checkRegistryChain(registry)) problems.push(`registry ${p}`);
    if (registry.some((e) => e.tenantId !== pkg.tenantId)) problems.push('A registry record belongs to a different tenant than the package');
    if (pkg.registry!.chain?.records !== registry.length) problems.push('The registry record count does not match its records');
    const head = registry[registry.length - 1]?.recordHash ?? store.GENESIS_HASH;
    if (pkg.registry!.chain?.headHash !== head) problems.push('The registry head hash does not match its last record');
    if (registry.some((e) => typeof e.occurredAt !== 'string' || e.occurredAt > pkg.exportedAt)) problems.push('A registry record is dated after the export');
  }

  const keys = new Map(trustedKeys.map((k) => [k.key_id, k]));
  const sig = { verified: 0, failed: 0, unknownKey: 0, problems: [] as string[] };
  const tally = (what: string, result: ReturnType<typeof verifyOne>): void => {
    if (result === 'verified') sig.verified += 1;
    else if (result === 'unknown_key') { sig.unknownKey += 1; sig.problems.push(`${what}: signed by a key that is not among the trusted keys`); }
    else { sig.failed += 1; sig.problems.push(`${what}: signature does not verify`); }
  };
  if (trustedKeys.length > 0) {
    for (const event of timeline) tally(`record ${event.seq}`, verifyOne(event.recordHash, event.signature, keys));
    for (const event of registry ?? []) tally(`registry record ${event.seq}`, verifyOne(event.recordHash, event.signature, keys));
    if (pkg.approval) {
      const { signature, ...unsigned } = pkg.approval;
      tally('approval', verifyOne(canonicalJson(store.approvalSigningPayload(unsigned)), signature, keys));
    }
  }
  const status = trustedKeys.length === 0
    ? 'not_verified_no_trusted_keys' as const
    : sig.failed + sig.unknownKey === 0 ? 'verified_with_trusted_keys' as const : 'failed' as const;

  return {
    integrity: { ok: problems.length === 0, problems },
    signatures: { status, ...sig },
    completeness: 'not_established',
    records: timeline.length,
    registryRecords: registry ? registry.length : null,
    deploymentCheck: check ? { outcome: check.outcome, ...(check.outcome === 'not_checked' ? { reason: check.reason } : {}) } : null,
    ok: problems.length === 0 && status === 'verified_with_trusted_keys',
  };
}

/** A digest of the whole package, for a manifest or a ticket. */
export function evidenceDigest(pkg: ReleaseEvidencePackage): string {
  return `sha256:${sha256(canonicalJson(pkg))}`;
}
