/**
 * Typed adapter for the release service (Enterprise M1).
 *
 * Four operations and nothing else: read the current release, apply an
 * artifact under a stable provider key, read an operation, read health.
 * Every response is validated before it is used. The adapter only talks to
 * the exact origin it was built with, and that origin must be loopback:
 * the only provider it has been tested against is the local fixture.
 */

import { z } from 'zod';
import type { CapabilityMaturity } from '../executor/capabilities.js';

export const RELEASE_ADAPTER_ID = 'release-service';
export const RELEASE_ADAPTER_VERSION = '1.0.0';

export interface ConnectorOperation {
  operationId: string;
  effect: 'read' | 'write';
  /** The provider deduplicates writes by the caller's operation key. */
  providerIdempotency: boolean;
  timeoutMs: number;
  description: string;
}

export interface ConnectorManifest {
  id: string;
  version: string;
  owner: string;
  maturity: CapabilityMaturity;
  executionModes: ('live' | 'simulated')[];
  allowedDestinations: string;
  dataClasses: string[];
  requiredScopes: string[];
  reconciliation: string;
  verification: string;
  compensation: string;
  contractTests: string[];
  operations: ConnectorOperation[];
}

export const RELEASE_SERVICE_MANIFEST: ConnectorManifest = {
  id: RELEASE_ADAPTER_ID,
  version: RELEASE_ADAPTER_VERSION,
  owner: 'platform-engineering',
  maturity: 'local_integration_tested',
  executionModes: ['live', 'simulated'],
  allowedDestinations: 'One configured http origin on loopback (127.0.0.1, ::1 or localhost)',
  dataClasses: ['release-metadata'],
  requiredScopes: ['release:read:<service>:<environment>', 'release:deploy:<service>:<environment>'],
  reconciliation: 'release.get_operation by provider key tells whether a write was applied',
  verification: 'release.read and release.read_health, read after the write',
  compensation: 'release.apply with kind=restore and the previous artifact, guarded by expectedRevision',
  contractTests: ['tests/contracts/release-service.contract.test.ts'],
  operations: [
    { operationId: 'release.read', effect: 'read', providerIdempotency: true, timeoutMs: 2000, description: 'Current version, digest and revision of a service' },
    { operationId: 'release.read_health', effect: 'read', providerIdempotency: true, timeoutMs: 2000, description: 'Health of the running version' },
    { operationId: 'release.get_operation', effect: 'read', providerIdempotency: true, timeoutMs: 2000, description: 'An earlier apply, by provider key' },
    { operationId: 'release.apply', effect: 'write', providerIdempotency: true, timeoutMs: 5000, description: 'Apply an allowlisted artifact (deploy or restore) if the revision is as expected' },
  ],
};

const VERSION = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const SERVICE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const PROVIDER_KEY = /^[A-Za-z0-9][A-Za-z0-9_.:-]{7,127}$/;

export const ArtifactSchema = z.object({
  version: z.string().regex(VERSION),
  digest: z.string().regex(DIGEST),
}).strict();
export type Artifact = z.infer<typeof ArtifactSchema>;

const ReleaseStateSchema = z.object({
  service: z.string(),
  environment: z.string(),
  version: z.string().regex(VERSION),
  digest: z.string().regex(DIGEST),
  revision: z.number().int().positive(),
});
export type ReleaseState = z.infer<typeof ReleaseStateSchema>;

const HealthSchema = z.object({
  service: z.string(),
  version: z.string().regex(VERSION),
  status: z.enum(['healthy', 'unhealthy']),
});
export type ReleaseHealth = z.infer<typeof HealthSchema>;

const OperationSchema = z.object({
  operationId: z.string(),
  service: z.string(),
  kind: z.enum(['deploy', 'restore']),
  artifact: ArtifactSchema,
  expectedRevision: z.number().int(),
  status: z.literal('applied'),
  previousVersion: z.string(),
  resultingRevision: z.number().int().positive(),
  acceptedAt: z.string(),
});
export type ProviderOperation = z.infer<typeof OperationSchema>;

export interface ApplyRequest {
  kind: 'deploy' | 'restore';
  artifact: Artifact;
  /** The write is refused unless the service is still at this revision. */
  expectedRevision: number;
}

export interface ApplyReceipt {
  operation: ProviderOperation;
  /** True when the provider answered from an earlier request with the same key. */
  replayed: boolean;
  httpStatus: number;
}

