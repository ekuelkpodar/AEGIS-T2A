/**
 * Contract tests: the release-service adapter against the local fixture.
 * Real HTTP on loopback, real state changes in the fixture's own file.
 * Maturity: local integration tested. No sandbox or live provider is involved.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import {
  checkReleaseDestination, HttpReleaseServiceAdapter, ReleaseAdapterError,
  RELEASE_ADAPTER_ID, RELEASE_ADAPTER_VERSION, RELEASE_SERVICE_MANIFEST,
} from '../../src/release/adapter.js';
import { ARTIFACTS, startFixture, type RunningFixture } from '../helpers/release-fixture.js';

let running: RunningFixture | undefined;
let stub: Server | undefined;
afterEach(async () => {
  await running?.stop();
  running = undefined;
  await new Promise<void>((r) => (stub ? stub.close(() => r()) : r()));
  stub = undefined;
});

function adapterFor(r: RunningFixture, writeTimeoutMs = 2000): HttpReleaseServiceAdapter {
  return new HttpReleaseServiceAdapter({ baseUrl: r.url, credential: () => r.token, writeTimeoutMs, readTimeoutMs: 1000 });
}

async function stubServer(handler: (path: string) => { status: number; body: string }): Promise<string> {
  stub = createServer((req, res) => {
    const { status, body } = handler(req.url ?? '');
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(body);
  });
  await new Promise<void>((r) => stub!.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;
}

const KEY = 'aegis-op-contract-0001-deploy';
const kindOf = async (p: Promise<unknown>): Promise<string> =>
  p.then(() => 'no error', (e) => (e instanceof ReleaseAdapterError ? e.kind : `other: ${e}`));

describe('release-service adapter manifest', () => {
  it('names contract tests that exist, and classifies every operation', () => {
    expect(RELEASE_SERVICE_MANIFEST).toMatchObject({ id: RELEASE_ADAPTER_ID, version: RELEASE_ADAPTER_VERSION, maturity: 'local_integration_tested' });
    for (const file of RELEASE_SERVICE_MANIFEST.contractTests) {
      expect(existsSync(join(resolve(__dirname, '../..'), file)), file).toBe(true);
    }
    expect(RELEASE_SERVICE_MANIFEST.operations.map((o) => [o.operationId, o.effect])).toEqual([
      ['release.read', 'read'], ['release.read_health', 'read'], ['release.get_operation', 'read'], ['release.apply', 'write'],
    ]);
  });

  it('only accepts a bare http origin on loopback', () => {
    for (const ok of ['http://127.0.0.1:8080', 'http://localhost:9000', 'http://[::1]:7000/']) {
      expect(() => checkReleaseDestination(ok)).not.toThrow();
    }
    for (const bad of [
      'https://deploy.example.com', 'http://10.0.0.8:8080', 'http://169.254.169.254', 'http://example.com',
      'https://127.0.0.1:8443', 'http://user:pw@127.0.0.1:8080', 'http://127.0.0.1:8080/api', 'http://127.0.0.1:8080?x=1',
      'file:///etc/passwd', 'not a url',
    ]) {
      expect(() => checkReleaseDestination(bad), bad).toThrow(ReleaseAdapterError);
    }
  });
});

describe('release-service adapter against the fixture (local integration)', () => {
  it('reads the release and health', async () => {
    running = await startFixture();
    const adapter = adapterFor(running);
    expect(await adapter.readRelease('billing-api')).toEqual({ service: 'billing-api', environment: 'staging', ...ARTIFACTS.current, revision: 1 });
    expect(await adapter.readHealth('billing-api')).toEqual({ service: 'billing-api', version: '1.4.2', status: 'healthy' });
    expect(await kindOf(adapter.readRelease('ledger-api'))).toBe('not_found');
    expect(await kindOf(adapter.readRelease('../../etc'))).toBe('invalid_request');
  });

  it('applies once per provider key: a repeat is a replay, not a second change', async () => {
    running = await startFixture();
    const adapter = adapterFor(running);
    expect(await adapter.getOperation('billing-api', KEY)).toBeNull();

    const first = await adapter.apply('billing-api', KEY, { kind: 'deploy', artifact: ARTIFACTS.next, expectedRevision: 1 });
    expect(first).toMatchObject({ replayed: false, httpStatus: 202 });
    expect(first.operation).toMatchObject({ operationId: KEY, previousVersion: '1.4.2', resultingRevision: 2 });

    const second = await adapter.apply('billing-api', KEY, { kind: 'deploy', artifact: ARTIFACTS.next, expectedRevision: 1 });
    expect(second).toMatchObject({ replayed: true, httpStatus: 200 });
    expect(running.fixture.stats().appliedChanges).toBe(1);
    expect((await adapter.getOperation('billing-api', KEY))?.resultingRevision).toBe(2);
    expect(await adapter.readRelease('billing-api')).toMatchObject({ version: '1.5.0', revision: 2 });
  });

  it('reports provider refusals as typed errors and changes nothing', async () => {
    running = await startFixture();
    const adapter = adapterFor(running);
    expect(await kindOf(adapter.apply('billing-api', KEY, { kind: 'deploy', artifact: ARTIFACTS.unlisted, expectedRevision: 1 }))).toBe('rejected');
    const conflict = await adapter.apply('billing-api', KEY, { kind: 'deploy', artifact: ARTIFACTS.next, expectedRevision: 5 }).catch((e) => e);
    expect(conflict).toMatchObject({ kind: 'conflict', details: { httpStatus: 409, providerCode: 'revision_conflict', currentRevision: 1 } });
    expect(await kindOf(adapter.apply('billing-api', 'bad key', { kind: 'deploy', artifact: ARTIFACTS.next, expectedRevision: 1 }))).toBe('invalid_request');
    expect(await kindOf(adapter.apply('billing-api', KEY, { kind: 'deploy', artifact: { version: '1.5.0', digest: 'nope' }, expectedRevision: 1 }))).toBe('invalid_request');
    expect(running.fixture.stats().appliedChanges).toBe(0);
  });

  it('a wrong credential is unauthorized, and no error carries the credential', async () => {
    running = await startFixture();
    const secret = 'CANARY-credential-value-0001';
    const adapter = new HttpReleaseServiceAdapter({ baseUrl: running.url, credential: () => secret });
    const error = await adapter.readRelease('billing-api').catch((e) => e);
    expect(error).toMatchObject({ kind: 'unauthorized' });
    expect(JSON.stringify({ message: error.message, details: error.details, stack: String(error.stack) }).includes(secret)).toBe(false);
  });

  it('timeout after accept is an unknown outcome, and the operation can be found afterwards', async () => {
    running = await startFixture('timeout-after-accept');
    const adapter = adapterFor(running, 250);
    expect(await kindOf(adapter.apply('billing-api', KEY, { kind: 'deploy', artifact: ARTIFACTS.next, expectedRevision: 1 }))).toBe('unknown_outcome');
    const found = await adapter.getOperation('billing-api', KEY);
    expect(found).toMatchObject({ status: 'applied', resultingRevision: 2 });
    expect(running.fixture.stats().appliedChanges).toBe(1);
  });

  it('an unavailable provider: reads are unavailable, a write is an unknown outcome, nothing is applied', async () => {
    running = await startFixture('unavailable');
    const adapter = adapterFor(running);
    expect(await kindOf(adapter.readRelease('billing-api'))).toBe('unavailable');
    expect(await kindOf(adapter.getOperation('billing-api', KEY))).toBe('unavailable');
    expect(await kindOf(adapter.apply('billing-api', KEY, { kind: 'deploy', artifact: ARTIFACTS.next, expectedRevision: 1 }))).toBe('unknown_outcome');
    expect(running.fixture.stats().appliedChanges).toBe(0);
  });

  it('a refused connection never reached the provider: unavailable, even for a write', async () => {
    running = await startFixture();
    const adapter = adapterFor(running);
    await running.fixture.stop();
    expect(await kindOf(adapter.readRelease('billing-api'))).toBe('unavailable');
    expect(await kindOf(adapter.apply('billing-api', KEY, { kind: 'deploy', artifact: ARTIFACTS.next, expectedRevision: 1 }))).toBe('unavailable');
  });
});

describe('release-service adapter validates what the provider says', () => {
  it('rejects malformed reads', async () => {
    const url = await stubServer((path) =>
      path.endsWith('/release')
        ? { status: 200, body: JSON.stringify({ service: 'billing-api', environment: 'staging', version: '1.4.2', digest: 'md5:abc', revision: 1 }) }
        : path.endsWith('/health')
          ? { status: 200, body: JSON.stringify({ service: 'billing-api', version: '1.4.2', status: 'fine' }) }
          : { status: 200, body: JSON.stringify({ operation: { operationId: 'someone-elses-operation' } }) });
    const adapter = new HttpReleaseServiceAdapter({ baseUrl: url, credential: () => 't' });
    expect(await kindOf(adapter.readRelease('billing-api'))).toBe('invalid_response');
    expect(await kindOf(adapter.readHealth('billing-api'))).toBe('invalid_response');
    expect(await kindOf(adapter.getOperation('billing-api', KEY))).toBe('invalid_response');
  });

  it('treats an HTTP 200 that does not describe the write as an unknown outcome', async () => {
    for (const body of [
      JSON.stringify({ ok: true }),
      JSON.stringify({ error: 'internal failure reported with status 200' }),
      JSON.stringify({ operation: {
        operationId: KEY, service: 'billing-api', kind: 'deploy', artifact: ARTIFACTS.hotfix, expectedRevision: 1,
        status: 'applied', previousVersion: '1.4.2', resultingRevision: 2, acceptedAt: '2026-01-01T00:00:00.000Z',
      } }),
      'not json',
    ]) {
      const url = await stubServer(() => ({ status: 200, body }));
      const adapter = new HttpReleaseServiceAdapter({ baseUrl: url, credential: () => 't' });
      expect(await kindOf(adapter.apply('billing-api', KEY, { kind: 'deploy', artifact: ARTIFACTS.next, expectedRevision: 1 })), body).toBe('unknown_outcome');
      await new Promise<void>((r) => stub!.close(() => r()));
      stub = undefined;
    }
  });
});
