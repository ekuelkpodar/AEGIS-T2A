# Healthcare controls: HIPAA-style PHI safeguards and mandatory approval.
# Every rule has an id; output.rule_ids names the rules that decided.
package aegis.industry.healthcare

import rego.v1

policy_id := "aegis.industry.healthcare"

# A missing approvals list means no approvals, never "skip the check".
approvals := object.get(input, ["context", "approvals"], [])

is_operator if "industry_operator" in input.actor.roles

is_reviewer if "reviewer" in input.actor.roles

hipaa_action if {
	some fw in input.action.compliance.frameworks
	lower(fw) == "hipaa"
}

contains_phi if input.action.compliance.contains_phi == true

deny_rules["healthcare-phi-flag-missing"] := "Healthcare action must declare compliance.contains_phi" if {
	not is_boolean(object.get(input, ["action", "compliance", "contains_phi"], null))
}

deny_rules["healthcare-hipaa-minimum-necessary"] := "HIPAA requires minimum_necessary=true for PHI actions" if {
	hipaa_action
	contains_phi
	not input.context.minimum_necessary == true
}

deny_rules["healthcare-critical-needs-reviewer"] := "Critical healthcare actions require reviewer role" if {
	input.action.risk_level == "critical"
	not is_reviewer
}

require_approval_rules["healthcare-phi-approval"] := "PHI action requires at least one human approval" if {
	contains_phi
	count(approvals) < 1
}

require_approval_rules["healthcare-high-risk-review"] := "High-risk healthcare action flagged for human review" if {
	input.action.risk_level == "high"
	input.context.requires_human_review == true
}

allow_rules["healthcare-operator"] := "Healthcare action satisfies operator and compliance checks" if {
	is_operator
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