export type ReleaseAdapterErrorKind =
  | 'unavailable' // the provider did not take the request
  | 'unknown_outcome' // a write may or may not have been applied
  | 'conflict' // the provider refused: revision or operation-key conflict
  | 'rejected' // the provider refused the request as invalid
  | 'unauthorized'
  | 'not_found'
  | 'invalid_response'
  | 'invalid_request';

export class ReleaseAdapterError extends Error {
  constructor(
    readonly kind: ReleaseAdapterErrorKind,
    message: string,
    readonly details: { httpStatus?: number; providerCode?: string; currentRevision?: number } = {},
  ) {
    super(message);
    this.name = 'ReleaseAdapterError';
  }
}

export interface ReleaseAdapter {
  readonly id: string;
  readonly version: string;
  readRelease(service: string): Promise<ReleaseState>;
  readHealth(service: string): Promise<ReleaseHealth>;
  /** The operation stored under `providerKey`, or null when the provider has none. */
  getOperation(service: string, providerKey: string): Promise<ProviderOperation | null>;
  apply(service: string, providerKey: string, request: ApplyRequest): Promise<ApplyReceipt>;
}

export interface HttpReleaseAdapterOptions {
  baseUrl: string;
  /** Returns the provider credential. It is sent as a bearer token and never logged or returned. */
  credential: () => string;
  readTimeoutMs?: number;
  writeTimeoutMs?: number;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '[::1]', 'localhost']);

/** The origin this adapter may call, or an error saying why it may not. */
export function checkReleaseDestination(baseUrl: string): URL {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new ReleaseAdapterError('invalid_request', 'The release-service base URL is not a URL');
  }
  if (url.protocol !== 'http:' || !LOOPBACK_HOSTS.has(url.hostname)) {
    throw new ReleaseAdapterError(
      'invalid_request',
      `The release-service adapter is limited to http on loopback; ${url.protocol}//${url.hostname} is not allowed`,
    );
  }
  if (url.username || url.password || url.search || url.hash || (url.pathname !== '/' && url.pathname !== '')) {
    throw new ReleaseAdapterError('invalid_request', 'The release-service base URL must be a bare origin');
  }
  return url;
}

export class HttpReleaseServiceAdapter implements ReleaseAdapter {
  readonly id = RELEASE_ADAPTER_ID;
  readonly version = RELEASE_ADAPTER_VERSION;
  private readonly origin: string;
  private readonly readTimeoutMs: number;
  private readonly writeTimeoutMs: number;

  constructor(private readonly options: HttpReleaseAdapterOptions) {
    this.origin = checkReleaseDestination(options.baseUrl).origin;
    this.readTimeoutMs = options.readTimeoutMs ?? 2000;
    this.writeTimeoutMs = options.writeTimeoutMs ?? 5000;
  }

  private path(service: string, rest: string): string {
    if (!SERVICE.test(service)) throw new ReleaseAdapterError('invalid_request', 'Invalid service name');
    return `${this.origin}/v1/services/${service}/${rest}`;
  }

