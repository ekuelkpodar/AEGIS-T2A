/**
 * Named operations: calls with a fixed destination (Enterprise M3).
 *
 * The bare `http` adapter can reach any URL the egress allowlist permits,
 * whatever the plan says. A named operation is declared by the installation
 * in a file: one origin, one method, one path template, typed parameters,
 * an effect, and optionally what a successful answer looks like. A step
 * calls it as `op:<id>` and supplies only the declared parameters; it cannot
 * choose the host, the method, the headers or any other part of the path.
 *
 * The destination must also pass the egress guard: the operation narrows
 * what a step may reach, it never widens it.
 */
import { readFileSync, statSync } from 'fs';
import { join } from 'path';
import { getConfig } from '../core/config.js';
import { canonicalJson, sha256 } from '../core/crypto.js';
import { z } from 'zod';
import { AnswerLostError, egressFetch } from './egress.js';
import type { StepConnectorManifest } from './manifests.js';
import type { PlanStep } from '../core/types.js';

export const NAMED_OPERATION_PREFIX = 'op:';
const MAX_OPERATIONS = 200;
const LOOPBACK = new Set(['127.0.0.1', '[::1]', 'localhost']);

const identifier = /^[a-z][a-z0-9_]*$/;
const RESERVED_HEADERS = new Set(['host', 'content-length', 'content-type', 'transfer-encoding', 'connection', 'upgrade', 'te', 'trailer', 'expect']);
const MAX_SECRET_BYTES = 8192;
export const REDACTED_CREDENTIAL = '[REDACTED:credential]';
const ParameterSchema = z.object({
  type: z.enum(['string', 'integer', 'number', 'boolean']),
  in: z.enum(['path', 'query', 'body']),
  required: z.boolean().default(true),
  description: z.string().max(200).optional(),
  /** Strings: a regular expression the whole value must match. */
  pattern: z.string().max(200).optional(),
  maxLength: z.number().int().positive().max(65_536).default(2048),
  enum: z.array(z.string()).min(1).max(100).optional(),
  minimum: z.number().optional(),
  maximum: z.number().optional(),
}).strict();

const OperationSchema = z.object({
  id: z.string().regex(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/, 'must be dotted lower-case identifiers, such as inventory.get_item'),
  description: z.string().min(1).max(300),
  owner: z.string().min(1).max(100),
  origin: z.string(),
  method: z.enum(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']),
  path: z.string().max(500),
  effect: z.enum(['read', 'write']),
  dataClasses: z.array(z.string().min(1).max(64)).max(20).default([]),
  /** The provider deduplicates repeated writes. Stated by whoever declares the operation; not checked here. */
  providerIdempotency: z.boolean().default(false),
  timeoutMs: z.number().int().positive().max(120_000).default(30_000),
  parameters: z.record(z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/), ParameterSchema).default({}),
  /**
   * The secret this operation authenticates with: a name, never a value. The value is the content of the file
   * of that name in AEGIS_CONNECTOR_SECRETS_DIR, read when the operation runs (docs/enterprise/adr/0002).
   */
  credential: z.object({
    secret: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/, 'must be a lower-case name such as orders_api_token'),
    header: z.string().regex(/^[A-Za-z][A-Za-z0-9-]{0,63}$/).default('Authorization'),
    /** A scheme word placed before the value, such as Bearer. */
    scheme: z.string().regex(/^[A-Za-z][A-Za-z0-9-]{0,15}$/).optional(),
  }).strict().optional(),
  /**
   * A 2xx answer counts only if this field of its JSON body has this value (`equals`), or is a list with at
   * least one item (`notEmpty`): the second is for a lookup that answers 200 with an empty list when nothing matches.
   */
  success: z.object({
    field: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/),
    equals: z.union([z.string(), z.number(), z.boolean()]).optional(),
    notEmpty: z.literal(true).optional(),
  }).strict().refine((s) => (s.equals !== undefined) !== (s.notEmpty === true), 'success takes exactly one of equals and notEmpty').optional(),
  /**
   * For a write: a declared read that tells whether this write happened. It is asked when the write was sent
   * and how it ended is not known. `parameters` gives each of the read's parameters the name of the parameter
   * of this write whose value it takes. Only an answer that meets the read's own `success` counts as yes.
   */
  verify: z.object({
    operation: z.string().regex(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/),
    parameters: z.record(z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/), z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/)).default({}),
  }).strict().optional(),
  /**
   * For a write: the field of the answer's JSON body that holds the provider's own reference for what was
   * done (an id, a ticket number). It is kept with the attempt, next to the HTTP status of the answer.
   */
  receipt: z.object({
    field: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/),
  }).strict().optional(),
  /**
   * Headers sent with every request of this operation, the same each time: an API version, an Accept type,
   * a User-Agent. Never a credential: that is `credential`, and its value is not in the declaration.
   */
  headers: z.record(z.string().regex(/^[A-Za-z][A-Za-z0-9-]{0,63}$/), z.string().regex(/^[\x20-\x7E]{1,200}$/, 'must be 1 to 200 printable ASCII characters')).optional(),
}).strict();

