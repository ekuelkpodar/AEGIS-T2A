# Finance controls: payments and reconciliation, dual approval for high value.
# Every rule has an id; output.rule_ids names the rules that decided.
package aegis.industry.finance

import rego.v1

policy_id := "aegis.industry.finance"

# A missing approvals list means no approvals, never "skip the check".
approvals := object.get(input, ["context", "approvals"], [])

is_finops if "finance_operator" in input.actor.roles

is_reviewer if "reviewer" in input.actor.roles

is_payment if input.action.id == "finance.payment.execute"

deny_rules["finance-safety-score-missing"] := "Finance action has no numeric safety_score" if {
	not is_number(object.get(input, ["action", "safety_score"], null))
}

deny_rules["finance-low-safety-score"] := "Finance action rejected due to low safety score" if {
	input.action.safety_score < 50
}

deny_rules["finance-payment-amount-missing"] := "Payment has no numeric amount_usd" if {
	is_payment
	not is_number(object.get(input, ["context", "amount_usd"], null))
}

deny_rules["finance-dual-approval-over-100k"] := "Payments above 100000 USD require dual approval" if {
	is_payment
	input.context.amount_usd > 100000
	count(approvals) < 2
}

require_approval_rules["finance-high-risk-approval"] := "High-risk finance action requires at least one approval" if {
	input.action.risk_level == "high"
	count(approvals) < 1
}

require_approval_rules["finance-mid-value-approval"] := "Mid-value payment requires manager approval" if {
	input.context.amount_usd >= 10000
	input.context.amount_usd <= 100000
	count(approvals) < 1
}

allow_rules["finance-operator-and-reviewer"] := "Finance operator and reviewer constraints satisfied" if {
	is_finops
	is_reviewer
}

# =============================================================================
# Decision precedence: deny > require_approval > allow > default deny.
# The deciding tier's rules give `rule_ids` (sorted) and `reasons`.
# =============================================================================

default decision := "deny"

decision := "deny" if {
	count(deny_rules) > 0
} else := "require_approval" if {
	count(require_approval_rules) > 0
} else := "allow" if {
	count(allow_rules) > 0
}

default matched := {"default-deny": "No matching policy path"}

matched := deny_rules if {
	count(deny_rules) > 0
} else := require_approval_rules if {
	count(require_approval_rules) > 0
} else := allow_rules if {
	count(allow_rules) > 0
}

rule_ids := sort(object.keys(matched))

reasons := [matched[id] | some id in rule_ids]

output := {
	"decision": decision,
	"reasons": reasons,
	"policy_id": policy_id,
	"rule_ids": rule_ids,
}
