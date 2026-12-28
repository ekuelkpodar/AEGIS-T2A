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
#   tenant_approved_models: the same kind of list from the policy of the
#             tenant the call is made for; empty when that tenant has set
#             none, or when the call is made for no tenant. It can only
#             narrow what the installation allows.
#   tenant_usage: for a call made for a tenant: tokens_today (the tokens
#             providers have reported for that tenant's calls today, as
#             measured) and daily_limit (the tenant's own limit, or null).
#             Left out when the call is made for no tenant.
#
# Output (`decision`): decision ALLOW | DENY, allow, reason, policy_id,
# policy_revision, rule_id and rule_ids. A denial beats an allow. Anything no
# rule matches is denied.
# ==============================================================================
package aegis.model

import rego.v1

policy_id := "aegis.model"

policy_revision := "2026-12-28.3"

call := object.get(input, "call", {})

approved := object.get(call, "approved_models", [])

tenant_approved := object.get(call, "tenant_approved_models", [])

tenant_usage := object.get(call, "tenant_usage", {"tokens_today": 0, "daily_limit": null})

daily_limit := object.get(tenant_usage, "daily_limit", null)

usage_well_formed if {
	daily_limit == null
}

usage_well_formed if {
	is_number(daily_limit)
	daily_limit >= 0
	is_number(tenant_usage.tokens_today)
	tenant_usage.tokens_today >= 0
}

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
	is_array(tenant_approved)
	every entry in tenant_approved {
		is_string(entry)
	}
	usage_well_formed
}

listed_by_tenant if {
	some entry in tenant_approved
	entry == sprintf("%s:%s", [call.provider, call.model])
}

listed_by_tenant if {
	some entry in tenant_approved
	entry == sprintf("%s:*", [call.provider])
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

deny_rules contains {
	"id": "model-deny-unapproved-by-tenant",
	"priority": 185,
	"reason": "The tenant this call is made for lists its approved models, and this provider and model are not among them",
} if {
	well_formed
	count(tenant_approved) > 0
	not listed_by_tenant
}

# The total is what has been measured so far. The call that takes a tenant
# past its limit is not stopped, because its size is not known beforehand;
# the calls after it are.
deny_rules contains {
	"id": "model-deny-tenant-token-limit",
	"priority": 180,
	"reason": "The tenant this call is made for has reached its daily token limit",
} if {
	well_formed
	is_number(daily_limit)
	tenant_usage.tokens_today >= daily_limit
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
	"policy_revision": "2026-12-28.3",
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
	{"id": "model-deny-unapproved-by-tenant", "tier": "deny", "priority": 185},
	{"id": "model-deny-tenant-token-limit", "tier": "deny", "priority": 180},
	{"id": "model-allow-approved", "tier": "allow", "priority": 10},
	{"id": "model-allow-no-approved-list", "tier": "allow", "priority": 9},
]
