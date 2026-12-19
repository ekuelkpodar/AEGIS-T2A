# Industry Policy Templates (Rego)

Starter OPA/Rego templates for common enterprise control patterns.

## Files

- `healthcare.rego`: HIPAA-style PHI safeguards and mandatory approval checks.
- `logistics.rego`: dispatch and route-change controls with blast-radius constraints.
- `finance.rego`: payment/reconciliation controls with dual-approval for high-value actions.

## Expected input contract

```json
{
  "actor": {
    "id": "user-or-agent-id",
    "roles": ["industry_operator", "reviewer"]
  },
  "tenant": {
    "id": "tenant-1"
  },
  "action": {
    "id": "logistics.dispatch.driver.notify",
    "risk_level": "medium",
    "safety_score": 76,
    "blast_radius": {"max_records": 2, "level": "medium"},
    "compliance": {
      "frameworks": ["gdpr"],
      "contains_phi": false,
      "contains_personal_data": true
    }
  },
  "context": {
    "lawful_basis": "legitimate_interest",
    "minimum_necessary": true,
    "amount_usd": 0,
    "requires_human_review": false,
    "approvals": ["manager-1"]
  }
}
```

## Decision contract

Each policy's `output` is:

- `decision`: `allow`, `require_approval`, or `deny`
- `reasons`: explanatory strings, one per deciding rule
- `policy_id`: the package, e.g. `aegis.industry.finance`
- `rule_ids`: the ids of the rules that decided, sorted (`["default-deny"]` when no rule matched). Several rules of the deciding tier can apply at once, so this is a list; WS2 maps each id to framework controls.

Precedence is deny > require_approval > allow > default deny. Only the deciding tier's rules are reported.

Missing input fails closed:

- A missing `context.approvals` counts as no approvals.
- A missing `safety_score` (finance, logistics), `blast_radius.max_records` (logistics), payment `amount_usd` (finance) or `compliance.contains_phi` (healthcare) is a deny with its own rule id.

Before F8, a missing `approvals` field skipped the approval checks. For example, a high-risk 200,000 USD payment with no `approvals` field was allowed.

Every rule is covered by the `*_test.rego` files here, and CI fails below 100% rule coverage:

```bash
opa test --coverage src/governance/policy/opa/ policies/examples/industry/*.rego
```

Example evaluation command:

```bash
opa eval -d policies/examples/industry/healthcare.rego -I -f pretty 'data.aegis.industry.healthcare.output' < input.json
```