/** Headers a declaration may not fix: they carry credentials, or the transport sets them. */
const NOT_FIXED_HEADERS = new Set(['authorization', 'proxy-authorization', 'cookie', 'set-cookie', 'host', 'content-length', 'content-type', 'transfer-encoding', 'connection', 'upgrade', 'te', 'trailer']);
const MAX_FIXED_HEADERS = 10;
/** What is wrong with an operation's fixed headers, or null. */
function headersProblem(op: NamedOperation): string | null {
  const names = Object.keys(op.headers ?? {}).map((name) => name.toLowerCase());
  if (names.length > MAX_FIXED_HEADERS) return `headers has more than ${MAX_FIXED_HEADERS} entries`;
  if (new Set(names).size !== names.length) return 'headers names the same header twice';
  const reserved = names.find((name) => NOT_FIXED_HEADERS.has(name) || RESERVED_HEADERS.has(name) || name === op.credential?.header.toLowerCase());
  return reserved === undefined ? null : `headers must not set ${reserved}: it carries a credential or is set by the transport`;
}

/** The longest provider reference that is kept. */
export const MAX_RECEIPT_REFERENCE = 200;
/** What is kept of a write's answer: its HTTP status, and the provider's reference when one was declared and found. */
export interface ProviderReceipt { status: number; reference: string | null }

const FileSchema = z.object({ operations: z.array(OperationSchema).max(MAX_OPERATIONS) }).strict();

export type NamedOperation = z.infer<typeof OperationSchema>;
type ParameterSpec = z.infer<typeof ParameterSchema>;

