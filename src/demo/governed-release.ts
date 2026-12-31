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
import { fetchSoon, startOnFreePort, waitFor } from './start-on-port.js';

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
  /** Ends the run early: no further scenario or child is started, and what is running is stopped and cleaned up. */
  signal?: AbortSignal;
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
/** How many times a child is started, each on a new port, before the run gives up: a picked port can be taken before the child listens on it. */
const START_ATTEMPTS = 4;

/**
 * The children this process has started and that have not exited. A run that is told to end stops them, and so
 * does the process's own exit, so that a run cut short does not leave a policy engine or an app behind.
 */
const live = new Set<ChildProcess>();
function track(child: ChildProcess): ChildProcess {
  live.add(child);
  child.once('exit', () => live.delete(child));
  return child;
}
/** Tells every child still running to end. Used when the run is told to end; the usual clean-up follows. */
export function stopStartedChildren(signal: NodeJS.Signals = 'SIGTERM'): number {
  for (const child of live) child.kill(signal);
  return live.size;
}
process.on('exit', () => { stopStartedChildren('SIGKILL'); });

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
    const auth = resolveAuthSettings({
      nodeEnv: 'development', jwtSecret, jwtAlgorithm: 'HS256',
      jwtPublicKeyFile: undefined, jwtIssuer: undefined, jwtAudience: undefined,
    });
    // The port is picked and then used, and another program can be given it in between: see start-on-port.ts.
    const started = await startOnFreePort<ChildProcess>({
      start: (port) => {
        if (options.signal?.aborted) throw new Error('The run was told to end');
        stderr = '';
        const child = track(spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
          stdio: ['ignore', 'ignore', 'pipe'],
          env: {
            PATH: process.env['PATH'], HOME: process.env['HOME'],
            NODE_ENV: 'development', LOG_LEVEL: 'warn', PORT: String(port), AEGIS_LISTEN_HOST: '127.0.0.1',
            DATABASE_PATH: join(dir, 'aegis.db'), AEGIS_KEYSTORE_DIR: join(dir, 'keys'), AEGIS_KEK: kek.toString('hex'),
            JWT_SECRET: jwtSecret, OPA_URL: opaUrl,
            AEGIS_OFFLINE: 'true', LLM_PROVIDER: 'ollama', OLLAMA_BASE_URL: 'http://127.0.0.1:9',
            RATE_LIMIT_MAX_REQUESTS: '100000',
            GOVERNED_RELEASE_ENABLED: 'true', RELEASE_SERVICE_URL: provider.url, RELEASE_SERVICE_TOKEN: provider.token,
            RELEASE_APPROVAL_TTL_SECONDS: scenario === 'expired' ? '1' : '900',
            RELEASE_WRITE_TIMEOUT_MS: '600', RELEASE_VERIFY_WINDOW_MS: '1000',
          },
        }));
        child.stderr?.on('data', (c) => { stderr = (stderr + String(c)).slice(-4000); });
        return child;
      },
      ready: async (port, child) => {
        const at = `http://127.0.0.1:${port}/api/v1`;
        // The reason comes first and the end of the app's own output after it: that is where its error is.
        await waitFor(async () => (await fetchSoon(`${at}/health`)).ok, () => 'The app', 60_000, () => child.exitCode !== null)
          .catch((error: Error) => { throw new Error(`${error.message}. Its last output: ${redact(stderr).slice(-300).trim()}`); });
        // Only the app started here accepts a token signed with this run's key, so this tells it from any other
        // server that was given the same port.
        const own = await fetchSoon(`${at}/openapi.json`, { headers: { authorization: `Bearer ${issueDevToken(auth, 'development', { sub: SYNTHETIC.requester, roles: ['operator'] })}` } });
        if (own.status !== 200 || child.exitCode !== null) throw new Error('the port is answered by another server, not by the app started here');
      },
      stop,
      attempts: START_ATTEMPTS,
    });
    app = started.child;
    const base = `http://127.0.0.1:${started.port}`;
    for (const reason of started.givenUp) step(`The app was started again on a new port (${redact(reason).slice(0, 500)})`);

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
  const startedOpa = await startOnFreePort<ChildProcess>({
    start: (port) => {
      if (options.signal?.aborted) throw new Error('The run was told to end');
      return track(spawn(opaBin, ['run', '--server', '--addr', `127.0.0.1:${port}`, 'src/governance/policy/opa'], { stdio: 'ignore' }));
    },
    ready: async (port, child) => {
      const at = `http://127.0.0.1:${port}`;
      await waitFor(async () => (await fetchSoon(`${at}/health`)).ok, () => 'OPA', 30_000, () => child.exitCode !== null);
      // It is the policy engine started here that answers, with the repository's policies, and not another server on the port.
      const loaded = (await (await fetchSoon(`${at}/v1/policies`)).json().catch(() => null)) as { result?: unknown } | null;
      if (!loaded || !Array.isArray(loaded.result) || loaded.result.length === 0 || child.exitCode !== null) throw new Error('the port is answered by another server, not by the policy engine started here');
    },
    stop,
    attempts: START_ATTEMPTS,
  });
  const opa = startedOpa.child;
  const opaUrl = `http://127.0.0.1:${startedOpa.port}`;
  for (const reason of startedOpa.givenUp) log(`  The policy engine was started again on a new port (${reason.slice(0, 300)})`);
  const scenarios: ScenarioReport[] = [];
  try {
    for (const scenario of options.scenarios) {
      if (options.signal?.aborted) break;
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
    ok: !options.signal?.aborted && scenarios.length === options.scenarios.length && scenarios.length > 0 && scenarios.every((s) => s.ok),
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
  // Told to end (Ctrl-C, or a supervisor's SIGTERM): stop what was started and let the usual clean-up run. A
  // kill that cannot be caught (SIGKILL) is beyond this: the children it leaves have to be stopped by hand.
  const ending = new AbortController();
  let endedBy: NodeJS.Signals | null = null;
  const end = (signal: NodeJS.Signals): void => {
    if (endedBy) return;
    endedBy = signal;
    console.log(`\n  Told to end (${signal}). Stopping what this run started.`);
    ending.abort();
    stopStartedChildren();
    rl?.close();
  };
  const onInt = (): void => end('SIGINT');
  const onTerm = (): void => end('SIGTERM');
  process.on('SIGINT', onInt);
  process.on('SIGTERM', onTerm);
  try {
    const report = await runGovernedReleaseDemo({
      scenarios, interactive, log: (line) => console.log(line), ask: rl ? (q) => rl.question(q) : undefined, signal: ending.signal,
    });
    if (endedBy) {
      console.log('\n  Ended early. Everything this run started has been stopped and its temporary files removed. This is not a result.');
      return endedBy === 'SIGINT' ? 130 : 143;
    }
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
  } catch (error) {
    if (!endedBy) throw error;
    console.log('\n  Ended early. Everything this run started has been stopped and its temporary files removed. This is not a result.');
    return endedBy === 'SIGINT' ? 130 : 143;
  } finally {
    process.off('SIGINT', onInt);
    process.off('SIGTERM', onTerm);
    rl?.close();
  }
}
