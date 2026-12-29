/**
 * Enterprise M4: a conformance check for declared connector operations.
 *
 * Given a declaration (the content of AEGIS_CONNECTOR_OPERATIONS_FILE), it
 * runs every operation through the real executor, and every write through
 * the native engine, against a loopback stand-in, and reports per operation
 * what held and what did not. The declared origins are replaced by the
 * stand-in's: nothing here contacts a real provider, and credentials are
 * synthetic values in a temporary directory.
 *
 * What it checks is what this application does with a declaration. It says
 * nothing about the provider behind the real origin.
 *
 * The caller has a migrated database configured (DATABASE_PATH).
 */
import { randomUUID } from 'crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { createServer, type IncomingMessage } from 'http';
import type { AddressInfo } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';
import { resetConfig } from '../../src/core/config.js';
import { computePlanChecksum } from '../../src/core/crypto.js';
import { execute, queryAll } from '../../src/core/database.js';
import { generateIntentId, generatePlanId, generateStepId } from '../../src/core/ids.js';
import type { PlanManifest, PlanStep } from '../../src/core/types.js';
import { Executor } from '../../src/executor/index.js';
import { parseNamedOperations, setNamedOperations, type NamedOperation } from '../../src/executor/named-operations.js';
import { WorkflowEngine } from '../../src/workflow/index.js';

export interface ConformanceResult { operation: string; check: string; result: 'pass' | 'fail' | 'skip'; detail: string }

type Seen = { method: string; path: string; query: Record<string, string>; body: string; headers: IncomingMessage['headers'] };
/** What the stand-in does with a request: answer with this status and body, or take it and drop the connection. */
type Answer = { status: number; body: unknown; headers?: Record<string, string> } | 'drop';

const setPath = (target: Record<string, unknown>, dotted: string, value: unknown): Record<string, unknown> => {
  const keys = dotted.split('.');
  let at = target;
  for (const key of keys.slice(0, -1)) at = (at[key] ??= {}) as Record<string, unknown>;
  at[keys[keys.length - 1]!] = value;
  return target;
};
/** A value for the success field that meets the condition, or one that does not. */
const successValue = (op: NamedOperation, meets: boolean, wrong: string): unknown =>
  (op.success!.notEmpty ? (meets ? [{ found: true }] : []) : (meets ? op.success!.equals : wrong));
/** A body that meets the operation's success condition, or one that does not. */
const answerBody = (op: NamedOperation, meets: boolean, wrong: string): Record<string, unknown> =>
  (op.success ? setPath({}, op.success.field, successValue(op, meets, wrong)) : { ok: true });

/** A value each declared parameter accepts, or the name of one for which none was found. */
function exampleParameters(op: NamedOperation): { parameters: Record<string, unknown> } | { missing: string } {
  const parameters: Record<string, unknown> = {};
  for (const [name, p] of Object.entries(op.parameters)) {
    if (p.type === 'boolean') parameters[name] = true;
    else if (p.type === 'integer' || p.type === 'number') parameters[name] = p.minimum ?? (p.maximum !== undefined ? Math.min(1, p.maximum) : 1);
    else {
      const whole = p.pattern !== undefined ? new RegExp(`^(?:${p.pattern})$`) : null;
      // Tried in turn: short names, then the shapes ids commonly take (32 and 40 hex digits, a UUID, digits).
      const found = (p.enum ?? [
        'A-1', 'a1', 'example', '1', 'x', 'A', 'example-0001', 'a@example.com',
        '0123456789abcdef0123456789abcdef', '0123456789abcdef0123456789abcdef01234567', '01234567-89ab-4def-8123-456789abcdef', '1234567890', 'C0123456789',
      ]).find((v) => v.length <= p.maxLength && (!whole || whole.test(v)));
      if (found === undefined) return { missing: name };
      parameters[name] = found;
    }
  }
  return { parameters };
}

