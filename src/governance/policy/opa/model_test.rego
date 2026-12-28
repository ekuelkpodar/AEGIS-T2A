package aegis.model_test

import rego.v1

import data.aegis.model

d(c) := r if {
	r := model.decision with input as {"call": c}
}

c(provider, name, approved) := {"provider": provider, "model": name, "purpose": "plan", "approved_models": approved}

test_with_no_list_the_configured_provider_is_used if {
	r := d(c("ollama", "llama3", []))
	r.decision == "ALLOW"
	r.allow == true
	r.rule_id == "model-allow-no-approved-list"
	r.policy_id == "aegis.model"
	r.policy_revision == model.policy_revision
	d(json.remove(c("ollama", "llama3", []), ["/approved_models"])).rule_id == "model-allow-no-approved-list"
}

test_with_a_list_only_a_listed_provider_and_model_is_used if {
	approved := ["anthropic:claude-opus", "ollama:*"]
	d(c("anthropic", "claude-opus", approved)).rule_id == "model-allow-approved"
	d(c("ollama", "anything", approved)).rule_id == "model-allow-approved"
	d(c("ollama", "provider-default", approved)).rule_id == "model-allow-approved"

	denied := d(c("anthropic", "claude-haiku", approved))
	denied.decision == "DENY"
	denied.allow == false
	denied.rule_id == "model-deny-unapproved"
	d(c("openai", "gpt", approved)).rule_id == "model-deny-unapproved"

	# The choice left to the provider is not any model: it needs the provider's wildcard.
	d(c("anthropic", "provider-default", approved)).rule_id == "model-deny-unapproved"

	# An entry is matched whole.
	d(c("anthropic", "claude-opus-next", approved)).decision == "DENY"
	d(c("ollama2", "x", approved)).decision == "DENY"
	d(c("x", "*", ["*:*"])).decision == "DENY"
}

t(provider, name, approved, tenant) := object.union(c(provider, name, approved), {"tenant_approved_models": tenant})

test_a_tenants_list_narrows_what_the_installation_allows_and_never_widens_it if {
	# No tenant list: as before.
	d(t("ollama", "llama3", [], [])).rule_id == "model-allow-no-approved-list"

	# The tenant lists models and the installation does not.
	d(t("ollama", "llama3", [], ["ollama:llama3"])).decision == "ALLOW"
	denied := d(t("ollama", "mistral", [], ["ollama:llama3"]))
	denied.decision == "DENY"
	denied.rule_id == "model-deny-unapproved-by-tenant"
	denied.rule_ids == ["model-deny-unapproved-by-tenant"]
	d(t("anthropic", "claude-opus", [], ["anthropic:*"])).decision == "ALLOW"
	d(t("ollama", "provider-default", [], ["ollama:llama3"])).rule_id == "model-deny-unapproved-by-tenant"

	# Both list: the call must be on both.
	d(t("ollama", "llama3", ["ollama:*"], ["ollama:llama3"])).rule_id == "model-allow-approved"
	d(t("ollama", "mistral", ["ollama:*"], ["ollama:llama3"])).rule_id == "model-deny-unapproved-by-tenant"

	# A tenant cannot approve what the installation does not.
	both := d(t("openai", "gpt", ["ollama:*"], ["openai:*"]))
	both.decision == "DENY"
	both.rule_id == "model-deny-unapproved"
	neither := d(t("openai", "gpt", ["ollama:*"], ["ollama:*"]))
	neither.rule_id == "model-deny-unapproved"
	neither.rule_ids == ["model-deny-unapproved", "model-deny-unapproved-by-tenant"]

	# A tenant list that is not a list of strings is malformed, not ignored.
	d(t("ollama", "llama3", [], "ollama:*")).rule_id == "model-deny-malformed"
	d(t("ollama", "llama3", [], [7])).rule_id == "model-deny-malformed"
}

