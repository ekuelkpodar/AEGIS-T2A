/**
 * The gate in front of connection tests (Enterprise M3).
 *
 * A connection test makes the server reach somewhere, or run or read something, on an administrator's
 * word. Before any of that, the test is described from the request by the server, put to the
 * `aegis.connect` policy, and made only on an ALLOW. No answer from the policy engine means no test.
 * Every attempt, made or refused, is recorded as one signed audit event that names the kind of test and
 * the destination and holds no configuration value.
 */

import { getAuditLedger } from '../audit/index.js';
import { getPolicyDecisionPoint, type PdpDecision, type PolicyDecisionPoint } from '../core/pdp.js';
import { ActorType, EventType } from '../core/types.js';
import { egressPolicyFromConfig, matchesDomain } from '../executor/egress.js';

export const CONNECT_POLICY_PATH = 'aegis.connect.decision';

/** Where the test's configuration came from: the request, or the installation's own environment. */
export type ConfigSource = 'request' | 'installation';

export type ConnectionTestKind =
  | 'aws_format' | 'azure_token' | 'gcp_project' | 'ssh_port' | 'docker_api' | 'docker_local' | 'kubernetes_api' | 'kubernetes_kubeconfig';

/** What a test would do. Built by the server; nothing in it is a credential. */
export interface ConnectionTestFacts {
  provider: 'aws' | 'azure' | 'gcp' | 'onprem';
  kind: ConnectionTestKind;
  outbound: boolean;
  destination?: { host: string; named_by: 'fixed' | 'installation' | 'caller'; allowlisted: boolean };
  server_path_from_caller: boolean;
}

const text = (v: unknown): string => (typeof v === 'string' ? v : '');

function destination(host: string, source: ConfigSource | 'fixed'): NonNullable<ConnectionTestFacts['destination']> {
  const name = host.toLowerCase();
  return {
    host: name,
    named_by: source === 'fixed' ? 'fixed' : source === 'request' ? 'caller' : 'installation',
    allowlisted: name !== '' && egressPolicyFromConfig().allowedDomains.some((entry) => matchesDomain(name, entry)),
  };
}

function hostOfUrl(raw: string): string {
  try { return new URL(raw).hostname; } catch { return ''; }
}

/**
 * Describe a cloud or on-premises test. Null when the configuration names nothing to test (no type, no
 * host, no API server): such a request is answered with what is missing and nothing is attempted.
 */
export function describeCloudTest(provider: string, config: unknown, source: ConfigSource): ConnectionTestFacts | null {
  const c = (config !== null && typeof config === 'object' ? config : {}) as Record<string, unknown>;
  const fromCaller = (value: unknown) => source === 'request' && value !== undefined && value !== null && value !== '';
  switch (provider) {
    case 'aws':
      return { provider, kind: 'aws_format', outbound: false, server_path_from_caller: false };
    case 'azure':
      return { provider, kind: 'azure_token', outbound: true, destination: destination('login.microsoftonline.com', 'fixed'), server_path_from_caller: false };
    case 'gcp':
      return { provider, kind: 'gcp_project', outbound: true, destination: destination('metadata.google.internal', 'fixed'), server_path_from_caller: fromCaller(c['keyFile']) };
    case 'onprem': {
      const type = text(c['type']);
      if (type === 'ssh') {
        return text(c['host']) ? { provider, kind: 'ssh_port', outbound: true, destination: destination(text(c['host']), source), server_path_from_caller: false } : null;
      }
      if (type === 'docker') {
        return { provider, kind: 'docker_api', outbound: true, destination: destination(text(c['host']) || 'localhost', source), server_path_from_caller: false };
      }
      if (type === 'kubernetes') {
        if (c['kubeconfig']) return { provider, kind: 'kubernetes_kubeconfig', outbound: false, server_path_from_caller: fromCaller(c['kubeconfig']) };
        if (c['apiServer'] && c['token']) {
          return { provider, kind: 'kubernetes_api', outbound: true, destination: destination(hostOfUrl(text(c['apiServer'])), source), server_path_from_caller: false };
        }
      }
      return null;
    }
    default:
      return null;
  }
}

/** The check of the Docker on this machine that the status route makes. */
export const DOCKER_LOCAL_TEST: ConnectionTestFacts = { provider: 'onprem', kind: 'docker_local', outbound: false, server_path_from_caller: false };

export type GovernedTest<T> =
  | { status: 'ran'; result: T }
  | { status: 'denied'; reason: string; ruleId: string }
  | { status: 'unavailable' };

/**
 * Put the test to the policy, make it only on an ALLOW, and record the attempt either way.
 * `run` must do nothing but the test described by `facts`.
 */
export async function governedConnectionTest<T extends { success: boolean }>(
  actorId: string,
  facts: ConnectionTestFacts,
  run: () => Promise<T>,
  pdp: PolicyDecisionPoint = getPolicyDecisionPoint(),
): Promise<GovernedTest<T>> {
  const decision: PdpDecision = await pdp.decide(CONNECT_POLICY_PATH, { test: facts });
  const allowed = decision.outcome === 'ALLOW' && !decision.failure;
  let result: T | undefined;
  let threw: unknown;
  if (allowed) {
    try { result = await run(); } catch (error) { threw = error; }
  }
  await getAuditLedger().record({
    eventType: EventType.CONNECTION_TESTED,
    actorId,
    actorType: ActorType.USER,
    action: 'connection_test',
    inputs: { test: facts },
    // Whether it was made and whether it worked. The provider's own message can quote configuration, so it is not kept.
    outputs: { made: allowed, success: result?.success ?? false },
    success: result?.success ?? false,
    policyDecision: `${decision.policyId ?? 'none'}${decision.policyRevision ? `@${decision.policyRevision}` : ''}/${decision.ruleId}/${decision.failure ? 'UNAVAILABLE' : decision.outcome}`,
  });
  if (threw !== undefined) throw threw;
  if (decision.failure) return { status: 'unavailable' };
  if (!allowed) return { status: 'denied', reason: decision.reason, ruleId: decision.ruleId };
  return { status: 'ran', result: result! };
}
