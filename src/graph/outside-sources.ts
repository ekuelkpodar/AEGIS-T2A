/**
 * Optional interfaces for three outside sources (Enterprise M6): Cloud
 * Ontologies, Network Dynamics Engine and Regulatory Intelligence.
 *
 * These are AEGIS's own inbound contracts: what a document must look like
 * for AEGIS to read it. They are not the other projects' own formats, which
 * this code has not seen; an exporter or adapter on their side would have to
 * produce these. Nothing here assumes those projects are installed,
 * connected or authorized: each reader takes a document that someone hands
 * it, calls nothing over the network, and refuses a document of another
 * contract or version by name. No probability is taken from any of them: a
 * stated confidence is kept as the source's words.
 *
 * Documented in docs/enterprise/outside-sources.md.
 */
import { z } from 'zod';
import type { Catalog } from '../compliance/catalog.js';
import type { ObservationInput } from './observations.js';

export const CLOUD_ONTOLOGY_CONTRACT = 'aegis.graph-source.cloud-ontology/v1';
export const NETWORK_DYNAMICS_CONTRACT = 'aegis.graph-source.network-dynamics/v1';
export const REGULATORY_INTELLIGENCE_CONTRACT = 'aegis.catalog-source.regulatory-intelligence/v1';
export const OUTSIDE_CONTRACTS = [CLOUD_ONTOLOGY_CONTRACT, NETWORK_DYNAMICS_CONTRACT, REGULATORY_INTELLIGENCE_CONTRACT] as const;

export class OutsideSourceError extends Error {
  constructor(public readonly code: 'wrong_contract' | 'invalid', message: string) { super(message); }
}

const service = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/);
const environment = z.enum(['development', 'staging', 'production']);
const instant = z.string().datetime({ offset: true });
const externalId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/);
const stated = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9 .%_-]{0,39}$/);

/** The document names its contract; anything else, another version included, is refused before it is read further. */
function expectContract(document: unknown, contract: string): void {
  const named = (document as { contract?: unknown } | null)?.contract;
  if (named !== contract) {
    const shown = typeof named === 'string' ? JSON.stringify(named.slice(0, 80)) : 'none';
    throw new OutsideSourceError('wrong_contract', `This reader takes ${contract}; the document names ${shown}`);
  }
}
function parse<T>(schema: z.ZodType<T>, document: unknown): T {
  const result = schema.safeParse(document);
  // Field paths and reasons only: the document is outside data and is not echoed.
  if (!result.success) throw new OutsideSourceError('invalid', `The document does not fit its contract: ${result.error.issues.slice(0, 5).map((i) => `${i.path.join('.') || 'document'}: ${i.message}`).join('; ')}`);
  return result.data;
}

// ---------------------------------------------------------------------------
// Cloud Ontologies: services and the dependencies a catalogue declares for them
// ---------------------------------------------------------------------------
const CloudOntologySchema = z.object({
  contract: z.literal(CLOUD_ONTOLOGY_CONTRACT),
  generatedAt: instant,
  services: z.array(z.object({
    id: externalId,
    name: service,
    environment,
    dependsOn: z.array(z.object({
      service,
      relation: z.enum(['calls', 'reads from', 'writes to', 'depends on', 'uses', 'publishes to', 'subscribes to', 'consumes', 'queries']),
      observedAt: instant.optional(),
      validFrom: instant.optional(),
      validUntil: instant.optional(),
      confidence: stated.optional(),
    }).strict()).max(200),
  }).strict()).max(500),
}).strict();

/** A catalogue's declared dependencies as observations. One with no observed time of its own takes the document's. */
export function observationsFromCloudOntology(document: unknown): ObservationInput[] {
  expectContract(document, CLOUD_ONTOLOGY_CONTRACT);
  const doc = parse(CloudOntologySchema, document);
  return doc.services.flatMap((s) => s.dependsOn.map((d) => ({
    externalId: `${s.id}/${d.relation.replace(/ /g, '-')}/${d.service}`,
    environment: s.environment, from: s.name, to: d.service, relation: d.relation, observedAt: d.observedAt ?? doc.generatedAt,
    ...(d.validFrom ? { validFrom: d.validFrom } : {}), ...(d.validUntil ? { validUntil: d.validUntil } : {}), ...(d.confidence ? { confidence: d.confidence } : {}),
  })));
}

