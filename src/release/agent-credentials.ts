/**
 * Agent credentials (Enterprise M2, fifth slice).
 *
 * A release request names the agent that acts for the requester. Without
 * this, the name is all there is: anyone holding the requester's token can
 * name any agent the requester may use. A credential is proof that the agent
 * itself is taking part. It is short-lived, signed with the instance's
 * signing key, bound to one agent in one tenant, and can be revoked.
 *
 * The credential is shown once, when it is issued, and is never stored,
 * logged, or written to an event or to evidence. What is stored is its id and
 * validity, so that it can be listed and revoked.
 */
import { randomUUID } from 'node:crypto';
import { execute, queryAll, queryOne } from '../core/database.js';
import { canonicalJson, sign, verifySignature } from '../core/crypto.js';

const PREFIX = 'aegis-agent.v1';
/** What is signed is never just the claims: a signature made for any other purpose cannot be passed off as a credential. */
const SIGNING_CONTEXT = 'aegis-agent-credential:v1:';
export const AGENT_CREDENTIAL_DEFAULT_TTL_MS = 60 * 60 * 1000;
export const AGENT_CREDENTIAL_MAX_TTL_MS = 24 * 60 * 60 * 1000;

interface Claims {
  typ: 'aegis-agent-credential';
  jti: string;
  agent: string;
  tenant: string;
  iat: string;
  exp: string;
}

export interface AgentCredentialRecord {
  credentialId: string;
  tenantId: string;
  agentId: string;
  issuedBy: string;
  issuedAt: string;
  expiresAt: string;
  revokedAt: string | null;
  revokedBy: string | null;
}

function toRecord(row: Record<string, unknown>): AgentCredentialRecord {
  return {
    credentialId: row['credential_id'] as string, tenantId: row['tenant_id'] as string, agentId: row['agent_id'] as string,
    issuedBy: row['issued_by'] as string, issuedAt: row['issued_at'] as string, expiresAt: row['expires_at'] as string,
    revokedAt: (row['revoked_at'] as string | null) ?? null, revokedBy: (row['revoked_by'] as string | null) ?? null,
  };
}

/** Must run in the transaction that records the issue event. Returns the credential, which exists nowhere else. */
export function issueAgentCredential(tenantId: string, agentId: string, issuedBy: string, at: string, ttlMs: number): { credential: string; record: AgentCredentialRecord } {
  const claims: Claims = {
    typ: 'aegis-agent-credential', jti: `acred_${randomUUID()}`, agent: agentId, tenant: tenantId,
    iat: at, exp: new Date(Date.parse(at) + ttlMs).toISOString(),
  };
  const body = canonicalJson(claims);
  execute('INSERT INTO agent_credentials (credential_id, tenant_id, agent_id, issued_by, issued_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
    [claims.jti, tenantId, agentId, issuedBy, claims.iat, claims.exp]);
  const credential = `${PREFIX}.${Buffer.from(body).toString('base64url')}.${Buffer.from(sign(SIGNING_CONTEXT + body)).toString('base64url')}`;
  return { credential, record: getAgentCredential(tenantId, claims.jti)! };
}

export function getAgentCredential(tenantId: string, credentialId: string): AgentCredentialRecord | null {
  const row = queryOne<Record<string, unknown>>('SELECT * FROM agent_credentials WHERE credential_id = ? AND tenant_id = ?', [credentialId, tenantId]);
  return row ? toRecord(row) : null;
}

export function listAgentCredentials(tenantId: string, agentId: string): AgentCredentialRecord[] {
  return queryAll<Record<string, unknown>>('SELECT * FROM agent_credentials WHERE tenant_id = ? AND agent_id = ? ORDER BY issued_at, rowid', [tenantId, agentId]).map(toRecord);
}

/** Returns false when it was already revoked. */
export function revokeAgentCredential(tenantId: string, credentialId: string, revokedBy: string, at: string): boolean {
  return execute('UPDATE agent_credentials SET revoked_at = ?, revoked_by = ? WHERE credential_id = ? AND tenant_id = ? AND revoked_at IS NULL',
    [at, revokedBy, credentialId, tenantId]).changes === 1;
}

/**
 * The id of the credential if it is this agent's, in this tenant, signed by
 * this instance, on record, unexpired and not revoked; otherwise null. One
 * answer for every way of being wrong, so a caller learns nothing by probing.
 */
export function verifyAgentCredential(credential: unknown, tenantId: string, agentId: string, at: Date): string | null {
  if (typeof credential !== 'string' || credential.length > 4096) return null;
  const parts = credential.split('.');
  if (parts.length !== 4 || `${parts[0]}.${parts[1]}` !== PREFIX) return null;
  let body: string;
  let signature: string;
  let claims: Partial<Claims>;
  try {
    body = Buffer.from(parts[2]!, 'base64url').toString('utf8');
    signature = Buffer.from(parts[3]!, 'base64url').toString('utf8');
    claims = JSON.parse(body) as Partial<Claims>;
  } catch {
    return null;
  }
  if (!claims || typeof claims !== 'object' || canonicalJson(claims) !== body) return null;
  if (!verifySignature(SIGNING_CONTEXT + body, signature)) return null;
  if (claims.typ !== 'aegis-agent-credential' || claims.agent !== agentId || claims.tenant !== tenantId || typeof claims.jti !== 'string') return null;
  // The record decides validity, not the claims: it is what revocation changes.
  const record = getAgentCredential(tenantId, claims.jti);
  if (!record || record.agentId !== agentId || record.revokedAt) return null;
  if (Date.parse(record.expiresAt) <= at.getTime() || Date.parse(record.issuedAt) > at.getTime()) return null;
  return record.credentialId;
}
