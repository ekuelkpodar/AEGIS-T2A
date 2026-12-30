/**
 * WS2 M6: GET /compliance/controls and GET /compliance/gaps are served from
 * the JSON compliance catalog, through the real router and auth guards.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'crypto';
import { existsSync, unlinkSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import { createServer } from '../../src/api/server.js';
import { issueDevToken, resolveAuthSettings, type Role, type AuthSettings } from '../../src/api/auth.js';
import { resetConfig } from '../../src/core/config.js';
import { closeDatabase, runMigrations } from '../../src/core/database.js';
import { getCatalog } from '../../src/compliance/catalog.js';
import { computeGaps } from '../../src/compliance/catalog-gaps.js';

const SECRET = 'compliance-route-test-secret-at-least-32-chars';
const dbPath = join(tmpdir(), `aegis-compliance-routes-${randomUUID()}.db`);
const saved: Record<string, string | undefined> = {};
let server: Server;
let base: string;
let auth: AuthSettings;

function setEnv(name: string, value: string): void {
  saved[name] = process.env[name];
  process.env[name] = value;
}

async function get(path: string, roles: Role[] = ['assessor']) {
  const res = await fetch(`${base}/api/v1${path}`, {
    headers: { authorization: `Bearer ${issueDevToken(auth, 'test', { sub: 'auditor', roles })}` },
  });
  return { status: res.status, json: (await res.json()) as any };
}

beforeAll(async () => {
  setEnv('DATABASE_PATH', dbPath);
  setEnv('JWT_SECRET', SECRET);
  setEnv('RATE_LIMIT_MAX_REQUESTS', '100000');
  resetConfig();
  runMigrations();
  auth = resolveAuthSettings({
    nodeEnv: 'test', jwtSecret: SECRET, jwtAlgorithm: 'HS256',
    jwtPublicKeyFile: undefined, jwtIssuer: undefined, jwtAudience: undefined,
  });
  server = createServer(auth).listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  closeDatabase();
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  resetConfig();
  for (const suffix of ['', '-wal', '-shm']) {
    if (existsSync(dbPath + suffix)) unlinkSync(dbPath + suffix);
  }
});

describe('GET /compliance/controls (catalog-backed)', () => {
  it('returns every catalog framework with its controls and the no-"met" note', async () => {
    const { status, json } = await get('/compliance/controls');
    expect(status).toBe(200);
    const catalog = getCatalog();
    expect(json.frameworks.map((f: any) => f.id)).toEqual(catalog.frameworks.map((f) => f.id));
    expect(json.count).toBe(catalog.frameworks.reduce((n, f) => n + f.controls.length, 0));
    expect(json.note).toContain('no control is claimed as met');
    expect(json).not.toHaveProperty('mappings');
  });

  it('no longer serves the hardcoded SOC 2 / GDPR / HIPAA / EU AI Act / FedRAMP samples', async () => {
    const { json } = await get('/compliance/controls');
    const text = JSON.stringify(json.frameworks.map((f: any) => f.id));
    for (const legacy of ['SOC2', 'GDPR', 'HIPAA', 'EU-AI-ACT', 'FedRAMP', 'ISO27001', 'PCI']) {
      expect(text).not.toContain(legacy);
    }
  });

  it('filters by framework and attaches the AEGIS rule mappings to each control', async () => {
    const { status, json } = await get('/compliance/controls?framework=nist-800-171-r2');
    expect(status).toBe(200);
    expect(json.frameworks).toHaveLength(1);
    const fw = json.frameworks[0];
    expect(fw).toMatchObject({ id: 'nist-800-171-r2', version: getCatalog().getFramework('nist-800-171-r2')!.version });
    expect(json.count).toBe(fw.controls.length);

    const c312 = fw.controls.find((c: any) => c.id === '3.1.2');
    expect(c312.aliases).toEqual({ 'cmmc-l2': 'AC.L2-3.1.2' });
    expect(c312.mappings).toContainEqual(
      expect.objectContaining({ policy_id: 'aegis.authz', rule_id: 'default-deny', coverage: 'partial' }),
    );
    // A control nothing maps to still appears, with no mappings.
    const unmapped = fw.controls.find((c: any) => c.id === '3.3.1');
    expect(unmapped.mappings).toEqual([]);
    // Mappings agree with the catalog's own lookup.
    const expected = getCatalog().mappings.filter((m) =>
      m.controls.some((r) => r.framework === 'nist-800-171-r2' && r.control === '3.1.2'));
    expect(c312.mappings).toHaveLength(expected.length);
  });

  it('answers 404 with the known ids for an unknown framework, and 400 for a repeated one', async () => {
    const missing = await get('/compliance/controls?framework=SOC2');
    expect(missing.status).toBe(404);
    expect(missing.json.error).toBe('Unknown framework: SOC2');
    expect(missing.json.frameworks).toEqual(getCatalog().frameworks.map((f) => f.id));

    const repeated = await get('/compliance/controls?framework=a&framework=b');
    expect(repeated.status).toBe(400);
  });
});

describe('GET /compliance/gaps (catalog-backed)', () => {
  it('returns the leaf-control gap report for every framework', async () => {
    const { status, json } = await get('/compliance/gaps');
    expect(status).toBe(200);
    expect(json).toEqual(JSON.parse(JSON.stringify({ ...computeGaps(getCatalog()), note: json.note })));
    expect(json.note).toContain('no control is claimed as met');
    expect(json.unmappedRules.map((r: any) => r.rule)).toContain('aegis.authz / dev-environment-allow');
  });

  it('filters by framework; covered + gaps add up to the leaf controls', async () => {
    const { status, json } = await get('/compliance/gaps?framework=owasp-llm-top10-2025');
    expect(status).toBe(200);
    expect(json.frameworks).toHaveLength(1);
    const fw = json.frameworks[0];
    expect(fw.framework).toBe('owasp-llm-top10-2025');
    expect(fw.leafControls).toBe(10);
    expect(fw.covered.length + fw.gaps.length).toBe(10);
    expect(fw.byCoverage.implements).toBe(0);
  });

  it('answers 404 for an unknown framework and 403 without the assessor role', async () => {
    expect((await get('/compliance/gaps?framework=fedramp')).status).toBe(404);
    expect((await get('/compliance/gaps', ['operator'])).status).toBe(403);
  });

  it('both reads say the same words as before for a framework they cannot read or do not know', async () => {
    for (const path of ['/compliance/controls', '/compliance/gaps']) {
      for (const query of ['framework=a&framework=b', 'framework[x]=nist-800-171-r2', 'framework=nist-800-171-r2&framework=nist-800-171-r2']) {
        const res = await get(`${path}?${query}`);
        expect([path, query, res.status, res.json]).toEqual([path, query, 400, { error: 'framework must be a single catalog id' }]);
      }
      for (const framework of ['nope', 'NIST-800-171-R2', '%20', '']) { // an empty one is not known either
        const res = await get(`${path}?framework=${framework}`);
        expect([path, framework, res.status, Object.keys(res.json).sort(), res.json.frameworks.length > 1]).toEqual([path, framework, 404, ['error', 'frameworks'], true]);
      }
      // A parameter the route does not name decides nothing.
      expect((await get(`${path}?tenantId=other&unknown=1`)).status).toBe(200);
    }
  });
});
