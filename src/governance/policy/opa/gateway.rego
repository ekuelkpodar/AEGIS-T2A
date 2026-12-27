# ==============================================================================
# AEGIS-T2A gateway intent policy (F7)
#
# Decides whether a parsed intent may proceed, needs human approval, or is
# denied. Ported from the gateway's former JavaScript rule conditions: the rule
# ids and priorities are kept, and two allow rules make explicit the cases that
# were allowed only because no rule matched (low risk with side effects,
# medium risk without). Anything else, including a malformed intent, is denied.
#
# Input:
#   intent:  risk_level, sensitivity, side_effect, action_type,
#            budget {currency, limit}, approval_required
#   context: environment, user_id, user_roles
#
# Output (`decision`): decision ALLOW | AWAIT_APPROVAL | DENY, allow, reason,
# policy_id, rule_id (highest-priority rule of the deciding tier) and rule_ids
# (every rule of that tier, sorted). Tier precedence: deny > approval > allow >
# default deny.
# ==============================================================================

package aegis.gateway

policy_id := "aegis.gateway"

# Bump on every change to the rules below. Recorded with each decision.
policy_revision := "2026-12-27.1"

risk_levels := {"low", "medium", "high", "destructive"}

intent := object.get(input, "intent", {})

risk_level := object.get(intent, "risk_level", null)

side_effect := object.get(intent, "side_effect", null)

budget_limit := object.get(intent, ["budget", "limit"], null)

# ------------------------------------------------------------------------------
# Deny
# ------------------------------------------------------------------------------

deny_rules contains {
	"id": "deny-malformed-intent",
	"priority": 200,
	"reason": "Intent is missing a valid risk_level, side_effect or budget.limit",
} if {
	not malformed_free
}

malformed_free if {
	risk_level in risk_levels
	is_boolean(side_effect)
	is_number(budget_limit)
}

deny_rules contains {
	"id": "deny-excessive-cost",
	"priority": 80,
	"reason": "Deny operations that exceed cost threshold",
} if {
	budget_limit > 1000
}

# ------------------------------------------------------------------------------
# Require approval
# ------------------------------------------------------------------------------

approval_rules contains {
	"id": "deny-destructive-without-approval",
	"priority": 100,
	"reason": "All destructive actions must be approved by a human",
} if {
	risk_level == "destructive"
}

approval_rules contains {
	"id": "deny-restricted-sensitivity-auto",
	"priority": 95,
	"reason": "Restricted sensitivity operations cannot be auto-executed",
} if {
	intent.sensitivity == "restricted"
}

approval_rules contains {
	"id": "deny-high-risk-without-approval",
	"priority": 90,
	"reason": "High-risk actions require human approval",
} if {
	risk_level == "high"
}

approval_rules contains {
	"id": "deny-production-without-approval",
	"priority": 85,
	"reason": "Any changes to production require approval",
} if {
	input.context.environment == "production"
	side_effect == true
}

approval_rules contains {
	"id": "require-medium-risk-approval",
	"priority": 70,
	"reason": "Medium-risk operations with side effects need approval",
} if {
	risk_level == "medium"
	side_effect == true
}

approval_rules contains {
	"id": "intent-requires-approval",
	"priority": 60,
	"reason": "The intent itself asks for human approval",
} if {
	intent.approval_required == true
}

# ------------------------------------------------------------------------------
# Allow
# ------------------------------------------------------------------------------

allow_rules contains {
	"id": "allow-low-risk-read",
	"priority": 10,
	"reason": "Low-risk read-only operations are allowed",
} if {
	risk_level == "low"
	side_effect == false
}

allow_rules contains {
	"id": "allow-medium-risk-read",
	"priority": 9,
	"reason": "Medium-risk read-only operations are allowed",
} if {
	risk_level == "medium"
	side_effect == false
}

allow_rules contains {
	"id": "allow-low-risk-side-effect",
	"priority": 8,
	"reason": "Low-risk operations with side effects are allowed",
} if {
	risk_level == "low"
	side_effect == true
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
	"policy_id": "aegis.gateway",
	"policy_revision": "2026-12-27.1",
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

# The rule catalog, for listing (GET /policies). test_catalog_matches_rules
# checks that every rule the policy can fire is listed here with the same
# tier and priority, and that priorities are unique.
catalog := [
	{"id": "deny-malformed-intent", "tier": "deny", "priority": 200},
	{"id": "deny-destructive-without-approval", "tier": "approval", "priority": 100},
	{"id": "deny-restricted-sensitivity-auto", "tier": "approval", "priority": 95},
	{"id": "deny-high-risk-without-approval", "tier": "approval", "priority": 90},
	{"id": "deny-production-without-approval", "tier": "approval", "priority": 85},
	{"id": "deny-excessive-cost", "tier": "deny", "priority": 80},
	{"id": "require-medium-risk-approval", "tier": "approval", "priority": 70},
	{"id": "intent-requires-approval", "tier": "approval", "priority": 60},
	{"id": "allow-low-risk-read", "tier": "allow", "priority": 10},
	{"id": "allow-medium-risk-read", "tier": "allow", "priority": 9},
	{"id": "allow-low-risk-side-effect", "tier": "allow", "priority": 8},
]
