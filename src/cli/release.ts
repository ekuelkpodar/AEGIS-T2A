/**
 * `aegis release ...`: governed releases from the command line (Enterprise M1).
 *
 * A client of the running API. It holds no authority of its own: every
 * command is the token's subject acting through the same routes, roles and
 * separation-of-duties checks as any other caller. The token is read from
 * AEGIS_TOKEN (never a flag, so it stays out of shell history and process
 * lists) and is never printed.
 *
 * `verify-evidence` is the exception: it works offline on two files.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import type { Command } from 'commander';
import { getConfig } from '../core/config.js';
import type { VerificationKey } from '../core/keystore.js';
import { verifyReleaseEvidence, type ReleaseEvidencePackage } from '../release/evidence.js';
import type { OperationView } from '../release/types.js';
import { runMigrations } from '../core/database.js';
import { bootstrapTenant, setPrincipalRoles, setTenantStatus } from '../release/registry.js';

export class CliError extends Error {}

interface ApiResult {
  operation?: OperationView;
  operations?: OperationView[];
  reviewable?: OperationView[];
  ownRequests?: { operationId: string; reason: string }[];
  evidence?: ReleaseEvidencePackage;
  outcomes?: Record<string, unknown>;
  created?: boolean;
}

async function api(method: string, path: string, body?: unknown): Promise<ApiResult> {
  const token = process.env['AEGIS_TOKEN'];
  if (!token) throw new CliError('Set AEGIS_TOKEN to a bearer token for the API (for local use: aegis token issue)');
  const base = (process.env['AEGIS_API_URL'] ?? `http://127.0.0.1:${getConfig().port}`).replace(/\/+$/, '');
  let res: Response;
  try {
    res = await fetch(`${base}/api/v1${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new CliError(`Could not reach the AEGIS API at ${base}. Is the server running? (AEGIS_API_URL overrides the address.)`);
  }
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = text ? JSON.parse(text) as Record<string, unknown> : {};
  } catch {
    throw new CliError(`The API answered HTTP ${res.status} with a body that is not JSON`);
  }
  if (!res.ok) {
    const details = Array.isArray(json['details']) ? ` (${(json['details'] as string[]).join('; ')})` : '';
    throw new CliError(`${String(json['error'] ?? `HTTP ${res.status}`)}${json['code'] ? ` [${String(json['code'])}]` : ''}${details}`);
  }
  return json as ApiResult;
}

function line(op: OperationView): string {
  const reason = op.reasonCode ? ` (${op.reasonCode})` : '';
  return `${op.operationId}  ${(op.state + reason).padEnd(28)} ${op.plan.target.service}/${op.plan.target.environment}  ${op.plan.preconditions.currentVersion} -> ${op.plan.artifact.version}  by ${op.requesterId}${op.mode === 'simulated' ? '  [simulation]' : ''}`;
}

/** One line for a deployment comparison. "not checked" is said as such, with its reason. */
function deploymentLine(check: NonNullable<OperationView['deploymentCheck']> | { outcome: string; reason?: string }): string {
  if (check.outcome === 'not_checked') return `not checked (${'reason' in check ? check.reason : 'no reason recorded'}); this is not a match`;
  return 'deploymentId' in check ? `${check.outcome}: deployment ${check.deploymentId} deployed ${check.deployedCommit}, the artifact's recorded commit is ${check.expectedCommit}` : check.outcome;
}

function show(op: OperationView, print: (s: string) => void): void {
  print(line(op));
  print(`  plan digest  ${op.planDigest}`);
  print(`  policy       ${op.policy.policyId} rev ${op.policy.revision}: ${op.policy.outcome} (${op.policy.ruleId})`);
  for (const d of op.diff) print(`  ${d}`);
  if (op.simulation.unknowns.length > 0) print(`  unknowns     ${op.simulation.unknowns.join('; ')}`);
  if (op.approval) print(`  decision     ${op.approval.decision} by ${op.approval.reviewerId} at ${op.approval.decidedAt}, expires ${op.approval.expiresAt}`);
  if (op.receipt) print(`  receipt      ${op.receipt.providerKey} -> revision ${op.receipt.resultingRevision} (${op.receipt.source})`);
  if (op.verification) print(`  verification ${op.verification.result}: version ${op.verification.observedVersion}, health ${op.verification.observedHealth}`);
  if (op.recovery) print(`  recovery     ${op.recovery.result}: ${op.recovery.detail}`);
  if (op.deploymentCheck) print(`  deployment   ${deploymentLine(op.deploymentCheck)}`);
  if (op.reasonDetail) print(`  reason       ${op.reasonDetail}`);
  for (const step of op.nextSteps) print(`  next         ${step}`);
}

