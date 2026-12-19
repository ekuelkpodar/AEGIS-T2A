# Logistics controls: dispatch and route changes with blast-radius limits.
# Every rule has an id; output.rule_ids names the rules that decided.
package aegis.industry.logistics

import rego.v1

policy_id := "aegis.industry.logistics"

is_dispatcher if "dispatcher" in input.actor.roles

is_operator if "industry_operator" in input.actor.roles

deny_rules["logistics-safety-score-missing"] := "Logistics action has no numeric safety_score" if {
	not is_number(object.get(input, ["action", "safety_score"], null))
}

deny_rules["logistics-low-safety-score"] := "Safety score below minimum threshold" if {
	input.action.safety_score < 40
}

deny_rules["logistics-blast-radius-missing"] := "Logistics action has no numeric blast_radius.max_records" if {
	not is_number(object.get(input, ["action", "blast_radius", "max_records"], null))
}

deny_rules["logistics-blast-radius-over-200"] := "Blast radius exceeds logistics policy threshold (max_records > 200)" if {
	input.action.blast_radius.max_records > 200
}

require_approval_rules["logistics-high-risk-approval"] := "High-risk logistics action requires approval" if {
	input.action.risk_level == "high"
}

require_approval_rules["logistics-critical-blast-radius"] := "Critical blast radius requires supervisor sign-off" if {
	input.action.blast_radius.level == "critical"
}

allow_rules["logistics-dispatcher-operator"] := "Dispatcher/operator roles validated for logistics action" if {
	is_operator
	is_dispatcher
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
