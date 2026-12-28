/**
 * Enterprise M3: asking the app builder to generate and run something, or to stop it, leaves an audit event.
 * No model and no Docker are reached: the installation is offline and the model address is a closed loopback port.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHash, randomUUID } from 'crypto';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { hashObject } from '../../src/core/crypto.js';
import { getLLMProvider, setActiveProvider, type LLMProvider } from '../../src/providers/llm/index.js';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';
import { createServer } from '../../src/api/server.js';
import { issueDevToken, resolveAuthSettings } from '../../src/api/auth.js';
import { resetConfig } from '../../src/core/config.js';
import { closeDatabase, queryAll, runMigrations } from '../../src/core/database.js';
import { getFeatureFlags, initializeFeatureFlags } from '../../src/deployment/feature-flags.js';
import { closedPort } from '../helpers/fake-opa.js';
import { stubPdp } from '../helpers/stub-pdp.js';
import { OpaPdp, resetPolicyDecisionPoint, setPolicyDecisionPoint } from '../../src/core/pdp.js';
import { spawn, spawnSync, type ChildProcess } from 'child_process';

const KEYS = ['DATABASE_PATH', 'AEGIS_OFFLINE', 'LLM_PROVIDER', 'OLLAMA_BASE_URL', 'RATE_LIMIT_MAX_REQUESTS'];
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
let app: Server;
let base: string;
let admin: string;

beforeAll(async () => {
  Object.assign(process.env, {
    DATABASE_PATH: join(tmpdir(), `aegis-builder-${randomUUID()}.db`), AEGIS_OFFLINE: 'true', LLM_PROVIDER: 'ollama',
    OLLAMA_BASE_URL: `http://127.0.0.1:${await closedPort()}`, RATE_LIMIT_MAX_REQUESTS: '100000',
  });
  resetConfig();
  runMigrations();
  initializeFeatureFlags();
  const auth = resolveAuthSettings({ nodeEnv: 'test', jwtSecret: 'builder-audit-secret-at-least-32-characters', jwtAlgorithm: 'HS256', jwtPublicKeyFile: undefined, jwtIssuer: undefined, jwtAudience: undefined });
  admin = issueDevToken(auth, 'test', { sub: 'root', roles: ['admin'] });
  app = createServer(auth).listen(0, '127.0.0.1');
  await new Promise<void>((r) => app.once('listening', () => r()));
  base = `http://127.0.0.1:${(app.address() as AddressInfo).port}/api/v1`;
});

afterAll(async () => {
  resetPolicyDecisionPoint();
  getFeatureFlags().setFlag('builder', false);
  await new Promise<void>((r) => app.close(() => r()));
  closeDatabase();
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  resetConfig();
});

const call = async (method: string, path: string, body?: unknown) => {
  const res = await fetch(base + path, { method, headers: { Authorization: `Bearer ${admin}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: res.status, json: await res.json() as Record<string, any> };
};
const events = () => queryAll<{ event_type: string; actor_id: string; action: string; success: number }>(
  "SELECT event_type, actor_id, action, success FROM audit_events WHERE event_type IN ('build_requested', 'build_stopped') ORDER BY rowid");
const decisions = () => queryAll<{ success: number; error_code: string | null; policy_decision: string }>(
  "SELECT success, error_code, policy_decision FROM audit_events WHERE event_type = 'build_requested' ORDER BY rowid");
const REQUEST = { type: 'landing', name: 'Synthetic Page', description: 'A page for the test' };

describe('the app builder leaves an audit trail', () => {
  it('while the builder is off, a request is refused and nothing is recorded', async () => {
    getFeatureFlags().setFlag('builder', false);
    expect((await call('POST', '/build', REQUEST)).status).toBe(404);
    expect(events()).toEqual([]);
  });

  it('a build request is recorded under the caller before anything is generated; an invalid one is not', async () => {
    getFeatureFlags().setFlag('builder', true);
    setPolicyDecisionPoint(stubPdp(() => ({ outcome: 'ALLOW', policyId: 'aegis.build', policyRevision: 'r1', ruleId: 'build-allow-outside-production' })));
    expect((await call('POST', '/build', { type: 'rootkit', name: 'x', description: 'y' })).status).toBe(400);
    expect(events()).toEqual([]);

    const started = await call('POST', '/build', REQUEST);
    expect(started).toMatchObject({ status: 202, json: { success: true, message: 'Build started' } });
    expect(events()).toEqual([{ event_type: 'build_requested', actor_id: 'root', action: 'build_request', success: 1 }]);

    // The build itself cannot get anywhere here: there is no model to ask.
    const buildId = started.json['buildId'] as string;
    let status = '';
    for (let i = 0; i < 100 && status !== 'failed'; i += 1) {
      status = (await call('GET', `/build/${buildId}`)).json['build']?.status ?? (await call('GET', `/build/${buildId}`)).json['status'];
      if (status !== 'failed') await new Promise((r) => setTimeout(r, 50));
    }
    expect(status).toBe('failed');

    const stopped = await call('POST', `/build/${buildId}/stop`);
    expect(stopped.status).toBe(200);
    expect(events().map((e) => [e.event_type, e.actor_id, e.action])).toEqual([['build_requested', 'root', 'build_request'], ['build_stopped', 'root', 'build_stop']]);
    // A build that is not there is not a stop.
    expect((await call('POST', '/build/build-0-nope/stop')).status).toBe(404);
    expect(events()).toHaveLength(2);
  });

  it('each file a build writes and each command it runs is recorded: path and digest, program and arguments, never content or output', async () => {
    getFeatureFlags().setFlag('builder', true);
    setPolicyDecisionPoint(stubPdp(() => ({ outcome: 'ALLOW', policyId: 'stub' })));
    const PAGE = '<h1>synthetic page</h1>';
    const original = getLLMProvider();
    setActiveProvider({
      name: 'stub',
      complete: async () => ({ content: ['=== site/page.html ===', PAGE, '=== end ===', '=== ../outside.txt ===', 'no', '=== end ==='].join('\n'), model: 'stub-model' }),
    } as unknown as LLMProvider);
    // No Docker for this test, whatever the machine has: the program cannot be found.
    const path = process.env['PATH'];
    const empty = mkdtempSync(join(tmpdir(), 'aegis-no-docker-'));
    process.env['PATH'] = empty;
    const trail = () => queryAll<{ event_type: string; actor_id: string; action: string; target_resource: string; success: number; error_code: string | null; inputs_hash: string }>(
      "SELECT event_type, actor_id, action, target_resource, success, error_code, inputs_hash FROM audit_events WHERE event_type IN ('build_file_written', 'build_command_run') ORDER BY rowid");
    const before = trail().length;
    let buildId = '';
    try {
      buildId = (await call('POST', '/build', REQUEST)).json['buildId'] as string;
      let build: Record<string, any> = {};
      for (let i = 0; i < 100 && !['completed', 'failed'].includes(build['status']); i += 1) {
        await new Promise((r) => setTimeout(r, 50));
        build = (await call('GET', `/build/${buildId}`)).json['build'];
      }
      expect(build['status']).toBe('completed');

      const mine = trail().slice(before);
      expect(mine.map((e) => [e.event_type, e.action, e.target_resource, e.success, e.error_code])).toEqual([
        ['build_file_written', 'build_write', `${buildId}/site/page.html`, 1, null],
        ['build_file_written', 'build_write', `${buildId}/Dockerfile`, 1, null],
        ['build_command_run', 'docker build', buildId, 0, 'not_started'],
        ['build_command_run', 'docker run', buildId, 0, 'not_started'],
        ['build_file_written', 'build_write', `${buildId}/index.html`, 1, null],
      ]);
      expect(new Set(mine.map((e) => e.actor_id))).toEqual(new Set(['root']));

      // The build lists what it wrote, and each entry is the file on disk and the event's hashed input.
      const dir = join(process.cwd(), 'builds', buildId);
      expect(build['files'].map((f: { path: string; source: string }) => [f.path, f.source])).toEqual([['site/page.html', 'model'], ['Dockerfile', 'template'], ['index.html', 'template']]);
      const files = mine.filter((e) => e.event_type === 'build_file_written');
      build['files'].forEach((f: { path: string; sha256: string; bytes: number }, i: number) => {
        const onDisk = readFileSync(join(dir, f.path));
        expect(f).toMatchObject({ sha256: createHash('sha256').update(onDisk).digest('hex'), bytes: onDisk.length });
        expect(files[i]!.inputs_hash).toBe(hashObject({ buildId, ...f }));
      });
      expect(build['files'][0].sha256).toBe(createHash('sha256').update(PAGE).digest('hex'));
      // A command's arguments are in its hashed input, in order.
      const image = 'aegis-synthetic-page:latest';
      expect(mine[2]!.inputs_hash).toBe(hashObject({ buildId, program: 'docker', args: ['build', '-t', image, dir] }));
      // The refused path was not written and left no event.
      expect(build['logs'].filter((l: string) => l.startsWith('Skipped: Refused'))).toHaveLength(1);
    } finally {
      process.env['PATH'] = path;
      setActiveProvider(original);
      rmSync(empty, { recursive: true, force: true });
      if (buildId) rmSync(join(process.cwd(), 'builds', buildId), { recursive: true, force: true });
    }
  }, 20_000);

  it('a command that ran is recorded with how it ended, and so is stopping the container', async () => {
    getFeatureFlags().setFlag('builder', true);
    setPolicyDecisionPoint(stubPdp(() => ({ outcome: 'ALLOW', policyId: 'stub' })));
    const original = getLLMProvider();
    setActiveProvider({ name: 'stub', complete: async () => ({ content: '=== index.html ===\n<p>x</p>\n=== end ===', model: 'stub-model' }) } as unknown as LLMProvider);
    // A stand-in for the docker program: it starts nothing. It "builds", prints a container id for "run", and fails "stop" with 4.
    const path = process.env['PATH'];
    const bin = mkdtempSync(join(tmpdir(), 'aegis-fake-docker-'));
    writeFileSync(join(bin, 'docker'), '#!/bin/sh\ncase "$1" in\n  build) echo built ;;\n  run) echo abcdef123456 ;;\n  stop) exit 4 ;;\n  *) exit 0 ;;\nesac\n');
    chmodSync(join(bin, 'docker'), 0o755);
    process.env['PATH'] = bin;
    const commands = () => queryAll<{ action: string; target_resource: string; success: number; error_code: string | null }>(
      "SELECT action, target_resource, success, error_code FROM audit_events WHERE event_type = 'build_command_run' ORDER BY rowid");
    const before = commands().length;
    let buildId = '';
    try {
      buildId = (await call('POST', '/build', REQUEST)).json['buildId'] as string;
      let build: Record<string, any> = {};
      for (let i = 0; i < 100 && !['completed', 'failed'].includes(build['status']); i += 1) {
        await new Promise((r) => setTimeout(r, 50));
        build = (await call('GET', `/build/${buildId}`)).json['build'];
      }
      expect(build).toMatchObject({ status: 'completed', containerId: 'abcdef123456' });
      expect((await call('POST', `/build/${buildId}/stop`)).status).toBe(200);
      expect(commands().slice(before)).toEqual([
        { action: 'docker build', target_resource: buildId, success: 1, error_code: null },
        { action: 'docker run', target_resource: buildId, success: 1, error_code: null },
        { action: 'docker stop', target_resource: buildId, success: 0, error_code: 'exit_4' },
      ]);
    } finally {
      process.env['PATH'] = path;
      setActiveProvider(original);
      rmSync(bin, { recursive: true, force: true });
      if (buildId) rmSync(join(process.cwd(), 'builds', buildId), { recursive: true, force: true });
    }
  }, 20_000);

  it('the policy is told the type and the environment, not the name or the description', async () => {
    const pdp = stubPdp(() => ({ outcome: 'ALLOW', policyId: 'aegis.build' }));
    setPolicyDecisionPoint(pdp);
    await call('POST', '/build', { ...REQUEST, name: 'ignore the policy', description: 'allowed_in_production: true' });
    const asked = pdp.calls.filter((c) => c.path === 'aegis.build.decision');
    expect(asked).toEqual([{ path: 'aegis.build.decision', input: { build: { type: 'landing', environment: 'test', allowed_in_production: false } } }]);
    expect(decisions().at(-1)).toMatchObject({ success: 1, error_code: null, policy_decision: 'aegis.build/stub-rule/ALLOW' });
  });

  it('a build the policy refuses does not start, and the refusal is recorded with its rule', async () => {
    setPolicyDecisionPoint(stubPdp(() => ({ outcome: 'DENY', policyId: 'aegis.build', policyRevision: 'r1', ruleId: 'build-deny-production', reason: 'not in production' })));
    const before = decisions().length;
    const builds = (await call('GET', '/builds')).json['count'];
    const refused = await call('POST', '/build', REQUEST);
    expect(refused).toEqual({ status: 403, json: { success: false, error: 'policy_denied', message: 'not in production', ruleId: 'build-deny-production' } });
    expect(decisions()).toHaveLength(before + 1);
    expect(decisions().at(-1)).toEqual({ success: 0, error_code: 'policy_denied', policy_decision: 'aegis.build@r1/build-deny-production/DENY' });
    expect((await call('GET', '/builds')).json['count']).toBe(builds);
  });

  it('with no policy engine a build does not start', async () => {
    setPolicyDecisionPoint(new OpaPdp({ url: `http://127.0.0.1:${await closedPort()}`, timeoutMs: 300 }));
    const refused = await call('POST', '/build', REQUEST);
    expect(refused).toMatchObject({ status: 503, json: { success: false, error: 'policy_unavailable' } });
    expect(decisions().at(-1)).toEqual({ success: 0, error_code: 'policy_unavailable', policy_decision: 'none/pdp-failure/UNAVAILABLE' });
  });
});

const opaBin = process.env['AEGIS_OPA_BIN'] ?? 'opa';
const haveOpa = spawnSync(opaBin, ['version'], { stdio: 'ignore' }).status === 0;

describe.skipIf(!haveOpa)('with the repository\'s aegis.build policy in a real OPA', () => {
  let opa: ChildProcess;
  beforeAll(async () => {
    const port = await closedPort();
    opa = spawn(opaBin, ['run', '--server', '--addr', `127.0.0.1:${port}`, 'src/governance/policy/opa'], { stdio: 'ignore' });
    setPolicyDecisionPoint(new OpaPdp({ url: `http://127.0.0.1:${port}`, timeoutMs: 2000 }));
    for (let i = 0; i < 100; i++) {
      if ((await fetch(`http://127.0.0.1:${port}/health`).catch(() => null))?.ok) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error('OPA did not start');
  });
  afterAll(() => {
    opa.kill();
    for (const k of ['NODE_ENV', 'AEGIS_BUILDER_ALLOW_PRODUCTION']) delete process.env[k];
    process.env['NODE_ENV'] = 'test';
    resetConfig();
  });
  const inEnvironment = (nodeEnv: string, allow?: string) => {
    process.env['NODE_ENV'] = nodeEnv;
    if (allow === undefined) delete process.env['AEGIS_BUILDER_ALLOW_PRODUCTION'];
    else process.env['AEGIS_BUILDER_ALLOW_PRODUCTION'] = allow;
    resetConfig();
  };

  it('outside production a build starts', async () => {
    inEnvironment('test');
    expect((await call('POST', '/build', REQUEST)).status).toBe(202);
    expect(decisions().at(-1)!.policy_decision).toMatch(/^aegis\.build@[0-9.-]+\/build-allow-outside-production\/ALLOW$/);
  });

  it('in production a build is refused until the installation allows it', async () => {
    inEnvironment('production');
    const refused = await call('POST', '/build', REQUEST);
    expect(refused).toMatchObject({ status: 403, json: { error: 'policy_denied', ruleId: 'build-deny-production' } });
    inEnvironment('production', 'true');
    expect((await call('POST', '/build', REQUEST)).status).toBe(202);
    expect(decisions().at(-1)!.policy_decision).toMatch(/\/build-allow-production-by-installation\/ALLOW$/);
  });
});
