/**
 * Governed release demonstration (Enterprise M1).
 *
 *   npm run demo:governed-release                      # healthy path, scripted review
 *   npm run demo:governed-release -- --scenario all    # all six acceptance scenarios
 *   npm run demo:governed-release -- --interactive     # you decide as the reviewer
 *   npm run demo:governed-release -- --out <dir>       # also save report and evidence
 *
 * For each scenario it starts, on loopback only: the release-service fixture
 * (the "provider"), the real AEGIS app with a fresh database and keystore,
 * and (once) a real OPA with the repository's policies. It seeds synthetic
 * principals, drives the release through the HTTP API as two different
 * identities, and then checks the provider's own state and write counts
 * independently of what AEGIS reported. Everything it starts or creates is
 * removed afterwards; nothing else is touched.
 *
 * Maturity: local integration tested. The provider is a fixture, not a real
 * deployment system; nothing here is evidence of sandbox or production use.
 * Needs an `opa` binary (AEGIS_OPA_BIN or PATH).
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { issueDevToken, resolveAuthSettings } from '../api/auth.js';
import { resetConfig } from '../core/config.js';
import { closeDatabase, runMigrations } from '../core/database.js';
import { Keystore } from '../core/keystore.js';
import { ReleaseServiceFixture, type FixtureMode } from '../fixtures/release-service/server.js';
import { verifyReleaseEvidence, type ReleaseEvidencePackage } from '../release/evidence.js';
import { redact } from '../release/redact.js';
import { SYNTHETIC, seedSyntheticReleaseRegistry } from '../release/synthetic.js';
import type { OperationView } from '../release/types.js';

export const SCENARIOS = ['healthy', 'denied', 'expired', 'self-review', 'timeout-after-accept', 'failed-health'] as const;
export type Scenario = (typeof SCENARIOS)[number];

export interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

export interface ScenarioReport {
  scenario: Scenario;
  ok: boolean;
  finalState: string | null;
  reasonCode: string | null;
  steps: string[];
  checks: Check[];
  /** Read from the provider fixture directly, not from AEGIS. */
  provider: { appliedChanges: number; writeRequests: number; version: string; revision: number; health: string };
  outcomes: Record<string, unknown> | null;
  evidence: ReleaseEvidencePackage | null;
  evidenceVerification: { ok: boolean; integrity: boolean; signatures: string; records: number; completeness: string } | null;
}

export interface DemoReport {
  schema: 'aegis.demo.governed-release/v1';
  maturity: 'local_integration_tested';
  note: string;
  ok: boolean;
  scenarios: ScenarioReport[];
}

export interface DemoOptions {
  scenarios: Scenario[];
  interactive?: boolean;
  log?: (line: string) => void;
  /** Decide as the reviewer in interactive mode (injected for tests). */
  ask?: (question: string) => Promise<string>;
}

interface Expectation {
  mode: FixtureMode;
  state: string;
  appliedChanges: number;
  version: string;
  health: string;
}

const EXPECT: Record<Scenario, Expectation> = {
  healthy: { mode: 'healthy', state: 'verified', appliedChanges: 1, version: '1.5.0', health: 'healthy' },
  denied: { mode: 'healthy', state: 'denied', appliedChanges: 0, version: '1.4.2', health: 'healthy' },
  expired: { mode: 'healthy', state: 'denied', appliedChanges: 0, version: '1.4.2', health: 'healthy' },
  'self-review': { mode: 'healthy', state: 'pending_review', appliedChanges: 0, version: '1.4.2', health: 'healthy' },
  'timeout-after-accept': { mode: 'timeout-after-accept', state: 'verified', appliedChanges: 1, version: '1.5.0', health: 'healthy' },
  'failed-health': { mode: 'unhealthy', state: 'recovered', appliedChanges: 2, version: '1.4.2', health: 'healthy' },
};

const opaBin = process.env['AEGIS_OPA_BIN'] ?? 'opa';

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((r) => server.close(() => r()));
  return port;
}

async function waitFor(check: () => Promise<boolean>, what: () => string, ms: number): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await check().catch(() => false))) {
    if (Date.now() > deadline) throw new Error(`${what()} did not become ready in ${ms} ms`);
    await new Promise((r) => setTimeout(r, 150));
  }
}

