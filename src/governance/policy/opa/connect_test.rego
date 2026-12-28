package aegis.connect_test

import rego.v1

import data.aegis.connect

d(t) := r if {
	r := connect.decision with input as {"test": t}
}

local(kind) := {"provider": "aws", "kind": kind, "outbound": false, "server_path_from_caller": false}

out(kind, named_by, allowlisted) := {
	"provider": "onprem", "kind": kind, "outbound": true, "server_path_from_caller": false,
	"destination": {"host": "build.example.test", "named_by": named_by, "allowlisted": allowlisted},
}

test_a_test_that_opens_no_connection_is_allowed if {
	r := d(local("aws_format"))
	r.decision == "ALLOW"
	r.allow == true
	r.rule_id == "connect-allow-no-outbound"
	r.policy_id == "aegis.connect"
	r.policy_revision == connect.policy_revision
	d(local("docker_local")).rule_id == "connect-allow-no-outbound"
}

test_the_providers_own_endpoint_and_an_installation_destination_are_allowed if {
	d(out("azure_token", "fixed", false)).rule_id == "connect-allow-fixed-endpoint"
	d(out("kubernetes_api", "installation", false)).rule_id == "connect-allow-installation-destination"
}

test_a_host_the_request_names_must_be_on_the_allowlist if {
	denied := d(out("ssh_port", "caller", false))
	denied.decision == "DENY"
	denied.allow == false
	denied.rule_id == "connect-deny-unlisted-destination"
	allowed := d(out("ssh_port", "caller", true))
	allowed.decision == "ALLOW"
	allowed.rule_id == "connect-allow-listed-destination"

	# Only a true flag counts.
	d(out("docker_api", "caller", "true")).decision == "DENY"
	d(json.remove(out("docker_api", "caller", true), ["/destination/allowlisted"])).decision == "DENY"
}

test_a_path_on_the_server_that_the_request_names_is_refused if {
	kube := object.union(local("kubernetes_kubeconfig"), {"provider": "onprem", "server_path_from_caller": true})
	d(kube).rule_id == "connect-deny-caller-path"
	gcp := object.union(out("gcp_project", "fixed", false), {"server_path_from_caller": true})
	d(gcp).decision == "DENY"
	d(gcp).rule_id == "connect-deny-caller-path"

	# The same test with a path from the installation's configuration is not refused by this rule.
	d(local("kubernetes_kubeconfig")).decision == "ALLOW"
}

malformed := [
	{},
	{"kind": "ssh_port"},
	object.union(local("aws_format"), {"kind": "port_scan"}),
	object.union(local("aws_format"), {"outbound": "false"}),
	object.union(local("aws_format"), {"server_path_from_caller": "no"}),
	# Connects but does not say where, or says so badly.
	object.union(local("ssh_port"), {"outbound": true}),
	json.patch(out("ssh_port", "caller", true), [{"op": "replace", "path": "/destination/host", "value": ""}]),
	json.patch(out("ssh_port", "caller", true), [{"op": "replace", "path": "/destination/host", "value": 7}]),
	json.patch(out("ssh_port", "caller", true), [{"op": "replace", "path": "/destination/named_by", "value": "model"}]),
	# Says it does not connect, for a kind that does; or names a destination for one that does not.
	object.union(out("ssh_port", "fixed", true), {"outbound": false}),
	object.union(local("ssh_port"), {}),
	object.union(local("aws_format"), {"destination": {"host": "h", "named_by": "fixed"}}),
	object.union(out("aws_format", "fixed", true), {}),
]

test_what_is_not_well_formed_is_denied if {
	every t in malformed {
		r := d(t)
		r.decision == "DENY"
		r.rule_id == "connect-deny-malformed"
	}
	connect.decision.decision == "DENY" with input as {}
	connect.decision.decision == "DENY" with input as {"test": "ssh_port"}
}

test_a_denial_beats_an_allow_and_lists_every_denial if {
	both := object.union(out("kubernetes_api", "caller", false), {"server_path_from_caller": true})
	r := d(both)
	r.rule_id == "connect-deny-caller-path"
	r.rule_ids == ["connect-deny-caller-path", "connect-deny-unlisted-destination"]
}

test_default_decision_is_a_denial if {
	# No rule at all can only be simulated: every input fires connect-deny-malformed or an allow.
	r := connect.decision with connect.deny_rules as set() with connect.allow_rules as set()
	r.decision == "DENY"
	r.allow == false
	r.rule_id == "default-deny"
	r.policy_revision == connect.policy_revision
}

grid contains t if {
	some kind in connect.kinds
	some outbound in [true, false]
	some path in [true, false]
	some named_by in ["fixed", "installation", "caller"]
	some allowlisted in [true, false]
	base := {"provider": "onprem", "kind": kind, "outbound": outbound, "server_path_from_caller": path}
	t := object.union(base, {"destination": {"host": "h.example.test", "named_by": named_by, "allowlisted": allowlisted}})
}

grid contains t if {
	some kind in connect.kinds
	some path in [true, false]
	t := {"provider": "onprem", "kind": kind, "outbound": false, "server_path_from_caller": path}
}

fired contains {"id": r.id, "tier": "deny", "priority": r.priority} if {
	some t in grid
	some r in connect.deny_rules with input as {"test": t}
}

fired contains {"id": r.id, "tier": "allow", "priority": r.priority} if {
	some t in grid
	some r in connect.allow_rules with input as {"test": t}
}

test_catalog_matches_rules if {
	fired == {entry | some entry in connect.catalog}
	count(connect.catalog) == count({entry.priority | some entry in connect.catalog})
}

test_every_well_formed_test_is_decided_by_a_rule if {
	every t in grid {
		d(t).rule_id != "default-deny"
	}
}
