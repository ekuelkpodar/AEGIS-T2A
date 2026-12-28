# Critical infrastructure sector policies (Rego)

One policy engine and 16 sector files that decide what an AI agent may do in each U.S. critical infrastructure sector.

These are starter examples, not legal advice or proof of compliance. Entries marked "Default:" are design choices, not legal requirements. Tool names and approver roles are placeholders.

## Files

- `sector_agent.rego`: the engine. It never names a sector.
- `sector_agent_test.rego`: tests that run across every sector file.
- `<sector>.yaml`: allowed tools, approvals, required facts, prohibited actions and approved hosting.
- `water.input.json`: an example request.

## Decision contract

The output has the same shape as `../industry/`: `decision`, `reasons`, `policy_id` and `rule_ids`, with deny > require_approval > allow > default deny.

The input is different, so the runtime can't send requests here without an adapter:

- `sector` and `action.tool` select the rule.
- `action.data_classes` is required. Use `[]` for none.
- `context.approvals` is a list of `{id, role}` objects, not strings. The agent, the requester, wrong roles and duplicates don't count.
- `context.kill_switch` must be `false`, and `actor.identity_verified` must be `true`. Missing values deny.
- `context.facts` holds what the gateway confirmed, such as `customer_authenticated`.
- `context.untrusted_content` defaults to `true`. When true, every `act` tool needs at least one approval.

The gateway must set identity, facts, hosting, approvals and the kill switch from its own systems. Never let the model supply them.

## Tiers

`read`, `draft` and `act` can be allowed. `control`, meaning direct control of physical equipment, is always denied.

## Run

```bash
opa test --coverage policies/examples/sectors/
opa eval -d policies/examples/sectors/ -I -f pretty 'data.aegis.sector.agent.output' < policies/examples/sectors/water.input.json
```
