/**
 * Disposable local release service (Enterprise M1 fixture).
 *
 * A stand-in for a deployment provider, used by tests and by
 * `npm run demo:governed-release`. It keeps its own state in a JSON file,
 * separate from AEGIS workflow state, and speaks plain HTTP on loopback.
 *
 * It can only: report the current release of a service, apply an
 * allowlisted immutable artifact under a caller-chosen operation id, report
 * an operation, and report health. It runs no commands, fetches no URLs and
 * holds no real credentials. It refuses to start on a non-loopback address
 * or with NODE_ENV=production, and nothing under src/ outside this folder
 * imports it (tests/release/fixture.test.ts checks that).
 *
 * Modes, all deterministic:
 *   healthy               writes apply; health is healthy
 *   unhealthy             a deployed version reports unhealthy (a restored one is healthy)
 *   timeout-after-accept  a deploy is applied and stored, but no response is sent
 *   stale-version         someone else releases after the first read of the release
 *   unavailable           every request gets 503
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { dirname } from 'node:path';

export const FIXTURE_MODES = ['healthy', 'unhealthy', 'timeout-after-accept', 'stale-version', 'unavailable'] as const;
export type FixtureMode = (typeof FIXTURE_MODES)[number];

export interface FixtureArtifact {
  version: string;
  digest: string;
}

export interface FixtureServiceSeed {
  service: string;
  environment: string;
  current: FixtureArtifact;
  /** The only artifacts that may ever be applied. */
  allowlist: FixtureArtifact[];
  /** What "someone else" releases in stale-version mode. Must be allowlisted. */
  outOfBand?: FixtureArtifact;
}

export interface FixtureOptions {
  /** Where the fixture keeps its state. An existing file is loaded, not overwritten. */
  stateFile: string;
  seed: FixtureServiceSeed[];
  mode?: FixtureMode;
  host?: string;
  port?: number;
  /** How long timeout-after-accept holds the connection before dropping it. */
  hangMs?: number;
}

interface ServiceState {
  environment: string;
  version: string;
  digest: string;
  revision: number;
  allowlist: FixtureArtifact[];
  outOfBand?: FixtureArtifact;
  unhealthyVersions: string[];
  releaseReads: number;
  history: { revision: number; version: string; digest: string; operationId: string | null; kind: string; at: string }[];
}

export interface FixtureOperation {
  operationId: string;
  service: string;
  kind: 'deploy' | 'restore';
  artifact: FixtureArtifact;
  expectedRevision: number;
  status: 'applied';
  previousVersion: string;
  resultingRevision: number;
  acceptedAt: string;
  requestHash: string;
}

interface FixtureState {
  services: Record<string, ServiceState>;
  operations: Record<string, FixtureOperation>;
  counters: FixtureStats;
}

export interface FixtureStats {
  /** Write requests that reached the handler, whatever their result. */
  writeRequests: number;
  /** State changes made through the API. This is the provider-side write count. */
  appliedChanges: number;
  /** Write requests answered from an earlier operation with the same id. */
  replayedWrites: number;
  rejectedWrites: number;
  /** Releases made by "someone else", not through the API. */
  outOfBandChanges: number;
  unavailableResponses: number;
  unauthorizedRequests: number;
}

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);
const NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
const OPERATION_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{7,127}$/;
const VERSION = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const MAX_BODY = 16 * 1024;

function isArtifact(value: unknown): value is FixtureArtifact {
  if (typeof value !== 'object' || value === null) return false;
  const a = value as Record<string, unknown>;
  return (
    Object.keys(a).length === 2 &&
    typeof a['version'] === 'string' && VERSION.test(a['version']) &&
    typeof a['digest'] === 'string' && DIGEST.test(a['digest'])
  );
}

function sameArtifact(a: FixtureArtifact, b: FixtureArtifact): boolean {
  return a.version === b.version && a.digest === b.digest;
}

export class ReleaseServiceFixture {
  private server: Server | null = null;
  private state: FixtureState;
  private mode: FixtureMode;
  private readonly token = randomBytes(24).toString('base64url');
  private readonly hangMs: number;
  private readonly held = new Set<ServerResponse>();

  constructor(private readonly options: FixtureOptions) {
    if (process.env['NODE_ENV'] === 'production') {
      throw new Error('The release-service fixture does not run with NODE_ENV=production');
    }
    const host = options.host ?? '127.0.0.1';
    if (!LOOPBACK.has(host)) {
      throw new Error(`The release-service fixture listens on loopback only, not ${host}`);
    }
    this.mode = options.mode ?? 'healthy';
    this.hangMs = options.hangMs ?? 30_000;
    this.state = this.load();
  }