u(tokens, limit) := object.union(c("ollama", "llama3", []), {"tenant_usage": {"tokens_today": tokens, "daily_limit": limit}})

test_a_tenant_at_its_daily_token_limit_is_refused if {
	d(u(0, 1000)).decision == "ALLOW"
	d(u(999, 1000)).decision == "ALLOW"

	at := d(u(1000, 1000))
	at.decision == "DENY"
	at.rule_id == "model-deny-tenant-token-limit"
	d(u(250000, 1000)).rule_id == "model-deny-tenant-token-limit"

	# A limit of nothing refuses every call; no limit refuses none.
	d(u(0, 0)).rule_id == "model-deny-tenant-token-limit"
	d(u(999999999, null)).decision == "ALLOW"
	d(c("ollama", "llama3", [])).decision == "ALLOW"

	# A limit or a total that is not a number is malformed, not ignored.
	d(u(10, "1000")).rule_id == "model-deny-malformed"
	d(u("10", 1000)).rule_id == "model-deny-malformed"
	d(u(-1, 1000)).rule_id == "model-deny-malformed"
	d(u(10, -5)).rule_id == "model-deny-malformed"
	d(object.union(c("ollama", "llama3", []), {"tenant_usage": {"daily_limit": 1000}})).rule_id == "model-deny-malformed"
}

malformed := [
	{},
	{"provider": "ollama", "model": "m", "purpose": "plan", "approved_models": "ollama:*"},
	{"provider": "ollama", "model": "m", "purpose": "plan", "approved_models": [7]},
	{"provider": "ollama", "model": "m", "purpose": "chat", "approved_models": []},
	{"provider": "", "model": "m", "purpose": "plan", "approved_models": []},
	{"provider": "ollama", "model": "", "purpose": "plan", "approved_models": []},
	{"provider": 1, "model": "m", "purpose": "plan", "approved_models": []},
	{"provider": "ollama", "model": null, "purpose": "plan", "approved_models": []},
	{"provider": "ollama", "model": "m", "approved_models": []},
]

test_what_is_not_well_formed_is_denied if {
	every bad in malformed {
		r := d(bad)
		r.decision == "DENY"
		r.rule_id == "model-deny-malformed"
		r.rule_ids == ["model-deny-malformed"]
	}
	model.decision.rule_id == "model-deny-malformed" with input as {}
	model.decision.rule_id == "model-deny-malformed" with input as {"call": "plan"}
}

test_default_decision_is_a_denial if {
	# No rule at all can only be simulated: every input fires a denial or an allow.
	r := model.decision with model.deny_rules as set() with model.allow_rules as set()
	r.decision == "DENY"
	r.allow == false
	r.rule_id == "default-deny"
	r.policy_revision == model.policy_revision
}

grid contains call if {
	some provider in ["ollama", "anthropic", ""]
	some name in ["m1", "provider-default"]
	some purpose in ["intent", "plan", "build", "chat"]
	some approved in [[], ["ollama:*"], ["anthropic:m1"]]
	some tenant in [[], ["ollama:m1"]]
	some usage in [{"tokens_today": 5, "daily_limit": null}, {"tokens_today": 5, "daily_limit": 5}]
	call := {"provider": provider, "model": name, "purpose": purpose, "approved_models": approved, "tenant_approved_models": tenant, "tenant_usage": usage}
}

fired contains {"id": r.id, "tier": "deny", "priority": r.priority} if {
	some call in grid
	some r in model.deny_rules with input as {"call": call}
}

fired contains {"id": r.id, "tier": "allow", "priority": r.priority} if {
	some call in grid
	some r in model.allow_rules with input as {"call": call}
}

test_catalog_matches_rules if {
	fired == {entry | some entry in model.catalog}
	count(model.catalog) == count({entry.priority | some entry in model.catalog})
}

test_every_call_is_decided_by_a_rule if {
	every call in grid {
		d(call).rule_id != "default-deny"
	}
}
