# Optional outside sources (Enterprise M6)

Three outside projects could tell AEGIS things it cannot see for itself:
Cloud Ontologies, Network Dynamics Engine and Regulatory Intelligence.
None is installed, connected or authorized here, and nothing in AEGIS
calls any of them.

What exists is **AEGIS's own inbound contract** for each: the shape a
JSON document must have for AEGIS to read it. These are not the other
projects' formats, which this repository has not seen. An exporter on
their side, or a small adapter written by whoever connects one, would
have to produce a document of the contract. Maturity: **fixture only**.

| Source | Contract | Becomes | Fixture |
| --- | --- | --- | --- |
| Cloud Ontologies | `aegis.graph-source.cloud-ontology/v1` | dependency observations in a tenant's graph | `tests/fixtures/graph/cloud-ontology-synthetic.json` |
| Network Dynamics Engine | `aegis.graph-source.network-dynamics/v1` | "connects to" observations, direction unknown | `tests/fixtures/graph/network-dynamics-synthetic.json` |
| Regulatory Intelligence | `aegis.catalog-source.regulatory-intelligence/v1` | a report set against the catalog; nothing stored | `tests/fixtures/graph/regulatory-intelligence-synthetic.json` |

Code: `src/graph/outside-sources.ts`. Tests:
`tests/graph/outside-sources.test.ts`, `tests/graph/observations.test.ts`.

## Rules that hold for all three

- A document names its contract in `contract`. A reader refuses any
  other value, another version included, and says which it takes.
- A field the contract does not name is refused, not ignored. So a
  document cannot carry a tenant, a source name or an authority of its
  own: the tenant and the source name come from the host operator who
  runs the command.
- A refusal names the field and the reason and does not repeat the
  document's values.
- `confidence` is the source's own short statement ("declared by
  owner", "seen 412 times"). A number is refused. AEGIS takes no
  probability from any source and computes none.
- Times carry an offset and are stored in UTC.
- Limits: 500 services with 200 dependencies each, 1000 flows, 500
  notices per document; a file of at most 2 MB; at most 1000
  observations per import.

## Cloud Ontologies: `aegis.graph-source.cloud-ontology/v1`

```json
{
  "contract": "aegis.graph-source.cloud-ontology/v1",
  "generatedAt": "2026-12-22T08:00:00.000Z",
  "services": [
    { "id": "svc-0001", "name": "checkout", "environment": "staging",
      "dependsOn": [
        { "service": "billing-api", "relation": "calls",
          "observedAt": "2026-12-22T07:00:00.000Z", "confidence": "declared by owner" }
      ] }
  ]
}
```

`relation` is one of: calls, reads from, writes to, depends on, uses,
publishes to, subscribes to, consumes, queries. `observedAt`,
`validFrom`, `validUntil` and `confidence` are optional; a dependency
with no `observedAt` takes the document's `generatedAt`. Each dependency
becomes one observation whose id is built from the service's id, the
relation and the other service, so the same document imported twice
changes nothing.

```bash
aegis graph import --tenant tenant-a --source cloud-ontologies \
  --contract cloud-ontology --file catalogue.json
```

## Network Dynamics Engine: `aegis.graph-source.network-dynamics/v1`

```json
{
  "contract": "aegis.graph-source.network-dynamics/v1",
  "windowStart": "2026-12-21T00:00:00.000Z",
  "windowEnd": "2026-12-22T00:00:00.000Z",
  "flows": [
    { "id": "flow-17", "environment": "staging", "from": "fraud-scorer", "to": "billing-api",
      "lastSeenAt": "2026-12-21T23:10:00.000Z", "confidence": "seen 412 times" }
  ]
}
```

Each flow becomes an observation with the relation **connects to**. Who
opened a connection does not say which side relies on which, so the
graph follows such a link in both directions and marks it as of unknown
direction. The measuring window is not made into a validity window: a
flow seen then is not known to have stopped since. Its age shows as
stale in the usual way.

```bash
aegis graph import --tenant tenant-a --source network-dynamics \
  --contract network-dynamics --file flows.json
```

## Regulatory Intelligence: `aegis.catalog-source.regulatory-intelligence/v1`

```json
{
  "contract": "aegis.catalog-source.regulatory-intelligence/v1",
  "generatedAt": "2026-12-22T08:00:00.000Z",
  "notices": [
    { "id": "n-2", "framework": "nist-800-171-r2", "version": "Revision 3",
      "publishedAt": "2026-12-01T00:00:00.000Z", "kind": "revised" }
  ]
}
```

`kind` is published, revised, withdrawn or draft. The graph has no place
for a notice, so it is not imported. `aegis graph notices --file
notices.json` sets each notice beside the catalog's framework of the
same id and says one of: the same version text, a different version
text, or no such framework in the catalog. That is a comparison of text
and nothing more. It changes nothing in the catalog, its mappings or
any claim about a control, and it is not a finding that anything is out
of date: a person reads the source and updates the catalog. The fixture's
notices are synthetic and say nothing about any real publication.

## What is not here

- No connection to any of the three, no schedule, no credentials.
- No check that a document really came from the source it is imported
  under: the host operator vouches for the file. Signed documents would
  need a decision about keys.
- Notices are not stored and not shown in the console.
- Who in a tenant may import is still the owner's decision; today only
  the host operator can.