/** What is wrong with one operation beyond its shape, or null. */
function problemWith(op: NamedOperation): string | null {
  let origin: URL;
  try { origin = new URL(op.origin); } catch { return 'origin is not a URL'; }
  if (origin.origin !== op.origin) return 'origin must be scheme and host only (and a port if needed), with no path, query or credentials';
  if (origin.protocol !== 'https:' && !(origin.protocol === 'http:' && LOOPBACK.has(origin.hostname))) return 'origin must be https (http only on loopback)';

  if (!op.path.startsWith('/')) return 'path must start with /';
  if (/[?#\\\s]/.test(op.path)) return 'path must not contain ?, #, a backslash or whitespace';
  const segments = op.path.split('/');
  if (segments.some((s) => s === '.' || s === '..')) return 'path must not contain . or .. segments';
  const placeholders: string[] = [];
  for (const segment of segments) {
    const whole = /^\{([^{}]*)\}$/.exec(segment);
    if (whole) placeholders.push(whole[1]!);
    else if (/[{}]/.test(segment)) return 'a path placeholder must be a whole segment, such as /items/{itemId}';
  }
  if (new Set(placeholders).size !== placeholders.length) return 'a path placeholder is used twice';

  const declaredInPath = Object.entries(op.parameters).filter(([, p]) => p.in === 'path').map(([name]) => name);
  for (const name of placeholders) if (!declaredInPath.includes(name)) return `path placeholder {${name}} has no parameter declared in: path`;
  for (const name of declaredInPath) if (!placeholders.includes(name)) return `parameter ${name} is declared in: path but the path has no {${name}}`;

  if (op.effect === 'read' && op.method !== 'GET' && op.method !== 'HEAD') return 'an operation with effect read must use GET or HEAD';
  for (const [name, p] of Object.entries(op.parameters)) {
    if (p.in === 'path' && !p.required) return `parameter ${name}: a path parameter is always required`;
    if (p.in === 'path' && p.type !== 'string' && p.type !== 'integer') return `parameter ${name}: a path parameter must be a string or an integer`;
    if (p.in === 'body' && (op.method === 'GET' || op.method === 'HEAD')) return `parameter ${name}: ${op.method} carries no body`;
    if ((p.pattern !== undefined || p.enum !== undefined) && p.type !== 'string') return `parameter ${name}: pattern and enum are for strings`;
    if ((p.minimum !== undefined || p.maximum !== undefined) && p.type !== 'integer' && p.type !== 'number') return `parameter ${name}: minimum and maximum are for numbers`;
    if (p.pattern !== undefined) { try { new RegExp(p.pattern); } catch { return `parameter ${name}: pattern is not a regular expression`; } }
  }
  if (!identifier.test(op.id.split('.')[0]!)) return 'id is not valid';
  if (op.credential && RESERVED_HEADERS.has(op.credential.header.toLowerCase())) return `credential header ${op.credential.header} is set by the request itself and cannot carry a credential`;
  return null;
}

/** What is wrong with an operation's `verify`, given the other operations of the same declaration, or null. */
function verifyProblem(op: NamedOperation, all: NamedOperation[]): string | null {
  if (!op.verify) return null;
  if (op.effect !== 'write') return 'verify is for an operation with effect write';
  const read = all.find((o) => o.id === op.verify!.operation);
  if (!read) return `verify names ${op.verify.operation}, which is not declared`;
  if (read.effect !== 'read') return `verify names ${read.id}, which is not a read`;
  if (!read.success) return `verify names ${read.id}, which declares no success condition; without one any 2xx answer would count as "it happened"`;
  for (const [name, from] of Object.entries(op.verify.parameters)) {
    const target = read.parameters[name];
    const source = op.parameters[from];
    if (!target) return `verify gives ${read.id} a parameter ${name} that it does not declare`;
    if (!source) return `verify takes ${name} from ${from}, which this operation does not declare`;
    if (source.type !== target.type) return `verify takes ${name} (${target.type}) from ${from} (${source.type})`;
    if (!source.required) return `verify takes ${name} from ${from}, which is not a required parameter`;
  }
  for (const [name, p] of Object.entries(read.parameters)) {
    if (p.required && !(name in op.verify.parameters)) return `verify gives ${read.id} no value for its required parameter ${name}`;
  }
  return null;
}

/** Read and check a declaration. Throws with the operation and the reason; values are not echoed. */
export function parseNamedOperations(input: unknown): NamedOperation[] {
  const parsed = FileSchema.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    const keys = (issue as { keys?: string[] }).keys;
    throw new Error(`Connector operations are not valid at ${issue.path.join('.') || '(root)'}: ${keys?.length ? `unrecognized key(s) ${keys.join(', ')}` : issue.message}`);
  }
  const seen = new Set<string>();
  for (const op of parsed.data.operations) {
    if (seen.has(op.id)) throw new Error(`Connector operation ${op.id} is declared twice`);
    seen.add(op.id);
    const problem = problemWith(op);
    if (problem) throw new Error(`Connector operation ${op.id}: ${problem}`);
  }
  for (const op of parsed.data.operations) {
    const problem = verifyProblem(op, parsed.data.operations) ?? (op.receipt && op.effect !== 'write' ? 'receipt is for an operation with effect write' : null) ?? headersProblem(op);
    if (problem) throw new Error(`Connector operation ${op.id}: ${problem}`);
  }
  return parsed.data.operations;
}

/**
 * The value of a named secret: the content of its file in the secrets directory, less surrounding whitespace.
 * Read on each call and not kept. Errors name the secret, never its value or the file's content.
 */
export function readConnectorSecret(name: string): string {
  const dir = getConfig().connectorSecretsDir;
  if (!dir) throw new Error(`connector secret ${name}: AEGIS_CONNECTOR_SECRETS_DIR is not set`);
  if (!/^[a-z][a-z0-9_]{0,63}$/.test(name)) throw new Error('connector secret: not a valid name');
  const path = join(dir, name);
  let size: number;
  try {
    const stat = statSync(path);
    if (!stat.isFile()) throw new Error('not a file');
    size = stat.size;
  } catch { throw new Error(`connector secret ${name}: no readable file of that name in the secrets directory`); }
  if (size > MAX_SECRET_BYTES) throw new Error(`connector secret ${name}: larger than ${MAX_SECRET_BYTES} bytes`);
  let value: string;
  try { value = readFileSync(path, 'utf8').trim(); } catch { throw new Error(`connector secret ${name}: no readable file of that name in the secrets directory`); }
  if (value === '') throw new Error(`connector secret ${name}: the file is empty`);
  // One header value: nothing that could start another header or is not printable.
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(value)) throw new Error(`connector secret ${name}: the file holds a line break or control character`);
  return value;
}

