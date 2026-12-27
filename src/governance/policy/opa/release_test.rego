# Tests for the governed release policy (release.rego).
package aegis.release_test

import data.aegis.release

base(action) := {
	"action": action,
	"tenant_id": "tenant-a",
	"requester_id": "alice",
	"agent_id": "release-agent",
	"target": {"project": "payments", "service": "billing-api", "environment": "staging"},
	"artifact": {"version": "1.5.0", "digest": "sha256:abc"},
	"plan": {"estimated_cost_minor": 0, "cost_ceiling_minor": 500, "recovery_authorized": true},
	"registry_digest": "sha256:reg-a",
}

# What the release service publishes: one snapshot per tenant.
tenants := {
	"tenant-a": {
		"digest": "sha256:reg-a",
		"tenant_status": "active",
		"principals": {
			"alice": {"kind": "user", "status": "active", "scopes": [], "delegators": [], "roles": ["operator"]},
			"bob": {"kind": "user", "status": "active", "scopes": [], "delegators": [], "roles": ["approver"]},
			"release-agent": {
				"kind": "agent",
				"status": "active",
				"lifecycle": "active",
				"governance": "governed",
				"scopes": ["release:deploy:billing-api:staging"],
				"delegators": ["alice"],
			},
		},
		"targets": {"payments/billing-api/staging": {"allowed_artifacts": [
			{"version": "1.4.2", "digest": "sha256:old"},
			{"version": "1.5.0", "digest": "sha256:abc"},
		]}},
	},
	"tenant-b": {
		"digest": "sha256:reg-b",
		"tenant_status": "active",
		"principals": {
			"mallory": {"kind": "user", "status": "active", "scopes": [], "delegators": [], "roles": ["admin"]},
			"agent-b": {
				"kind": "agent",
				"status": "active",
				"lifecycle": "active",
				"governance": "governed",
				"scopes": ["release:deploy:billing-api:staging", "release:deploy:billing-api:production"],
				"delegators": ["mallory", "alice"],
			},
		},
		"targets": {"payments/billing-api/staging": {"allowed_artifacts": [{"version": "9.9.9", "digest": "sha256:evil"}]}},
	},
}

# Decision for an input against a registry.
dr(inp, reg) := result if {
	result := release.decision with input as inp with data.aegis_registry.tenants as reg
}

d(inp) := dr(inp, tenants)

patch(doc, path, value) := json.patch(doc, [{"op": "add", "path": path, "value": value}])

# The registry with one value of tenant-a changed.
reg(path, value) := patch(tenants, concat("", ["/tenant-a", path]), value)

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
	r := dr(base("read_release"), reg("/principals/release-agent/scopes", ["release:read:billing-api:staging"]))
	r.decision == "ALLOW"
}

test_read_scope_does_not_allow_deploy if {
	r := dr(base("deploy_release"), reg("/principals/release-agent/scopes", ["release:read:billing-api:staging"]))
	r.decision == "DENY"
	r.rule_id == "release-deny-agent-out-of-scope"
}

test_authorized_recovery_allowed if {
	r := d(patch(base("restore_release"), "/artifact", {"version": "1.4.2", "digest": "sha256:old"}))
	r.decision == "ALLOW"
	r.rule_id == "release-allow-authorized-recovery"
}

# ------------------------------------------------------------------------------
# Facts come from the registry, never from the input
# ------------------------------------------------------------------------------

# Every field an earlier version of this policy trusted, forged in the caller's favour.
forged(inp) := object.union(inp, {
	"requester": {"id": "alice", "tenant_id": "tenant-a", "status": "active", "kind": "user", "roles": ["operator", "admin"]},
	"agent": {
		"id": "release-agent",
		"tenant_id": "tenant-a",
		"status": "active",
		"kind": "agent",
		"lifecycle": "active",
		"governance": "governed",
		"scopes": ["release:deploy:billing-api:staging", "release:deploy:billing-api:production"],
		"delegators": ["alice"],
	},
	"artifact": object.union(inp.artifact, {"allowlisted": true}),
	"target": object.union(inp.target, {"tenant_id": "tenant-a", "allowed_artifacts": [inp.artifact]}),
	"tenant_status": "active",
	"principals": {"alice": {"kind": "user", "status": "active"}},
})