  private async call(
    method: 'GET' | 'PUT', url: string, timeoutMs: number, body?: unknown,
  ): Promise<{ status: number; json: unknown }> {
    const write = method === 'PUT';
    let response: Response;
    try {
      response = await fetch(url, {
        method,
        redirect: 'error',
        headers: {
          authorization: `Bearer ${this.options.credential()}`,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const code = (error as { cause?: { code?: string } }).cause?.code;
      const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
      // A refused connection never reached the provider. Anything else on a
      // write (timeout, reset) may have been applied.
      if (write && code !== 'ECONNREFUSED') {
        throw new ReleaseAdapterError(
          'unknown_outcome',
          timedOut ? `No answer from the release service within ${timeoutMs} ms` : 'The connection to the release service failed mid-request',
        );
      }
      throw new ReleaseAdapterError(
        'unavailable',
        timedOut ? `No answer from the release service within ${timeoutMs} ms` : 'The release service is unreachable',
      );
    }

    let json: unknown = null;
    try {
      const text = await response.text();
      json = text ? JSON.parse(text) : null;
    } catch {
      if (write && response.status < 300) {
        throw new ReleaseAdapterError('unknown_outcome', 'The release service accepted the write but its answer was unreadable', { httpStatus: response.status });
      }
      throw new ReleaseAdapterError(response.status >= 500 ? 'unavailable' : 'invalid_response', 'The release service sent an unreadable answer', { httpStatus: response.status });
    }
    return { status: response.status, json };
  }

  private fail(status: number, json: unknown, write: boolean): never {
    const body = (typeof json === 'object' && json !== null ? json : {}) as Record<string, unknown>;
    const providerCode = typeof body['error'] === 'string' ? body['error'] : undefined;
    const details = {
      httpStatus: status,
      providerCode,
      currentRevision: typeof body['currentRevision'] === 'number' ? body['currentRevision'] : undefined,
    };
    if (status === 401 || status === 403) throw new ReleaseAdapterError('unauthorized', 'The release service refused the credential', details);
    if (status === 404) throw new ReleaseAdapterError('not_found', `The release service has no such resource (${providerCode ?? 'not_found'})`, details);
    if (status === 409) throw new ReleaseAdapterError('conflict', `The release service refused the write (${providerCode ?? 'conflict'})`, details);
    if (status >= 500) {
      // A 5xx on a write does not prove the write was not applied.
      throw new ReleaseAdapterError(write ? 'unknown_outcome' : 'unavailable', `The release service answered HTTP ${status}`, details);
    }
    throw new ReleaseAdapterError('rejected', `The release service rejected the request (${providerCode ?? `HTTP ${status}`})`, details);
  }

  async readRelease(service: string): Promise<ReleaseState> {
    const { status, json } = await this.call('GET', this.path(service, 'release'), this.readTimeoutMs);
    if (status !== 200) this.fail(status, json, false);
    const parsed = ReleaseStateSchema.safeParse(json);
    if (!parsed.success || parsed.data.service !== service) {
      throw new ReleaseAdapterError('invalid_response', 'The release service sent an invalid release state', { httpStatus: status });
    }
    return parsed.data;
  }

  async readHealth(service: string): Promise<ReleaseHealth> {
    const { status, json } = await this.call('GET', this.path(service, 'health'), this.readTimeoutMs);
    if (status !== 200) this.fail(status, json, false);
    const parsed = HealthSchema.safeParse(json);
    if (!parsed.success || parsed.data.service !== service) {
      throw new ReleaseAdapterError('invalid_response', 'The release service sent an invalid health report', { httpStatus: status });
    }
    return parsed.data;
  }

  async getOperation(service: string, providerKey: string): Promise<ProviderOperation | null> {
    if (!PROVIDER_KEY.test(providerKey)) throw new ReleaseAdapterError('invalid_request', 'Invalid provider key');
    const { status, json } = await this.call('GET', this.path(service, `operations/${providerKey}`), this.readTimeoutMs);
    if (status === 404 && (json as { error?: string } | null)?.error === 'operation_not_found') return null;
    if (status !== 200) this.fail(status, json, false);
    const parsed = OperationSchema.safeParse((json as { operation?: unknown } | null)?.operation);
    if (!parsed.success || parsed.data.operationId !== providerKey || parsed.data.service !== service) {
      throw new ReleaseAdapterError('invalid_response', 'The release service sent an invalid operation', { httpStatus: status });
    }
    return parsed.data;
  }

  async apply(service: string, providerKey: string, request: ApplyRequest): Promise<ApplyReceipt> {
    if (!PROVIDER_KEY.test(providerKey)) throw new ReleaseAdapterError('invalid_request', 'Invalid provider key');
    const artifact = ArtifactSchema.safeParse(request.artifact);
    if (!artifact.success || !Number.isInteger(request.expectedRevision) || (request.kind !== 'deploy' && request.kind !== 'restore')) {
      throw new ReleaseAdapterError('invalid_request', 'Invalid apply request');
    }
    const { status, json } = await this.call('PUT', this.path(service, `operations/${providerKey}`), this.writeTimeoutMs, {
      kind: request.kind,
      artifact: artifact.data,
      expectedRevision: request.expectedRevision,
    });
    if (status !== 200 && status !== 202) this.fail(status, json, true);
    const body = (json ?? {}) as { operation?: unknown; replayed?: unknown };
    const parsed = OperationSchema.safeParse(body.operation);
    const matches =
      parsed.success &&
      parsed.data.operationId === providerKey &&
      parsed.data.service === service &&
      parsed.data.kind === request.kind &&
      parsed.data.artifact.version === artifact.data.version &&
      parsed.data.artifact.digest === artifact.data.digest;
    if (!parsed.success || !matches) {
      // The provider said yes but described something else: treat as unknown.
      throw new ReleaseAdapterError('unknown_outcome', 'The release service accepted the write but its answer does not describe it', { httpStatus: status });
    }
    return { operation: parsed.data, replayed: body.replayed === true, httpStatus: status };
  }
}
