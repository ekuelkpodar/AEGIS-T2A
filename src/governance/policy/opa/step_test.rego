# Tests for the workflow step policy (step.rego).
package aegis.step_test

import data.aegis.step

s(risk, side_effect, approved) := {
	"step": {"tool_adapter": "http", "action": "do", "side_effect": side_effect, "risk_level": risk},
	"approved": approved,
}

d(inp) := result if {
	result := step.decision with input as inp
}

# ------------------------------------------------------------------------------
# Allowed without approval
# ------------------------------------------------------------------------------

test_low_and_medium_reads_allowed if {
	every risk in ["low", "medium"] {
		r := d(s(risk, false, false))
		r.decision == "ALLOW"
		r.allow == true
		r.rule_id == "step-allow-read"
		r.policy_id == "aegis.step"
		r.policy_revision == step.policy_revision
	}
}

test_low_risk_side_effect_allowed if {
	r := d(s("low", true, false))
	r.decision == "ALLOW"
	r.rule_id == "step-allow-low-risk-side-effect"
}

# ------------------------------------------------------------------------------
# Approval
# ------------------------------------------------------------------------------

test_medium_side_effect_waits_for_approval if {
	r := d(s("medium", true, false))
	r.decision == "AWAIT_APPROVAL"
	r.allow == false
	r.rule_id == "step-approval-medium-side-effect"
}

test_high_risk_waits_for_approval_even_as_a_read if {
	every side_effect in [true, false] {
		r := d(s("high", side_effect, false))
		r.decision == "AWAIT_APPROVAL"
		r.rule_id == "step-approval-high-risk"
	}
}

test_destructive_waits_for_approval if {
	r := d(s("destructive", true, false))
	r.decision == "AWAIT_APPROVAL"
	r.rule_id == "step-approval-destructive"
}

test_recorded_approval_allows if {
	every risk in ["medium", "high", "destructive"] {
		r := d(s(risk, true, true))
		r.decision == "ALLOW"
		r.rule_id == "step-allow-approved"
	}
}

test_only_a_true_approval_counts if {
	every claim in ["true", 1, "yes", null, {"approved": true}] {
		r := d(s("high", true, claim))
		r.decision == "AWAIT_APPROVAL"
	}
	r := d({"step": {"tool_adapter": "http", "side_effect": true, "risk_level": "high"}})
	r.decision == "AWAIT_APPROVAL"
}

test_generic_write_waits_for_approval_whatever_its_risk if {
	every risk in ["low", "medium"] {
		inp := object.union(s(risk, true, false), {"step": {"generic_write": true}})
		r := d(inp)
		r.decision == "AWAIT_APPROVAL"
		"step-approval-generic-write" in r.rule_ids
	}
	low := d(object.union(s("low", true, false), {"step": {"generic_write": true}}))
	low.rule_id == "step-approval-generic-write"
	approved := d(object.union(s("low", true, true), {"step": {"generic_write": true}}))
	approved.decision == "ALLOW"

	# Only a true flag counts, and a write that is not generic is unaffected.
	other := d(object.union(s("low", true, false), {"step": {"generic_write": "true"}}))
	other.rule_id == "step-allow-low-risk-side-effect"
}

test_compensation_is_not_held_for_approval_but_is_still_denied_when_malformed if {
	every risk in ["low", "medium", "high", "destructive"] {
		inp := object.union(s(risk, true, false), {"compensation": true, "step": {"generic_write": true}})
		r := d(inp)
		r.decision == "ALLOW"
		r.rule_id == "step-allow-compensation"
	}

	# Only a true flag counts.
	d(object.union(s("high", true, false), {"compensation": "true"})).decision == "AWAIT_APPROVAL"

	# A deny still dominates.
	bad := d({"compensation": true, "step": {"tool_adapter": "", "side_effect": true, "risk_level": "low"}, "approved": true})
	bad.decision == "DENY"
	bad.rule_id == "step-deny-malformed"
}

# ------------------------------------------------------------------------------
# Deny
# ------------------------------------------------------------------------------

test_malformed_step_denied_even_when_approved if {
	bad := [
		{"step": {"tool_adapter": "http", "side_effect": true, "risk_level": "bogus"}, "approved": true},
		{"step": {"tool_adapter": "http", "side_effect": "yes", "risk_level": "low"}, "approved": true},
		{"step": {"tool_adapter": "", "side_effect": false, "risk_level": "low"}, "approved": true},
		{"step": {"side_effect": false, "risk_level": "low"}, "approved": true},
		{"approved": true},
		{},
	]
	every inp in bad {
		r := d(inp)
		r.decision == "DENY"
		r.allow == false
		r.rule_id == "step-deny-malformed"
		r.rule_ids == ["step-deny-malformed"]
	}
}

test_default_is_deny if {
	r := step.decision with step.tier as {"decision": "ALLOW", "rules": set()}
	r.decision == "DENY"
	r.rule_id == "default-deny"

	# The default names the same revision as the rules.
	r.policy_revision == step.policy_revision
}

# ------------------------------------------------------------------------------
# Catalog: every rule that fires is listed with its tier and priority, and
# priorities are unique (so a tier always has a single top rule).
# ------------------------------------------------------------------------------

grid contains inp if {
	some risk in ["low", "medium", "high", "destructive", "bogus"]
	some side_effect in [true, false]
	some approved in [true, false]
	some generic in [true, false]
	some compensation in [true, false]
	inp := object.union(s(risk, side_effect, approved), {"compensation": compensation, "step": {"generic_write": generic}})
}

fired contains {"id": r.id, "tier": "deny", "priority": r.priority} if {
	some inp in grid
	rules := step.deny_rules with input as inp
	some r in rules
}

fired contains {"id": r.id, "tier": "approval", "priority": r.priority} if {
	some inp in grid
	rules := step.approval_rules with input as inp
	some r in rules
}

fired contains {"id": r.id, "tier": "allow", "priority": r.priority} if {
	some inp in grid
	rules := step.allow_rules with input as inp
	some r in rules
}

test_catalog_matches_rules if {
	catalog_set := {e | some e in step.catalog}
	fired == catalog_set
	count({e.priority | some e in step.catalog}) == count(step.catalog)
}