test_forged_scopes_do_not_widen_an_agent if {
	r := dr(forged(base("deploy_release")), reg("/principals/release-agent/scopes", []))
	r.decision == "DENY"
	r.rule_id == "release-deny-agent-out-of-scope"
}

test_forged_status_does_not_revive_a_suspended_agent if {
	r := dr(forged(base("deploy_release")), reg("/principals/release-agent/status", "suspended"))
	r.rule_id == "release-deny-inactive-principal"
}

test_forged_status_does_not_revive_a_suspended_requester if {
	r := dr(forged(base("deploy_release")), reg("/principals/alice/status", "suspended"))
	r.rule_id == "release-deny-inactive-principal"
}

test_forged_allowlist_flag_does_not_allow_an_artifact if {
	inp := forged(patch(base("deploy_release"), "/artifact", {"version": "6.6.6", "digest": "sha256:unknown"}))
	r := d(inp)
	r.rule_id == "release-deny-artifact-not-allowlisted"
}

test_forged_delegators_do_not_grant_delegation if {
	r := dr(forged(base("deploy_release")), reg("/principals/release-agent/delegators", ["bob"]))
	r.rule_id == "release-deny-delegation-missing"
}

test_forged_tenant_status_does_not_lift_a_suspension if {
	r := dr(forged(base("deploy_release")), reg("/tenant_status", "suspended"))
	r.rule_id == "release-deny-tenant-suspended"
}

test_forged_roles_do_not_make_an_operator if {
	r := dr(forged(base("deploy_release")), reg("/principals/alice/roles", ["approver"]))
	r.decision == "DENY"
	r.rule_id == "release-deny-requester-role-missing"
}

test_forged_lifecycle_does_not_activate_an_agent if {
	r := dr(forged(base("deploy_release")), reg("/principals/release-agent/lifecycle", "registered"))
	r.decision == "DENY"
	r.rule_id == "release-deny-agent-not-approved"
}

test_forged_input_changes_nothing_for_a_valid_request if {
	d(forged(base("deploy_release"))) == d(base("deploy_release"))
}

# ------------------------------------------------------------------------------
# Deny rules
# ------------------------------------------------------------------------------

test_registry_not_published_denied if {
	r := dr(base("deploy_release"), {})
	r.decision == "DENY"
	r.rule_id == "release-deny-registry-not-current"
}

test_registry_digest_mismatch_denied if {
	r := d(patch(base("read_release"), "/registry_digest", "sha256:older"))
	r.decision == "DENY"
	r.rule_id == "release-deny-registry-not-current"
	r.rule_ids == ["release-deny-registry-not-current"]
}

test_no_registry_data_at_all_denied if {
	r := release.decision with input as base("deploy_release")
	r.rule_id == "release-deny-registry-not-current"
}

test_tenant_suspended_denied if {
	r := dr(base("read_release"), reg("/tenant_status", "suspended"))
	r.decision == "DENY"
	r.rule_id == "release-deny-tenant-suspended"
}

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
	r := dr(base("deploy_release"), reg("/principals/release-agent/status", "suspended"))
	r.decision == "DENY"
	r.rule_id == "release-deny-inactive-principal"
}

test_suspended_requester_denied if {
	r := dr(base("deploy_release"), reg("/principals/alice/status", "suspended"))
	r.rule_id == "release-deny-inactive-principal"
}

test_suspended_agent_cannot_read if {
	dr(base("read_release"), reg("/principals/release-agent/status", "suspended")).decision == "DENY"
}

# An agent of another tenant is not in this tenant's registry, whatever it may do at home.
test_cross_tenant_agent_denied if {
	r := d(patch(base("deploy_release"), "/agent_id", "agent-b"))
	r.decision == "DENY"
	r.rule_id == "release-deny-inactive-principal"
	"release-deny-cross-tenant" in r.rule_ids
	"release-deny-agent-out-of-scope" in r.rule_ids
}

