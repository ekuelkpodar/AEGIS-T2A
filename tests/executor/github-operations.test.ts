/**
 * Enterprise M4: GitHub's deployment reads as declared operations, against
 * a local fixture that answers in GitHub's shape. Nothing here contacts
 * github.com, and no write is declared.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'fs';
import { createServer, type Server } from 'http';
import type { AddressInfo } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';
import { resetConfig } from '../../src/core/config.js';
import { closeDatabase, runMigrations } from '../../src/core/database.js';
import type { PlanStep } from '../../src/core/types.js';
import { Executor } from '../../src/executor/index.js';
import { describeDeclaredOperations, operationDigest, parseNamedOperations, setNamedOperations } from '../../src/executor/named-operations.js';
import { checkDeployment } from '../../src/release/deployment-check.js';
import { checkOperationConformance, conformanceLines } from '../helpers/operation-conformance.js';

const dbPath = join(tmpdir(), `aegis-github-ops-${randomUUID()}.db`);
const scratch = mkdtempSync(join(tmpdir(), 'aegis-github-ops-'));
const TOKEN = `synthetic-${randomUUID()}`;
const SHA = 'a84d88e7554fc1fa21bcbc4efae3c782a70d2b9d';
const sample = () => JSON.parse(readFileSync(join(__dirname, '../../docs/enterprise/samples/github-operations.example.json'), 'utf8')) as { operations: Array<Record<string, unknown>> };
let server: Server;
let origin = '';
const seen: Array<{ method: string; url: string; authorization: string | undefined; fixed?: Array<string | undefined> }> = [];
const saved: Record<string, string | undefined> = {};
const set = (env: Record<string, string>) => { for (const [k, v] of Object.entries(env)) { if (!(k in saved)) saved[k] = process.env[k]; process.env[k] = v; } };

beforeAll(async () => {
  // A fixture with the two answers in the shape GitHub's REST API documents for them, cut to the fields used here.
  server = createServer((req, res) => {
    seen.push({ method: req.method ?? '', url: req.url ?? '', authorization: req.headers['authorization'], fixed: [req.headers['accept'], req.headers['x-github-api-version'] as string | undefined, req.headers['user-agent']] });
    const json = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(body)); };
    if (req.headers['authorization'] !== `Bearer ${TOKEN}`) return json(401, { message: 'Bad credentials' });
    if (req.url === '/repos/acme/billing-api/deployments/42') return json(200, { id: 42, sha: SHA, ref: 'v1.4.2', task: 'deploy', environment: 'staging', created_at: '2026-12-01T10:00:00Z' });
    if (req.url === '/repos/acme/billing-api/deployments/42/statuses') {
      return json(200, [
        { id: 2, state: 'success', environment: 'staging', created_at: '2026-12-01T10:05:00Z' },
        { id: 1, state: 'in_progress', environment: 'staging', created_at: '2026-12-01T10:01:00Z' },
      ]);
    }
    return json(404, { message: 'Not Found' });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  set({ DATABASE_PATH: dbPath });
  resetConfig();
  runMigrations();
});
afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  closeDatabase();
  if (existsSync(dbPath)) unlinkSync(dbPath);
  for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  setNamedOperations([]);
  resetConfig();
  rmSync(scratch, { recursive: true, force: true });
});

const stepOf = (toolAdapter: string, parameters: Record<string, unknown>): PlanStep => ({
  stepId: `stp_${randomUUID()}`, planId: 'pln_x', sequenceNumber: 0, action: 'read', description: 'read', toolAdapter, parameters, sideEffect: false, dependencies: [],
  requiredCapabilities: [], idempotencyKey: `k-${randomUUID()}`, estimatedCost: 0, estimatedDuration: 1, riskLevel: 'low', approvalRequired: false, timeout: 5000,
});
const context = { workflowId: 'wfl_x', planId: 'pln_x', intentId: 'int_x', variables: new Map(), stepOutputs: new Map() };

describe('fixed headers in a declaration', () => {
  const withHeaders = (headers: Record<string, string>, credentialHeader = 'Authorization') => {
    const declaration = sample();
    Object.assign(declaration.operations[0]!, { headers, credential: { secret: 'github_token', header: credentialHeader, scheme: 'Bearer' } });
    return declaration;
  };

  it('may not carry a credential or what the transport sets, and are part of the digest', () => {
    for (const name of ['Authorization', 'authorization', 'Cookie', 'Host', 'Content-Length', 'Content-Type', 'Proxy-Authorization']) {
      expect(() => parseNamedOperations(withHeaders({ [name]: 'x' })), name).toThrow(`headers must not set ${name.toLowerCase()}`);
    }
    // The credential's own header, whatever it is called.
    expect(() => parseNamedOperations(withHeaders({ 'X-Api-Key': 'x' }, 'X-Api-Key'))).toThrow('headers must not set x-api-key');
    expect(() => parseNamedOperations(withHeaders({ Accept: 'a', accept: 'b' }))).toThrow('names the same header twice');
    expect(() => parseNamedOperations(withHeaders(Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`X-H${i}`, 'v']))))).toThrow('more than 10 entries');
    // A value cannot start a second header line.
    for (const value of ['a\r\nX-Injected: 1', 'a\nb', '', 'x'.repeat(201), 'caf\u00e9']) expect(() => parseNamedOperations(withHeaders({ Accept: value })), JSON.stringify(value).slice(0, 30)).toThrow();
    expect(() => parseNamedOperations(withHeaders({ 'Bad Name': 'x' }))).toThrow();

    const [a] = parseNamedOperations(withHeaders({ Accept: 'application/json' }));
    const [b] = parseNamedOperations(withHeaders({ Accept: 'application/vnd.github+json' }));
    expect(operationDigest(a!)).not.toBe(operationDigest(b!));
  });
});

describe('the sample declaration of GitHub deployment reads', () => {
  it('declares two reads of api.github.com and no write', () => {
    const operations = parseNamedOperations(sample());
    expect(operations.map((o) => [o.id, o.effect, o.method, o.origin])).toEqual([
      ['github.get_deployment', 'read', 'GET', 'https://api.github.com'], ['github.list_deployment_statuses', 'read', 'GET', 'https://api.github.com'],
    ]);
  });

  it('passes the conformance check', async () => {
    const lines = conformanceLines(await checkOperationConformance(sample()));
    expect(lines.filter((l) => l.startsWith('FAIL'))).toEqual([]);
    // Six checks apply to each read; the one about a success condition does not (none is declared).
    expect(lines.filter((l) => l.startsWith('PASS'))).toHaveLength(14);
    expect(lines.filter((l) => l.startsWith('SKIP'))).toHaveLength(2);
  });

  it('against the fixture: reads which commit a deployment deployed, and its latest status', async () => {
    const file = join(scratch, 'operations.json');
    writeFileSync(file, JSON.stringify({ operations: sample().operations.map((o) => ({ ...o, origin })) }));
    writeFileSync(join(scratch, 'github_token'), `${TOKEN}\n`, { mode: 0o600 });
    set({ AEGIS_CONNECTOR_OPERATIONS_FILE: file, AEGIS_CONNECTOR_SECRETS_DIR: scratch, SANDBOX_ALLOW_LOCALHOST: 'true' });
    resetConfig();
    const executor = new Executor({ dlpEnabled: false });
    await executor.initialize();
    seen.length = 0;
    const which = { owner: 'acme', repo: 'billing-api', deploymentId: 42 };

    const deployment = await executor.executeStep(stepOf('op:github.get_deployment', which), context);
    expect(deployment.status, deployment.error).toBe('completed');
    expect(deployment.outputs['body']).toMatchObject({ id: 42, sha: SHA, ref: 'v1.4.2', environment: 'staging' });

    const statuses = await executor.executeStep(stepOf('op:github.list_deployment_statuses', which), context);
    expect(statuses.status, statuses.error).toBe('completed');
    expect((statuses.outputs['body'] as Array<{ state: string }>)[0]).toMatchObject({ state: 'success', environment: 'staging' });

    // What the two reads returned, compared with a commit the registry would record for the approved artifact.
    expect(checkDeployment(SHA, 42, deployment.outputs['body'], statuses.outputs['body'])).toEqual({
      outcome: 'matches', expectedCommit: SHA, deployedCommit: SHA, deploymentId: 42, environment: 'staging', latestStatus: { state: 'success', at: '2026-12-01T10:05:00.000Z' },
    });
    expect(checkDeployment('c'.repeat(40), 42, deployment.outputs['body'], statuses.outputs['body'])).toMatchObject({ outcome: 'differs', deployedCommit: SHA });

    // Each with the token and the three headers the declaration fixes.
    const fixed = ['application/vnd.github+json', '2022-11-28', 'aegis-t2a'];
    expect(seen).toEqual([
      { method: 'GET', url: '/repos/acme/billing-api/deployments/42', authorization: `Bearer ${TOKEN}`, fixed },
      { method: 'GET', url: '/repos/acme/billing-api/deployments/42/statuses', authorization: `Bearer ${TOKEN}`, fixed },
    ]);
    // The token is in neither result.
    expect(JSON.stringify([deployment, statuses])).not.toContain(TOKEN);

    // A person deciding whether to enable the operation is shown the headers it always sends, and not the token.
    const shown = describeDeclaredOperations().find((o) => o.id === 'github.get_deployment')!;
    expect(shown).toMatchObject({ usesCredential: true, fixedHeaders: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'aegis-t2a' } });
    expect(JSON.stringify(shown)).not.toContain(TOKEN);

    // Measured: unless the declaration fixes them, no Accept, API version or User-Agent header is sent at all.
    writeFileSync(file, JSON.stringify({ operations: sample().operations.map(({ headers: _headers, ...o }) => ({ ...o, origin })) }));
    const bare = new Executor({ dlpEnabled: false });
    await bare.initialize();
    seen.length = 0;
    expect((await bare.executeStep(stepOf('op:github.get_deployment', which), context)).status).toBe('completed');
    expect(seen[0]!.fixed).toEqual([undefined, undefined, undefined]);
    writeFileSync(file, JSON.stringify({ operations: sample().operations.map((o) => ({ ...o, origin })) }));
    await executor.initialize();

    // A deployment that is not there fails the step; an owner or id outside the declared shape is not sent at all.
    const missing = await executor.executeStep(stepOf('op:github.get_deployment', { ...which, deploymentId: 43 }), context);
    expect(missing).toMatchObject({ status: 'failed', error: expect.stringMatching(/^http_status_404:/) });
    const before = seen.length;
    for (const bad of [{ ...which, owner: 'acme/../other' }, { ...which, deploymentId: 0 }, { ...which, repo: 'a b' }, { ...which, ref: 'main' }]) {
      expect((await executor.executeStep(stepOf('op:github.get_deployment', bad), context)).errorCode, JSON.stringify(bad)).toBe('invalid_parameters');
    }
    expect(seen.length).toBe(before);
  });
});