/** Start-up check: every credential the declarations name can be read now. */
export function checkConnectorSecrets(operations: NamedOperation[]): void {
  for (const op of operations) {
    if (!op.credential) continue;
    try { readConnectorSecret(op.credential.secret); } catch (error) {
      throw new Error(`Connector operation ${op.id}: ${error instanceof Error ? error.message : 'its credential cannot be read'}`);
    }
  }
}

/** Take every occurrence of a credential out of something an endpoint sent back. */
function withoutCredential<T>(value: T, secret: string | null): T {
  if (secret === null) return value;
  if (typeof value === 'string') return value.split(secret).join(REDACTED_CREDENTIAL) as unknown as T;
  if (Array.isArray(value)) return value.map((v) => withoutCredential(v, secret)) as unknown as T;
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [withoutCredential(k, secret), withoutCredential(v, secret)])) as unknown as T;
  }
  return value;
}

export function loadNamedOperationsFile(path: string): NamedOperation[] {
  let raw: string;
  try { raw = readFileSync(path, 'utf8'); } catch { throw new Error(`Connector operations file cannot be read: ${path}`); }
  let json: unknown;
  try { json = JSON.parse(raw); } catch { throw new Error(`Connector operations file is not JSON: ${path}`); }
  return parseNamedOperations(json);
}

function valueSchema(p: ParameterSpec): z.ZodTypeAny {
  let schema: z.ZodTypeAny;
  if (p.type === 'string') {
    let s = z.string().max(p.maxLength);
    if (p.in === 'path') s = s.min(1);
    const whole = p.pattern !== undefined ? new RegExp(`^(?:${p.pattern})$`) : null;
    schema = s.refine((v) => (whole ? whole.test(v) : true), 'does not match the declared pattern')
      .refine((v) => (p.enum ? p.enum.includes(v) : true), 'is not one of the declared values')
      .refine((v) => !(p.in === 'path' && (v === '.' || v === '..')), 'is not a usable path segment');
  } else if (p.type === 'boolean') {
    schema = z.boolean();
  } else {
    let n = p.type === 'integer' ? z.number().int() : z.number().finite();
    if (p.minimum !== undefined) n = n.min(p.minimum);
    if (p.maximum !== undefined) n = n.max(p.maximum);
    schema = n;
  }
  return p.required ? schema : schema.optional();
}

