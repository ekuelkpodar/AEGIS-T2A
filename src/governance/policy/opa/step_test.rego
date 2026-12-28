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

named(risk, side_effect, approved, uses_credential, trusted) := object.union(s(risk, side_effect, approved), {
	"operation": {"id": "orders.add_note", "uses_credential": uses_credential, "data_classes": [], "owner": "o"},
	"tenant_policy": {"trusted_operations": trusted},
})

test_credentialed_write_waits_unless_the_tenant_trusts_the_operation if {
	held := d(named("low", true, false, true, []))
	held.decision == "AWAIT_APPROVAL"
	held.rule_id == "step-approval-credentialed-write"

	# Another operation's name does not help; this one's does.
	d(named("low", true, false, true, ["orders.cancel"])).decision == "AWAIT_APPROVAL"
	trusted := d(named("low", true, false, true, ["orders.cancel", "orders.add_note"]))
	trusted.decision == "ALLOW"
	trusted.rule_id == "step-allow-low-risk-side-effect"

	# Trust waives only this rule: a high-risk trusted write still waits.
	risky := d(named("high", true, false, true, ["orders.add_note"]))
	risky.decision == "AWAIT_APPROVAL"
	risky.rule_id == "step-approval-high-risk"

	# A recorded approval covers it; a read with a credential, and a write without one, are not held by it.
	d(named("low", true, true, true, [])).decision == "ALLOW"
	d(named("low", false, false, true, [])).rule_id == "step-allow-read"
	d(named("low", true, false, false, [])).rule_id == "step-allow-low-risk-side-effect"

	# Only a true flag counts, and a list that is not a list trusts nothing.
	d(object.union(named("low", true, false, true, []), {"operation": {"uses_credential": "true"}})).decision == "ALLOW"
	d(object.union(named("low", true, false, true, []), {"tenant_policy": {"trusted_operations": "orders.add_note"}})).decision == "AWAIT_APPROVAL"
}

# ------------------------------------------------------------------------------
# Obligations
# ------------------------------------------------------------------------------

test_a_read_may_keep_a_bounded_answer_and_a_write_has_no_such_bound if {
	d(s("low", false, false)).obligations == [{"obligation": "max_output_bytes", "value": 1048576}]
	d(s("low", true, false)).obligations == []
}

test_an_operation_with_a_sensitive_data_class_keeps_only_a_hash if {
	sensitive := object.union(named("low", true, false, false, []), {"operation": {"data_classes": ["inventory", "pii"]}})
	d(sensitive).obligations == [{"obligation": "hash_outputs"}]
	ordinary := object.union(named("low", true, false, false, []), {"operation": {"data_classes": ["inventory"]}})
	d(ordinary).obligations == []

	# Both at once, in a fixed order.
	read := object.union(named("low", false, false, false, []), {"operation": {"data_classes": ["phi"]}})
	d(read).obligations == [{"obligation": "hash_outputs"}, {"obligation": "max_output_bytes", "value": 1048576}]
}

test_only_an_allow_carries_obligations if {
	held := d(s("high", false, false))
	held.decision == "AWAIT_APPROVAL"
	held.obligations == []
	denied := d({"step": {"tool_adapter": "", "side_effect": false, "risk_level": "low"}})
	denied.decision == "DENY"
	denied.obligations == []
	d({}).obligations == []
}

