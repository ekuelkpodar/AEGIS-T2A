# ==============================================================================
# AEGIS-T2A governed release policy (Enterprise M1)
#
# Decides whether a registered agent, acting for an operator, may read, deploy
# or restore a release on a registered target. It is evaluated when a release
# is planned and again immediately before each provider write.
#
# Who the requester and agent are, what the agent may do and what the target
# allows are NOT taken from the input. The input names them by id, and this
# policy looks them up in the tenant's registry, which the release service
# publishes to OPA as data (src/release/registry-publication.ts). A field such
# as input.agent.scopes is ignored.
#
# Input:
#   action:          "read_release" | "deploy_release" | "restore_release"
#   tenant_id:       tenant of the operation
#   requester_id:    registered user asking for the release
#   agent_id:        registered agent acting for the requester
#   target:          {project, service, environment}
#   artifact:        {version, digest}
#   plan:            {estimated_cost_minor, cost_ceiling_minor, recovery_authorized}
#   registry_digest: digest of the tenant registry the caller read from its database
#
# Data (data.aegis_registry.tenants[tenant_id]):
#   digest:        digest of this snapshot
#   tenant_status: "active" | "suspended"
#   principals:    {id: {kind, status, scopes, delegators, roles}}; agents also {lifecycle, governance, grants}
#   targets:       {"project/service/environment": {allowed_artifacts: [{version, digest}]}}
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
policy_revision := "2026-12-27.3"

actions := {"read_release", "deploy_release", "restore_release"}

write_actions := {"deploy_release", "restore_release"}

# Environments this policy lets AEGIS write to. Production is not enabled.
writable_environments := {"staging"}

# The tenant's registry as published to OPA. Empty when nothing was published.
default registry := {}

registry := data.aegis_registry.tenants[input.tenant_id]

principals := object.get(registry, "principals", {})

# Looked up by id. A principal of another tenant is not in this registry, so it comes back empty.
requester := object.get(principals, object.get(input, "requester_id", ""), {})

agent := object.get(principals, object.get(input, "agent_id", ""), {})

target := object.get(input, "target", {})

target_key := sprintf("%s/%s/%s", [
	object.get(target, "project", ""),
	object.get(target, "service", ""),
	object.get(target, "environment", ""),
])

registered_target := object.get(object.get(registry, "targets", {}), target_key, null)

artifact := object.get(input, "artifact", {})

plan := object.get(input, "plan", {})

scopes := object.get(agent, "scopes", [])

# ------------------------------------------------------------------------------
# Deny
# ------------------------------------------------------------------------------

deny_rules contains {
	"id": "release-deny-malformed-input",
	"priority": 200,
	"reason": "The release request is missing a known action, tenant, requester id, agent id, target or artifact",
} if {
	not well_formed
}

well_formed if {
	input.action in actions
	is_string(input.tenant_id)
	is_string(input.requester_id)
	is_string(input.agent_id)
	is_string(input.registry_digest)
	is_string(target.project)
	is_string(target.service)
	is_string(target.environment)
	is_string(artifact.version)
	is_string(artifact.digest)
	is_number(plan.estimated_cost_minor)
	is_number(plan.cost_ceiling_minor)
}

deny_rules contains {
	"id": "release-deny-registry-not-current",
	"priority": 195,
	"reason": "The tenant registry held by the policy engine is not the one the release service read, so no decision is made on it",
} if {
	object.get(registry, "digest", null) != object.get(input, "registry_digest", "")
}

deny_rules contains {
	"id": "release-deny-tenant-suspended",
	"priority": 192,
	"reason": "The tenant is suspended",
} if {
	object.get(registry, "tenant_status", null) != "active"
}

# The tenant's own limits. They can only add denials.
tenant_policy := object.get(registry, "policy", {})

deny_rules contains {
	"id": "release-deny-tenant-freeze",
	"priority": 191,
	"reason": "The tenant has frozen releases; recovery of a failed release is still allowed",
} if {
	input.action == "deploy_release"
	object.get(tenant_policy, "release_freeze", false) == true
}

