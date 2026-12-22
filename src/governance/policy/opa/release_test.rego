# Tests for the governed release policy (release.rego).
package aegis.release_test

import data.aegis.release

base(action) := {
	"action": action,
	"tenant_id": "tenant-a",
	"requester": {"id": "alice", "tenant_id": "tenant-a", "status": "active"},
	"agent": {
		"id": "release-agent",
		"tenant_id": "tenant-a",
		"status": "active",
		"scopes": ["release:deploy:billing-api:staging"],
	},
	"target": {"tenant_id": "tenant-a", "service": "billing-api", "environment": "staging"},
	"artifact": {"version": "1.5.0", "digest": "sha256:abc", "allowlisted": true},
	"plan": {"estimated_cost_minor": 0, "cost_ceiling_minor": 500, "recovery_authorized": true},
}

d(inp) := result if {
	result := release.decision with input as inp
}

patch(inp, path, value) := json.patch(inp, [{"op": "add", "path": path, "value": value}])

# ------------------------------------------------------------------------------
# The three actions on a well-formed, in-scope request
# ------------------------------------------------------------------------------

test_deploy_needs_independent_approval if {
	r := d(base("deploy_release"))
	r.decision == "AWAIT_APPROVAL"
	r.allow == false
	r.rule_id == "release-require-independent-approval"
	r.rule_ids == ["release-require-independent-approval"]
	r.policy_id == "aegis.release"
	r.policy_revision == release.policy_revision
}

test_read_allowed if {
	r := d(base("read_release"))
	r.decision == "ALLOW"
	r.allow == true
	r.rule_id == "release-allow-read"
}

test_read_allowed_with_read_scope_only if {
	r := d(patch(base("read_release"), "/agent/scopes", ["release:read:billing-api:staging"]))
	r.decision == "ALLOW"
}

test_read_scope_does_not_allow_deploy if {
	r := d(patch(base("deploy_release"), "/agent/scopes", ["release:read:billing-api:staging"]))
	r.decision == "DENY"
	r.rule_id == "release-deny-agent-out-of-scope"
}

test_authorized_recovery_allowed if {
	r := d(base("restore_release"))
	r.decision == "ALLOW"
	r.rule_id == "release-allow-authorized-recovery"
}

# ------------------------------------------------------------------------------
# Deny rules
# ------------------------------------------------------------------------------

test_unauthorized_recovery_denied if {
	r := d(patch(base("restore_release"), "/plan/recovery_authorized", false))
	r.decision == "DENY"
	r.rule_id == "release-deny-unauthorized-recovery"
}

test_recovery_denied_when_flag_missing if {
	inp := json.remove(base("restore_release"), ["/plan/recovery_authorized"])
	d(inp).rule_id == "release-deny-unauthorized-recovery"
}

test_suspended_agent_denied if {
	r := d(patch(base("deploy_release"), "/agent/status", "suspended"))
	r.decision == "DENY"
	r.rule_id == "release-deny-inactive-principal"
}

test_suspended_requester_denied if {
	r := d(patch(base("deploy_release"), "/requester/status", "suspended"))
	r.rule_id == "release-deny-inactive-principal"
}

test_suspended_agent_cannot_read if {
	d(patch(base("read_release"), "/agent/status", "suspended")).decision == "DENY"
}

test_cross_tenant_agent_denied if {
	r := d(patch(base("deploy_release"), "/agent/tenant_id", "tenant-b"))
	r.decision == "DENY"
	r.rule_id == "release-deny-cross-tenant"
}

test_cross_tenant_target_denied if {
	r := d(patch(base("deploy_release"), "/target/tenant_id", "tenant-b"))
	r.rule_id == "release-deny-cross-tenant"
}

test_cross_tenant_requester_denied if {
	r := d(patch(base("read_release"), "/requester/tenant_id", "tenant-b"))
	r.rule_id == "release-deny-cross-tenant"
}

test_scope_for_other_service_denied if {
	r := d(patch(base("deploy_release"), "/agent/scopes", ["release:deploy:ledger-api:staging"]))
	r.rule_id == "release-deny-agent-out-of-scope"
}

test_no_scopes_denied if {
	inp := json.remove(base("read_release"), ["/agent/scopes"])
	d(inp).rule_id == "release-deny-agent-out-of-scope"
}

test_production_write_denied if {
	inp := patch(
		patch(base("deploy_release"), "/target/environment", "production"),
		"/agent/scopes", ["release:deploy:billing-api:production"],
	)
	r := d(inp)
	r.decision == "DENY"
	r.rule_id == "release-deny-environment-not-enabled"
}

