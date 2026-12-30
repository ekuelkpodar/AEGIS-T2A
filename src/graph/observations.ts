/**
 * Dependency observations imported from an outside source into one tenant's
 * graph (Enterprise M6; docs/enterprise/adr/0006-imported-graph-observations.md).
 *
 * Safe to repeat: the key is tenant, source and the source's own id, so the
 * same observation again changes nothing and a changed one replaces its row.
 * Nothing is deleted by an import. The tenant comes from the caller, never
 * from an observation. Confidence is the source's own statement, kept as
 * text; nothing here works one out. The audit event is written first.
 */
import { observationsFromCloudOntology, observationsFromNetworkDynamics, OutsideSourceError } from './outside-sources.js';
import { readFileSync, statSync } from 'node:fs';
import { z } from 'zod';
import { getAuditLedger } from '../audit/index.js';
import { execute, queryAll, queryOne, transaction } from '../core/database.js';
import { ActorType, EventType } from '../core/types.js';

export const MAX_OBSERVATIONS_PER_IMPORT = 1000;

const serviceName = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/);
const instant = z.string().datetime({ offset: true });
export const ObservationSchema = z.object({
  externalId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/),
  environment: z.enum(['development', 'staging', 'production']),
  from: serviceName,
  to: serviceName,
  relation: z.string().regex(/^[a-z][a-z ]{0,39}$/),
  observedAt: instant,
  validFrom: instant.optional(),
  validUntil: instant.optional(),
  confidence: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9 .%_-]{0,39}$/).optional(),
}).strict().refine((o) => !o.validFrom || !o.validUntil || o.validFrom <= o.validUntil, { message: 'validFrom must not be after validUntil' });
export type ObservationInput = z.infer<typeof ObservationSchema>;

const SourceSchema = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,62}$/);

export interface GraphObservation extends ObservationInput {
  tenantId: string;
  source: string;
  importedBy: string;
  importedAt: string;
}

/**
 * What `GET /tenant/graph/observations` answers, for the API reference. An observation is shown without the
 * tenant (it is the caller's own) and without who on the host imported it; being strict, this refuses an
 * answer that carried either. A test parses the server's real answer with it.
 */
export const ObservationsAnswerSchema = z.object({
  tenantId: z.string(),
  /** The environment asked for, when one was. */
  environment: z.string().optional(),
  readAt: z.string(),
  observations: z.array(z.object({
    source: z.string(),
    externalId: z.string(),
    environment: z.enum(['development', 'staging', 'production']),
    from: z.string(),
    to: z.string(),
    relation: z.string(),
    observedAt: z.string(),
    validFrom: z.string().optional(),
    validUntil: z.string().optional(),
    confidence: z.string().optional(),
    importedAt: z.string(),
    validity: z.enum(['in_window', 'not_yet', 'ended', 'no_window']),
  }).strict()),
  note: z.string(),
}).strict();

export class ObservationImportError extends Error {
  constructor(public readonly code: 'invalid' | 'too_many' | 'duplicate_in_import' | 'unknown_tenant' | 'unreadable_file', message: string) { super(message); }
}

export interface ImportResult { source: string; created: number; updated: number; unchanged: number }

const fromRow = (row: Record<string, unknown>): GraphObservation => ({
  tenantId: row['tenant_id'] as string, source: row['source'] as string, externalId: row['external_id'] as string,
  environment: row['environment'] as ObservationInput['environment'], from: row['from_service'] as string, to: row['to_service'] as string,
  relation: row['relation'] as string, observedAt: row['observed_at'] as string,
  ...(typeof row['valid_from'] === 'string' ? { validFrom: row['valid_from'] } : {}),
  ...(typeof row['valid_until'] === 'string' ? { validUntil: row['valid_until'] } : {}),
  ...(typeof row['confidence'] === 'string' ? { confidence: row['confidence'] } : {}),
  importedBy: row['imported_by'] as string, importedAt: row['imported_at'] as string,
});
const same = (row: GraphObservation, o: ObservationInput): boolean =>
  row.environment === o.environment && row.from === o.from && row.to === o.to && row.relation === o.relation && row.observedAt === o.observedAt
  && row.validFrom === o.validFrom && row.validUntil === o.validUntil && row.confidence === o.confidence;

/**
 * `tenantId` and `by` must come from the caller's authenticated identity. The whole import is checked before
 * anything is written: one bad observation and nothing is stored.
 */
