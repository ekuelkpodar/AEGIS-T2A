# ==============================================================================
# AEGIS-T2A app builder policy (Enterprise M3)
#
# Decides whether one build may start. It is asked by POST /build
# (src/api/routes.ts) before the build is recorded as started. A build asks a
# language model for files, writes them to a build directory and, where Docker
# is present, builds and runs them in a container on this machine.
#
# Input (`build`, described by the server; neither the name nor the
# description from the request is part of it):
#   type:        crud | landing | api | dashboard | custom
#   environment: development | test | production (the installation's NODE_ENV)
#   allowed_in_production: the installation's AEGIS_BUILDER_ALLOW_PRODUCTION
#
# Output (`decision`): decision ALLOW | DENY, allow, reason, policy_id,
# policy_revision, rule_id and rule_ids. A denial beats an allow. Anything no
# rule matches is denied.
# ==============================================================================
package aegis.build

import rego.v1

policy_id := "aegis.build"

policy_revision := "2026-12-28.1"

build := object.get(input, "build", {})

types := {"crud", "landing", "api", "dashboard", "custom"}

environments := {"development", "test", "production"}

well_formed if {
	build.type in types
	build.environment in environments
	is_boolean(build.allowed_in_production)
}

# ------------------------------------------------------------------------------
# Deny
# ------------------------------------------------------------------------------

deny_rules contains {
	"id": "build-deny-malformed",
	"priority": 200,
	"reason": "The build is not described in a form this policy can decide",
} if {
	not well_formed
}

deny_rules contains {
	"id": "build-deny-production",
	"priority": 190,
	"reason": "Model-generated code is not built and run on a production installation unless the installation allows it",
} if {
	well_formed
	build.environment == "production"
	build.allowed_in_production == false
}

# ------------------------------------------------------------------------------
# Allow
# ------------------------------------------------------------------------------

allow_rules contains {
	"id": "build-allow-outside-production",
	"priority": 10,
	"reason": "Builds are allowed on an installation that is not in production",
} if {
	well_formed
	build.environment != "production"
}

allow_rules contains {
	"id": "build-allow-production-by-installation",
	"priority": 9,
	"reason": "The installation allows builds in production",
} if {
	well_formed
	build.environment == "production"
	build.allowed_in_production == true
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
	"policy_id": "aegis.build",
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
	{"id": "build-deny-malformed", "tier": "deny", "priority": 200},
	{"id": "build-deny-production", "tier": "deny", "priority": 190},
	{"id": "build-allow-outside-production", "tier": "allow", "priority": 10},
	{"id": "build-allow-production-by-installation", "tier": "allow", "priority": 9},
]