test_production_read_allowed if {
	inp := patch(
		patch(base("read_release"), "/target/environment", "production"),
		"/agent/scopes", ["release:read:billing-api:production"],
	)
	d(inp).decision == "ALLOW"
}

test_artifact_not_allowlisted_denied if {
	r := d(patch(base("deploy_release"), "/artifact/allowlisted", false))
	r.decision == "DENY"
	r.rule_id == "release-deny-artifact-not-allowlisted"
}

test_artifact_allowlist_flag_missing_denied if {
	inp := json.remove(base("restore_release"), ["/artifact/allowlisted"])
	d(inp).rule_id == "release-deny-artifact-not-allowlisted"
}

test_over_cost_ceiling_denied if {
	r := d(patch(base("deploy_release"), "/plan/estimated_cost_minor", 501))
	r.decision == "DENY"
	r.rule_id == "release-deny-over-cost-ceiling"
}

test_cost_at_ceiling_not_denied if {
	d(patch(base("deploy_release"), "/plan/estimated_cost_minor", 500)).decision == "AWAIT_APPROVAL"
}

# ------------------------------------------------------------------------------
# Malformed input and precedence
# ------------------------------------------------------------------------------

test_unknown_action_denied if {
	r := d(base("delete_everything"))
	r.decision == "DENY"
	r.rule_id == "release-deny-malformed-input"
}

test_empty_input_denied if {
	r := d({})
	r.decision == "DENY"
	r.rule_id == "release-deny-malformed-input"
	"release-deny-inactive-principal" in r.rule_ids
	"release-deny-agent-out-of-scope" in r.rule_ids
}

test_every_missing_field_is_denied if {
	paths := [
		"/tenant_id", "/requester/id", "/agent/id", "/target/service", "/target/environment",
		"/artifact/version", "/artifact/digest", "/plan/estimated_cost_minor", "/plan/cost_ceiling_minor",
	]
	every path in paths {
		d(json.remove(base("deploy_release"), [path])).decision == "DENY"
	}
}

test_deny_outranks_approval_and_lists_all_denies if {
	inp := patch(patch(base("deploy_release"), "/agent/status", "suspended"), "/artifact/allowlisted", false)
	r := d(inp)
	r.decision == "DENY"
	r.rule_id == "release-deny-inactive-principal"
	r.rule_ids == ["release-deny-artifact-not-allowlisted", "release-deny-inactive-principal"]
}

test_default_deny_when_no_rule_set_fires if {
	r := release.decision with release.deny_rules as set()
		with release.approval_rules as set()
		with release.allow_rules as set()
	r.decision == "DENY"
	r.rule_id == "default-deny"
	r.policy_revision == release.policy_revision
}

# ------------------------------------------------------------------------------
# Catalog
# ------------------------------------------------------------------------------

grid contains inp if {
	some action in ["read_release", "deploy_release", "restore_release", "bogus"]
	some status in ["active", "suspended"]
	some tenant in ["tenant-a", "tenant-b"]
	some env in ["staging", "production"]
	some allowlisted in [true, false]
	some cost in [0, 900]
	some recovery in [true, false]
	some scopes in [["release:deploy:billing-api:staging"], []]
	inp := {
		"action": action,
		"tenant_id": "tenant-a",
		"requester": {"id": "alice", "tenant_id": "tenant-a", "status": "active"},
		"agent": {"id": "release-agent", "tenant_id": tenant, "status": status, "scopes": scopes},
		"target": {"tenant_id": "tenant-a", "service": "billing-api", "environment": env},
		"artifact": {"version": "1.5.0", "digest": "sha256:abc", "allowlisted": allowlisted},
		"plan": {"estimated_cost_minor": cost, "cost_ceiling_minor": 500, "recovery_authorized": recovery},
	}
}

fired contains {"id": r.id, "tier": "deny", "priority": r.priority} if {
	some inp in grid
	rules := release.deny_rules with input as inp
	some r in rules
}

fired contains {"id": r.id, "tier": "approval", "priority": r.priority} if {
	some inp in grid
	rules := release.approval_rules with input as inp
	some r in rules
}

fired contains {"id": r.id, "tier": "allow", "priority": r.priority} if {
	some inp in grid
	rules := release.allow_rules with input as inp
	some r in rules
}

test_catalog_matches_rules if {
	catalog_set := {e | some e in release.catalog}
	fired == catalog_set
	count({e.priority | some e in release.catalog}) == count(release.catalog)
}

test_default_revision_matches if {
	release.policy_revision == "2026-12-22.1"
}
