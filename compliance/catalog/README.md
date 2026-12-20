# Compliance control catalog

This directory holds data only. `src/compliance/catalog.ts` loads it, and `npm run catalog:validate` checks it. CI runs the same checks in `tests/compliance/catalog.test.ts`.

- `schema/framework.schema.json`: one schema for every framework catalog.
- `schema/mapping.schema.json`: maps a policy decision (`policy_id` / `rule_id`) to controls.
- `frameworks/<id>.json`: one file per framework, as published. Controls use the publisher's identifiers and titles, and `source` records the document, URL and publication date.
- `mappings/<id>.json`: AEGIS policy-to-control mappings.

Every mapping states its coverage as `implements` (AEGIS enforces it), `supports` (AEGIS produces evidence toward it) or `partial`, with a written rationale. The catalog never claims a control is met; that judgement belongs to the assessor.

Loading fails, listing every problem, on any of these:
- a schema violation
- a file id that differs from its file name
- a duplicate framework, control, alias or `policy_id`/`rule_id` mapping
- an unknown parent or a parent cycle
- a mapping to an unknown framework or control
- any file in `frameworks/` or `mappings/` that is not `.json`

The schema checker (`src/compliance/schema-check.ts`) supports only the keywords these schemas use, and it rejects a schema that uses any other keyword.
