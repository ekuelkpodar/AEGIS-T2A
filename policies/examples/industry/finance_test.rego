package aegis.industry.finance_test

import rego.v1

import data.aegis.industry.finance

base := {
	"actor": {"id": "agent-finance-1", "roles": ["finance_operator", "reviewer"]},
	"action": {"id": "finance.reconcile", "risk_level": "low", "safety_score": 80},
	"context": {"amount_usd": 0, "approvals": []},
}

out(inp) := o if {
	o := finance.output with input as inp
}

test_allow_operator_and_reviewer if {
	o := out(base)
	o.decision == "allow"
	o.policy_id == "aegis.industry.finance"
	o.rule_ids == ["finance-operator-and-reviewer"]
}

test_default_deny_without_roles if {
	o := out(object.union(base, {"actor": {"roles": ["finance_operator"]}}))
	o.decision == "deny"
	o.rule_ids == ["default-deny"]
	o.reasons == ["No matching policy path"]
}

test_low_safety_score_denied if {
	o := out(object.union(base, {"action": {"safety_score": 49}}))
	o.decision == "deny"
	o.rule_ids == ["finance-low-safety-score"]
}

test_missing_safety_score_denied if {
	o := out(json.remove(base, ["action/safety_score"]))
	o.decision == "deny"
	o.rule_ids == ["finance-safety-score-missing"]
}

test_payment_without_amount_denied if {
	inp := json.remove(object.union(base, {"action": {"id": "finance.payment.execute"}}), ["context/amount_usd"])
	o := out(inp)
	o.decision == "deny"
	o.rule_ids == ["finance-payment-amount-missing"]
}

test_dual_approval_over_100k if {
	pay := object.union(base, {"action": {"id": "finance.payment.execute"}, "context": {"amount_usd": 100001, "approvals": ["m1"]}})
	out(pay).rule_ids == ["finance-dual-approval-over-100k"]
	out(object.union(pay, {"context": {"approvals": ["m1", "m2"]}})).decision == "allow"
}

# Regression: with no approvals field the dual-approval check used to be
# undefined and the payment was allowed.
test_missing_approvals_counts_as_none if {
	inp := json.remove(
		object.union(base, {"action": {"id": "finance.payment.execute", "risk_level": "high"}, "context": {"amount_usd": 200000}}),
		["context/approvals"],
	)
	o := out(inp)
	o.decision == "deny"
	o.rule_ids == ["finance-dual-approval-over-100k"]
}

test_high_risk_requires_approval if {
	inp := object.union(base, {"action": {"risk_level": "high"}})
	o := out(inp)
	o.decision == "require_approval"
	o.rule_ids == ["finance-high-risk-approval"]
	out(object.union(inp, {"context": {"approvals": ["m1"]}})).decision == "allow"
}

test_mid_value_requires_approval if {
	every amount in [10000, 50000, 100000] {
		o := out(object.union(base, {"context": {"amount_usd": amount}}))
		o.decision == "require_approval"
		o.rule_ids == ["finance-mid-value-approval"]
	}
	out(object.union(base, {"context": {"amount_usd": 9999}})).decision == "allow"
}

test_deny_outranks_approval_and_lists_all_deny_rules if {
	inp := object.union(base, {
		"action": {"id": "finance.payment.execute", "risk_level": "high", "safety_score": 10},
		"context": {"amount_usd": 500000},
	})
	o := out(inp)
	o.decision == "deny"
	o.rule_ids == ["finance-dual-approval-over-100k", "finance-low-safety-score"]
	count(o.reasons) == 2
}

test_approval_tier_lists_all_its_rules if {
	o := out(object.union(base, {"action": {"risk_level": "high"}, "context": {"amount_usd": 25000}}))
	o.rule_ids == ["finance-high-risk-approval", "finance-mid-value-approval"]
}
