/** The release-service fixture: its own contract, its limits and its modes. */
import { afterEach, describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ReleaseServiceFixture } from '../../src/fixtures/release-service/server.js';
import { ARTIFACTS, startFixture, type RunningFixture } from '../helpers/release-fixture.js';

let running: RunningFixture | undefined;
afterEach(async () => {
  await running?.stop();
  running = undefined;
});

async function http(r: RunningFixture, method: string, path: string, body?: unknown, token = r.token) {
  const res = await fetch(`${r.url}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

const OP = 'op-test-00000001';
const deploy = (expectedRevision = 1, artifact = ARTIFACTS.next) => ({ kind: 'deploy', artifact, expectedRevision });

describe('release-service fixture', () => {
  it('refuses a non-loopback address and production', () => {
    const base = { stateFile: '/nonexistent/x.json', seed: [] };
    expect(() => new ReleaseServiceFixture({ ...base, host: '0.0.0.0' })).toThrow(/loopback only/);
    expect(() => new ReleaseServiceFixture({ ...base, host: '10.0.0.5' })).toThrow(/loopback only/);
    const saved = process.env['NODE_ENV'];
    process.env['NODE_ENV'] = 'production';
    try {
      expect(() => new ReleaseServiceFixture(base)).toThrow(/NODE_ENV=production/);
    } finally {
      process.env['NODE_ENV'] = saved;
    }
  });

  it('is reachable only from the demonstration, and the demonstration from nothing in the app', () => {
    const src = resolve(__dirname, '../../src');
    const files = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() ? files(join(dir, e.name)) : e.name.endsWith('.ts') ? [join(dir, e.name)] : []);
    const outside = (folder: string) => files(src).filter((f) => !f.includes(join('src', folder)));
    // The fixture: only its own folder and src/demo (a developer tool started by an npm script).
    const fixtureImporters = outside('fixtures')
      .filter((f) => !f.includes(join('src', 'demo')))
      .filter((f) => /fixtures\/release-service/.test(readFileSync(f, 'utf8')));
    expect(fixtureImporters).toEqual([]);
    // The demonstration: nothing in the application imports it, so no app path reaches the fixture.
    const demoImporters = outside('demo').filter((f) => /from '[^']*\/demo\/|import\('[^']*\/demo\//.test(readFileSync(f, 'utf8')));
    expect(demoImporters).toEqual([]);
  });

  it('requires its bearer token', async () => {
    running = await startFixture();
    expect((await http(running, 'GET', '/v1/services/billing-api/release', undefined, 'wrong')).status).toBe(401);
    expect((await fetch(`${running.url}/v1/services/billing-api/release`)).status).toBe(401);
    expect(running.fixture.stats().unauthorizedRequests).toBe(2);
  });

  it('reports the current release and health', async () => {
    running = await startFixture();
    const release = await http(running, 'GET', '/v1/services/billing-api/release');
    expect(release.json).toEqual({ service: 'billing-api', environment: 'staging', ...ARTIFACTS.current, revision: 1 });
    const health = await http(running, 'GET', '/v1/services/billing-api/health');
    expect(health.json).toEqual({ service: 'billing-api', version: '1.4.2', status: 'healthy' });
    expect((await http(running, 'GET', '/v1/services/ledger-api/release')).status).toBe(404);
  });

  it('applies an allowlisted artifact once per operation id', async () => {
    running = await startFixture();
    const first = await http(running, 'PUT', `/v1/services/billing-api/operations/${OP}`, deploy());
    expect(first.status).toBe(202);
    expect(first.json.operation).toMatchObject({ operationId: OP, status: 'applied', previousVersion: '1.4.2', resultingRevision: 2 });

    const again = await http(running, 'PUT', `/v1/services/billing-api/operations/${OP}`, deploy());
    expect(again.status).toBe(200);
    expect(again.json.replayed).toBe(true);

    const other = await http(running, 'PUT', `/v1/services/billing-api/operations/${OP}`, deploy(1, ARTIFACTS.hotfix));
    expect(other.status).toBe(409);
    expect(other.json.error).toBe('operation_id_conflict');

    expect(running.fixture.stats()).toMatchObject({ writeRequests: 3, appliedChanges: 1, replayedWrites: 1, rejectedWrites: 1 });
    expect(running.fixture.snapshot('billing-api')).toMatchObject({ version: '1.5.0', revision: 2, health: 'healthy' });
    expect((await http(running, 'GET', `/v1/services/billing-api/operations/${OP}`)).json.operation.resultingRevision).toBe(2);
    expect((await http(running, 'GET', '/v1/services/billing-api/operations/op-test-unknown1')).status).toBe(404);
  });

  it('rejects unlisted artifacts, stale revisions and anything but the three fields', async () => {
    running = await startFixture();
    const put = (id: string, body: unknown) => http(running!, 'PUT', `/v1/services/billing-api/operations/${id}`, body);
    expect((await put('op-test-00000002', deploy(1, ARTIFACTS.unlisted))).json.error).toBe('artifact_not_allowlisted');
    const stale = await put('op-test-00000003', deploy(7));
    expect(stale.status).toBe(409);
    expect(stale.json).toEqual({ error: 'revision_conflict', currentRevision: 1 });
    for (const body of [
      { ...deploy(), command: 'rm -rf /' },
      { ...deploy(), url: 'https://example.com/artifact.tgz' },
      { kind: 'exec', artifact: ARTIFACTS.next, expectedRevision: 1 },
      { kind: 'deploy', artifact: { ...ARTIFACTS.next, url: 'https://example.com' }, expectedRevision: 1 },
      'not an object',
    ]) {
      expect((await put('op-test-00000004', body)).status).toBe(400);
    }
    expect((await put('short', deploy())).status).toBe(400);
    expect(running.fixture.stats().appliedChanges).toBe(0);
    expect(running.fixture.snapshot('billing-api').version).toBe('1.4.2');
  });

  it('keeps its state in its own file and reloads it', async () => {
    running = await startFixture();
    await http(running, 'PUT', `/v1/services/billing-api/operations/${OP}`, deploy());
    await running.fixture.stop();
    const onDisk = JSON.parse(readFileSync(running.stateFile, 'utf8'));
    expect(onDisk.services['billing-api'].version).toBe('1.5.0');
    expect(JSON.stringify(onDisk)).not.toContain(running.token);

    const reloaded = new ReleaseServiceFixture({ stateFile: running.stateFile, seed: [] });
    expect(reloaded.snapshot('billing-api')).toMatchObject({ version: '1.5.0', revision: 2 });
    expect(reloaded.stats().appliedChanges).toBe(1);
    expect(reloaded.operations().map((o) => o.operationId)).toEqual([OP]);
  });

  it('unhealthy mode: a deployed version is unhealthy, a restored one healthy', async () => {
    running = await startFixture('unhealthy');
    await http(running, 'PUT', `/v1/services/billing-api/operations/${OP}`, deploy());
    expect((await http(running, 'GET', '/v1/services/billing-api/health')).json.status).toBe('unhealthy');
    const restore = await http(running, 'PUT', '/v1/services/billing-api/operations/op-test-restore1', {
      kind: 'restore', artifact: ARTIFACTS.current, expectedRevision: 2,
    });
    expect(restore.status).toBe(202);
    expect((await http(running, 'GET', '/v1/services/billing-api/health')).json).toMatchObject({ version: '1.4.2', status: 'healthy' });
  });

  it('timeout-after-accept mode: the write is applied but never answered', async () => {
    running = await startFixture('timeout-after-accept');
    const r = running;
    await expect(
      fetch(`${r.url}/v1/services/billing-api/operations/${OP}`, {
        method: 'PUT',
        headers: { authorization: `Bearer ${r.token}`, 'content-type': 'application/json' },
        body: JSON.stringify(deploy()),
        signal: AbortSignal.timeout(300),
      }),
    ).rejects.toThrow();
    expect(r.fixture.stats().appliedChanges).toBe(1);
    expect(r.fixture.snapshot('billing-api').version).toBe('1.5.0');
    const op = await http(r, 'GET', `/v1/services/billing-api/operations/${OP}`);
    expect(op.json.operation.status).toBe('applied');
  });

  it('stale-version mode: someone else releases after the first read', async () => {
    running = await startFixture('stale-version');
    const first = await http(running, 'GET', '/v1/services/billing-api/release');
    expect(first.json).toMatchObject({ version: '1.4.2', revision: 1 });
    const second = await http(running, 'GET', '/v1/services/billing-api/release');
    expect(second.json).toMatchObject({ version: '1.4.3', revision: 2 });
    const third = await http(running, 'GET', '/v1/services/billing-api/release');
    expect(third.json).toMatchObject({ version: '1.4.3', revision: 2 });
    expect(running.fixture.stats()).toMatchObject({ appliedChanges: 0, outOfBandChanges: 1 });
  });

  it('unavailable mode: 503 for everything, and nothing changes', async () => {
    running = await startFixture('unavailable');
    expect((await http(running, 'GET', '/v1/services/billing-api/release')).status).toBe(503);
    expect((await http(running, 'PUT', `/v1/services/billing-api/operations/${OP}`, deploy())).status).toBe(503);
    expect(running.fixture.stats()).toMatchObject({ writeRequests: 1, appliedChanges: 0, unavailableResponses: 2 });
    running.fixture.setMode('healthy');
    expect((await http(running, 'GET', `/v1/services/billing-api/operations/${OP}`)).status).toBe(404);
  });
});