// ---------------------------------------------------------------------------
// Network Dynamics Engine: connections seen between services over a window
// ---------------------------------------------------------------------------
const NetworkDynamicsSchema = z.object({
  contract: z.literal(NETWORK_DYNAMICS_CONTRACT),
  windowStart: instant,
  windowEnd: instant,
  flows: z.array(z.object({
    id: externalId,
    environment,
    from: service,
    to: service,
    lastSeenAt: instant,
    confidence: stated.optional(),
  }).strict()).max(1000),
}).strict().refine((d) => Date.parse(d.windowStart) <= Date.parse(d.windowEnd), { message: 'windowStart must not be after windowEnd' });

/** What an observation of a connection is called. A connection seen is not a statement of which side relies on which. */
export const CONNECTION_RELATION = 'connects to';

/**
 * Connections seen on the network as observations. The relation is "connects to", which the graph follows in
 * both directions and marks as of unknown direction: who opened a connection does not say who depends on whom.
 * No validity window is set from the measuring window: a flow seen then is not known to have stopped since.
 */
export function observationsFromNetworkDynamics(document: unknown): ObservationInput[] {
  expectContract(document, NETWORK_DYNAMICS_CONTRACT);
  const doc = parse(NetworkDynamicsSchema, document);
  return doc.flows.map((f) => ({
    externalId: f.id, environment: f.environment, from: f.from, to: f.to, relation: CONNECTION_RELATION, observedAt: f.lastSeenAt,
    ...(f.confidence ? { confidence: f.confidence } : {}),
  }));
}

// ---------------------------------------------------------------------------
// Regulatory Intelligence: notices that a framework was published or revised
// ---------------------------------------------------------------------------
const RegulatoryIntelligenceSchema = z.object({
  contract: z.literal(REGULATORY_INTELLIGENCE_CONTRACT),
  generatedAt: instant,
  notices: z.array(z.object({
    id: externalId,
    framework: z.string().regex(/^[a-z0-9][a-z0-9.-]{0,62}$/),
    version: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,39}$/),
    publishedAt: instant,
    kind: z.enum(['published', 'revised', 'withdrawn', 'draft']),
  }).strict()).max(500),
}).strict();

export interface NoticeAgainstCatalog {
  noticeId: string;
  framework: string;
  kind: 'published' | 'revised' | 'withdrawn' | 'draft';
  noticeVersion: string;
  publishedAt: string;
  /** Null: the catalog holds no framework of this id, so there is nothing to compare. */
  catalogVersion: string | null;
  standing: 'same_version' | 'different_version' | 'not_in_catalog';
}
export interface RegulatoryNoticesReport {
  contract: typeof REGULATORY_INTELLIGENCE_CONTRACT;
  generatedAt: string;
  notices: NoticeAgainstCatalog[];
  /** Always: this report changes nothing in the catalog and decides nothing about a control. */
  note: string;
}
export const REGULATORY_NOTE =
  'A notice is an outside source\'s statement that a framework changed. It is compared with the catalog by id and version text only. '
  + 'Nothing in the catalog, its mappings or any claim about a control is changed by it; a person reads the source and updates the catalog.';

/** The graph has no place for a notice. It is set against the catalog's frameworks, for a person to read. */
export function regulatoryNoticesAgainstCatalog(document: unknown, catalog: Pick<Catalog, 'getFramework'>): RegulatoryNoticesReport {
  expectContract(document, REGULATORY_INTELLIGENCE_CONTRACT);
  const doc = parse(RegulatoryIntelligenceSchema, document);
  return {
    contract: REGULATORY_INTELLIGENCE_CONTRACT, generatedAt: new Date(doc.generatedAt).toISOString(),
    notices: doc.notices.map((n) => {
      const held = catalog.getFramework(n.framework);
      return {
        noticeId: n.id, framework: n.framework, kind: n.kind, noticeVersion: n.version, publishedAt: new Date(n.publishedAt).toISOString(),
        catalogVersion: held?.version ?? null,
        standing: !held ? 'not_in_catalog' as const : held.version === n.version ? 'same_version' as const : 'different_version' as const,
      };
    }),
    note: REGULATORY_NOTE,
  };
}