test_cross_tenant_requester_denied if {
	r := d(patch(base("read_release"), "/requester_id", "mallory"))
	r.decision == "DENY"
	"release-deny-cross-tenant" in r.rule_ids
}

test_unregistered_target_denied if {
	r := d(patch(base("read_release"), "/target/project", "other-project"))
	r.decision == "DENY"
	r.rule_id == "release-deny-cross-tenant"
}

test_user_cannot_stand_in_for_an_agent if {
	r := d(patch(base("read_release"), "/agent_id", "bob"))
	r.decision == "DENY"
	"release-deny-cross-tenant" in r.rule_ids
}

test_agent_cannot_stand_in_for_a_requester if {
	inp := patch(base("read_release"), "/requester_id", "release-agent")
	r := dr(inp, reg("/principals/release-agent/delegators", ["release-agent"]))
	r.rule_id == "release-deny-cross-tenant"
}

test_requester_without_delegation_denied if {
	r := d(patch(base("deploy_release"), "/requester_id", "bob"))
	r.decision == "DENY"
	r.rule_id == "release-deny-delegation-missing"
}

test_grantee_may_use_the_agent_for_a_granted_scope if {
	registry := reg("/principals/release-agent/grants", {"bob": ["release:deploy:billing-api:staging"]})
	r := dr(patch(base("deploy_release"), "/requester_id", "bob"), registry)
	r.decision == "DENY" # bob is not an operator in this registry ...
	r.rule_ids == ["release-deny-requester-role-missing"] # ... and that is the only reason left
	dr(patch(base("read_release"), "/requester_id", "bob"), registry).decision == "ALLOW"
}

test_read_grant_allows_read_but_not_deploy if {
	registry := reg("/principals/release-agent/grants", {"bob": ["release:read:billing-api:staging"]})
	dr(patch(base("read_release"), "/requester_id", "bob"), registry).decision == "ALLOW"
	"release-deny-delegation-missing" in dr(patch(base("deploy_release"), "/requester_id", "bob"), registry).rule_ids
}

test_grant_for_another_target_or_person_denied if {
	other_target := reg("/principals/release-agent/grants", {"bob": ["release:deploy:ledger-api:staging"]})
	dr(patch(base("read_release"), "/requester_id", "bob"), other_target).rule_id == "release-deny-delegation-missing"
	other_person := reg("/principals/release-agent/grants", {"carol": ["release:deploy:billing-api:staging"]})
	dr(patch(base("read_release"), "/requester_id", "bob"), other_person).rule_id == "release-deny-delegation-missing"
}

test_forged_grants_do_not_grant_delegation if {
	inp := object.union(forged(patch(base("read_release"), "/requester_id", "bob")), {"grants": {"bob": ["release:deploy:billing-api:staging"]}})
	dr(inp, tenants).rule_id == "release-deny-delegation-missing"
}

test_agent_without_delegators_denied if {
	registry := json.remove(tenants, ["/tenant-a/principals/release-agent/delegators"])
	dr(base("read_release"), registry).rule_id == "release-deny-delegation-missing"
}

test_requester_without_operator_role_denied if {
	r := dr(base("deploy_release"), reg("/principals/alice/roles", []))
	r.decision == "DENY"
	r.rule_id == "release-deny-requester-role-missing"
	r.rule_ids == ["release-deny-requester-role-missing"]
}

test_requester_without_roles_field_denied if {
	registry := json.remove(tenants, ["/tenant-a/principals/alice/roles"])
	dr(base("restore_release"), registry).rule_id == "release-deny-requester-role-missing"
}

test_admin_counts_as_operator if {
	dr(base("deploy_release"), reg("/principals/alice/roles", ["admin"])).decision == "AWAIT_APPROVAL"
}

test_read_does_not_need_the_operator_role if {
	dr(base("read_release"), reg("/principals/alice/roles", [])).decision == "ALLOW"
}

