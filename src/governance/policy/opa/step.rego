# ==============================================================================
# AEGIS-T2A workflow step policy (Enterprise M3)
#
# Decides whether one step of a stored plan may run now. It is asked by the
# step gate (src/executor/authorized-step.ts) each time, just before the step
# would reach a tool handler, after the gate has checked the step against the
# stored plan. aegis.gateway decides the intent once, before planning; this
# decides each step, when it is about to act.
#
# Input (all of it read from stored state by the gate, none from the caller):
#   step:     tool_adapter, action, side_effect, risk_level, generic_write
#             (true when the step writes through an adapter that can reach
#             any allowed destination, such as a bare http or webhook call,
#             rather than through a named operation with a fixed one)
#   operation: for a named operation only, from its declaration: id,
#             uses_credential, data_classes, owner, and digest (one value
#             for what the declaration sends and where)
#   tenant_policy: for a named operation only: scoped (true when the plan
#             belongs to a tenant), enabled_operations (the ids that tenant's
#             plans may use), enabled_digests (for each, the digest of the
#             declaration the tenant reviewed) and trusted_operations (the ids it lets write
#             with a credential unapproved)
#   compensation: true when the step undoes a step of this plan that already
#             ran (the gate has checked it is the undo the stored plan gives)
#   verification: true when the step is the read a write's declaration gives
#             for asking whether that write happened (the gate has checked it
#             is that read, for a step of this plan). No rule uses it yet.
#   approved: true when an approval for this workflow and plan is on record,
#             signed, unexpired, from someone other than the requester
#
# An ALLOW may come with obligations (`obligations`, a list of {obligation, ...}):
# conditions the step gate must meet when the step runs. The gate refuses to
# run a step under an obligation it does not know.
#
# Output (`decision`): decision ALLOW | AWAIT_APPROVAL | DENY, allow, reason,
# policy_id, rule_id (highest-priority rule of the deciding tier) and rule_ids
# (every rule of that tier, sorted). Tier precedence: deny > approval > allow >
# default deny. A recorded approval never outranks a deny.
# ==============================================================================

package aegis.step

policy_id := "aegis.step"

# Bump on every change to the rules below. Recorded with each decision.
policy_revision := "2026-12-28.4"

risk_levels := {"low", "medium", "high", "destructive"}

step := object.get(input, "step", {})

risk_level := object.get(step, "risk_level", null)

side_effect := object.get(step, "side_effect", null)

tool_adapter := object.get(step, "tool_adapter", null)

default approved := false

approved if input.approved == true

default compensation := false

compensation if input.compensation == true

# An approval is wanting only for a step that acts forward. Undoing what
# already ran is not held for one: the alternative is a half-applied plan.
unapproved if {
	not approved
	not compensation
}

well_formed if {
	risk_level in risk_levels
	is_boolean(side_effect)
	is_string(tool_adapter)
	tool_adapter != ""
}

# ------------------------------------------------------------------------------
# Deny
# ------------------------------------------------------------------------------

deny_rules contains {
	"id": "step-deny-malformed",
	"priority": 200,
	"reason": "Step is missing a valid risk_level, side_effect or tool_adapter",
} if {
	not well_formed
}

# A named operation belongs to the installation, and may carry one of its
# credentials. A plan that belongs to a tenant may use one only when that
# tenant has enabled it by its own two-person policy change. Anything but an
# explicit `scoped: false` counts as a tenant's plan.
tenant_scoped if {
	object.get(object.get(input, "tenant_policy", {}), "scoped", false) != false
}

enabled_operation if {
	some id in object.get(object.get(input, "tenant_policy", {}), "enabled_operations", [])
	id == operation.id
}

deny_rules contains {
	"id": "step-deny-operation-not-enabled",
	"priority": 190,
	"reason": "The plan's tenant has not enabled this named operation",
} if {
	well_formed
	is_string(operation.id)
	tenant_scoped
	not enabled_operation
}

# What the tenant enabled is the declaration it reviewed. If the installation
# has changed the operation since (another destination, credential or
# parameter), the tenant's plans stop using it until the tenant enables it
# again.
reviewed_declaration if {
	is_string(operation.digest)
	operation.digest != ""
	object.get(object.get(input, "tenant_policy", {}), "enabled_digests", {})[operation.id] == operation.digest
}

deny_rules contains {
	"id": "step-deny-operation-changed",
	"priority": 189,
	"reason": "This named operation's declaration is not the one the plan's tenant reviewed when it enabled it",
} if {
	well_formed
	is_string(operation.id)
	tenant_scoped
	enabled_operation
	not reviewed_declaration
}

# ------------------------------------------------------------------------------
# Require approval
# ------------------------------------------------------------------------------

