# =============================================================================
# Tests for the AEGIS-T2A runtime authorization policy (aegis.rego)
#
# Run with: opa test policies src/governance/policy/opa
# =============================================================================

package aegis.authz

base_input := {
	"agent": {
		"id": "agent-1",
		"tenant_id": "tenant-a",
		"role": "operator",
		"scopes": ["*"],
	},
	"action": {
		"tool": "aws",
		"action": "describe-instances",
		"parameters": {},
	},
	"context": {
		"timestamp": "2026-09-15T00:00:00Z",
		"environment": "test",
		"correlation_id": "test-1",
	},
}

# System admin bypasses all rules
test_system_admin_full_access if {
	decision := data.aegis.authz.decision with input as object.union(base_input, {
		"agent": {"id": "root", "tenant_id": "t", "role": "system_admin", "scopes": ["*"]},
	})
	decision.decision == "ALLOW"
	decision.matched_rule == "system-admin-full-access"
}

# Budget exhaustion denies
test_budget_exceeded_deny if {
	ctx := object.union(base_input.context, {"budget_usage": {"limit_exceeded": true}})
	decision := data.aegis.authz.decision with input as object.union(base_input, {"context": ctx})
	decision.decision == "DENY"
	decision.matched_rule == "budget-exceeded"
}

# Rate limiting denies
test_rate_limited_deny if {
	ctx := object.union(base_input.context, {"rate_status": {"rate_limited": true}})
	decision := data.aegis.authz.decision with input as object.union(base_input, {"context": ctx})
	decision.decision == "DENY"
	decision.matched_rule == "rate-limited"
}

# Restricted role cannot perform writes
test_restricted_deny_writes if {
	action := {"tool": "aws", "action": "create-instance", "parameters": {}}
	decision := data.aegis.authz.decision with input as object.union(base_input, {
		"agent": {"id": "r1", "tenant_id": "t", "role": "restricted", "scopes": ["aws:*"]},
		"action": action,
	})
	decision.decision == "DENY"
	decision.matched_rule == "restricted-deny-writes"
}

# Read operations allowed for authenticated roles (cloud prefixed read actions)
test_read_operation_allowed if {
	decision := data.aegis.authz.decision with input as base_input
	decision.decision == "ALLOW"
	decision.matched_rule == "cloud-read-operations"
}

# Plain read actions hit the generic read rule
test_generic_read_operation_allowed if {
	action := {"tool": "filesystem", "action": "read", "parameters": {}}
	decision := data.aegis.authz.decision with input as object.union(base_input, {"action": action})
	decision.decision == "ALLOW"
	decision.matched_rule == "allow-read-operations"
}

# Destructive cloud operations require approval and carry approval_config
test_destructive_requires_approval_with_config if {
	action := {"tool": "aws", "action": "delete-instance", "parameters": {}}
	decision := data.aegis.authz.decision with input as object.union(base_input, {"action": action})
	decision.decision == "AWAIT_APPROVAL"
	decision.require_approval == true
	decision.approval_config.min_approvals == 1
	decision.approval_config.timeout_seconds == 3600
	count(decision.approval_config.required_approvers) > 0
}

# Default: no matching rule -> deny
test_default_deny if {
	action := {"tool": "unknown-tool", "action": "frobnicate", "parameters": {}}
	decision := data.aegis.authz.decision with input as object.union(base_input, {"action": action})
	decision.decision == "DENY"
}

# =============================================================================
# Decision identity: every decision names its policy and rule (F8)
# =============================================================================

with_agent(role) := object.union(base_input, {"agent": {"id": "a", "tenant_id": "t", "role": role, "scopes": ["*"]}})

with_action(inp, tool, action) := object.union(inp, {"action": {"tool": tool, "action": action, "parameters": {}}})

test_every_decision_has_policy_and_rule_id if {
	inputs := [
		base_input,
		with_action(base_input, "unknown-tool", "frobnicate"),
		with_agent("system_admin"),
		with_action(base_input, "database", "drop"),
	]
	every inp in inputs {
		d := data.aegis.authz.decision with input as inp
		d.policy_id == "aegis.authz"
		is_string(d.rule_id)
		d.rule_id == d.matched_rule
	}
}