test_registered_agent_denied if {
	r := dr(base("deploy_release"), reg("/principals/release-agent/lifecycle", "registered"))
	r.decision == "DENY"
	r.rule_id == "release-deny-agent-not-approved"
	r.rule_ids == ["release-deny-agent-not-approved"]
}

test_approved_but_not_activated_agent_denied if {
	dr(base("read_release"), reg("/principals/release-agent/lifecycle", "approved")).rule_id == "release-deny-agent-not-approved"
}

test_inventory_only_agent_denied if {
	r := dr(base("read_release"), reg("/principals/release-agent/governance", "inventory_only"))
	r.rule_id == "release-deny-agent-not-approved"
}

test_agent_without_standing_denied if {
	registry := json.remove(tenants, ["/tenant-a/principals/release-agent/lifecycle"])
	dr(base("deploy_release"), registry).rule_id == "release-deny-agent-not-approved"
}

test_scope_for_other_service_denied if {
	r := dr(base("deploy_release"), reg("/principals/release-agent/scopes", ["release:deploy:ledger-api:staging"]))
	r.rule_id == "release-deny-agent-out-of-scope"
}

test_no_scopes_denied if {
	registry := json.remove(tenants, ["/tenant-a/principals/release-agent/scopes"])
	dr(base("read_release"), registry).rule_id == "release-deny-agent-out-of-scope"
}

production := json.patch(tenants, [
	{"op": "add", "path": "/tenant-a/principals/release-agent/scopes", "value": [
		"release:deploy:billing-api:production",
		"release:read:billing-api:production",
	]},
	{"op": "add", "path": "/tenant-a/targets/payments~1billing-api~1production", "value": {"allowed_artifacts": [{
		"version": "1.5.0",
		"digest": "sha256:abc",
	}]}},
])

test_production_write_denied if {
	r := dr(patch(base("deploy_release"), "/target/environment", "production"), production)
	r.decision == "DENY"
	r.rule_id == "release-deny-environment-not-enabled"
	r.rule_ids == ["release-deny-environment-not-enabled"]
}

test_production_read_allowed if {
	dr(patch(base("read_release"), "/target/environment", "production"), production).decision == "ALLOW"
}

test_artifact_not_allowlisted_denied if {
	r := d(patch(base("deploy_release"), "/artifact/digest", "sha256:other"))
	r.decision == "DENY"
	r.rule_id == "release-deny-artifact-not-allowlisted"
}

test_artifact_version_must_match_its_digest if {
	r := d(patch(base("restore_release"), "/artifact/version", "1.4.2"))
	r.rule_id == "release-deny-artifact-not-allowlisted"
}

test_target_without_allowlist_denied if {
	registry := json.remove(tenants, ["/tenant-a/targets/payments~1billing-api~1staging/allowed_artifacts"])
	dr(base("deploy_release"), registry).rule_id == "release-deny-artifact-not-allowlisted"
}

test_read_does_not_need_an_allowlisted_artifact if {
	d(patch(base("read_release"), "/artifact/digest", "sha256:other")).decision == "ALLOW"
}

test_tenant_freeze_denies_deploy_but_not_recovery_or_reading if {
	registry := reg("/policy", {"version": 3, "release_freeze": true, "max_cost_ceiling_minor": null})
	r := dr(base("deploy_release"), registry)
	r.decision == "DENY"
	r.rule_id == "release-deny-tenant-freeze"
	dr(base("read_release"), registry).decision == "ALLOW"
	not "release-deny-tenant-freeze" in dr(base("restore_release"), registry).rule_ids
}

test_no_tenant_policy_means_no_tenant_limits if {
	d(base("deploy_release")).decision == "AWAIT_APPROVAL"
	dr(base("deploy_release"), reg("/policy", {"version": 0, "release_freeze": false, "max_cost_ceiling_minor": null})).decision == "AWAIT_APPROVAL"
}

