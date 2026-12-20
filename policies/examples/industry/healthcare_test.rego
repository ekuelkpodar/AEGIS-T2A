package aegis.industry.healthcare_test

import rego.v1

import data.aegis.industry.healthcare

base := {
	"actor": {"id": "agent-hc-1", "roles": ["industry_operator"]},
	"action": {
		"id": "healthcare.record.read",
		"risk_level": "medium",
		"compliance": {"frameworks": ["HIPAA"], "contains_phi": false},
	},
	"context": {"minimum_necessary": true, "requires_human_review": false, "approvals": []},
}

out(inp) := o if {
	o := healthcare.output with input as inp
}

test_allow_operator if {
	o := out(base)
	o.decision == "allow"
	o.policy_id == "aegis.industry.healthcare"
	o.rule_ids == ["healthcare-operator"]
}

test_default_deny_without_operator if {
	o := out(object.union(base, {"actor": {"roles": ["reviewer"]}}))
	o.decision == "deny"
	o.rule_ids == ["default-deny"]
}

test_phi_flag_must_be_declared if {
	o := out(json.remove(base, ["action/compliance/contains_phi"]))
	o.decision == "deny"
	o.rule_ids == ["healthcare-phi-flag-missing"]
}

test_hipaa_phi_needs_minimum_necessary if {
	phi := object.union(base, {"action": {"compliance": {"contains_phi": true}}, "context": {"approvals": ["dr-1"]}})
	out(phi).decision == "allow"
	o := out(object.union(phi, {"context": {"minimum_necessary": false}}))
	o.decision == "deny"
	o.rule_ids == ["healthcare-hipaa-minimum-necessary"]
	out(json.remove(phi, ["context/minimum_necessary"])).rule_ids == ["healthcare-hipaa-minimum-necessary"]
}

test_minimum_necessary_only_for_hipaa if {
	inp := object.union(base, {
		"action": {"compliance": {"frameworks": ["gdpr"], "contains_phi": true}},
		"context": {"minimum_necessary": false, "approvals": ["dr-1"]},
	})
	out(inp).decision == "allow"
}

test_critical_needs_reviewer if {
	crit := object.union(base, {"action": {"risk_level": "critical"}})
	o := out(crit)
	o.decision == "deny"
	o.rule_ids == ["healthcare-critical-needs-reviewer"]
	out(object.union(crit, {"actor": {"roles": ["industry_operator", "reviewer"]}})).decision == "allow"
}

# Regression: with no approvals field the PHI approval check was undefined.
test_phi_requires_approval_even_without_approvals_field if {
	inp := json.remove(object.union(base, {"action": {"compliance": {"contains_phi": true}}}), ["context/approvals"])
	o := out(inp)
	o.decision == "require_approval"
	o.rule_ids == ["healthcare-phi-approval"]
}

test_high_risk_human_review if {
	inp := object.union(base, {"action": {"risk_level": "high"}, "context": {"requires_human_review": true}})
	o := out(inp)
	o.decision == "require_approval"
	o.rule_ids == ["healthcare-high-risk-review"]
	out(object.union(inp, {"context": {"requires_human_review": false}})).decision == "allow"
}