test_default_deny_rule_id if {
	d := data.aegis.authz.decision with input as with_action(base_input, "unknown-tool", "frobnicate")
	d.rule_id == "default-deny"
	d.policy_id == "aegis.authz"
	d.allow == false
}

# =============================================================================
# One test per rule
# =============================================================================

test_cloud_create_operations if {
	every action in ["create-instance", "launch-template", "start-instance", "deploy-stack"] {
		d := data.aegis.authz.decision with input as with_action(base_input, "aws", action)
		d.decision == "ALLOW"
		d.rule_id == "cloud-create-operations"
	}
}

test_cloud_create_needs_operator_role if {
	d := data.aegis.authz.decision with input as with_action(with_agent("readonly"), "gcp", "create-vm")
	d.rule_id == "default-deny"
}

test_cloud_read_prefixes if {
	every action in ["describe-instances", "list-buckets", "get-object"] {
		d := data.aegis.authz.decision with input as with_action(with_agent("readonly"), "azure", action)
		d.decision == "ALLOW"
		d.rule_id == "cloud-read-operations"
	}
}

test_cloud_read_needs_read_role if {
	d := data.aegis.authz.decision with input as with_action(with_agent("guest"), "kubernetes", "describe-pods")
	d.rule_id == "default-deny"
}

test_llm_allow_inference if {
	every action in ["complete", "chat", "generate"] {
		d := data.aegis.authz.decision with input as with_action(with_agent("developer"), "llm", action)
		d.decision == "ALLOW"
		d.rule_id == "llm-allow-inference"
	}
}

test_llm_denied_without_operator_role if {
	d := data.aegis.authz.decision with input as with_action(with_agent("readonly"), "llm", "chat")
	d.rule_id == "default-deny"
}

test_database_read_operations if {
	every action in ["select", "query", "count"] {
		d := data.aegis.authz.decision with input as with_action(base_input, "database", action)
		d.decision == "ALLOW"
		d.rule_id == "database-read-operations"
	}
}

test_database_write_operations if {
	every action in ["insert", "update"] {
		d := data.aegis.authz.decision with input as with_action(with_agent("tenant_admin"), "database", action)
		d.decision == "ALLOW"
		d.rule_id == "database-write-operations"
	}
}

test_database_delete_requires_approval if {
	every action in ["delete", "drop", "truncate"] {
		d := data.aegis.authz.decision with input as with_action(base_input, "database", action)
		d.decision == "AWAIT_APPROVAL"
		d.require_approval == true
		d.rule_id == "database-delete-require-approval"
		d.approval_config.required_approvers == ["tenant_admin"]
		d.approval_config.timeout_seconds == 1800
	}
}

test_cloud_destructive_prefixes if {
	every action in ["delete-bucket", "terminate-instance", "destroy-cluster", "remove-node"] {
		d := data.aegis.authz.decision with input as with_action(base_input, "gcp", action)
		d.decision == "AWAIT_APPROVAL"
		d.rule_id == "cloud-destructive-require-approval"
	}
}

test_destructive_on_non_cloud_tool_is_not_approval_rule if {
	d := data.aegis.authz.decision with input as with_action(base_input, "filesystem", "delete-file")
	d.rule_id == "default-deny"
}

test_dev_environment_allow if {
	inp := object.union(with_action(with_agent("developer"), "custom", "frobnicate"), {"context": {"environment": "development"}})
	d := data.aegis.authz.decision with input as inp
	d.decision == "ALLOW"
	d.rule_id == "dev-environment-allow"
}

test_dev_environment_not_for_readonly if {
	inp := object.union(with_action(with_agent("readonly"), "custom", "frobnicate"), {"context": {"environment": "development"}})
	d := data.aegis.authz.decision with input as inp
	d.rule_id == "default-deny"
}

# =============================================================================
# Precedence (deny > approval > allow) and conflict freedom
# =============================================================================

# The reproduced case that used to raise eval_conflict_error: a system admin
# performing a read matches both system-admin-full-access and
# allow-read-operations.
test_admin_read_resolves_to_admin_rule if {
	d := data.aegis.authz.decision with input as with_action(with_agent("system_admin"), "filesystem", "read")
	d.rule_id == "system-admin-full-access"
}

