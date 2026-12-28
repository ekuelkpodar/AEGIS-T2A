# ==============================================================================
# AEGIS-T2A connection test policy (Enterprise M3)
#
# Decides whether one connection test may be made. It is asked by the gate in
# src/api/connection-tests.ts each time an administrator tests a cloud or
# on-premises connection (POST /cloud/test) or asks for the status of the
# configured ones (GET /cloud/status), before anything is sent.
#
# Input (`test`, described by the server from the request; no credential or
# other configuration value is part of it):
#   provider: aws | azure | gcp | onprem
#   kind:     what the test does (see `kinds`)
#   outbound: true when the test opens a connection
#   destination: for an outbound test: host, and named_by
#             fixed        - the provider's own endpoint, written in the code
#             installation - from the installation's configuration
#             caller       - from the request
#             and allowlisted: true when the host is on the installation's
#             egress allowlist (SANDBOX_ALLOWED_DOMAINS)
#   server_path_from_caller: true when the request names a file on the server
#             for the test to read or hand to a program
#
# Output (`decision`): decision ALLOW | DENY, allow, reason, policy_id,
# policy_revision, rule_id and rule_ids. A denial beats an allow. Anything no
# rule matches is denied.
# ==============================================================================
package aegis.connect

import rego.v1

policy_id := "aegis.connect"

policy_revision := "2026-12-28.1"

test := object.get(input, "test", {})

destination := object.get(test, "destination", {})

kinds := {
	"aws_format", "azure_token", "gcp_project", "ssh_port", "docker_api",
	"docker_local", "kubernetes_api", "kubernetes_kubeconfig",
}

outbound_kinds := {"azure_token", "gcp_project", "ssh_port", "docker_api", "kubernetes_api"}

named_by := object.get(destination, "named_by", "")

well_formed if {
	test.kind in kinds
	is_boolean(test.outbound)
	is_boolean(object.get(test, "server_path_from_caller", false))
	destination_well_formed
}

# A test that connects says where to; one that does not, says nothing.
destination_well_formed if {
	test.outbound == true
	test.kind in outbound_kinds
	is_string(destination.host)
	destination.host != ""
	named_by in {"fixed", "installation", "caller"}
}

destination_well_formed if {
	test.outbound == false
	not test.kind in outbound_kinds
	destination == {}
}

# ------------------------------------------------------------------------------
# Deny
# ------------------------------------------------------------------------------

deny_rules contains {
	"id": "connect-deny-malformed",
	"priority": 200,
	"reason": "The connection test is not described in a form this policy can decide",
} if {
	not well_formed
}

# A path in a request is the caller choosing which of the server's files a
# test reads or hands to a program (a kubeconfig can name a command to run).
deny_rules contains {
	"id": "connect-deny-caller-path",
	"priority": 190,
	"reason": "A connection test does not read or use a file on the server that the request names",
} if {
	test.server_path_from_caller == true
}

deny_rules contains {
	"id": "connect-deny-unlisted-destination",
	"priority": 180,
	"reason": "A connection test reaches a host the request names only when that host is on the installation's egress allowlist",
} if {
	named_by == "caller"
	object.get(destination, "allowlisted", false) != true
}

# ------------------------------------------------------------------------------
# Allow
# ------------------------------------------------------------------------------

allow_rules contains {
	"id": "connect-allow-no-outbound",
	"priority": 10,
	"reason": "The test opens no connection",
} if {
	well_formed
	test.outbound == false
}

allow_rules contains {
	"id": "connect-allow-fixed-endpoint",
	"priority": 9,
	"reason": "The test reaches the provider's own endpoint",
} if {
	well_formed
	named_by == "fixed"
}

allow_rules contains {
	"id": "connect-allow-installation-destination",
	"priority": 8,
	"reason": "The test reaches a destination from the installation's configuration",
} if {
	well_formed
	named_by == "installation"
}

allow_rules contains {
	"id": "connect-allow-listed-destination",
	"priority": 7,
	"reason": "The test reaches a host the request names, which is on the installation's egress allowlist",
} if {
	well_formed
	named_by == "caller"
	destination.allowlisted == true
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
	"policy_id": "aegis.connect",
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
	{"id": "connect-deny-malformed", "tier": "deny", "priority": 200},
	{"id": "connect-deny-caller-path", "tier": "deny", "priority": 190},
	{"id": "connect-deny-unlisted-destination", "tier": "deny", "priority": 180},
	{"id": "connect-allow-no-outbound", "tier": "allow", "priority": 10},
	{"id": "connect-allow-fixed-endpoint", "tier": "allow", "priority": 9},
	{"id": "connect-allow-installation-destination", "tier": "allow", "priority": 8},
	{"id": "connect-allow-listed-destination", "tier": "allow", "priority": 7},
]