deny_rules contains {
	"id": "release-deny-over-tenant-cost-limit",
	"priority": 141,
	"reason": "The release's cost ceiling is above the limit the tenant has set",
} if {
	input.action in write_actions
	limit := object.get(tenant_policy, "max_cost_ceiling_minor", null)
	is_number(limit)
	plan.cost_ceiling_minor > limit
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
	"id": "release-deny-agent-not-approved",
	"priority": 188,
	"reason": "The agent is not an approved, activated agent that AEGIS governs",
} if {
	not agent_may_act
}

agent_may_act if {
	agent.lifecycle == "active"
	agent.governance == "governed"
}

deny_rules contains {
	"id": "release-deny-cross-tenant",
	"priority": 180,
	"reason": "The requester, agent and target must all be registered in the operation's tenant, the requester as a user and the agent as an agent",
} if {
	not all_registered
}

all_registered if {
	requester.kind == "user"
	agent.kind == "agent"
	registered_target != null
}

deny_rules contains {
	"id": "release-deny-delegation-missing",
	"priority": 175,
	"reason": "The requester is not one of the agent's delegators and holds no live delegation grant for this action on this target",
} if {
	not requester_may_use_agent
}

# As one of the agent's delegators.
requester_may_use_agent if {
	input.requester_id in object.get(agent, "delegators", [])
}

# Under a delegation grant. The registry publishes, per grantee, only what a grant gives right now:
# already narrowed by every grant above it and by the agent's own scopes, and dropped once any link
# has expired or been revoked.
requester_may_use_agent if {
	granted := object.get(object.get(agent, "grants", {}), input.requester_id, [])
	some scope in needed_scopes
	scope in granted
}

needed_scopes contains sprintf("release:deploy:%s:%s", [target.service, target.environment])

needed_scopes contains sprintf("release:read:%s:%s", [target.service, target.environment]) if {
	input.action == "read_release"
}

deny_rules contains {
	"id": "release-deny-requester-role-missing",
	"priority": 172,
	"reason": "The requester does not hold the operator role in the tenant registry, which a change to a release target needs",
} if {
	input.action in write_actions
	not requester_is_operator
}

requester_is_operator if {
	some role in object.get(requester, "roles", [])
	role in {"operator", "admin"}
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
	not artifact_allowlisted
}

artifact_allowlisted if {
	some allowed in object.get(registered_target, "allowed_artifacts", [])
	allowed.version == artifact.version
	allowed.digest == artifact.digest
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
	"policy_revision": "2026-12-27.3",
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
	{"id": "release-deny-registry-not-current", "tier": "deny", "priority": 195},
	{"id": "release-deny-tenant-suspended", "tier": "deny", "priority": 192},
	{"id": "release-deny-tenant-freeze", "tier": "deny", "priority": 191},
	{"id": "release-deny-inactive-principal", "tier": "deny", "priority": 190},
	{"id": "release-deny-agent-not-approved", "tier": "deny", "priority": 188},
	{"id": "release-deny-cross-tenant", "tier": "deny", "priority": 180},
	{"id": "release-deny-delegation-missing", "tier": "deny", "priority": 175},
	{"id": "release-deny-requester-role-missing", "tier": "deny", "priority": 172},
	{"id": "release-deny-agent-out-of-scope", "tier": "deny", "priority": 170},
	{"id": "release-deny-environment-not-enabled", "tier": "deny", "priority": 160},
	{"id": "release-deny-artifact-not-allowlisted", "tier": "deny", "priority": 150},
	{"id": "release-deny-over-tenant-cost-limit", "tier": "deny", "priority": 141},
	{"id": "release-deny-over-cost-ceiling", "tier": "deny", "priority": 140},
	{"id": "release-deny-unauthorized-recovery", "tier": "deny", "priority": 130},
	{"id": "release-require-independent-approval", "tier": "approval", "priority": 100},
	{"id": "release-allow-read", "tier": "allow", "priority": 10},
	{"id": "release-allow-authorized-recovery", "tier": "allow", "priority": 9},
]