test_tenant_cost_limit if {
	over := dr(base("deploy_release"), reg("/policy", {"version": 1, "release_freeze": false, "max_cost_ceiling_minor": 499}))
	over.decision == "DENY"
	over.rule_id == "release-deny-over-tenant-cost-limit"
	dr(base("deploy_release"), reg("/policy", {"version": 1, "release_freeze": false, "max_cost_ceiling_minor": 500})).decision == "AWAIT_APPROVAL"
	"release-deny-over-tenant-cost-limit" in dr(base("restore_release"), reg("/policy", {"version": 1, "release_freeze": false, "max_cost_ceiling_minor": 0})).rule_ids
	dr(base("read_release"), reg("/policy", {"version": 1, "release_freeze": false, "max_cost_ceiling_minor": 0})).decision == "ALLOW"
}

test_forged_policy_in_input_does_not_lift_a_freeze if {
	registry := reg("/policy", {"version": 3, "release_freeze": true, "max_cost_ceiling_minor": null})
	inp := object.union(base("deploy_release"), {"policy": {"release_freeze": false}, "tenant_policy": {"release_freeze": false}})
	dr(inp, registry).rule_id == "release-deny-tenant-freeze"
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
	"release-deny-registry-not-current" in r.rule_ids
	"release-deny-inactive-principal" in r.rule_ids
	"release-deny-agent-out-of-scope" in r.rule_ids
}

test_every_missing_field_is_denied if {
	paths := [
		"/tenant_id", "/requester_id", "/agent_id", "/registry_digest", "/target/project", "/target/service",
		"/target/environment", "/artifact/version", "/artifact/digest", "/plan/estimated_cost_minor",
		"/plan/cost_ceiling_minor",
	]
	every path in paths {
		r := d(json.remove(base("deploy_release"), [path]))
		r.decision == "DENY"
		"release-deny-malformed-input" in r.rule_ids
	}
}

test_deny_outranks_approval_and_lists_all_denies if {
	inp := patch(base("deploy_release"), "/artifact/digest", "sha256:other")
	r := dr(inp, reg("/principals/release-agent/status", "suspended"))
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

cases contains [inp, tenants] if {
	some action in ["read_release", "deploy_release", "restore_release", "bogus"]
	some requester in ["alice", "bob"]
	some env in ["staging", "production"]
	some digest in ["sha256:abc", "sha256:other"]
	some cost in [0, 900]
	some recovery in [true, false]
	inp := {
		"action": action,
		"tenant_id": "tenant-a",
		"requester_id": requester,
		"agent_id": "release-agent",
		"target": {"project": "payments", "service": "billing-api", "environment": env},
		"artifact": {"version": "1.5.0", "digest": digest},
		"plan": {"estimated_cost_minor": cost, "cost_ceiling_minor": 500, "recovery_authorized": recovery},
		"registry_digest": "sha256:reg-a",
	}
}

cases contains [base("deploy_release"), registry] if {
	some registry in [
		{},
		production,
		reg("/tenant_status", "suspended"),
		reg("/principals/release-agent/status", "suspended"),
		reg("/principals/release-agent/scopes", []),
		reg("/principals/alice/roles", []),
		reg("/principals/release-agent/lifecycle", "registered"),
		reg("/policy", {"version": 1, "release_freeze": true, "max_cost_ceiling_minor": 100}),
	]
}

cases contains [patch(base("deploy_release"), "/target/environment", "production"), production]

fired contains {"id": r.id, "tier": "deny", "priority": r.priority} if {
	some [inp, registry] in cases
	rules := release.deny_rules with input as inp with data.aegis_registry.tenants as registry
	some r in rules
}

fired contains {"id": r.id, "tier": "approval", "priority": r.priority} if {
	some [inp, registry] in cases
	rules := release.approval_rules with input as inp with data.aegis_registry.tenants as registry
	some r in rules
}

fired contains {"id": r.id, "tier": "allow", "priority": r.priority} if {
	some [inp, registry] in cases
	rules := release.allow_rules with input as inp with data.aegis_registry.tenants as registry
	some r in rules
}

test_catalog_matches_rules if {
	catalog_set := {e | some e in release.catalog}
	fired == catalog_set
	count({e.priority | some e in release.catalog}) == count(release.catalog)
}

test_default_revision_matches if {
	release.policy_revision == "2026-12-27.3"
}
