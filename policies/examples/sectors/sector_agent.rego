# One policy engine for all 16 critical infrastructure sectors.
# Sector rules live in *.yaml. This file never names a sector.
# Output matches the AEGIS-T2A industry templates: decision, reasons, policy_id, rule_ids.
package aegis.sector.agent

import rego.v1

policy_id := "aegis.sector.agent"

sector := data.sectors[input.sector]

tool := sector.tools[input.action.tool]

approvals := object.get(input, ["context", "approvals"], [])

facts := object.get(input, ["context", "facts"], {})

data_classes := object.get(input, ["action", "data_classes"], null)

hosting := object.get(input, ["context", "hosting"], "undeclared")

# --- Deny -------------------------------------------------------------------

deny_rules["unknown-sector"] := "No policy file for this sector" if not sector

deny_rules["kill-switch"] := "Agent is stopped, or the stop state is unknown" if {
	not object.get(input, ["context", "kill_switch"], null) == false
}

deny_rules["agent-not-verified"] := "Agent identity was not verified by the gateway" if {
	not object.get(input, ["actor", "identity_verified"], false) == true
}

deny_rules["prohibited-action"] := reason if {
	reason := sector.prohibited[input.action.tool]
}

deny_rules["tool-not-listed"] := "Tool is not on this sector's allowlist" if {
	sector
	not tool
	not sector.prohibited[input.action.tool]
}

# Direct control of physical equipment is refused even if a sector file lists it by mistake.
deny_rules["control-tier"] := "Agents may not control physical equipment directly" if tool.tier == "control"

deny_rules["data-classes-missing"] := "The call must declare its data classes (use [] for none)" if {
	not is_array(data_classes)
}

deny_rules["data-class-not-allowed"] := sprintf("Data not approved for this tool: %s", [concat(", ", bad)]) if {
	is_array(data_classes)
	tool
	bad := sort([c | some c in data_classes; not c in tool.data])
	count(bad) > 0
}

deny_rules["hosting-not-allowed"] := sprintf("%s may not be processed in hosting '%s'", [concat(", ", bad), hosting]) if {
	is_array(data_classes)
	bad := sort([c | some c in data_classes; some_rule := sector.data_hosting[c]; not hosting in some_rule])
	count(bad) > 0
}

deny_rules["required-fact-missing"] := sprintf("Not confirmed by the gateway: %s", [concat(", ", missing)]) if {
	tool
	missing := sort([f | some f in object.get(tool, "requires", []); not object.get(facts, f, false) == true])
	count(missing) > 0
}

# --- Approval ---------------------------------------------------------------

# Distinct people, holding the right role, who are neither the agent nor the requester.
qualified := {a.id |
	some a in approvals
	a.role == tool.approver
	a.id != input.actor.id
	a.id != object.get(input, ["actor", "requested_by"], "")
}

base_needed := object.get(tool, "approvals", 0)

# Anything that acts after reading outside content needs at least one person.
needed := max([base_needed, 1]) if {
	tool.tier == "act"
	object.get(input, ["context", "untrusted_content"], true) == true
} else := base_needed

require_approval_rules["human-approval"] := sprintf("Needs %d approval(s) from role '%s', has %d", [needed, tool.approver, count(qualified)]) if {
	needed > count(qualified)
}

# --- Allow ------------------------------------------------------------------

allow_rules["listed-tool"] := sprintf("Allowed at tier '%s'", [tool.tier]) if tool.tier in {"read", "draft", "act"}

# --- Precedence: deny > require_approval > allow > default deny ----------------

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

output := {
	"decision": decision,
	"reasons": [matched[id] | some id in rule_ids],
	"policy_id": policy_id,
	"rule_ids": rule_ids,
}