export async function importObservations(input: { tenantId: string; source: string; by: string; observations: unknown[] }, now: Date = new Date()): Promise<ImportResult> {
  const source = SourceSchema.safeParse(input.source);
  if (!source.success) throw new ObservationImportError('invalid', 'The source needs a short lower-case name');
  if (input.observations.length > MAX_OBSERVATIONS_PER_IMPORT) {
    throw new ObservationImportError('too_many', `An import holds at most ${MAX_OBSERVATIONS_PER_IMPORT} observations`);
  }
  const parsed: ObservationInput[] = [];
  const seen = new Set<string>();
  input.observations.forEach((raw, index) => {
    const result = ObservationSchema.safeParse(raw);
    // The observation is not echoed: it is outside data and may hold anything.
    if (!result.success) throw new ObservationImportError('invalid', `Observation ${index + 1} is not valid: ${result.error.issues.map((i) => `${i.path.join('.') || 'observation'}: ${i.message}`).join('; ')}`);
    if (seen.has(result.data.externalId)) throw new ObservationImportError('duplicate_in_import', `Observation ${index + 1} repeats an external id of this import`);
    seen.add(result.data.externalId);
    // Times are kept in one form (UTC), so they compare as text whatever offset the source wrote.
    const utc = (t: string): string => new Date(t).toISOString();
    const o = result.data;
    parsed.push({ ...o, observedAt: utc(o.observedAt), ...(o.validFrom ? { validFrom: utc(o.validFrom) } : {}), ...(o.validUntil ? { validUntil: utc(o.validUntil) } : {}) });
  });

  const at = now.toISOString();
  const counts = { created: 0, updated: 0, unchanged: 0 };
  const plan = parsed.map((o) => {
    const row = queryOne<Record<string, unknown>>('SELECT * FROM graph_observations WHERE tenant_id = ? AND source = ? AND external_id = ?', [input.tenantId, source.data, o.externalId]);
    const kind = !row ? 'created' : same(fromRow(row), o) ? 'unchanged' : 'updated';
    counts[kind] += 1;
    return { o, kind } as const;
  });
  // The ledger first, with the source and the counts and none of the observations.
  await getAuditLedger().record({
    eventType: EventType.GRAPH_OBSERVATIONS_IMPORTED, actorId: input.by, actorType: ActorType.USER, action: 'import_graph_observations',
    inputs: { source: source.data, ...counts }, success: true, tenantId: input.tenantId,
  });
  transaction(() => {
    for (const { o, kind } of plan) {
      if (kind === 'unchanged') continue;
      execute(
        `INSERT INTO graph_observations
           (tenant_id, source, external_id, environment, from_service, to_service, relation, observed_at, valid_from, valid_until, confidence, imported_by, imported_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(tenant_id, source, external_id) DO UPDATE SET
           environment = excluded.environment, from_service = excluded.from_service, to_service = excluded.to_service, relation = excluded.relation,
           observed_at = excluded.observed_at, valid_from = excluded.valid_from, valid_until = excluded.valid_until, confidence = excluded.confidence,
           imported_by = excluded.imported_by, imported_at = excluded.imported_at`,
        [input.tenantId, source.data, o.externalId, o.environment, o.from, o.to, o.relation, o.observedAt, o.validFrom ?? null, o.validUntil ?? null, o.confidence ?? null, input.by, at],
      );
    }
  });
  return { source: source.data, ...counts };
}

export const MAX_IMPORT_FILE_BYTES = 2 * 1024 * 1024;

/**
 * A host operation: import a JSON file of observations (an array, or an object with an `observations` array) into
 * a tenant that has registered principals. The file is outside data: it is size-limited, parsed, and each observation
 * goes through the same checks. A `source` or tenant written in the file is not read; both come from the operator.
 */
/** The outside contracts a file may be read as, by the short name the host operator types. */
export const FILE_CONTRACTS = ['cloud-ontology', 'network-dynamics'] as const;
export type FileContract = typeof FILE_CONTRACTS[number];

export async function importObservationsFile(input: { tenantId: string; source: string; file: string; by: string; contract?: string | undefined }, now: Date = new Date()): Promise<ImportResult> {
  if (input.contract !== undefined && !(FILE_CONTRACTS as readonly string[]).includes(input.contract)) {
    throw new ObservationImportError('invalid', `No such contract; the ones a file may be read as are: ${FILE_CONTRACTS.join(', ')}`);
  }
  if (!queryOne('SELECT 1 AS x FROM governed_principals WHERE tenant_id = ? LIMIT 1', [input.tenantId])) {
    throw new ObservationImportError('unknown_tenant', 'No such tenant in this installation\'s registry');
  }
  let parsed: unknown;
  try {
    if (statSync(input.file).size > MAX_IMPORT_FILE_BYTES) throw new Error('too large');
    parsed = JSON.parse(readFileSync(input.file, 'utf8'));
  } catch {
    throw new ObservationImportError('unreadable_file', `The file could not be read as JSON of at most ${MAX_IMPORT_FILE_BYTES} bytes`);
  }
  if (input.contract !== undefined) {
    let converted: ObservationInput[];
    try {
      converted = input.contract === 'cloud-ontology' ? observationsFromCloudOntology(parsed) : observationsFromNetworkDynamics(parsed);
    } catch (error) {
      if (error instanceof OutsideSourceError) throw new ObservationImportError('invalid', error.message);
      throw error;
    }
    return importObservations({ tenantId: input.tenantId, source: input.source, by: input.by, observations: converted }, now);
  }
  const observations = Array.isArray(parsed) ? parsed : (parsed as { observations?: unknown } | null)?.observations;
  if (!Array.isArray(observations)) throw new ObservationImportError('unreadable_file', 'The file holds no array of observations');
  return importObservations({ tenantId: input.tenantId, source: input.source, by: input.by, observations }, now);
}

/** One tenant's imported observations, in a fixed order. `validity` says where each stands at `now`. */
export function listObservations(tenantId: string, options: { environment?: string | undefined; now?: Date } = {}): (GraphObservation & { validity: 'in_window' | 'not_yet' | 'ended' | 'no_window' })[] {
  const at = (options.now ?? new Date()).toISOString();
  return queryAll<Record<string, unknown>>(
    `SELECT * FROM graph_observations WHERE tenant_id = ? ${options.environment === undefined ? '' : 'AND environment = ?'} ORDER BY environment, from_service, to_service, source, external_id`,
    options.environment === undefined ? [tenantId] : [tenantId, options.environment],
  ).map(fromRow).map((o) => ({
    ...o,
    validity: !o.validFrom && !o.validUntil ? 'no_window' : o.validFrom && at < o.validFrom ? 'not_yet' : o.validUntil && at > o.validUntil ? 'ended' : 'in_window',
  }));
}
