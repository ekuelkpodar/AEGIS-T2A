# Compliance control catalog

This directory holds data only. `src/compliance/catalog.ts` loads it, and `npm run catalog:validate` checks it. CI runs the same checks in `tests/compliance/catalog.test.ts`.

- `schema/framework.schema.json`: one schema for every framework catalog.
- `schema/mapping.schema.json`: maps a policy decision (`policy_id` / `rule_id`) to controls.
- `frameworks/<id>.json`: one file per framework, as published. Controls use the publisher's identifiers and titles, and `source` records the document, URL and publication date.
- `mappings/<id>.json`: AEGIS policy-to-control mappings.
- `tested-rules.json`: for each policy rule, the Rego test file of its policy that names its rule id. Written by `npm run catalog:rules -- --write-tested` and checked against the Rego by `npm run catalog:rules`. It shows that a test mentions the rule, nothing more (`docs/enterprise/compliance-claims.md`).
- `sources/`: copies of the publishers' machine-readable files that frameworks are generated from. Generators live in `scripts/catalog/`, and a test checks that each generator rebuilds its framework file byte for byte.

| Framework file | Source | Generator |
|---|---|---|
| `nist-800-171-r2.json` | NIST SP 800-171 Rev. 2 Security Requirements Spreadsheet (`sources/sp800-171r2-security-reqs.xlsx`, dated March 31, 2022) | `scripts/catalog/build_nist_800_171r2.py` |
| `nist-ai-rmf-1.0.json` | Tables 1-4 of NIST AI 100-1 (AI RMF 1.0), as text from `pdftotext -layout` (`sources/NIST.AI.100-1.layout.txt`; the PDF's SHA-256 is in the framework's `source.notes`) | `scripts/catalog/build_nist_ai_rmf_1_0.py` (`--joins` lists each line-break hyphen it removed) |
| `owasp-llm-top10-2025.json` | Entry headings in `2_0_vulns/` of OWASP/www-project-top-10-for-large-language-model-applications at release tag `2024` (2024-11-17). Only ids and titles are reproduced (content is CC BY-SA 4.0) | written by hand (10 entries); the test checks every id and title |
| `owasp-agentic-top10-2026.json` | **Pending verification.** ASI01–ASI10 ids and titles transcribed from Figure 1 of a vendor guide (Palo Alto Networks, 2026-01-07) that reproduces OWASP's list, because OWASP's own PDF could not be retrieved; cross-checked against OWASP's first public draft (only ASI01's name differs). The file's `source.notes` records the guide's SHA-256 and the differences. Replace the source with OWASP's published PDF when available | written by hand (10 entries); the test checks every id and title and the pending-verification note |

Two more checks:
- `npm run catalog:rules` (needs `opa`; also run in CI) reads the rule ids the Rego can emit from `opa parse` output (`src/compliance/rego-rules.ts`). It fails if a rule has no mapping entry or a mapping names a rule that doesn't exist.
- `npm run catalog:gaps [-- --framework <id>] [-- --json]` lists, per framework, the leaf controls that rules map to, with their strongest coverage, and the controls nothing maps to.

A rule that enforces nothing lists no controls and gives an `unmapped_reason`.

Every mapping states its coverage as `implements` (AEGIS enforces it), `supports` (AEGIS produces evidence toward it) or `partial`, with a written rationale. The catalog never claims a control is met; that judgement belongs to the assessor.

Loading fails, listing every problem, on any of these:
- a schema violation
- a file id that differs from its file name
- a duplicate framework, control, alias or `policy_id`/`rule_id` mapping
- an unknown parent or a parent cycle
- a mapping to an unknown framework or control
- any file in `frameworks/` or `mappings/` that is not `.json`

The schema checker (`src/compliance/schema-check.ts`) supports only the keywords these schemas use, and it rejects a schema that uses any other keyword.