test_obligation_catalog_lists_every_obligation_the_policy_attaches if {
	attached := {o.obligation |
		some inp in grid
		some o in step.obligations with input as inp
	}
	sensitive := {o.obligation |
		some o in step.obligations with input as object.union(named("low", false, false, false, []), {"operation": {"data_classes": ["cui"]}})
	}
	attached | sensitive == {id | some id in step.obligation_catalog}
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

for_tenant(inp, enabled) := object.union(inp, {
	"operation": {"digest": "d1"},
	"tenant_policy": {"scoped": true, "enabled_operations": enabled, "enabled_digests": {id: "d1" | some id in enabled}},
})

test_an_enabled_operation_is_usable_only_as_the_declaration_the_tenant_reviewed if {
	read := for_tenant(named("low", false, false, false, []), ["orders.add_note"])
	d(read).decision == "ALLOW"

	changed := d(object.union(read, {"operation": {"digest": "d2"}}))
	changed.decision == "DENY"
	changed.rule_id == "step-deny-operation-changed"

	# No digest on record, another operation's digest, or no digest for the declaration: not reviewed.
	d(object.union(read, {"tenant_policy": {"enabled_digests": {"orders.add_note": null}}})).rule_id == "step-deny-operation-changed"
	d(json.patch(read, [{"op": "replace", "path": "/tenant_policy/enabled_digests", "value": {"orders.list": "d1"}}])).rule_id == "step-deny-operation-changed"
	d(json.patch(read, [{"op": "replace", "path": "/tenant_policy/enabled_digests", "value": "d1"}])).rule_id == "step-deny-operation-changed"
	d(object.union(read, {"operation": {"digest": null}})).rule_id == "step-deny-operation-changed"
	d(json.patch(read, [{"op": "replace", "path": "/operation/digest", "value": ""}, {"op": "replace", "path": "/tenant_policy/enabled_digests", "value": {"orders.add_note": ""}}])).rule_id == "step-deny-operation-changed"

	# An approval or trust does not stand in for the review.
	d(object.union(for_tenant(named("low", true, true, true, ["orders.add_note"]), ["orders.add_note"]), {"operation": {"digest": "d2"}})).rule_id == "step-deny-operation-changed"

	# Not enabled at all is the other rule; a plan with no tenant is not affected.
	d(object.union(for_tenant(named("low", false, false, false, []), []), {"operation": {"digest": "d2"}})).rule_id == "step-deny-operation-not-enabled"
	d(object.union(named("low", false, false, false, []), {"operation": {"digest": "d2"}})).decision == "ALLOW"
}

test_a_tenants_plan_may_use_a_named_operation_only_when_the_tenant_enabled_it if {
	read := named("low", false, false, false, [])

	# No tenant: the installation's own plans use what the installation declares.
	d(read).decision == "ALLOW"
	d(object.union(read, {"tenant_policy": {"scoped": false, "enabled_operations": []}})).decision == "ALLOW"

	denied := d(for_tenant(read, []))
	denied.decision == "DENY"
	denied.rule_id == "step-deny-operation-not-enabled"
	d(for_tenant(read, ["orders.list"])).rule_id == "step-deny-operation-not-enabled"
	d(for_tenant(read, ["orders.add_note"])).decision == "ALLOW"

	# Trusting an operation does not enable it, and an approval does not either.
	d(object.union(named("low", true, true, true, ["orders.add_note"]), {"tenant_policy": {"scoped": true}})).rule_id == "step-deny-operation-not-enabled"

	# A list or a flag that is not what it should be enables nothing.
	d(for_tenant(read, "orders.add_note")).decision == "DENY"
	d(object.union(read, {"tenant_policy": {"scoped": "false", "enabled_operations": []}})).decision == "DENY"
	d(object.union(read, {"tenant_policy": {"scoped": null}})).decision == "DENY"

	# Enabled, a credentialed write still waits for its approval.
	d(for_tenant(named("low", true, false, true, []), ["orders.add_note"])).rule_id == "step-approval-credentialed-write"

	# A step that is not a named operation is not affected.
	d(object.union(s("low", false, false), {"tenant_policy": {"scoped": true, "enabled_operations": []}})).decision == "ALLOW"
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

grid contains inp if {
	some risk in ["low", "high"]
	some trusted in [[], ["orders.add_note"]]
	inp := named(risk, true, false, true, trusted)
}

grid contains inp if {
	some enabled in [[], ["orders.add_note"]]
	some digest in ["d1", "d2"]
	inp := object.union(for_tenant(named("low", false, false, false, []), enabled), {"operation": {"digest": digest}})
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
