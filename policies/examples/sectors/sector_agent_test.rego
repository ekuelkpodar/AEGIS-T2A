package aegis.sector.agent_test

import data.aegis.sector.agent
import rego.v1

# Build a fully valid call for any sector and tool.
valid(s, name) := {
	"sector": s,
	"actor": {"id": "agent-1", "identity_verified": true, "requested_by": "pat"},
	"action": {"tool": name, "data_classes": data.sectors[s].tools[name].data},
	"context": {
		"kill_switch": false,
		"untrusted_content": false,
		"hosting": "set-below",
		"facts": {f: true | some f in object.get(data.sectors[s].tools[name], "requires", [])},
		"approvals": [{"id": sprintf("person-%d", [i]), "role": object.get(data.sectors[s].tools[name], "approver", "none")} | some i in numbers.range(1, 3)],
	},
}

patch(obj, path, value) := json.patch(obj, [{"op": "add", "path": path, "value": value}])

pairs := {[s, t] | some s, sec in data.sectors; some t, _ in sec.tools}

# Test one data class at a time, in a hosting type that class allows.
hosted(s, t, c) := patch(patch(valid(s, t), "/action/data_classes", [c]), "/context/hosting", data.sectors[s].data_hosting[c][0]) if data.sectors[s].data_hosting[c]

else := patch(valid(s, t), "/action/data_classes", [c])

test_sixteen_sectors if count(data.sectors) == 16

test_every_valid_call_allowed if {
	every p in pairs {
		inp := patch(valid(p[0], p[1]), "/action/data_classes", [])
		agent.output.decision == "allow" with input as inp
	}
}

test_every_listed_data_class_works_in_approved_hosting if {
	every p in pairs {
		every c in data.sectors[p[0]].tools[p[1]].data {
			agent.output.decision == "allow" with input as hosted(p[0], p[1], c)
		}
	}
}

test_every_protected_class_blocked_in_public_hosting if {
	every p in pairs {
		every c in data.sectors[p[0]].tools[p[1]].data {
			blocked_or_unrestricted(p[0], p[1], c)
		}
	}
}

blocked_or_unrestricted(s, _, c) if not data.sectors[s].data_hosting[c]

blocked_or_unrestricted(s, t, c) if {
	inp := patch(patch(valid(s, t), "/action/data_classes", [c]), "/context/hosting", "public_saas")
	"hosting-not-allowed" in agent.output.rule_ids with input as inp
}

test_every_prohibited_action_denied_even_with_approvals if {
	every s, sec in data.sectors {
		count(sec.prohibited) >= 3
		every t, _ in sec.prohibited {
			inp := {"sector": s, "actor": {"id": "a", "identity_verified": true}, "action": {"tool": t, "data_classes": []}, "context": {"kill_switch": false, "approvals": [{"id": "x", "role": sec.approver}, {"id": "y", "role": sec.approver}]}}
			agent.output.decision == "deny" with input as inp
			"prohibited-action" in agent.output.rule_ids with input as inp
		}
	}
}

test_no_sector_lists_a_control_tool if {
	every p in pairs { data.sectors[p[0]].tools[p[1]].tier in {"read", "draft", "act"} }
}

test_every_required_fact_is_enforced if {
	every p in pairs {
		every f in object.get(data.sectors[p[0]].tools[p[1]], "requires", []) {
			inp := patch(patch(valid(p[0], p[1]), "/action/data_classes", []), sprintf("/context/facts/%s", [f]), false)
			"required-fact-missing" in agent.output.rule_ids with input as inp
		}
	}
}

test_every_act_tool_waits_for_a_person_after_outside_content if {
	every p in pairs { waits(p[0], p[1]) }
}

waits(s, t) if data.sectors[s].tools[t].tier != "act"

waits(s, t) if {
	i := patch(patch(patch(valid(s, t), "/action/data_classes", []), "/context/approvals", []), "/context/untrusted_content", true)
	agent.output.decision == "require_approval" with input as i
}

base := patch(valid("water", "create_work_order"), "/action/data_classes", [])

test_self_approval_ignored if {
	i := patch(base, "/context/approvals", [{"id": "pat", "role": "licensed_operator"}])
	agent.output.decision == "require_approval" with input as i
}

test_agent_approval_ignored if {
	i := patch(base, "/context/approvals", [{"id": "agent-1", "role": "licensed_operator"}])
	agent.output.decision == "require_approval" with input as i
}

test_wrong_role_ignored if {
	i := patch(base, "/context/approvals", [{"id": "kim", "role": "intern"}])
	agent.output.decision == "require_approval" with input as i
}

test_same_person_twice_counts_once if {
	i := patch(patch(valid("financial-services", "initiate_payment"), "/action/data_classes", []), "/context/approvals", [{"id": "kim", "role": "payments_approver"}, {"id": "kim", "role": "payments_approver"}])
	agent.output.decision == "require_approval" with input as i
}

test_kill_switch if "kill-switch" in agent.output.rule_ids with input as patch(base, "/context/kill_switch", true)

test_kill_switch_missing_fails_closed if {
	"kill-switch" in agent.output.rule_ids with input as json.remove(base, ["/context/kill_switch"])
}

test_unverified_agent if "agent-not-verified" in agent.output.rule_ids with input as patch(base, "/actor/identity_verified", false)

test_unknown_tool if "tool-not-listed" in agent.output.rule_ids with input as patch(base, "/action/tool", "surprise")

test_unknown_sector if "unknown-sector" in agent.output.rule_ids with input as patch(base, "/sector", "space")

test_missing_data_classes if "data-classes-missing" in agent.output.rule_ids with input as json.remove(base, ["/action/data_classes"])

test_wrong_data_class if "data-class-not-allowed" in agent.output.rule_ids with input as patch(base, "/action/data_classes", ["phi"])

test_control_tier_refused if {
	bad := {"x": {"approver": "a", "prohibited": {}, "data_hosting": {}, "tools": {"spin": {"tier": "control", "data": []}}}}
	i := patch(patch(base, "/sector", "x"), "/action/tool", "spin")
	"control-tier" in agent.output.rule_ids with input as i with data.sectors as bad
}

test_empty_input_denied if agent.output.decision == "deny" with input as {}

test_unknown_tier_falls_to_default_deny if {
	odd := {"x": {"approver": "a", "prohibited": {}, "data_hosting": {}, "tools": {"spin": {"tier": "typo", "data": []}}}}
	i := patch(patch(base, "/sector", "x"), "/action/tool", "spin")
	o := agent.output with input as i with data.sectors as odd
	o.decision == "deny"
	o.rule_ids == ["default-deny"]
	o.reasons == ["No matching policy path"]
}