  private load(): FixtureState {
    if (existsSync(this.options.stateFile)) {
      return JSON.parse(readFileSync(this.options.stateFile, 'utf8')) as FixtureState;
    }
    const services: Record<string, ServiceState> = {};
    for (const seed of this.options.seed) {
      if (!NAME.test(seed.service)) throw new Error(`Invalid fixture service name: ${seed.service}`);
      const all = [seed.current, ...seed.allowlist, ...(seed.outOfBand ? [seed.outOfBand] : [])];
      if (!all.every(isArtifact)) throw new Error(`Fixture seed for ${seed.service} has an invalid artifact`);
      if (!seed.allowlist.some((a) => sameArtifact(a, seed.current))) {
        throw new Error(`Fixture seed for ${seed.service}: the current artifact must be allowlisted`);
      }
      if (seed.outOfBand && !seed.allowlist.some((a) => sameArtifact(a, seed.outOfBand!))) {
        throw new Error(`Fixture seed for ${seed.service}: the out-of-band artifact must be allowlisted`);
      }
      services[seed.service] = {
        environment: seed.environment,
        version: seed.current.version,
        digest: seed.current.digest,
        revision: 1,
        allowlist: seed.allowlist.map((a) => ({ ...a })),
        outOfBand: seed.outOfBand ? { ...seed.outOfBand } : undefined,
        unhealthyVersions: [],
        releaseReads: 0,
        history: [{
          revision: 1, version: seed.current.version, digest: seed.current.digest,
          operationId: null, kind: 'seed', at: new Date().toISOString(),
        }],
      };
    }
    const state: FixtureState = {
      services,
      operations: {},
      counters: {
        writeRequests: 0, appliedChanges: 0, replayedWrites: 0, rejectedWrites: 0,
        outOfBandChanges: 0, unavailableResponses: 0, unauthorizedRequests: 0,
      },
    };
    this.persist(state);
    return state;
  }

  /** Write the whole state to a temporary file, then rename it into place. */
  private persist(state: FixtureState = this.state): void {
    mkdirSync(dirname(this.options.stateFile), { recursive: true });
    const tmp = `${this.options.stateFile}.tmp`;
    writeFileSync(tmp, JSON.stringify(state, null, 2));
    renameSync(tmp, this.options.stateFile);
  }

  async start(): Promise<{ url: string; token: string }> {
    if (this.server) throw new Error('The fixture is already running');
    const server = createServer((req, res) => {
      this.handle(req, res).catch(() => {
        if (!res.headersSent) this.send(res, 500, { error: 'fixture_error' });
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.options.port ?? 0, this.options.host ?? '127.0.0.1', resolve);
    });
    this.server = server;
    const { port } = server.address() as AddressInfo;
    return { url: `http://127.0.0.1:${port}`, token: this.token };
  }

  async stop(): Promise<void> {
    for (const res of this.held) res.destroy();
    this.held.clear();
    const server = this.server;
    this.server = null;
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  setMode(mode: FixtureMode): void {
    this.mode = mode;
  }

  getMode(): FixtureMode {
    return this.mode;
  }

  stats(): FixtureStats {
    return { ...this.state.counters };
  }

  /** The provider's own view of a service, read without going through HTTP. */
  snapshot(service: string): { version: string; digest: string; revision: number; health: 'healthy' | 'unhealthy'; history: ServiceState['history'] } {
    const s = this.state.services[service];
    if (!s) throw new Error(`Unknown fixture service: ${service}`);
    return {
      version: s.version,
      digest: s.digest,
      revision: s.revision,
      health: s.unhealthyVersions.includes(s.version) ? 'unhealthy' : 'healthy',
      history: s.history.map((h) => ({ ...h })),
    };
  }

  operations(): FixtureOperation[] {
    return Object.values(this.state.operations).map((o) => ({ ...o, artifact: { ...o.artifact } }));
  }

  /** Someone else releases `artifact`, outside AEGIS. */
  outOfBandRelease(service: string, artifact: FixtureArtifact): void {
    const s = this.state.services[service];
    if (!s) throw new Error(`Unknown fixture service: ${service}`);
    if (!s.allowlist.some((a) => sameArtifact(a, artifact))) throw new Error('The out-of-band artifact is not allowlisted');
    s.revision += 1;
    s.version = artifact.version;
    s.digest = artifact.digest;
    s.history.push({
      revision: s.revision, version: artifact.version, digest: artifact.digest,
      operationId: null, kind: 'out-of-band', at: new Date().toISOString(),
    });
    this.state.counters.outOfBandChanges += 1;
    this.persist();
  }

  private send(res: ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
  }

  private authorized(req: IncomingMessage): boolean {
    const header = req.headers['authorization'];
    if (typeof header !== 'string' || !header.startsWith('Bearer ')) return false;
    const given = Buffer.from(header.slice(7));
    const want = Buffer.from(this.token);
    return given.length === want.length && timingSafeEqual(given, want);
  }

  private async readJson(req: IncomingMessage): Promise<unknown> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > MAX_BODY) throw new Error('body_too_large');
      chunks.push(chunk as Buffer);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.authorized(req)) {
      this.state.counters.unauthorizedRequests += 1;
      return this.send(res, 401, { error: 'unauthorized' });
    }
    const path = (req.url ?? '').split('?')[0]!;
    const match = /^\/v1\/services\/([^/]+)\/(release|health|operations\/([^/]+))$/.exec(path);
    const isWrite = req.method === 'PUT' && !!match?.[3];
    if (isWrite) this.state.counters.writeRequests += 1;