test_budget_outranks_system_admin if {
	inp := object.union(with_agent("system_admin"), {"context": {"budget_usage": {"limit_exceeded": true}}})
	d := data.aegis.authz.decision with input as inp
	d.rule_id == "budget-exceeded"
}

test_budget_outranks_rate_limit if {
	inp := object.union(base_input, {"context": {
		"budget_usage": {"limit_exceeded": true},
		"rate_status": {"rate_limited": true},
	}})
	d := data.aegis.authz.decision with input as inp
	d.rule_id == "budget-exceeded"
}

test_restricted_deny_outranks_approval if {
	inp := with_action(with_agent("restricted"), "aws", "delete-bucket")
	d := data.aegis.authz.decision with input as inp
	d.decision == "DENY"
	d.rule_id == "restricted-deny-writes"
}

test_restricted_may_read if {
	d := data.aegis.authz.decision with input as with_action(with_agent("restricted"), "filesystem", "list")
	d.rule_id == "allow-read-operations"
}

test_approval_outranks_dev_allow if {
	inp := object.union(with_action(with_agent("developer"), "database", "drop"), {"context": {"environment": "development"}})
	d := data.aegis.authz.decision with input as inp
	d.decision == "AWAIT_APPROVAL"
}

# Inputs that match many rules at once still select exactly one candidate.
test_candidate_priorities_unique if {
	inputs := [
		object.union(with_action(with_agent("system_admin"), "aws", "describe-x"), {"context": {
			"environment": "development",
			"budget_usage": {"limit_exceeded": true},
			"rate_status": {"rate_limited": true},
		}}),
		object.union(with_action(with_agent("developer"), "database", "delete"), {"context": {"environment": "development"}}),
		with_action(with_agent("operator"), "aws", "list"),
	]
	every inp in inputs {
		cands := data.aegis.authz.candidate with input as inp
		count(cands) > 1
		count({c.priority | some c in cands}) == count(cands)
	}
}

# =============================================================================
# Parameter sanitization
# =============================================================================

test_sensitive_parameters_redacted if {
	params := {
		"password": "p",
		"API_KEY": "k",
		"db_secret_name": "s",
		"user_password_hint": "h",
		"token": "t",
		"region": "us-east-1",
	}
	inp := object.union(base_input, {"action": {"parameters": params}})
	data.aegis.authz.needs_modification with input as inp
	mods := data.aegis.authz.modifications with input as inp
	mods == {
		"password": "[REDACTED]",
		"API_KEY": "[REDACTED]",
		"db_secret_name": "[REDACTED]",
		"user_password_hint": "[REDACTED]",
		"token": "[REDACTED]",
		"region": "us-east-1",
	}
}

test_no_modification_without_sensitive_parameters if {
	inp := object.union(base_input, {"action": {"parameters": {"region": "us-east-1"}}})
	not data.aegis.authz.needs_modification with input as inp
	not data.aegis.authz.modifications with input as inp
}

# =============================================================================
# Scope helpers
# =============================================================================

with_scopes(scopes) := object.union(base_input, {"agent": {"scopes": scopes}})

test_has_scope_global_wildcard if {
	data.aegis.authz.has_scope("aws:create") with input as with_scopes(["*"])
}

test_has_scope_exact if {
	data.aegis.authz.has_scope("aws:create") with input as with_scopes(["aws:create"])
}

test_has_scope_tool_wildcard if {
	data.aegis.authz.has_scope("aws:create") with input as with_scopes(["aws:*"])
}

test_has_scope_missing if {
	not data.aegis.authz.has_scope("aws:create") with input as with_scopes(["gcp:*", "aws:list"])
}

test_tool_scope_allowed_by_wildcard if {
	data.aegis.authz.tool_scope_allowed with input as with_scopes(["aws:*"])
}

test_tool_scope_allowed_by_exact_action if {
	data.aegis.authz.tool_scope_allowed with input as with_scopes(["aws:describe-instances"])
}

