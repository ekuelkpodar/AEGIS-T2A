# Tests for the gateway intent policy (gateway.rego).
package aegis.gateway_test

import data.aegis.gateway

intent(risk, side_effect) := {
	"intent": {
		"risk_level": risk,
		"sensitivity": "internal",
		"side_effect": side_effect,
		"action_type": "query",
		"budget": {"currency": "USD", "limit": 10},
		"approval_required": false,
	},
	"context": {"environment": "development", "user_id": "u1", "user_roles": []},
}

d(inp) := result if {
	result := gateway.decision with input as inp
}

# ------------------------------------------------------------------------------
# Today's outcomes are kept (allow rules make them explicit)
# ------------------------------------------------------------------------------

test_low_risk_read_allowed if {
	r := d(intent("low", false))
	r.decision == "ALLOW"
	r.allow == true
	r.rule_id == "allow-low-risk-read"
	r.policy_id == "aegis.gateway"
}

test_medium_risk_read_allowed if {
	r := d(intent("medium", false))
	r.decision == "ALLOW"
	r.rule_id == "allow-medium-risk-read"
}

test_low_risk_side_effect_allowed if {
	r := d(intent("low", true))
	r.decision == "ALLOW"
	r.rule_id == "allow-low-risk-side-effect"
}

# ------------------------------------------------------------------------------
# Approval rules
# ------------------------------------------------------------------------------

test_destructive_requires_approval if {
	r := d(intent("destructive", false))
	r.decision == "AWAIT_APPROVAL"
	r.allow == false
	r.rule_id == "deny-destructive-without-approval"
}

test_high_risk_requires_approval if {
	r := d(intent("high", false))
	r.decision == "AWAIT_APPROVAL"
	r.rule_id == "deny-high-risk-without-approval"
}

test_medium_side_effect_requires_approval if {
	r := d(intent("medium", true))
	r.decision == "AWAIT_APPROVAL"
	r.rule_id == "require-medium-risk-approval"
}

test_restricted_sensitivity_requires_approval if {
	r := d(object.union(intent("low", false), {"intent": {"sensitivity": "restricted"}}))
	r.decision == "AWAIT_APPROVAL"
	r.rule_id == "deny-restricted-sensitivity-auto"
}

test_production_side_effect_requires_approval if {
	r := d(object.union(intent("low", true), {"context": {"environment": "production"}}))
	r.decision == "AWAIT_APPROVAL"
	r.rule_id == "deny-production-without-approval"
}

test_production_read_not_held if {
	r := d(object.union(intent("low", false), {"context": {"environment": "production"}}))
	r.decision == "ALLOW"
}

test_intent_flag_requires_approval if {
	r := d(object.union(intent("low", false), {"intent": {"approval_required": true}}))
	r.decision == "AWAIT_APPROVAL"
	r.rule_id == "intent-requires-approval"
}

test_approval_tier_lists_all_rules_and_reports_top if {
	inp := object.union(intent("high", true), {
		"intent": {"sensitivity": "restricted"},
		"context": {"environment": "production"},
	})
	r := d(inp)
	r.rule_id == "deny-restricted-sensitivity-auto"
	r.rule_ids == ["deny-high-risk-without-approval", "deny-production-without-approval", "deny-restricted-sensitivity-auto"]
}

# ------------------------------------------------------------------------------
# Deny rules, and deny outranks approval
# ------------------------------------------------------------------------------

test_excessive_cost_denied if {
	r := d(object.union(intent("low", false), {"intent": {"budget": {"limit": 1000.01}}}))
	r.decision == "DENY"
	r.rule_id == "deny-excessive-cost"
	d(object.union(intent("low", false), {"intent": {"budget": {"limit": 1000}}})).decision == "ALLOW"
}

test_deny_outranks_approval if {
	r := d(object.union(intent("destructive", true), {"intent": {"budget": {"limit": 5000}}}))
	r.decision == "DENY"
	r.rule_ids == ["deny-excessive-cost"]
}

test_unknown_risk_level_denied if {
	r := d(intent("catastrophic", false))
	r.decision == "DENY"
	r.rule_id == "deny-malformed-intent"
}

test_missing_fields_denied if {
	every path in [["intent", "risk_level"], ["intent", "side_effect"], ["intent", "budget", "limit"]] {
		r := d(json.remove(intent("low", false), [concat("/", path)]))
		r.rule_id == "deny-malformed-intent"
	}
	d(json.remove(intent("low", false), ["intent"])).rule_id == "deny-malformed-intent"
	d({}).rule_id == "deny-malformed-intent"
}

test_non_boolean_side_effect_denied if {
	d(intent("low", "false")).rule_id == "deny-malformed-intent"
}

# ------------------------------------------------------------------------------
# Default deny is reachable only for well-formed intents no rule covers;
# with the rules above that set is empty, so query the default directly.
# ------------------------------------------------------------------------------

test_default_decision_shape if {
	r := gateway.decision with gateway.tier as {"decision": "ALLOW", "rules": set()}
	r.decision == "DENY"
	r.rule_id == "default-deny"
	r.policy_id == "aegis.gateway"
}

# ------------------------------------------------------------------------------
# Catalog: every rule that fires is listed with its tier and priority, and
# priorities are unique (so a tier always has a single top rule).
# ------------------------------------------------------------------------------

grid contains inp if {
	some risk in ["low", "medium", "high", "destructive", "bogus"]
	some side_effect in [true, false]
	some sensitivity in ["internal", "restricted"]
	some env in ["development", "production"]
	some limit in [10, 5000]
	some flag in [true, false]
	inp := {
		"intent": {
			"risk_level": risk,
			"sensitivity": sensitivity,
			"side_effect": side_effect,
			"budget": {"limit": limit},
			"approval_required": flag,
		},
		"context": {"environment": env},
	}
}

fired contains {"id": r.id, "tier": "deny", "priority": r.priority} if {
	some inp in grid
	rules := gateway.deny_rules with input as inp
	some r in rules
}

fired contains {"id": r.id, "tier": "approval", "priority": r.priority} if {
	some inp in grid
	rules := gateway.approval_rules with input as inp
	some r in rules
}

fired contains {"id": r.id, "tier": "allow", "priority": r.priority} if {
	some inp in grid
	rules := gateway.allow_rules with input as inp
	some r in rules
}

test_catalog_matches_rules if {
	catalog_set := {e | some e in gateway.catalog}
	fired == catalog_set
	count({e.priority | some e in gateway.catalog}) == count(gateway.catalog)
}

test_decisions_name_the_policy_revision if {
	r := d(intent("low", false))
	r.policy_revision == gateway.policy_revision
	fallback := gateway.decision with gateway.tier as {"decision": "ALLOW", "rules": set()}
	fallback.rule_id == "default-deny"
	fallback.policy_revision == gateway.policy_revision
}