const adapterName = (op: NamedOperation) => `${NAMED_OPERATION_PREFIX}${op.id}`;

function manifestOf(op: NamedOperation): StepConnectorManifest {
  const shape: Record<string, z.ZodTypeAny> = {};
  for (const [name, p] of Object.entries(op.parameters)) shape[name] = valueSchema(p);
  return {
    id: adapterName(op), generic: false, version: '1.0.0', owner: op.owner,
    // Declared by the installation. Nothing here has called its endpoint.
    maturity: 'planned', executionModes: ['live'],
    allowedDestinations: `${op.method} ${op.origin}${op.path}, and only if the egress guard also allows that host`,
    dataClasses: op.dataClasses, requiredScopes: [],
    reconciliation: op.verify
      ? `After a write whose outcome is not known, ${op.verify.operation} is asked; only an answer that meets its success condition counts as the write having happened`
      : op.providerIdempotency ? 'The provider is declared to deduplicate repeated writes; not checked here' : 'None: a request that timed out may or may not have been applied',
    // The name of the secret and where it is sent. Never its value.
    ...(op.credential ? { credential: { secret: op.credential.secret, header: op.credential.header } } : {}),
    verification: !op.success ? 'The answer must be 2xx; the body is not checked'
      : op.success.notEmpty ? `The answer must be 2xx and its ${op.success.field} must be a list with at least one item`
        : `The answer must be 2xx and its ${op.success.field} must equal the declared value`,
    compensation: 'Only what the plan gives as the step\'s compensation action',
    contractTests: [],
    operations: [{
      operationId: op.id, effect: op.effect, providerIdempotency: op.providerIdempotency, timeoutMs: op.timeoutMs, description: op.description,
      parameters: z.object(shape).strict() as unknown as z.ZodType<Record<string, unknown>>,
    }],
    select: () => op.id,
  };
}

// The declared operations of this process. Set once when the executor starts.
let declared = new Map<string, { operation: NamedOperation; manifest: StepConnectorManifest }>();

export function setNamedOperations(operations: NamedOperation[]): void {
  declared = new Map(operations.map((operation) => [adapterName(operation), { operation, manifest: manifestOf(operation) }]));
}
export function listNamedOperations(): NamedOperation[] {
  return [...declared.values()].map((d) => d.operation);
}
/**
 * One value for what an operation sends and where: its whole declaration except the description and the
 * owner. A tenant that enables an operation enables this value; when the declaration changes, so does it.
 */
export function operationDigest(op: NamedOperation): string {
  const { description: _description, owner: _owner, ...sent } = op;
  return sha256(canonicalJson(sent));
}
/** The digest of each operation declared now, by id: from this process, or else from the configured file. */
export function declaredOperationDigests(): Record<string, string> {
  return Object.fromEntries(declaredNow().map((op) => [op.id, operationDigest(op)]));
}
function declaredNow(): NamedOperation[] {
  const operations = listNamedOperations();
  if (operations.length > 0) return operations;
  const file = getConfig().connectorOperationsFile;
  return file ? loadNamedOperationsFile(file) : [];
}
/**
 * What `GET /tenant/operations` answers, for the API reference: each declared operation with whether this
 * tenant has enabled it and reviewed the declaration in force. Fixed headers are as declared and are never a
 * credential. A test parses the server's real answer with it.
 */
export const DeclaredOperationsAnswerSchema = z.object({
  operations: z.array(z.object({
    id: z.string(),
    description: z.string(),
    owner: z.string(),
    effect: z.enum(['read', 'write']),
    method: z.string(),
    origin: z.string(),
    path: z.string(),
    usesCredential: z.boolean(),
    dataClasses: z.array(z.string()),
    parameters: z.array(z.string()),
    digest: z.string(),
    verifiedBy: z.string().nullable(),
    fixedHeaders: z.record(z.string(), z.string()),
    enabled: z.boolean(),
    reviewed: z.boolean(),
  }).strict()),
}).strict();