test_tool_scope_not_allowed if {
	not data.aegis.authz.tool_scope_allowed with input as with_scopes(["gcp:*"])
}

# =============================================================================
# Budget, rate limit and audit helpers
# =============================================================================

test_budget_available_without_usage if {
	data.aegis.authz.budget_available with input as base_input
}

test_budget_available_with_remaining if {
	data.aegis.authz.budget_available with input as object.union(base_input, {"context": {"budget_usage": {"remaining": 5}}})
}

test_budget_not_available_when_spent if {
	not data.aegis.authz.budget_available with input as object.union(base_input, {"context": {"budget_usage": {"remaining": 0}}})
}

test_rate_limit_ok_without_status if {
	data.aegis.authz.rate_limit_ok with input as base_input
}

test_rate_limit_ok_when_not_limited if {
	data.aegis.authz.rate_limit_ok with input as object.union(base_input, {"context": {"rate_status": {"rate_limited": false}}})
}

test_rate_limit_not_ok_when_limited if {
	not data.aegis.authz.rate_limit_ok with input as object.union(base_input, {"context": {"rate_status": {"rate_limited": true}}})
}

test_audit_context_fields if {
	ctx := data.aegis.authz.audit_context with input as base_input
	ctx == {
		"agent_id": "agent-1",
		"tenant_id": "tenant-a",
		"role": "operator",
		"tool": "aws",
		"action": "describe-instances",
		"environment": "test",
		"timestamp": "2026-09-15T00:00:00Z",
		"correlation_id": "test-1",
	}
}

# =============================================================================
# Tool scope enforcement (F7)
# =============================================================================

scoped(role, scopes, tool, action) := with_action(
	object.union(base_input, {"agent": {"id": "a", "tenant_id": "t", "role": role, "scopes": scopes}}),
	tool,
	action,
)

test_no_scopes_denied if {
	d := data.aegis.authz.decision with input as scoped("operator", [], "aws", "create-instance")
	d.decision == "DENY"
	d.rule_id == "missing-tool-scope"
}

test_other_tool_scope_denied if {
	d := data.aegis.authz.decision with input as scoped("operator", ["gcp:*"], "aws", "describe-instances")
	d.rule_id == "missing-tool-scope"
}

test_tool_wildcard_scope_allows if {
	d := data.aegis.authz.decision with input as scoped("operator", ["aws:*"], "aws", "create-instance")
	d.rule_id == "cloud-create-operations"
}

test_exact_action_scope_allows_only_that_action if {
	scopes := ["aws:describe-instances"]
	allowed := data.aegis.authz.decision with input as scoped("readonly", scopes, "aws", "describe-instances")
	allowed.decision == "ALLOW"
	other := data.aegis.authz.decision with input as scoped("readonly", scopes, "aws", "describe-volumes")
	other.rule_id == "missing-tool-scope"
}

test_missing_scope_outranks_approval if {
	d := data.aegis.authz.decision with input as scoped("operator", [], "aws", "delete-bucket")
	d.decision == "DENY"
	d.rule_id == "missing-tool-scope"
}

test_reads_need_scope_too if {
	d := data.aegis.authz.decision with input as scoped("operator", ["aws:*"], "filesystem", "read")
	d.rule_id == "missing-tool-scope"
}

test_system_admin_needs_no_scope if {
	d := data.aegis.authz.decision with input as scoped("system_admin", [], "aws", "delete-bucket")
	d.rule_id == "system-admin-full-access"
}

test_budget_and_rate_outrank_missing_scope if {
	inp := object.union(scoped("operator", [], "aws", "create-instance"), {"context": {"rate_status": {"rate_limited": true}}})
	d := data.aegis.authz.decision with input as inp
	d.rule_id == "rate-limited"
}

# The decision carries the redacted parameters (F7), and only when needed.
test_decision_carries_modifications if {
	inp := object.union(base_input, {"action": {"parameters": {"password": "p", "region": "us"}}})
	d := data.aegis.authz.decision with input as inp
	d.modifications == {"password": "[REDACTED]", "region": "us"}
	plain := data.aegis.authz.decision with input as base_input
	not plain.modifications
}
