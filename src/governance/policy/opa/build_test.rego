package aegis.build_test

import rego.v1

import data.aegis.build

d(b) := r if {
	r := build.decision with input as {"build": b}
}

b(type, environment, allowed) := {"type": type, "environment": environment, "allowed_in_production": allowed}

test_builds_are_allowed_outside_production if {
	every environment in ["development", "test"] {
		every allowed in [true, false] {
			r := d(b("landing", environment, allowed))
			r.decision == "ALLOW"
			r.allow == true
			r.rule_id == "build-allow-outside-production"
			r.policy_id == "aegis.build"
			r.policy_revision == build.policy_revision
		}
	}
}

test_in_production_a_build_needs_the_installation_to_allow_it if {
	denied := d(b("crud", "production", false))
	denied.decision == "DENY"
	denied.allow == false
	denied.rule_id == "build-deny-production"
	denied.rule_ids == ["build-deny-production"]

	allowed := d(b("crud", "production", true))
	allowed.decision == "ALLOW"
	allowed.rule_id == "build-allow-production-by-installation"
}

malformed := [
	{},
	{"type": "rootkit", "environment": "test", "allowed_in_production": false},
	{"type": "crud", "environment": "staging", "allowed_in_production": false},
	{"type": "crud", "environment": "production", "allowed_in_production": "true"},
	{"type": "crud", "environment": "production"},
	{"environment": "test", "allowed_in_production": true},
	{"type": "crud", "allowed_in_production": true},
]

test_what_is_not_well_formed_is_denied if {
	every bad in malformed {
		r := d(bad)
		r.decision == "DENY"
		r.rule_id == "build-deny-malformed"
		r.rule_ids == ["build-deny-malformed"]
	}
	build.decision.rule_id == "build-deny-malformed" with input as {}
	build.decision.rule_id == "build-deny-malformed" with input as {"build": "landing"}
}

test_default_decision_is_a_denial if {
	# No rule at all can only be simulated: every input fires a denial or an allow.
	r := build.decision with build.deny_rules as set() with build.allow_rules as set()
	r.decision == "DENY"
	r.allow == false
	r.rule_id == "default-deny"
	r.policy_revision == build.policy_revision
}

grid contains one if {
	some type in ["crud", "landing", "api", "dashboard", "custom", "other"]
	some environment in ["development", "test", "production"]
	some allowed in [true, false]
	one := b(type, environment, allowed)
}

fired contains {"id": r.id, "tier": "deny", "priority": r.priority} if {
	some one in grid
	some r in build.deny_rules with input as {"build": one}
}

fired contains {"id": r.id, "tier": "allow", "priority": r.priority} if {
	some one in grid
	some r in build.allow_rules with input as {"build": one}
}

test_catalog_matches_rules if {
	fired == {entry | some entry in build.catalog}
	count(build.catalog) == count({entry.priority | some entry in build.catalog})
}

test_every_build_is_decided_by_a_rule if {
	every one in grid {
		d(one).rule_id != "default-deny"
	}
}