/**
 * What a person deciding whether to enable an operation needs to see: what it does, where it sends, whether it
 * carries a credential (not which), and the digest that stands for all of that.
 */
export function describeDeclaredOperations(): Array<{
  id: string; description: string; owner: string; effect: 'read' | 'write'; method: string; origin: string; path: string;
  usesCredential: boolean; dataClasses: string[]; parameters: string[]; digest: string;
  /** The declared read that is asked whether this write happened when its outcome is not known, or null. */
  verifiedBy: string | null;
  /** The headers sent with every request of the operation, as declared. Never a credential: a declaration cannot fix one. */
  fixedHeaders: Record<string, string>;
}> {
  return declaredNow().map((op) => ({
    id: op.id, description: op.description, owner: op.owner, effect: op.effect, method: op.method, origin: op.origin, path: op.path,
    usesCredential: op.credential !== undefined, dataClasses: op.dataClasses, parameters: Object.keys(op.parameters).sort(), digest: operationDigest(op),
    verifiedBy: op.verify?.operation ?? null,
    fixedHeaders: { ...(op.headers ?? {}) },
  })).sort((a, b) => a.id.localeCompare(b.id));
}
/** The declaration behind `op:<id>`, exact name only. */
export function namedOperation(toolAdapter: string): NamedOperation | undefined {
  return declared.get(toolAdapter)?.operation;
}
/** The manifest for `op:<id>`, exact name only. */
export function namedManifest(toolAdapter: string): StepConnectorManifest | undefined {
  return declared.get(toolAdapter)?.manifest;
}
export const VERIFY_SUFFIX = '-verify';
/**
 * The read that tells whether this step's write happened: a step of its own, built only from the write's
 * declaration and the write step's parameters. Null when the step is not a named write that declares one.
 * It is run like any other step, through the step gate, which builds it again from the stored plan.
 */
export function verifyStepFor(step: PlanStep): PlanStep | null {
  const write = namedOperation(step.toolAdapter);
  if (!write?.verify) return null;
  const read = declared.get(`${NAMED_OPERATION_PREFIX}${write.verify.operation}`)?.operation;
  if (!read || read.effect !== 'read' || !read.success) return null;
  const parameters: Record<string, unknown> = {};
  for (const [name, from] of Object.entries(write.verify.parameters)) parameters[name] = step.parameters?.[from];
  return {
    stepId: `${step.stepId}${VERIFY_SUFFIX}`, planId: step.planId, sequenceNumber: step.sequenceNumber,
    action: 'verify', description: `Ask ${read.id} whether ${write.id} happened`, toolAdapter: adapterName(read), parameters,
    sideEffect: false, dependencies: [], requiredCapabilities: step.requiredCapabilities, idempotencyKey: `${step.idempotencyKey}${VERIFY_SUFFIX}`,
    estimatedCost: 0, estimatedDuration: 0, riskLevel: step.riskLevel, approvalRequired: step.approvalRequired, timeout: read.timeoutMs,
  };
}
export function isNamedOperationAdapter(toolAdapter: string): boolean {
  return toolAdapter.startsWith(NAMED_OPERATION_PREFIX);
}

