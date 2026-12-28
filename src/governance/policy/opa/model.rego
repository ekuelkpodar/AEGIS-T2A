# ==============================================================================
# AEGIS-T2A model call policy (Enterprise M3, M7)
#
# Decides whether one request may be sent to a language model. It is asked by
# the gate in src/providers/llm/governed.ts before the request is built, for
# intent parsing, planning and the app builder.
#
# Input (`call`, described by the server; no prompt text is part of it):
#   provider: the configured provider's name
#   model:    the model asked for, or "provider-default" when the caller left
#             the choice to the provider
#   purpose:  intent | plan | build
#   approved_models: the installation's list (AEGIS_APPROVED_MODELS), entries
#             "<provider>:<model>" or "<provider>:*"; empty when none is set
#
# Output (`decision`): decision ALLOW | DENY, allow, reason, policy_id,
# policy_revision, rule_id and rule_ids. A denial beats an allow. Anything no
# rule matches is denied.
# ==============================================================================
package aegis.model

import rego.v1

policy_id := "aegis.model"

policy_revision := "2026-12-28.1"

call := object.get(input, "call", {})

approved := object.get(call, "approved_models", [])

purposes := {"intent", "plan", "build"}

well_formed if {
	is_string(call.provider)
	call.provider != ""
	is_string(call.model)
	call.model != ""
	call.purpose in purposes
	is_array(approved)
	every entry in approved {
		is_string(entry)
	}
}

listed if {
	some entry in approved
	entry == sprintf("%s:%s", [call.provider, call.model])
}

listed if {
	some entry in approved
	entry == sprintf("%s:*", [call.provider])
}

# ------------------------------------------------------------------------------
# Deny
# ------------------------------------------------------------------------------

deny_rules contains {
	"id": "model-deny-malformed",
	"priority": 200,
	"reason": "The model call is not described in a form this policy can decide",
} if {
	not well_formed
}

deny_rules contains {
	"id": "model-deny-unapproved",
	"priority": 190,
	"reason": "The installation lists its approved models, and this provider and model are not among them",
} if {
	well_formed
	count(approved) > 0
	not listed
}

# ------------------------------------------------------------------------------
# Allow
# ------------------------------------------------------------------------------

allow_rules contains {
	"id": "model-allow-approved",
	"priority": 10,
	"reason": "The provider and model are on the installation's list of approved models",
} if {
	well_formed
	listed
}

allow_rules contains {
	"id": "model-allow-no-approved-list",
	"priority": 9,
	"reason": "The installation has not listed approved models, so its configured provider is used",
} if {
	well_formed
	count(approved) == 0
}

# ------------------------------------------------------------------------------
# Decision
# ------------------------------------------------------------------------------

tier := {"decision": "DENY", "rules": deny_rules} if {
	count(deny_rules) > 0
} else := {"decision": "ALLOW", "rules": allow_rules} if {
	count(allow_rules) > 0
}

default decision := {
	"decision": "DENY",
	"allow": false,
	"reason": "No matching policy rule found",
	"policy_id": "aegis.model",
	"policy_revision": "2026-12-28.1",
	"rule_id": "default-deny",
	"rule_ids": ["default-deny"],
}

# Priorities are unique, so exactly one rule is the top of its tier.
decision := {
	"decision": tier.decision,
	"allow": tier.decision == "ALLOW",
	"reason": top.reason,
	"policy_id": policy_id,
	"policy_revision": policy_revision,
	"rule_id": top.id,
	"rule_ids": sort([r.id | some r in tier.rules]),
} if {
	some top in tier.rules
	top.priority == max({r.priority | some r in tier.rules})
}

# The rule catalog. test_catalog_matches_rules checks it against what fires.
catalog := [
	{"id": "model-deny-malformed", "tier": "deny", "priority": 200},
	{"id": "model-deny-unapproved", "tier": "deny", "priority": 190},
	{"id": "model-allow-approved", "tier": "allow", "priority": 10},
	{"id": "model-allow-no-approved-list", "tier": "allow", "priority": 9},
]