export function registerReleaseCommands(program: Command, print: (s: string) => void = console.log): void {
  const release = program.command('release').description('Governed releases (needs GOVERNED_RELEASE_ENABLED on the server and AEGIS_TOKEN here)');
  const json = (cmd: Command): Command => cmd.option('--json', 'print the full JSON answer');
  const done = (options: { json?: boolean }, result: ApiResult, human: () => void): void => {
    if (options.json) print(JSON.stringify(result, null, 2));
    else human();
  };

  json(release.command('request').description('Plan and simulate a release, and ask for review'))
    .requiredOption('--service <name>')
    .requiredOption('--environment <name>')
    .requiredOption('--artifact-version <version>')
    .requiredOption('--artifact-digest <sha256:...>')
    .requiredOption('--agent <id>', 'the registered agent that will act for you')
    .requiredOption('--idempotency-key <key>', 'repeat the same key to get the same operation back')
    .option('--project <name>')
    .option('--simulate', 'simulation only: nothing can be approved or sent')
    .option('--no-recovery', 'do not restore the previous release if the new one is unhealthy')
    .option('--deployment-id <number>', 'a deployment on the target\'s source host to compare with the artifact\'s recorded commit once the release is verified')
    .action(async (o: Record<string, string | boolean | undefined>) => {
      const result = await api('POST', '/operations/releases', {
        service: o['service'], environment: o['environment'], project: o['project'],
        artifact: { version: o['artifactVersion'], digest: o['artifactDigest'] },
        agentId: o['agent'], idempotencyKey: o['idempotencyKey'],
        // From the environment, never a flag, so it stays out of shell history and process listings.
        ...(process.env['AEGIS_AGENT_CREDENTIAL'] ? { agentCredential: process.env['AEGIS_AGENT_CREDENTIAL'] } : {}),
        mode: o['simulate'] ? 'simulated' : 'live', authorizeRecovery: o['recovery'] !== false,
        // Sent as a number or not at all: the server refuses anything that is not a positive whole number.
        ...(o['deploymentId'] !== undefined ? { deploymentId: /^[0-9]{1,15}$/.test(String(o['deploymentId'])) ? Number(o['deploymentId']) : o['deploymentId'] } : {}),
      });
      done(o, result, () => {
        print(result.created ? 'Created.' : 'This idempotency key was already used; showing the existing operation.');
        show(result.operation!, print);
      });
    });

  json(release.command('list').description('List your tenant\'s operations'))
    .option('--state <states>', 'comma-separated states, e.g. uncertain,manual_review')
    .action(async (o: { state?: string; json?: boolean }) => {
      const result = await api('GET', `/operations${o.state ? `?state=${encodeURIComponent(o.state)}` : ''}`);
      done(o, result, () => {
        if (result.operations!.length === 0) print('No operations.');
        for (const op of result.operations!) print(line(op));
      });
    });

  json(release.command('inbox').description('Plans waiting for your decision')).action(async (o: { json?: boolean }) => {
    const result = await api('GET', '/approvals/inbox');
    done(o, result, () => {
      if (result.reviewable!.length === 0) print('Nothing to review.');
      for (const op of result.reviewable!) show(op, print);
      for (const own of result.ownRequests!) print(`${own.operationId}  ${own.reason}`);
    });
  });

  json(release.command('show <operationId>').description('Show one operation')).action(async (id: string, o: { json?: boolean }) => {
    const result = await api('GET', `/operations/${encodeURIComponent(id)}`);
    done(o, result, () => show(result.operation!, print));
  });

  for (const [name, decision] of [['approve', 'approved'], ['reject', 'rejected']] as const) {
    json(release.command(`${name} <operationId>`).description(`${name === 'approve' ? 'Approve' : 'Reject'} a plan as its reviewer (you must not be the requester)`))
      .requiredOption('--digest <sha256:...>', 'the plan digest you reviewed; a decision applies to that exact plan only')
      .option('--reason <text>')
      .action(async (id: string, o: { digest: string; reason?: string; json?: boolean }) => {
        const result = await api('POST', `/operations/${encodeURIComponent(id)}/decision`, { decision, planDigest: o.digest, reason: o.reason });
        done(o, result, () => show(result.operation!, print));
      });
  }

  for (const name of ['execute', 'reconcile'] as const) {
    json(release.command(`${name} <operationId>`).description(name === 'execute'
      ? 'Run an approved release: recheck, write once, verify, recover if authorized'
      : 'Ask the provider what happened to an operation whose outcome is unknown'))
      .action(async (id: string, o: { json?: boolean }) => {
        const result = await api('POST', `/operations/${encodeURIComponent(id)}/${name}`, {});
        done(o, result, () => show(result.operation!, print));
      });
  }

  release.command('evidence <operationId>').description('Export the redacted evidence package')
    .option('--out <file>', 'write to a file instead of printing')
    .action(async (id: string, o: { out?: string }) => {
      const { evidence } = await api('GET', `/operations/${encodeURIComponent(id)}/evidence`);
      const text = `${JSON.stringify(evidence, null, 2)}\n`;
      if (o.out) {
        writeFileSync(o.out, text);
        print(`Wrote ${evidence!.timeline.length} record(s) to ${o.out}`);
      } else print(text.trimEnd());
    });

  // ---- Tenant registry (Enterprise M2) ----
  const policy = program.command('policy').description('Your tenant\'s own policy: limits on releases, and the named operations it trusts to write with a credential');
  policy.command('show').description('The policy in force and its pending changes').action(async () => {
    const { policy: p } = await api('GET', '/tenant/policy') as { policy: { version: number; releaseFreeze: boolean; maxCostCeilingMinor: number | null; trustedOperations?: string[]; enabledOperations?: string[]; approvedModels?: string[] } };
    print(`Version ${p.version}: releases ${p.releaseFreeze ? 'FROZEN (recovery still works)' : 'not frozen'}; highest cost ceiling ${p.maxCostCeilingMinor ?? 'not limited by the tenant'}.`);
    print(`Named operations this tenant's plans may use: ${p.enabledOperations?.length ? p.enabledOperations.join(', ') : 'none'}.`);
    print(`Daily token limit for model calls: ${(p as { dailyTokenLimit?: number | null }).dailyTokenLimit ?? 'none'}.`);
    print(`Models this tenant approves: ${p.approvedModels?.length ? p.approvedModels.join(', ') : 'no list of its own (the installation\'s applies)'}.`);
    print(`Operations trusted to write with a credential without an approval: ${p.trustedOperations?.length ? p.trustedOperations.join(', ') : 'none'}.`);
    const { changes } = await api('GET', '/tenant/policy/changes') as { changes: { changeId: string; status: string; proposedBy: string; changes: Record<string, unknown>; reason: string }[] };
    for (const c of changes.filter((x) => x.status === 'pending')) print(`  pending ${c.changeId} by ${c.proposedBy}: ${JSON.stringify(c.changes)} (${c.reason})`);
  });
  policy.command('model-usage').description('Measured model usage of your tenant: calls a model answered and the token counts providers reported').action(async () => {
    const { usage } = await api('GET', '/tenant/model-usage') as unknown as { usage: { day: string; provider: string; model: string; purpose: string; calls: number; unreportedCalls: number; inputTokens: number; outputTokens: number }[] };
    if (usage.length === 0) print('No model call has been answered for this tenant.');
    for (const u of usage) {
      print(`${u.day} ${u.provider}:${u.model} ${u.purpose}: ${u.calls} call(s), ${u.inputTokens} input and ${u.outputTokens} output tokens${u.unreportedCalls ? `; ${u.unreportedCalls} call(s) reported no counts and add none` : ''}`);
    }
  });
  // A new file each time, never over one: a copy or checkpoint that was kept is not replaced by a later one.
  const keep = (file: string, value: unknown): void => {
    try {
      writeFileSync(file, `${JSON.stringify(value)}\n`, { flag: 'wx', mode: 0o640 });
    } catch (error) {
      throw new CliError((error as NodeJS.ErrnoException).code === 'EEXIST' ? `${file} exists already; nothing was written. Choose a new file name.` : `Could not write ${file}`);
    }
  };
  policy.command('audit-export').description('A copy of your tenant\'s audit events with the public keys that signed them; check it with: aegis audit --verify-export <file>')
    .requiredOption('--out <file>', 'A new file to write the copy to').action(async (o: { out: string }) => {
      const copy = await api('GET', '/tenant/audit/export') as unknown as { tenantId: string; eventCount: number };
      keep(o.out, copy);
      print(`Wrote ${copy.eventCount} event(s) of tenant ${copy.tenantId} to ${o.out}. The taking of this copy is now itself on the ledger.`);
    });
  policy.command('audit-checkpoint').description('A signed note of how far your tenant\'s events have gone, to keep and to check a later copy against (--against)')
    .requiredOption('--out <file>', 'A new file to write the checkpoint to').action(async (o: { out: string }) => {
      const { checkpoint } = await api('GET', '/tenant/audit/checkpoint') as unknown as { checkpoint: { tenantId: string; tenantSeq: number; takenAt: string } };
      keep(o.out, checkpoint);
      print(`Wrote the checkpoint of tenant ${checkpoint.tenantId} at event number ${checkpoint.tenantSeq} (${checkpoint.takenAt}) to ${o.out}. Keep it somewhere this installation cannot change.`);
    });
  policy.command('operations').description('The named operations this installation declares, and which of them your tenant has enabled').action(async () => {
    const { operations } = await api('GET', '/tenant/operations') as unknown as { operations: { id: string; description: string; effect: string; method: string; origin: string; path: string; usesCredential: boolean; digest: string; enabled: boolean; reviewed: boolean }[] };
    if (operations.length === 0) print('This installation declares no named operations.');
    for (const op of operations) {
      const state = !op.enabled ? 'not enabled' : op.reviewed ? 'enabled' : 'enabled, but CHANGED since it was reviewed: not usable until enabled again';
      print(`${op.id} [${op.effect}${op.usesCredential ? ', with a credential' : ''}] ${op.method} ${op.origin}${op.path} - ${op.description}`);
      print(`  ${state}; digest ${op.digest.slice(0, 16)}`);
    }
  });
  policy.command('propose').description('Propose a change (policy author); someone else must approve it')
    .requiredOption('--reason <text>').option('--freeze', 'stop new releases').option('--unfreeze', 'allow releases again')
    .option('--max-cost-ceiling <minor units>', 'highest cost ceiling a release may carry').option('--no-max-cost-ceiling', 'remove the tenant\'s cost limit')
    .option('--trusted-operations <ids>', 'the whole list of named operations (comma-separated ids, or "none") whose credentialed writes need no approval')
    .option('--daily-token-limit <tokens>', 'the most tokens model calls made for this tenant may use in one UTC day').option('--no-daily-token-limit', 'remove the tenant\'s token limit')
    .option('--approved-models <list>', 'the whole list of models this tenant approves (comma-separated <provider>:<model> or <provider>:*, or "none" for no list of its own)')
    .option('--enabled-operations <ids>', 'the whole list of named operations (comma-separated ids, or "none") this tenant\'s plans may use')
    .action(async (o: { reason: string; freeze?: boolean; unfreeze?: boolean; maxCostCeiling?: string | false; trustedOperations?: string; enabledOperations?: string; approvedModels?: string; dailyTokenLimit?: string | false }) => {
      const body: Record<string, unknown> = { reason: o.reason };
      if (o.freeze) body['releaseFreeze'] = true;
      if (o.unfreeze) body['releaseFreeze'] = false;
      if (o.maxCostCeiling === false) body['maxCostCeilingMinor'] = null;
      else if (typeof o.maxCostCeiling === 'string') body['maxCostCeilingMinor'] = Number(o.maxCostCeiling);
      if (o.trustedOperations !== undefined) body['trustedOperations'] = o.trustedOperations === 'none' ? [] : o.trustedOperations.split(',').map((s) => s.trim()).filter(Boolean);
      if (o.dailyTokenLimit === false) body['dailyTokenLimit'] = null;
      else if (typeof o.dailyTokenLimit === 'string') body['dailyTokenLimit'] = Number(o.dailyTokenLimit);
      if (o.approvedModels !== undefined) body['approvedModels'] = o.approvedModels === 'none' ? [] : o.approvedModels.split(',').map((s) => s.trim()).filter(Boolean);
      if (o.enabledOperations !== undefined) body['enabledOperations'] = o.enabledOperations === 'none' ? [] : o.enabledOperations.split(',').map((s) => s.trim()).filter(Boolean);
      const { change } = await api('POST', '/tenant/policy/changes', body) as { change: { changeId: string; expiresAt: string } };
      print(`Proposed ${change.changeId}. An administrator other than you must approve it before ${change.expiresAt}.`);
    });
  policy.command('approve <changeId>').description('Approve a proposed change (admin, not its author)').action(async (id: string) => {
    const { policy: p } = await api('POST', `/tenant/policy/changes/${encodeURIComponent(id)}/approve`, {}) as { policy: { version: number } };
    print(`Approved. The policy is now at version ${p.version} and in force.`);
  });
  policy.command('reject <changeId>').description('Turn a proposed change down (admin), or withdraw your own').requiredOption('--reason <text>')
    .action(async (id: string, o: { reason: string }) => {
      await api('POST', `/tenant/policy/changes/${encodeURIComponent(id)}/reject`, { reason: o.reason });
      print(`Change ${id} is rejected.`);
    });

  // Legal holds. Named apart from `held`, which is about workflows.
  type HoldView = { holdId: string; tenantId: string | null; reason: string; placedBy: string; placedAt: string; releasedBy: string | null; releasedAt: string | null };
  const scopeOf = (h: HoldView): string => (h.tenantId === null ? 'the whole installation' : `tenant ${h.tenantId}`);
  const legalHold = program.command('legal-hold').description('Legal holds: while one is in force, nothing it covers is removed by this program (installation administrators)');
  legalHold.command('list').description('Every hold, in force or released').action(async () => {
    const { holds } = await api('GET', '/audit/holds') as unknown as { holds: HoldView[] };
    if (holds.length === 0) print('No hold has been placed.');
    for (const h of holds) {
      print(`${h.holdId} on ${scopeOf(h)}, placed ${h.placedAt} by ${h.placedBy}: ${h.reason}${h.releasedAt ? ` (released ${h.releasedAt} by ${h.releasedBy})` : ' (IN FORCE)'}`);
    }
  });
  legalHold.command('place').description('Place a hold on one tenant, or with no --tenant on the whole installation')
    .requiredOption('--reason <text>', 'why the hold is placed; kept with the hold, not written to the ledger').option('--tenant <id>', 'the tenant to hold')
    .action(async (o: { reason: string; tenant?: string }) => {
      const { hold } = await api('POST', '/audit/holds', { reason: o.reason, ...(o.tenant ? { tenantId: o.tenant } : {}) }) as unknown as { hold: HoldView };
      print(`Placed ${hold.holdId} on ${scopeOf(hold)}. It stays in force until released: aegis legal-hold release ${hold.holdId}`);
    });
  legalHold.command('release <holdId>').description('Release a hold in force; the hold stays on record').action(async (holdId: string) => {
    const { hold } = await api('POST', `/audit/holds/${encodeURIComponent(holdId)}/release`, {}) as unknown as { hold: HoldView };
    print(`Released ${hold.holdId} on ${scopeOf(hold)} at ${hold.releasedAt}.`);
  });

  const held = program.command('held').description('Workflows held because a write was sent and how it ended is not known');
  held.command('list').description('The held workflows of your tenant (role approver)').action(async () => {
    const { held: rows } = await api('GET', '/workflows/held') as unknown as { held: { workflowId: string; reason?: string; stepId: string; attempt: number | null; heldSince: string | null; error: string }[] };
    if (rows.length === 0) print('No workflow is held.');
    for (const w of rows) {
      print(w.reason === 'audit_record_missing'
        ? `${w.workflowId} at step ${w.stepId}${w.heldSince ? `, held ${w.heldSince}` : ''}, to be resumed (aegis held resume): ${w.error}`
        : `${w.workflowId} at step ${w.stepId}${w.heldSince ? `, sent ${w.heldSince}` : ''}: ${w.error}`);
    }
  });
  held.command('resolve <workflowId>').description('Say what you found: the write happened (the rest of the plan runs) or it did not (the earlier steps are undone). Not for the requester.')
    .option('--happened', 'the write happened').option('--did-not-happen', 'the write did not happen')
    .requiredOption('--note <text>', 'what you checked')
    .action(async (workflowId: string, o: { happened?: boolean; didNotHappen?: boolean; note: string }) => {
      if (Boolean(o.happened) === Boolean(o.didNotHappen)) throw new CliError('Give exactly one of --happened and --did-not-happen');
      const { workflow } = await api('POST', `/workflows/${encodeURIComponent(workflowId)}/resolve-step`, { happened: Boolean(o.happened), note: o.note }) as unknown as { workflow: { status: string; error?: string } };
      print(`Recorded. The workflow is now ${workflow.status}${workflow.error ? `: ${workflow.error}` : ''}.`);
    });

  held.command('resume <workflowId>').description('Resume a workflow held because the audit record of a completed write is missing; the record is written first (role operator)')
    .action(async (workflowId: string) => {
      const { workflow } = await api('POST', `/workflows/${encodeURIComponent(workflowId)}/resume`, {}) as unknown as { workflow: { status: string; error?: string } };
      print(`The workflow is now ${workflow.status}${workflow.error ? `: ${workflow.error}` : ''}.`);
    });

  const delegation = program.command('delegation').description('Pass on, for a while, part of what you may do through an agent');
  delegation.command('grant').description('Grant another user some of your scopes on an agent (operator)')
    .requiredOption('--agent <id>').requiredOption('--to <userId>').requiredOption('--scopes <a,b>', 'e.g. release:deploy:billing-api:staging')
    .requiredOption('--reason <text>').option('--expires <ISO date-time>', 'default 8 hours; at most 7 days').option('--parent <grantId>', 'grant under a grant you hold')
    .action(async (o: { agent: string; to: string; scopes: string; reason: string; expires?: string; parent?: string }) => {
      const { grant } = await api('POST', '/delegations', {
        agentId: o.agent, granteeId: o.to, scopes: o.scopes.split(',').map((x) => x.trim()).filter(Boolean), reason: o.reason,
        ...(o.expires ? { expiresAt: o.expires } : {}), ...(o.parent ? { parentGrantId: o.parent } : {}),
      }) as { grant: { grantId: string; expiresAt: string; scopes: string[] } };
      print(`Grant ${grant.grantId}: ${o.to} may use ${o.agent} for ${grant.scopes.join(', ')} until ${grant.expiresAt}.`);
    });
  delegation.command('list').description('Grants you made or hold (an administrator sees the tenant\'s)').action(async () => {
    const { grants } = await api('GET', '/delegations') as { grants: { grantId: string; agentId: string; grantorId: string; granteeId: string; expiresAt: string; revokedAt: string | null; effective: string[] }[] };
    if (grants.length === 0) print('No grants.');
    for (const g of grants) print(`${g.grantId}  ${g.agentId}  ${g.grantorId} -> ${g.granteeId}  until ${g.expiresAt}  ${g.revokedAt ? 'revoked' : g.effective.length ? `gives now: ${g.effective.join(', ')}` : 'gives nothing now'}`);
  });
  delegation.command('revoke <grantId>').description('Revoke a grant and every grant made under it').requiredOption('--reason <text>')
    .action(async (id: string, o: { reason: string }) => {
      await api('POST', `/delegations/${encodeURIComponent(id)}/revoke`, { reason: o.reason });
      print(`Grant ${id} is revoked, with every grant made under it.`);
    });

  const tenant = program.command('tenant').description('Tenant registry: principals, agents and release targets');

  tenant.command('bootstrap').description('Host operation: create a tenant and its first administrator in this machine\'s database')
    .requiredOption('--tenant <id>').requiredOption('--name <display name>')
    .requiredOption('--admin <principal id>', 'the token subject of the first administrator').requiredOption('--admin-name <display name>')
    .action((o: { tenant: string; name: string; admin: string; adminName: string }) => {
      runMigrations();
      const created = bootstrapTenant({ tenantId: o.tenant, displayName: o.name, adminId: o.admin, adminName: o.adminName }, new Date().toISOString());
      print(`Created tenant ${created.tenantId} with administrator ${o.admin}. They also need a token carrying the admin role.`);
    });

  for (const [name, status] of [['suspend-tenant', 'suspended'], ['reactivate-tenant', 'active']] as const) {
    tenant.command(`${name} <tenantId>`).description(`Host operation: ${status === 'suspended' ? 'stop' : 'resume'} all governed activity for a tenant`)
      .requiredOption('--reason <text>')
      .action((tenantId: string, o: { reason: string }) => {
        runMigrations();
        print(`Tenant ${tenantId} is now ${setTenantStatus(tenantId, status, o.reason, new Date().toISOString()).status}.`);
      });
  }

  const roleList = (text: string): string[] => text.split(',').map((r) => r.trim()).filter(Boolean);

  tenant.command('set-roles <principalId>').description('Replace the roles a user holds in your tenant (admin). Use --roles "" to remove all.')
    .requiredOption('--roles <operator,approver,assessor,admin>').requiredOption('--reason <text>')
    .action(async (id: string, o: { roles: string; reason: string }) => {
      const { principal, proposal } = await api('PUT', `/tenant/principals/${encodeURIComponent(id)}/roles`, { roles: roleList(o.roles), reason: o.reason }) as { principal: { principalId: string; roles: string[] }; proposal: { proposalId: string; expiresAt: string } | null };
      print(proposal
        ? `Nothing has changed yet. Removing the admin role needs a second administrator: ask one to run "tenant confirm ${proposal.proposalId}" before ${proposal.expiresAt}.`
        : `${principal.principalId} now holds: ${principal.roles.join(', ') || 'no roles'}.`);
    });

  tenant.command('host-set-roles <principalId>').description('Host operation: set a user\'s roles directly in this machine\'s database, e.g. to restore an administrator')
    .requiredOption('--tenant <id>').requiredOption('--roles <operator,approver,assessor,admin>').requiredOption('--reason <text>')
    .action((id: string, o: { tenant: string; roles: string; reason: string }) => {
      runMigrations();
      const principal = setPrincipalRoles(o.tenant, id, roleList(o.roles), o.reason, new Date().toISOString());
      print(`${principal.principalId} now holds: ${(principal.roles ?? []).join(', ') || 'no roles'}. They also need a token carrying the role.`);
    });

  tenant.command('agent <agentId>').description('Show an agent and its record (admin)').action(async (id: string) => {
    const { principal, record } = await api('GET', `/tenant/agents/${encodeURIComponent(id)}`) as { principal: { status: string; ownerId?: string | null; scopes: string[] }; record: Record<string, unknown> | null };
    print(`${id}: ${principal.status}; owner ${principal.ownerId ?? '-'}; ${principal.scopes.join(', ') || 'no scopes'}`);
    if (!record) { print('No record: this agent was seeded, not registered through the registry.'); return; }
    for (const key of ['lifecycle', 'governance', 'purpose', 'accountableTeam', 'autonomyCeiling', 'budgetMinor', 'approvedModels', 'dataClasses', 'approvedBy', 'lastReviewAt', 'nextReviewAt', 'version']) {
      const v = record[key];
      print(`  ${key.padEnd(16)} ${Array.isArray(v) ? v.join(', ') || '-' : v === null || v === '' ? '-' : String(v)}`);
    }
  });

  tenant.command('approve-agent <agentId>').description('Approve an agent\'s record, or review an active agent again (admin, not the agent\'s owner)')
    .requiredOption('--reason <text>').option('--next-review <ISO date-time>', 'default 180 days from now')
    .action(async (id: string, o: { reason: string; nextReview?: string }) => {
      const { record } = await api('POST', `/tenant/agents/${encodeURIComponent(id)}/approve`, { reason: o.reason, ...(o.nextReview ? { nextReviewAt: o.nextReview } : {}) }) as { record: { lifecycle: string; nextReviewAt: string } };
      print(`${id} is ${record.lifecycle}; next review ${record.nextReviewAt}.${record.lifecycle === 'approved' ? ' Run "tenant activate-agent" to let it act.' : ''}`);
    });

  tenant.command('activate-agent <agentId>').description('Let an approved agent act (admin)').requiredOption('--reason <text>')
    .action(async (id: string, o: { reason: string }) => {
      const { record } = await api('POST', `/tenant/agents/${encodeURIComponent(id)}/activate`, { reason: o.reason }) as { record: { lifecycle: string } };
      print(`${id} is ${record.lifecycle}.`);
    });

  tenant.command('issue-agent-credential <agentId>').description('Issue a short-lived credential for an agent (admin). It is printed once and stored nowhere.')
    .option('--ttl-minutes <n>', 'how long it is valid; default 60, at most 1440')
    .action(async (id: string, o: { ttlMinutes?: string }) => {
      const { credential, record } = await api('POST', `/tenant/agents/${encodeURIComponent(id)}/credentials`, o.ttlMinutes ? { ttlMinutes: Number(o.ttlMinutes) } : {}) as { credential: string; record: { credentialId: string; expiresAt: string } };
      print(`Credential ${record.credentialId} for ${id}, valid until ${record.expiresAt}. Give it to the agent as AEGIS_AGENT_CREDENTIAL; it cannot be shown again:`);
      print(credential);
    });

  tenant.command('revoke-agent-credential <agentId> <credentialId>').description('Revoke an agent credential (admin)').requiredOption('--reason <text>')
    .action(async (agentId: string, credentialId: string, o: { reason: string }) => {
      await api('POST', `/tenant/agents/${encodeURIComponent(agentId)}/credentials/${encodeURIComponent(credentialId)}/revoke`, { reason: o.reason });
      print(`Credential ${credentialId} is revoked. A release already requested with it will be stopped before any write.`);
    });

  tenant.command('retire <principalId>').description('Retire a user or agent for good (admin). A user needs a second administrator to confirm.')
    .requiredOption('--reason <text>')
    .action(async (id: string, o: { reason: string }) => {
      const { principal, proposal } = await api('POST', `/tenant/principals/${encodeURIComponent(id)}/retire`, { reason: o.reason }) as { principal: { principalId: string }; proposal: { proposalId: string; expiresAt: string } | null };
      print(proposal
        ? `Nothing has changed yet. Retiring a user needs a second administrator: ask one to run "tenant confirm ${proposal.proposalId}" before ${proposal.expiresAt}.`
        : `${principal.principalId} is retired. This cannot be undone.`);
    });

  tenant.command('proposals').description('List changes waiting for, or decided by, a second administrator (admin)').action(async () => {
    const { proposals } = await api('GET', '/tenant/proposals') as { proposals: { proposalId: string; type: string; subject: string; status: string; proposedBy: string; expiresAt: string; reason: string }[] };
    if (proposals.length === 0) print('No proposals.');
    for (const p of proposals) print(`${p.proposalId}  ${p.status.padEnd(9)} ${p.type.padEnd(18)} ${p.subject}  by ${p.proposedBy}; expires ${p.expiresAt}; ${p.reason}`);
  });

  tenant.command('confirm <proposalId>').description('Confirm a change another administrator proposed (admin)').action(async (id: string) => {
    const { proposal } = await api('POST', `/tenant/proposals/${encodeURIComponent(id)}/confirm`, {}) as { proposal: { type: string; subject: string } };
    print(`Confirmed: ${proposal.type} for ${proposal.subject}.`);
  });

  tenant.command('reject <proposalId>').description('Reject or withdraw a pending proposal (admin)').requiredOption('--reason <text>')
    .action(async (id: string, o: { reason: string }) => {
      const { proposal } = await api('POST', `/tenant/proposals/${encodeURIComponent(id)}/reject`, { reason: o.reason }) as { proposal: { type: string; subject: string } };
      print(`Rejected: ${proposal.type} for ${proposal.subject}. Nothing was changed.`);
    });

  tenant.command('principals').description('List your tenant\'s principals (admin)').action(async () => {
    const { principals } = await api('GET', '/tenant/principals') as { principals: { principalId: string; kind: string; status: string; ownerId?: string | null; roles?: string[]; scopes: string[]; delegators: string[] }[] };
    for (const p of principals) {
      print(`${p.principalId.padEnd(28)} ${p.kind.padEnd(6)} ${p.status.padEnd(10)}${p.kind === 'user' ? ` roles: ${(p.roles ?? []).join(', ') || 'none'}` : ''}${p.kind === 'agent' ? ` owner ${p.ownerId ?? '-'}; acts for ${p.delegators.join(', ') || '-'}; ${p.scopes.join(', ') || 'no scopes'}` : ''}`);
    }
  });

  for (const action of ['suspend', 'reactivate'] as const) {
    tenant.command(`${action} <principalId>`).description(`${action === 'suspend' ? 'Suspend' : 'Reactivate'} a user or agent in your tenant (admin)`)
      .requiredOption('--reason <text>')
      .action(async (id: string, o: { reason: string }) => {
        const { principal } = await api('POST', `/tenant/principals/${encodeURIComponent(id)}/${action}`, { reason: o.reason }) as { principal: { principalId: string; status: string } };
        print(`${principal.principalId} is now ${principal.status}.`);
      });
  }

  release.command('verify-evidence <file>').description('Verify an evidence package offline')
    .option('--keys <file>', 'trusted public keys from `aegis keys export`, obtained separately from the package')
    .action((file: string, o: { keys?: string }) => {
      const pkg = JSON.parse(readFileSync(file, 'utf8')) as ReleaseEvidencePackage;
      const keys = o.keys ? (JSON.parse(readFileSync(o.keys, 'utf8')) as { keys: VerificationKey[] }).keys : [];
      const result = verifyReleaseEvidence(pkg, keys);
      print(`Records:      ${result.records}`);
      print(`Registry:     ${result.registryRecords === null ? 'none in this package' : `${result.registryRecords} record(s), checked with the timeline`}`);
      print(`Integrity:    ${result.integrity.ok ? 'ok' : 'FAILED'}`);
      for (const p of result.integrity.problems) print(`  - ${p}`);
      print(`Signatures:   ${result.signatures.status} (${result.signatures.verified} verified, ${result.signatures.failed} failed, ${result.signatures.unknownKey} from keys that are not trusted)`);
      for (const p of result.signatures.problems.slice(0, 10)) print(`  - ${p}`);
      if (!o.keys) print('  No --keys file was given, so signatures were not checked. Keys inside the package are not a trust anchor.');
      if (result.deploymentCheck) print(`Deployment:   ${deploymentLine(result.deploymentCheck)}`);
      print(`Completeness: ${result.completeness.replace('_', ' ')} (nothing outside the package fixes its last record)`);
      print(result.ok ? 'Result: verified.' : 'Result: NOT verified.');
      if (!result.ok) throw new CliError('The evidence package did not verify');
    });
}