/** The request a step's parameters make. The parameters are assumed to have passed the operation's schema. */
export function buildNamedRequest(op: NamedOperation, parameters: Record<string, unknown>): { url: string; method: string; body: string | undefined } {
  const path = op.path.split('/').map((segment) => {
    const whole = /^\{(.+)\}$/.exec(segment);
    return whole ? encodeURIComponent(String(parameters[whole[1]!])) : segment;
  }).join('/');
  const url = new URL(op.origin + path);
  const body: Record<string, unknown> = {};
  for (const [name, p] of Object.entries(op.parameters)) {
    const value = parameters[name];
    if (value === undefined) continue;
    if (p.in === 'query') url.searchParams.set(name, String(value));
    if (p.in === 'body') body[name] = value;
  }
  // Whatever the values were, the request goes to the declared origin and nowhere else.
  if (url.origin !== op.origin) throw new Error(`named operation ${op.id}: the request would leave its declared origin; nothing was sent`);
  const hasBody = Object.values(op.parameters).some((p) => p.in === 'body');
  return { url: url.toString(), method: op.method, body: hasBody ? JSON.stringify(body) : undefined };
}

/** Run a named operation: one request to its fixed destination, through the egress guard. */
export async function runNamedOperation(op: NamedOperation, parameters: Record<string, unknown>): Promise<Record<string, unknown>> {
  const request = buildNamedRequest(op, parameters);
  // The credential is read here, after the gate and the parameter check, and lives only in this call.
  const secret = op.credential ? readConnectorSecret(op.credential.secret) : null;
  // The declared fixed headers first; the content type and the credential are set after them and are never theirs to set.
  const headers: Record<string, string> = { ...(op.headers ?? {}), ...(request.body !== undefined ? { 'Content-Type': 'application/json' } : {}) };
  if (op.credential && secret !== null) headers[op.credential.header] = op.credential.scheme ? `${op.credential.scheme} ${secret}` : secret;
  let response: Awaited<ReturnType<typeof egressFetch>>;
  try {
    response = await egressFetch(request.url, { method: request.method, headers, body: request.body, timeoutMs: op.timeoutMs });
  } catch (error) {
    // Whatever the transport says, the credential is not in what is reported.
    // And an answer lost after the request left stays told apart from a request that never left.
    const message = withoutCredential(error instanceof Error ? error.message : 'the request failed', secret);
    throw error instanceof AnswerLostError ? new AnswerLostError(message) : new Error(message);
  }
  if (response.status < 200 || response.status > 299) {
    throw new Error(`http_status_${response.status}: ${op.id} was answered with HTTP ${response.status}; the step is not complete`);
  }
  let parsedBody: unknown;
  try { parsedBody = JSON.parse(response.body); } catch { parsedBody = response.body; }
  // An endpoint that echoes the credential back does not get it into the step's outputs.
  parsedBody = withoutCredential(parsedBody, secret);

  if (op.success) {
    // A 2xx answer can still say the work was not done. The value found is not repeated in the error.
    let found: unknown = parsedBody;
    for (const key of op.success.field.split('.')) {
      found = found !== null && typeof found === 'object' && !Array.isArray(found) ? (found as Record<string, unknown>)[key] : undefined;
    }
    if (op.success.notEmpty ? !(Array.isArray(found) && found.length > 0) : found !== op.success.equals) {
      throw new Error(`application_error: ${op.id} was answered with HTTP ${response.status}, but ${op.success.field} in its answer is not ${op.success.notEmpty ? 'a list with at least one item' : 'the declared success value'}; the step is not complete`);
    }
  }
  const outputs = { status: response.status, statusText: response.statusText, headers: withoutCredential(response.headers, secret), body: parsedBody, operation: op.id };
  if (!op.receipt) return outputs;
  // The provider's own reference, if the answer has one where it was declared: a short string or a number, nothing else.
  let reference: unknown = parsedBody;
  for (const key of op.receipt.field.split('.')) {
    reference = reference !== null && typeof reference === 'object' && !Array.isArray(reference) ? (reference as Record<string, unknown>)[key] : undefined;
  }
  const kept = typeof reference === 'number' && Number.isFinite(reference) ? String(reference)
    : typeof reference === 'string' && reference.length > 0 && reference.length <= MAX_RECEIPT_REFERENCE ? reference : null;
  const receipt: ProviderReceipt = { status: response.status, reference: kept };
  return { ...outputs, receipt };
}