function stop(child: ChildProcess | undefined): Promise<void> {
  if (!child || child.exitCode !== null) return Promise.resolve();
  return new Promise((r) => {
    child.once('exit', () => r());
    child.kill();
    setTimeout(() => { child.kill('SIGKILL'); r(); }, 5000).unref();
  });
}

interface Api {
  (token: string, method: string, path: string, body?: unknown): Promise<{ status: number; json: any }>; // eslint-disable-line @typescript-eslint/no-explicit-any
}

async function runScenario(scenario: Scenario, opaUrl: string, options: DemoOptions): Promise<ScenarioReport> {
  const log = options.log ?? (() => undefined);
  const expected = EXPECT[scenario];
  const dir = mkdtempSync(join(tmpdir(), `aegis-demo-${scenario}-`));
  const steps: string[] = [];
  const checks: Check[] = [];
  const step = (line: string): void => { steps.push(line); log(`    ${line}`); };
  const check = (name: string, ok: boolean, detail: string): void => {
    checks.push({ name, ok, detail });
    log(`    ${ok ? 'PASS' : 'FAIL'}  ${name}: ${detail}`);
  };

  const fixture = new ReleaseServiceFixture({
    stateFile: join(dir, 'release-state.json'),
    mode: expected.mode,
    hangMs: 1500,
    seed: [{
      service: SYNTHETIC.service, environment: SYNTHETIC.environment,
      current: SYNTHETIC.artifacts.current,
      allowlist: Object.values(SYNTHETIC.artifacts).map((a) => ({ ...a })),
      outOfBand: SYNTHETIC.artifacts.hotfix,
    }],
  });
  let app: ChildProcess | undefined;
  let stderr = '';
  const previousDb = process.env['DATABASE_PATH'];

  try {
    const provider = await fixture.start();

    // Seed two distinct synthetic people, the agent and the target into this scenario's own database.
    process.env['DATABASE_PATH'] = join(dir, 'aegis.db');
    resetConfig();
    runMigrations();
    seedSyntheticReleaseRegistry(new Date().toISOString());
    closeDatabase();

    // Generated per run, held in memory and the child's environment only; the keystore they protect is deleted below.
    const jwtSecret = randomBytes(32).toString('hex');
    const kek = randomBytes(32);
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    app = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
      stdio: ['ignore', 'ignore', 'pipe'],
      env: {
        PATH: process.env['PATH'], HOME: process.env['HOME'],
        NODE_ENV: 'development', LOG_LEVEL: 'warn', PORT: String(port),
        DATABASE_PATH: join(dir, 'aegis.db'), AEGIS_KEYSTORE_DIR: join(dir, 'keys'), AEGIS_KEK: kek.toString('hex'),
        JWT_SECRET: jwtSecret, OPA_URL: opaUrl,
        AEGIS_OFFLINE: 'true', LLM_PROVIDER: 'ollama', OLLAMA_BASE_URL: 'http://127.0.0.1:9',
        RATE_LIMIT_MAX_REQUESTS: '100000',
        GOVERNED_RELEASE_ENABLED: 'true', RELEASE_SERVICE_URL: provider.url, RELEASE_SERVICE_TOKEN: provider.token,
        RELEASE_APPROVAL_TTL_SECONDS: scenario === 'expired' ? '1' : '900',
        RELEASE_WRITE_TIMEOUT_MS: '600', RELEASE_VERIFY_WINDOW_MS: '1000',
      },
    });
    app.stderr?.on('data', (c) => { stderr = (stderr + String(c)).slice(-4000); });
    await waitFor(async () => (await fetch(`${base}/api/v1/health`)).ok, () => `The app (${redact(stderr)})`, 60_000);

    const auth = resolveAuthSettings({
      nodeEnv: 'development', jwtSecret, jwtAlgorithm: 'HS256',
      jwtPublicKeyFile: undefined, jwtIssuer: undefined, jwtAudience: undefined,
    });
    const requester = issueDevToken(auth, 'development', { sub: SYNTHETIC.requester, roles: ['operator'] });
    const requesterAsApprover = issueDevToken(auth, 'development', { sub: SYNTHETIC.requester, roles: ['operator', 'approver'] });
    const reviewer = issueDevToken(auth, 'development', { sub: SYNTHETIC.reviewer, roles: ['approver'] });

    const api: Api = async (token, method, path, body) => {
      const res = await fetch(`${base}/api/v1${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      return { status: res.status, json: text ? JSON.parse(text) : null };
    };
    const providerNow = () => ({ ...fixture.stats(), ...fixture.snapshot(SYNTHETIC.service) });

    // 1-3. Request: resolve, plan, policy, simulation.
    const requested = await api(requester, 'POST', '/operations/releases', {
      service: SYNTHETIC.service, environment: SYNTHETIC.environment, artifact: SYNTHETIC.artifacts.next,
      agentId: scenario === 'denied' ? SYNTHETIC.readOnlyAgent : SYNTHETIC.agent,
      idempotencyKey: `demo-${scenario}-${randomUUID()}`,
    });
    if (requested.status !== 201) throw new Error(`Request failed with ${requested.status}: ${JSON.stringify(redact(requested.json))}`);
    let op = requested.json.operation as OperationView;
    const id = op.operationId;
    step(`${SYNTHETIC.requester} asked ${op.agentId} to deploy ${SYNTHETIC.service} ${op.plan.artifact.version} to ${SYNTHETIC.environment} -> ${op.state}`);
    step(`plan ${op.planDigest.slice(0, 19)}..., policy ${op.policy.policyId} rev ${op.policy.revision}: ${op.policy.outcome} (${op.policy.ruleId})`);
    for (const line of op.diff) step(`  ${line}`);
    check('planning and simulation wrote nothing to the provider', providerNow().writeRequests === 0, `${providerNow().writeRequests} write request(s)`);

    if (scenario === 'denied') {
      check('policy denied the request', op.state === 'denied' && op.reasonCode === 'policy_denied', `${op.state} / ${op.reasonCode}: ${op.reasonDetail}`);
      const decision = await api(reviewer, 'POST', `/operations/${id}/decision`, { decision: 'approved', planDigest: op.planDigest });
      check('a denied plan cannot be approved', decision.status === 409, `HTTP ${decision.status} ${decision.json?.code}`);
    } else if (scenario === 'self-review') {
      const own = await api(requesterAsApprover, 'POST', `/operations/${id}/decision`, { decision: 'approved', planDigest: op.planDigest });
      check('the requester cannot approve their own plan', own.status === 403 && own.json?.code === 'self_review', `HTTP ${own.status} ${own.json?.code}`);
      const exec = await api(requester, 'POST', `/operations/${id}/execute`, {});
      check('an unapproved plan cannot be executed', exec.status === 409 && exec.json?.code === 'approval_required', `HTTP ${exec.status} ${exec.json?.code}`);
    } else {
      // 4. Review by a different identity, through the same approval API a person would use.
      const inbox = await api(reviewer, 'GET', '/approvals/inbox');
      check('the plan is in the reviewer\'s inbox', inbox.json?.reviewable?.some((o: OperationView) => o.operationId === id) === true, `${inbox.json?.reviewable?.length ?? 0} reviewable`);
      let decision: 'approved' | 'rejected' = 'approved';
      if (options.interactive && options.ask) {
        const answer = await options.ask(`\n    Review as ${SYNTHETIC.reviewer}: approve plan ${op.planDigest.slice(0, 19)}...? [y/N] `);
        decision = /^y(es)?$/i.test(answer.trim()) ? 'approved' : 'rejected';
      }
      const decided = await api(reviewer, 'POST', `/operations/${id}/decision`, { decision, planDigest: op.planDigest, reason: 'Reviewed the plan diff' });
      if (decided.status !== 200) throw new Error(`Decision failed with ${decided.status}: ${JSON.stringify(redact(decided.json))}`);
      step(`${SYNTHETIC.reviewer} ${decision} the plan digest (approval expires ${decided.json.operation.approval.expiresAt})`);
      check('the decision wrote nothing to the provider', providerNow().writeRequests === 0, `${providerNow().writeRequests} write request(s)`);

      if (scenario === 'expired') {
        step('waiting 1.3 s for the 1 s approval to expire');
        await new Promise((r) => setTimeout(r, 1300));
      }
      // 5-7. Execute.
      const executed = await api(requester, 'POST', `/operations/${id}/execute`, {});
      if (executed.status !== 200) throw new Error(`Execute failed with ${executed.status}: ${JSON.stringify(redact(executed.json))}`);
      op = executed.json.operation;
      step(`execute -> ${op.state}${op.reasonCode ? ` (${op.reasonCode})` : ''}`);
      if (decision === 'approved') {
        const again = await api(requester, 'POST', `/operations/${id}/execute`, {});
        check('executing again has no second effect', again.json?.operation?.state === op.state && providerNow().appliedChanges === expected.appliedChanges,
          `${again.json?.operation?.state}, ${providerNow().appliedChanges} applied change(s)`);
      }
    }

    // 8. What AEGIS says, and what the provider says, checked separately.
    op = (await api(requester, 'GET', `/operations/${id}`)).json.operation;
    const interactiveReject = options.interactive === true && op.reasonCode === 'rejected_by_reviewer';
    const want = interactiveReject ? { ...EXPECT.denied } : expected;
    const actual = providerNow();
    check('final state', op.state === want.state, `${op.state}${op.reasonCode ? ` (${op.reasonCode})` : ''}, expected ${want.state}`);
    check('provider applied changes', actual.appliedChanges === want.appliedChanges, `${actual.appliedChanges}, expected ${want.appliedChanges}`);
    check('provider running version', actual.version === want.version, `${actual.version}, expected ${want.version}`);
    check('provider health', actual.health === want.health, `${actual.health}, expected ${want.health}`);
    if (scenario === 'expired' && !interactiveReject) check('refused because the approval expired', op.reasonCode === 'approval_expired', String(op.reasonCode));
    if (scenario === 'timeout-after-accept') {
      check('one write request, reconciled rather than retried', actual.writeRequests === 1 && op.receipt?.source === 'reconciliation', `${actual.writeRequests} write request(s), receipt from ${op.receipt?.source}`);
    }
    if (scenario === 'failed-health') {
      check('previous release restored and read back healthy', op.recovery?.result === 'recovered' && op.recovery.restoredVersion === '1.4.2', `${op.recovery?.result}, ${op.recovery?.restoredVersion}`);
    }

    const outcomes = (await api(requester, 'GET', '/operations/outcomes')).json.outcomes as Record<string, unknown>;
    const verifiedWanted = want.state === 'verified' ? 1 : 0;
    check('verified live outcomes counted', outcomes['verifiedLiveOutcomes'] === verifiedWanted, `${String(outcomes['verifiedLiveOutcomes'])}, expected ${verifiedWanted}`);

    const legacy = await api(requester, 'POST', `/plans/${op.planId}/execute`, {});
    check('the legacy plan-execute route refuses this plan', legacy.status === 409 && legacy.json?.code === 'governed_plan', `HTTP ${legacy.status} ${legacy.json?.code}`);

    // Evidence, verified offline with keys read from the keystore file, not from the package.
    const evidence = (await api(reviewer, 'GET', `/operations/${id}/evidence`)).json.evidence as ReleaseEvidencePackage;
    const trusted = Keystore.open(join(dir, 'keys'), kek).verificationKeys();
    const verified = verifyReleaseEvidence(evidence, trusted);
    check('evidence verifies offline against separately obtained keys', verified.ok, `${verified.records} record(s), signatures ${verified.signatures.status}, completeness ${verified.completeness}`);
    const text = JSON.stringify(evidence);
    check('evidence holds no credential or private key', !text.includes(provider.token) && !text.includes(jwtSecret) && !text.includes(kek.toString('hex')) && !/PRIVATE KEY/.test(text), 'checked for the provider token, the JWT secret, the key-encryption key and private key markers');

    return {
      scenario, ok: checks.every((c) => c.ok), finalState: op.state, reasonCode: op.reasonCode, steps, checks,
      provider: { appliedChanges: actual.appliedChanges, writeRequests: actual.writeRequests, version: actual.version, revision: actual.revision, health: actual.health },
      outcomes, evidence,
      evidenceVerification: { ok: verified.ok, integrity: verified.integrity.ok, signatures: verified.signatures.status, records: verified.records, completeness: verified.completeness },
    };
  } catch (error) {
    check('scenario ran to completion', false, redact(error instanceof Error ? error.message : String(error)).slice(0, 600));
    const snap = fixture.snapshot(SYNTHETIC.service);
    return {
      scenario, ok: false, finalState: null, reasonCode: null, steps, checks,
      provider: { ...fixture.stats(), version: snap.version, revision: snap.revision, health: snap.health },
      outcomes: null, evidence: null, evidenceVerification: null,
    };
  } finally {
    // Only what this scenario started or created.
    await stop(app);
    await fixture.stop().catch(() => undefined);
    closeDatabase();
    if (previousDb === undefined) delete process.env['DATABASE_PATH']; else process.env['DATABASE_PATH'] = previousDb;
    resetConfig();
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function runGovernedReleaseDemo(options: DemoOptions): Promise<DemoReport> {
  const log = options.log ?? (() => undefined);
  if (spawnSync(opaBin, ['version'], { encoding: 'utf8' }).status !== 0) {
    throw new Error(`This demonstration needs an OPA binary and "${opaBin}" did not run. Install OPA or set AEGIS_OPA_BIN to its path.`);
  }
  const opaPort = await freePort();
  const opaUrl = `http://127.0.0.1:${opaPort}`;
  const opa = spawn(opaBin, ['run', '--server', '--addr', `127.0.0.1:${opaPort}`, 'src/governance/policy/opa'], { stdio: 'ignore' });
  const scenarios: ScenarioReport[] = [];
  try {
    await waitFor(async () => (await fetch(`${opaUrl}/health`)).ok, () => 'OPA', 30_000);
    for (const scenario of options.scenarios) {
      log(`\n  Scenario: ${scenario}`);
      scenarios.push(await runScenario(scenario, opaUrl, options));
    }
  } finally {
    await stop(opa);
  }
  return {
    schema: 'aegis.demo.governed-release/v1',
    maturity: 'local_integration_tested',
    note: 'Synthetic principals and a local release-service fixture on loopback. Not evidence of sandbox or production behaviour.',
    ok: scenarios.length > 0 && scenarios.every((s) => s.ok),
    scenarios,
  };
}

export async function main(argv: string[]): Promise<number> {
  const value = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    return i === -1 ? undefined : argv[i + 1];
  };
  const wanted = value('--scenario') ?? 'healthy';
  const scenarios = wanted === 'all' ? [...SCENARIOS] : wanted.split(',') as Scenario[];
  const unknown = scenarios.filter((s) => !SCENARIOS.includes(s));
  if (unknown.length > 0 || argv.includes('--help')) {
    console.log(`Usage: npm run demo:governed-release -- [--scenario ${SCENARIOS.join('|')}|all] [--interactive] [--out <dir>]`);
    return unknown.length > 0 ? 2 : 0;
  }
  const interactive = argv.includes('--interactive');
  const rl = interactive ? createInterface({ input: process.stdin, output: process.stdout }) : null;
  console.log('AEGIS governed release demonstration (local integration; synthetic data; loopback only)');
  try {
    const report = await runGovernedReleaseDemo({
      scenarios, interactive, log: (line) => console.log(line), ask: rl ? (q) => rl.question(q) : undefined,
    });
    console.log('\n  Summary');
    for (const s of report.scenarios) {
      const passed = s.checks.filter((c) => c.ok).length;
      console.log(`    ${s.ok ? 'PASS' : 'FAIL'}  ${s.scenario.padEnd(21)} ${String(s.finalState).padEnd(15)} provider: ${s.provider.appliedChanges} change(s), ${s.provider.version}, ${s.provider.health}   checks ${passed}/${s.checks.length}`);
    }
    const out = value('--out');
    if (out) {
      const dir = resolve(out);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'report.json'), `${JSON.stringify({ ...report, scenarios: report.scenarios.map(({ evidence: _evidence, ...rest }) => rest) }, null, 2)}\n`);
      for (const s of report.scenarios) {
        if (s.evidence) writeFileSync(join(dir, `evidence-${s.scenario}.json`), `${JSON.stringify(s.evidence, null, 2)}\n`);
      }
      console.log(`\n  Report and evidence written to ${dir}`);
    }
    console.log(`\n  ${report.ok ? 'All checks passed.' : 'Some checks FAILED.'} Everything this run started has been stopped and its temporary files removed.`);
    return report.ok ? 0 : 1;
  } finally {
    rl?.close();
  }
}
