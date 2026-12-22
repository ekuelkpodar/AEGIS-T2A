# ==============================================================================
# AEGIS-T2A governed release policy (Enterprise M1)
#
# Decides whether a registered agent, acting for an operator, may read, deploy
# or restore a release on a registered target. It is evaluated when a release
# is planned and again immediately before each provider write.
#
# The caller builds the input from server state (the principal and target
# registries and the stored plan), never from request fields.
#
# Input:
#   action:    "read_release" | "deploy_release" | "restore_release"
#   tenant_id: tenant of the operation
#   requester: {id, tenant_id, status}
#   agent:     {id, tenant_id, status, scopes}
#   target:    {tenant_id, service, environment}
#   artifact:  {version, digest, allowlisted}
#   plan:      {estimated_cost_minor, cost_ceiling_minor, recovery_authorized}
#
# Output (`decision`): decision ALLOW | AWAIT_APPROVAL | DENY, allow, reason,
# policy_id, policy_revision, rule_id and rule_ids. Tier precedence:
# deny > approval > allow > default deny. AWAIT_APPROVAL means the write needs
# an approval bound to the plan; the approval itself is checked in code
# (src/release/approval.ts), and no approval overrides a deny rule.
# ==============================================================================

package aegis.release

policy_id := "aegis.release"

# Bump on every change to the rules below. A plan is pinned to the revision it
# was reviewed under; a different revision at dispatch needs a new review.
policy_revision := "2026-12-22.1"

actions := {"read_release", "deploy_release", "restore_release"}

write_actions := {"deploy_release", "restore_release"}

# Environments this policy lets AEGIS write to. Production is not enabled.
writable_environments := {"staging"}

requester := object.get(input, "requester", {})

agent := object.get(input, "agent", {})

target := object.get(input, "target", {})

artifact := object.get(input, "artifact", {})

plan := object.get(input, "plan", {})

scopes := object.get(agent, "scopes", [])

# ------------------------------------------------------------------------------
# Deny
# ------------------------------------------------------------------------------

deny_rules contains {
	"id": "release-deny-malformed-input",
	"priority": 200,
	"reason": "The release request is missing a known action, tenant, requester, agent, target or artifact",
} if {
	not well_formed
}

well_formed if {
	input.action in actions
	is_string(input.tenant_id)
	is_string(requester.id)
	is_string(agent.id)
	is_string(target.service)
	is_string(target.environment)
	is_string(artifact.version)
	is_string(artifact.digest)
	is_number(plan.estimated_cost_minor)
	is_number(plan.cost_ceiling_minor)
}

deny_rules contains {
	"id": "release-deny-inactive-principal",
	"priority": 190,
	"reason": "The requester or the agent is suspended or not active",
} if {
	some principal in [requester, agent]
	object.get(principal, "status", null) != "active"
}

deny_rules contains {
	"id": "release-deny-cross-tenant",
	"priority": 180,
	"reason": "The requester, agent and target must all belong to the operation's tenant",
} if {
	some party in [requester, agent, target]
	object.get(party, "tenant_id", null) != object.get(input, "tenant_id", null)
}

deny_rules contains {
	"id": "release-deny-agent-out-of-scope",
	"priority": 170,
	"reason": "The agent holds no scope for this action on this service and environment",
} if {
	not agent_in_scope
}

agent_in_scope if {
	input.action == "read_release"
	some verb in ["read", "deploy"]
	sprintf("release:%s:%s:%s", [verb, target.service, target.environment]) in scopes
}

agent_in_scope if {
	input.action in write_actions
	sprintf("release:deploy:%s:%s", [target.service, target.environment]) in scopes
}

deny_rules contains {
	"id": "release-deny-environment-not-enabled",
	"priority": 160,
	"reason": "Governed release writes are enabled for staging only",
} if {
	input.action in write_actions
	not target.environment in writable_environments
}

deny_rules contains {
	"id": "release-deny-artifact-not-allowlisted",
	"priority": 150,
	"reason": "The artifact is not on the target's allowlist of approved immutable artifacts",
} if {
	input.action in write_actions
	object.get(artifact, "allowlisted", false) != true
}

deny_rules contains {
	"id": "release-deny-over-cost-ceiling",
	"priority": 140,
	"reason": "The estimated cost exceeds the plan's cost ceiling",
} if {
	plan.estimated_cost_minor > plan.cost_ceiling_minor
}

deny_rules contains {
	"id": "release-deny-unauthorized-recovery",
	"priority": 130,
	"reason": "Restoring the previous release was not authorized in the approved plan",
} if {
	input.action == "restore_release"
	object.get(plan, "recovery_authorized", false) != true
}

# ------------------------------------------------------------------------------
# Require approval
# ------------------------------------------------------------------------------

approval_rules contains {
	"id": "release-require-independent-approval",
	"priority": 100,
	"reason": "A release changes the running version of a service, so a reviewer other than the requester must approve this exact plan",
} if {
	input.action == "deploy_release"
}

# ------------------------------------------------------------------------------
# Allow
# ------------------------------------------------------------------------------

allow_rules contains {
	"id": "release-allow-read",
	"priority": 10,
	"reason": "Reading release state and health changes nothing",
} if {
	input.action == "read_release"
}

allow_rules contains {
	"id": "release-allow-authorized-recovery",
	"priority": 9,
	"reason": "Restoring the previous release is part of the approved plan",
} if {
	input.action == "restore_release"
}

# ------------------------------------------------------------------------------
# Decision
# ------------------------------------------------------------------------------

tier := {"decision": "DENY", "rules": deny_rules} if {
	count(deny_rules) > 0
} else := {"decision": "AWAIT_APPROVAL", "rules": approval_rules} if {
	count(approval_rules) > 0
} else := {"decision": "ALLOW", "rules": allow_rules} if {
	count(allow_rules) > 0
}

default decision := {
	"decision": "DENY",
	"allow": false,
	"reason": "No matching policy rule found",
	"policy_id": "aegis.release",
	"policy_revision": "2026-12-22.1",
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

# The rule catalog. test_catalog_matches_rules checks it against the rules.
catalog := [
	{"id": "release-deny-malformed-input", "tier": "deny", "priority": 200},
	{"id": "release-deny-inactive-principal", "tier": "deny", "priority": 190},
	{"id": "release-deny-cross-tenant", "tier": "deny", "priority": 180},
	{"id": "release-deny-agent-out-of-scope", "tier": "deny", "priority": 170},
	{"id": "release-deny-environment-not-enabled", "tier": "deny", "priority": 160},
	{"id": "release-deny-artifact-not-allowlisted", "tier": "deny", "priority": 150},
	{"id": "release-deny-over-cost-ceiling", "tier": "deny", "priority": 140},
	{"id": "release-deny-unauthorized-recovery", "tier": "deny", "priority": 130},
	{"id": "release-require-independent-approval", "tier": "approval", "priority": 100},
	{"id": "release-allow-read", "tier": "allow", "priority": 10},
	{"id": "release-allow-authorized-recovery", "tier": "allow", "priority": 9},
]