approval_rules contains {
	"id": "step-approval-destructive",
	"priority": 100,
	"reason": "A destructive step needs a recorded approval for this workflow and plan",
} if {
	risk_level == "destructive"
	unapproved
}

approval_rules contains {
	"id": "step-approval-high-risk",
	"priority": 90,
	"reason": "A high-risk step needs a recorded approval for this workflow and plan",
} if {
	risk_level == "high"
	unapproved
}

# A write that carries one of the installation's credentials reaches a system
# that trusts the caller. It waits for an approval unless the plan's tenant
# has, by its own two-person policy change, named the operation as trusted.
operation := object.get(input, "operation", {})

trusted_operation if {
	some id in object.get(object.get(input, "tenant_policy", {}), "trusted_operations", [])
	id == operation.id
}

approval_rules contains {
	"id": "step-approval-credentialed-write",
	"priority": 85,
	"reason": "A write that carries a credential needs a recorded approval for this workflow and plan, unless the tenant's policy trusts the operation",
} if {
	operation.uses_credential == true
	side_effect == true
	not trusted_operation
	unapproved
}

approval_rules contains {
	"id": "step-approval-generic-write",
	"priority": 80,
	"reason": "A write through a generic adapter, which can reach any allowed destination, needs a recorded approval for this workflow and plan",
} if {
	step.generic_write == true
	unapproved
}

approval_rules contains {
	"id": "step-approval-medium-side-effect",
	"priority": 70,
	"reason": "A medium-risk step that changes something needs a recorded approval for this workflow and plan",
} if {
	risk_level == "medium"
	side_effect == true
	unapproved
}

# ------------------------------------------------------------------------------
# Allow
# ------------------------------------------------------------------------------

allow_rules contains {
	"id": "step-allow-compensation",
	"priority": 11,
	"reason": "Undoing a step of this plan that already ran may run",
} if {
	well_formed
	compensation
}

allow_rules contains {
	"id": "step-allow-read",
	"priority": 10,
	"reason": "A low- or medium-risk step that changes nothing may run",
} if {
	risk_level in {"low", "medium"}
	side_effect == false
}

allow_rules contains {
	"id": "step-allow-low-risk-side-effect",
	"priority": 9,
	"reason": "A low-risk step that changes something may run",
} if {
	risk_level == "low"
	side_effect == true
}

allow_rules contains {
	"id": "step-allow-approved",
	"priority": 8,
	"reason": "The step is covered by a recorded approval for this workflow and plan",
} if {
	well_formed
	approved
}

# ------------------------------------------------------------------------------
# Obligations: what an ALLOW comes with
# ------------------------------------------------------------------------------

# A step that only reads may keep at most this much of what it read.
max_read_output_bytes := 1048576

# Data classes an operation's declaration may name whose answers are not kept.
sensitive_data_classes := {"cui", "financial", "phi", "pii"}

obligations contains {"obligation": "max_output_bytes", "value": max_read_output_bytes} if {
	side_effect == false
}

obligations contains {"obligation": "hash_outputs"} if {
	some class in object.get(operation, "data_classes", [])
	class in sensitive_data_classes
}

# Every obligation this policy can attach. The step gate must know each one.
obligation_catalog := ["hash_outputs", "max_output_bytes"]

applied_obligations := sort([o | some o in obligations]) if {
	tier.decision == "ALLOW"
} else := []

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
	"policy_id": "aegis.step",
	"policy_revision": "2026-12-28.4",
	"rule_id": "default-deny",
	"rule_ids": ["default-deny"],
	"obligations": [],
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
	"obligations": applied_obligations,
} if {
	some top in tier.rules
	top.priority == max({r.priority | some r in tier.rules})
}

# The rule catalog. test_catalog_matches_rules checks that every rule the
# policy can fire is listed here with the same tier and priority, and that
# priorities are unique.
catalog := [
	{"id": "step-deny-malformed", "tier": "deny", "priority": 200},
	{"id": "step-deny-operation-not-enabled", "tier": "deny", "priority": 190},
	{"id": "step-deny-operation-changed", "tier": "deny", "priority": 189},
	{"id": "step-approval-destructive", "tier": "approval", "priority": 100},
	{"id": "step-approval-high-risk", "tier": "approval", "priority": 90},
	{"id": "step-approval-credentialed-write", "tier": "approval", "priority": 85},
	{"id": "step-approval-generic-write", "tier": "approval", "priority": 80},
	{"id": "step-approval-medium-side-effect", "tier": "approval", "priority": 70},
	{"id": "step-allow-compensation", "tier": "allow", "priority": 11},
	{"id": "step-allow-read", "tier": "allow", "priority": 10},
	{"id": "step-allow-low-risk-side-effect", "tier": "allow", "priority": 9},
	{"id": "step-allow-approved", "tier": "allow", "priority": 8},
]