    if (this.mode === 'unavailable') {
      this.state.counters.unavailableResponses += 1;
      this.persist();
      return this.send(res, 503, { error: 'unavailable' });
    }
    if (!match || !NAME.test(match[1]!)) return this.send(res, 404, { error: 'not_found' });
    const serviceName = match[1]!;
    const service = this.state.services[serviceName];
    if (!service) return this.send(res, 404, { error: 'service_not_found' });

    if (match[2] === 'release' && req.method === 'GET') {
      service.releaseReads += 1;
      if (this.mode === 'stale-version' && service.releaseReads === 2 && service.outOfBand) {
        // Someone else released between the first read and this one.
        this.outOfBandRelease(serviceName, service.outOfBand);
      }
      return this.send(res, 200, {
        service: serviceName, environment: service.environment,
        version: service.version, digest: service.digest, revision: service.revision,
      });
    }

    if (match[2] === 'health' && req.method === 'GET') {
      return this.send(res, 200, {
        service: serviceName,
        version: service.version,
        status: service.unhealthyVersions.includes(service.version) ? 'unhealthy' : 'healthy',
      });
    }

    const operationId = match[3];
    if (operationId && !OPERATION_ID.test(operationId)) return this.send(res, 400, { error: 'invalid_operation_id' });
    const key = `${serviceName}/${operationId}`;

    if (operationId && req.method === 'GET') {
      const operation = this.state.operations[key];
      return operation
        ? this.send(res, 200, { operation })
        : this.send(res, 404, { error: 'operation_not_found' });
    }

    if (operationId && req.method === 'PUT') {
      return this.apply(req, res, serviceName, service, operationId, key);
    }
    return this.send(res, 405, { error: 'method_not_allowed' });
  }

  private async apply(
    req: IncomingMessage, res: ServerResponse,
    serviceName: string, service: ServiceState, operationId: string, key: string,
  ): Promise<void> {
    const reject = (status: number, body: Record<string, unknown>): void => {
      this.state.counters.rejectedWrites += 1;
      this.persist();
      this.send(res, status, body);
    };

    let body: unknown;
    try {
      body = await this.readJson(req);
    } catch {
      return reject(400, { error: 'invalid_body' });
    }
    const b = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
    const kind = b['kind'];
    const artifact = b['artifact'];
    const expectedRevision = b['expectedRevision'];
    // Exactly these three fields: no commands, URLs or anything else.
    if (
      Object.keys(b).sort().join(',') !== 'artifact,expectedRevision,kind' ||
      (kind !== 'deploy' && kind !== 'restore') ||
      !isArtifact(artifact) ||
      typeof expectedRevision !== 'number' || !Number.isInteger(expectedRevision)
    ) {
      return reject(400, { error: 'invalid_body' });
    }

    const requestHash = createHash('sha256')
      .update(JSON.stringify([kind, artifact.version, artifact.digest, expectedRevision]))
      .digest('hex');

    const existing = this.state.operations[key];
    if (existing) {
      if (existing.requestHash !== requestHash) {
        return reject(409, { error: 'operation_id_conflict' });
      }
      this.state.counters.replayedWrites += 1;
      this.persist();
      return this.send(res, 200, { operation: existing, replayed: true });
    }

    if (!service.allowlist.some((a) => sameArtifact(a, artifact))) {
      return reject(422, { error: 'artifact_not_allowlisted' });
    }
    if (expectedRevision !== service.revision) {
      return reject(409, { error: 'revision_conflict', currentRevision: service.revision });
    }

    const operation: FixtureOperation = {
      operationId, service: serviceName, kind, artifact: { ...artifact }, expectedRevision,
      status: 'applied', previousVersion: service.version, resultingRevision: service.revision + 1,
      acceptedAt: new Date().toISOString(), requestHash,
    };
    service.revision += 1;
    service.version = artifact.version;
    service.digest = artifact.digest;
    service.history.push({
      revision: service.revision, version: artifact.version, digest: artifact.digest,
      operationId, kind, at: operation.acceptedAt,
    });
    if (this.mode === 'unhealthy' && kind === 'deploy' && !service.unhealthyVersions.includes(artifact.version)) {
      service.unhealthyVersions.push(artifact.version);
    }
    this.state.operations[key] = operation;
    this.state.counters.appliedChanges += 1;
    this.persist();

    if (this.mode === 'timeout-after-accept' && kind === 'deploy') {
      // Applied and stored, but the caller never hears back.
      this.held.add(res);
      const drop = (): void => {
        this.held.delete(res);
        res.destroy();
      };
      const timer = setTimeout(drop, this.hangMs);
      timer.unref();
      res.on('close', () => {
        clearTimeout(timer);
        this.held.delete(res);
      });
      return;
    }
    this.send(res, 202, { operation });
  }
}