const templateSegments = (op: NamedOperation) => op.path.split('/');
const matchesTemplate = (op: NamedOperation, path: string) => {
  const want = templateSegments(op);
  const got = path.split('/');
  return want.length === got.length && want.every((segment, i) => (/^\{.+\}$/.test(segment) ? got[i] !== '' : got[i] === segment));
};

export async function checkOperationConformance(declaration: unknown): Promise<ConformanceResult[]> {
  const declared = parseNamedOperations(declaration);
  const results: ConformanceResult[] = [];
  const seen: Seen[] = [];
  let respond: (request: Seen) => Answer = () => ({ status: 200, body: { ok: true } });

  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://stand-in');
      const request: Seen = { method: req.method ?? '', path: url.pathname, query: Object.fromEntries(url.searchParams), body, headers: req.headers };
      seen.push(request);
      const answer = respond(request);
      if (answer === 'drop') { req.socket.destroy(); return; }
      res.writeHead(answer.status, { 'content-type': 'application/json', ...(answer.headers ?? {}) });
      res.end(JSON.stringify(answer.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  // The same declaration with every origin pointed at the stand-in, and a synthetic value for every secret.
  const local = declared.map((op) => ({ ...op, origin }));
  const scratch = mkdtempSync(join(tmpdir(), 'aegis-conformance-'));
  const secrets: Record<string, string> = {};
  for (const op of local) if (op.credential) secrets[op.credential.secret] ??= `synthetic-${randomUUID()}`;
  for (const [name, value] of Object.entries(secrets)) writeFileSync(join(scratch, name), `${value}\n`, { mode: 0o600 });
  const file = join(scratch, 'operations.json');
  writeFileSync(file, JSON.stringify({ operations: local }));
  const environment = { AEGIS_CONNECTOR_OPERATIONS_FILE: file, AEGIS_CONNECTOR_SECRETS_DIR: scratch, SANDBOX_ALLOW_LOCALHOST: 'true' };
  const before = Object.fromEntries(Object.keys(environment).map((k) => [k, process.env[k]]));
  Object.assign(process.env, environment);
  resetConfig();

  const context = { workflowId: 'wfl_conformance', planId: 'pln_conformance', intentId: 'int_conformance', variables: new Map(), stepOutputs: new Map() };
  const stepOf = (op: NamedOperation, parameters: Record<string, unknown>, over: Partial<PlanStep> = {}): PlanStep => ({
    stepId: generateStepId(), planId: 'pln_conformance', sequenceNumber: 0, action: 'call', description: op.description, toolAdapter: `op:${op.id}`, parameters,
    sideEffect: op.effect === 'write', dependencies: [], requiredCapabilities: [], idempotencyKey: `k-${randomUUID()}`, estimatedCost: 0, estimatedDuration: 1,
    riskLevel: 'low', approvalRequired: false, timeout: 5000, retryPolicy: { maxRetries: 2, backoffMs: 1, backoffMultiplier: 1 }, ...over,
  });
  const holds = (value: unknown, text: string) => JSON.stringify(value ?? null).includes(text);

  try {
    const executor = new Executor({ dlpEnabled: false });
    await executor.initialize();
    const call = async (op: NamedOperation, parameters: Record<string, unknown>, answer: (request: Seen) => Answer, over: Partial<PlanStep> = {}) => {
      seen.length = 0;
      respond = answer;
      const result = await executor.executeStep(stepOf(op, parameters, over), context);
      return { result, requests: [...seen] };
    };
    /** One stored plan of one step, run by the native engine with the executor as it is (no step gate, no policy). */
    const runWorkflow = async (op: NamedOperation, parameters: Record<string, unknown>, answer: (request: Seen) => Answer, over: Partial<PlanStep> = {}) => {
      const now = new Date().toISOString();
      const planId = generatePlanId();
      const intentId = generateIntentId();
      const plan: PlanManifest = {
        planId, intentId, version: 1, createdAt: now, updatedAt: now, steps: [{ ...stepOf(op, parameters, over), planId }],
        totalEstimatedCost: 0, totalEstimatedDuration: 1, riskLevel: 'low', approvalRequired: false, checksum: '',
      };
      plan.checksum = computePlanChecksum(plan);
      execute(
        `INSERT INTO intents (intent_id, user_id, nl_text, typed_intent, risk_level, sensitivity, budget, policy_status, confidence, created_at, updated_at)
         VALUES (?, 'conformance', 'conformance check', '{}', 'low', 'internal', '{}', 'approved', 1, ?, ?)`, [intentId, now, now]);
      execute(
        `INSERT INTO plans (plan_id, intent_id, version, steps, total_estimated_cost, total_estimated_duration, risk_level, approval_required, checksum, created_at, updated_at)
         VALUES (?, ?, 1, ?, 0, 1, 'low', 0, ?, ?, ?)`, [planId, intentId, JSON.stringify(plan.steps), plan.checksum, now, now]);
      const engine = new WorkflowEngine();
      await engine.initialize();
      engine.setStepExecutor((s, c) => executor.executeStep(s, c));
      seen.length = 0;
      respond = answer;
      const workflow = await engine.createWorkflow(plan);
      const state = await engine.startWorkflow(workflow.workflowId, plan);
      const receipts = queryAll<{ provider_receipt: string | null }>('SELECT provider_receipt FROM step_attempts WHERE workflow_id = ? ORDER BY attempt', [workflow.workflowId]).map((a) => a.provider_receipt);
      return { state, requests: [...seen], receipts };
    };

    for (const op of local) {
      const report = (check: string, result: ConformanceResult['result'], detail: string) => results.push({ operation: op.id, check, result, detail });
      /** Run one check; what it returns is why it failed, or null. A check that throws has failed. */
      const check = async (name: string, body: () => Promise<string | null>) => {
        try {
          const problem = await body();
          report(name, problem === null ? 'pass' : 'fail', problem ?? '');
        } catch (error) {
          report(name, 'fail', `the check itself threw: ${error instanceof Error ? error.message : 'unknown error'}`);
        }
      };
      const example = exampleParameters(op);
      if ('missing' in example) {
        report('every check', 'skip', `no example value was found for parameter ${example.missing}; its pattern is not one this check can satisfy`);
        continue;
      }
      const parameters = example.parameters;
      const wrong = `wrong-${randomUUID()}`;
      const fine = (): Answer => ({ status: 200, body: answerBody(op, true, wrong) });
      const isWrite = op.effect === 'write';
      const toThis = (r: Seen) => r.method === op.method && matchesTemplate(op, r.path);

      await check('one request, to the declared destination, carrying only what is declared', async () => {
        const { result, requests } = await call(op, parameters, fine);
        if (result.status !== 'completed') return `the step did not complete: ${result.error}`;
        if (requests.length !== 1) return `${requests.length} requests were sent`;
        const request = requests[0]!;
        if (request.method !== op.method) return `sent as ${request.method}`;
        if (!matchesTemplate(op, request.path)) return `sent to ${request.path}`;
        const inQuery = Object.entries(op.parameters).filter(([, p]) => p.in === 'query').map(([name]) => name).sort();
        if (JSON.stringify(Object.keys(request.query).sort()) !== JSON.stringify(inQuery)) return `query carried ${Object.keys(request.query).sort().join(', ') || 'nothing'}`;
        const inBody = Object.entries(op.parameters).filter(([, p]) => p.in === 'body').map(([name]) => name).sort();
        const sentBody = request.body === '' ? [] : Object.keys(JSON.parse(request.body) as object).sort();
        if (JSON.stringify(sentBody) !== JSON.stringify(inBody)) return `body carried ${sentBody.join(', ') || 'nothing'}`;
        if (!op.credential && (request.headers['authorization'] !== undefined || request.headers['x-api-key'] !== undefined)) return 'a credential header was sent though none is declared';
        return null;
      });

      await check('a parameter that is not declared is refused before anything is sent', async () => {
        const { result, requests } = await call(op, { ...parameters, url: 'https://elsewhere.example/x', method: 'DELETE', headers: { authorization: 'Bearer hunter2' } }, fine);
        if (result.status !== 'failed' || result.errorCode !== 'invalid_parameters') return `the step ended ${result.status} (${result.errorCode ?? 'no code'})`;
        if (requests.length !== 0) return `${requests.length} request(s) were sent`;
        // What the refusal says, not the caller's own inputs, which the result carries back for the audit hash.
        if (holds([result.error, result.outputs], 'elsewhere.example') || holds([result.error, result.outputs], 'hunter2')) return 'the refusal repeats the values it refused';
        return null;
      });

      if (!op.headers) report('the declared fixed headers are sent as declared', 'skip', 'the operation declares no fixed headers');
      else await check('the declared fixed headers are sent as declared', async () => {
        const { requests } = await call(op, parameters, fine);
        const wrongHeader = Object.entries(op.headers!).find(([name, value]) => requests[0]?.headers[name.toLowerCase()] !== value);
        return wrongHeader ? `${wrongHeader[0]} was not sent as declared` : null;
      });

      const pathString = Object.entries(op.parameters).find(([, p]) => p.in === 'path' && p.type === 'string')?.[0];
      if (pathString === undefined) report('a path value cannot leave its segment', 'skip', 'the operation has no string parameter in its path');
      else await check('a path value cannot leave its segment', async () => {
        const { result, requests } = await call(op, { ...parameters, [pathString]: '../../x?y=1#z' }, fine);
        if (result.errorCode === 'invalid_parameters') return requests.length === 0 ? null : 'refused, yet a request was sent';
        return requests.length === 1 && matchesTemplate(op, requests[0]!.path) && Object.keys(requests[0]!.query).every((k) => k in op.parameters)
          ? null : `the value changed where the request went: ${requests.map((r) => r.path).join(', ')}`;
      });

      await check('an answer that is not 2xx fails the step', async () => {
        const { result } = await call(op, parameters, () => ({ status: 500, body: { error: 'down' } }));
        return result.status === 'failed' && result.errorCode !== 'outcome_uncertain' ? null : `the step ended ${result.status} (${result.errorCode ?? 'no code'})`;
      });

      if (!op.success) report('a 2xx answer that does not meet the success condition fails the step', 'skip', 'the operation declares no success condition: any 2xx answer completes it');
      else await check('a 2xx answer that does not meet the success condition fails the step', async () => {
        const { result } = await call(op, parameters, () => ({ status: 200, body: answerBody(op, false, wrong) }));
        if (result.status !== 'failed') return `the step ended ${result.status}`;
        return holds(result, wrong) ? 'the failure repeats the value the provider sent' : null;
      });

      if (!op.credential) report('the credential is sent where declared and is not in what comes back', 'skip', 'the operation declares no credential');
      else await check('the credential is sent where declared and is not in what comes back', async () => {
        const secret = secrets[op.credential!.secret]!;
        const header = op.credential!.header.toLowerCase();
        const expected = op.credential!.scheme ? `${op.credential!.scheme} ${secret}` : secret;
        // A stand-in that sends the credential back, in a header and in the body.
        const echo = (status: number) => (request: Seen): Answer => ({
          status, headers: { 'x-seen-credential': String(request.headers[header] ?? '') },
          body: { ...answerBody(op, true, wrong), youSent: request.headers[header] ?? null },
        });
        const ok = await call(op, parameters, echo(200));
        if (ok.requests[0]?.headers[header] !== expected) return `the ${op.credential!.header} header did not carry the declared credential`;
        if (ok.result.status !== 'completed') return `the step did not complete: ${ok.result.error}`;
        if (holds(ok.result, secret)) return 'the credential is in the step\'s result';
        const denied = await call(op, parameters, echo(401));
        if (denied.result.status !== 'failed') return 'a 401 answer did not fail the step';
        return holds(denied.result, secret) ? 'the credential is in the step\'s failure' : null;
      });

      if (!isWrite) {
        await check('a read whose answer is lost is a failure, not an unknown outcome', async () => {
          const { result } = await call(op, parameters, () => 'drop');
          return result.status === 'failed' && result.errorCode !== 'outcome_uncertain' ? null : `the step ended ${result.status} (${result.errorCode ?? 'no code'})`;
        });
        continue;
      }

      const verify = op.verify ? local.find((o) => o.id === op.verify!.operation)! : null;
      const toVerify = (r: Seen) => verify !== null && r.method === verify.method && matchesTemplate(verify, r.path);
      // Whatever the plan calls the step, the operation is a write.
      for (const labelled of [true, false]) {
        await check(`a write whose answer is lost is sent once and holds the workflow${labelled ? '' : ', also when the plan does not label the step as a write'}`, async () => {
          const { state, requests } = await runWorkflow(op, parameters, (r) => (toVerify(r) ? { status: 200, body: answerBody(verify!, false, wrong) } : 'drop'), { sideEffect: labelled });
          const writes = requests.filter((r) => toThis(r) && !toVerify(r)).length;
          if (writes !== 1) return `the write was sent ${writes} times`;
          if (state.status !== 'paused' || !state.error?.startsWith('outcome_uncertain:')) return `the workflow ended ${state.status}: ${state.error}`;
          if (verify && requests.filter(toVerify).length !== 1) return `the verify read was asked ${requests.filter(toVerify).length} times`;
          return null;
        });
      }

      if (!op.receipt) report('the declared receipt is kept with the attempt, and nothing else of the answer is', 'skip', 'the operation declares no receipt');
      else await check('the declared receipt is kept with the attempt, and nothing else of the answer is', async () => {
        const reference = `ref-${randomUUID()}`;
        const other = `other-${randomUUID()}`;
        const body = setPath({ ...answerBody(op, true, wrong), unrelated: other }, op.receipt!.field, reference);
        // The success condition may share a parent with the receipt: put it back if setting the receipt replaced it.
        if (op.success) setPath(body, op.success.field, successValue(op, true, wrong));
        const { state, receipts } = await runWorkflow(op, parameters, () => ({ status: 200, body }));
        if (state.status !== 'completed') return `the workflow ended ${state.status}: ${state.error}`;
        if (receipts.length !== 1 || receipts[0] === null) return 'no receipt was kept';
        if (receipts[0] !== JSON.stringify({ status: 200, reference })) return 'what was kept is not the status and the declared reference';
        return receipts[0]!.includes(other) ? 'more of the answer was kept than the reference' : null;
      });

      if (!verify) report('the declared verify read can confirm a write whose answer was lost', 'skip', 'the operation declares no verify read: a person settles an unknown outcome');
      else await check('the declared verify read can confirm a write whose answer was lost', async () => {
        const { state, requests } = await runWorkflow(op, parameters, (r) => (toVerify(r) ? { status: 200, body: answerBody(verify, true, wrong) } : 'drop'));
        if (state.status !== 'completed') return `the workflow ended ${state.status}: ${state.error}`;
        const writes = requests.filter((r) => toThis(r) && !toVerify(r)).length;
        return writes === 1 ? null : `the write was sent ${writes} times`;
      });
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    for (const [key, value] of Object.entries(before)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    setNamedOperations([]);
    resetConfig();
    rmSync(scratch, { recursive: true, force: true });
  }
  return results;
}

/** The results as lines, for a report a person reads. */
export function conformanceLines(results: ConformanceResult[]): string[] {
  return results.map((r) => `${r.result.toUpperCase().padEnd(4)} ${r.operation}: ${r.check}${r.detail ? ` (${r.detail})` : ''}`);
}
