package aegis.industry.logistics_test

import rego.v1

import data.aegis.industry.logistics

base := {
	"actor": {"id": "agent-log-1", "roles": ["industry_operator", "dispatcher"]},
	"action": {
		"id": "logistics.dispatch.driver.notify",
		"risk_level": "medium",
		"safety_score": 76,
		"blast_radius": {"max_records": 2, "level": "medium"},
	},
	"context": {},
}

out(inp) := o if {
	o := logistics.output with input as inp
}

test_allow_dispatcher_operator if {
	o := out(base)
	o.decision == "allow"
	o.policy_id == "aegis.industry.logistics"
	o.rule_ids == ["logistics-dispatcher-operator"]
}

test_default_deny_without_both_roles if {
	o := out(object.union(base, {"actor": {"roles": ["dispatcher"]}}))
	o.decision == "deny"
	o.rule_ids == ["default-deny"]
}

test_low_safety_score_denied if {
	o := out(object.union(base, {"action": {"safety_score": 39}}))
	o.rule_ids == ["logistics-low-safety-score"]
	out(object.union(base, {"action": {"safety_score": 40}})).decision == "allow"
}

test_missing_safety_score_denied if {
	out(json.remove(base, ["action/safety_score"])).rule_ids == ["logistics-safety-score-missing"]
}

test_blast_radius_over_200_denied if {
	o := out(object.union(base, {"action": {"blast_radius": {"max_records": 201}}}))
	o.decision == "deny"
	o.rule_ids == ["logistics-blast-radius-over-200"]
	out(object.union(base, {"action": {"blast_radius": {"max_records": 200}}})).decision == "allow"
}

test_missing_blast_radius_denied if {
	o := out(json.remove(base, ["action/blast_radius"]))
	o.decision == "deny"
	o.rule_ids == ["logistics-blast-radius-missing"]
}

test_high_risk_requires_approval if {
	o := out(object.union(base, {"action": {"risk_level": "high"}}))
	o.decision == "require_approval"
	o.rule_ids == ["logistics-high-risk-approval"]
}

test_critical_blast_radius_requires_signoff if {
	o := out(object.union(base, {"action": {"blast_radius": {"level": "critical"}}}))
	o.decision == "require_approval"
	o.rule_ids == ["logistics-critical-blast-radius"]
}

test_deny_outranks_approval if {
	o := out(object.union(base, {"action": {"risk_level": "high", "safety_score": 5}}))
	o.decision == "deny"
	o.rule_ids == ["logistics-low-safety-score"]
}
