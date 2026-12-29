/**
 * The two reads of a deployment that a release request named (Enterprise M4).
 *
 * The reader is told which operation, and nothing else. Everything it uses
 * comes from stored state at that moment: the operation must be the
 * tenant's, live, being verified, and approved; the repository is the one
 * the registry recorded, as the approved plan holds it, and the deployment
 * id is the one in that plan. The reads are two operations the installation
 * declares (`github.get_deployment`, `github.list_deployment_statuses`), and
 * each is put to the step policy with the tenant's own list of enabled
 * operations before it is made. Nothing here can write.
 *
 * What comes back is untrusted and is handed on as received; the comparison
 * decides what of it can be used.
 */
import type { PolicyDecisionPoint } from '../core/pdp.js';
import type { PlanStep } from '../core/types.js';
import { authorizedDeclaredRead, type StepRunner } from '../executor/authorized-step.js';
import type { DeploymentReader, DeploymentReads } from './deployment-check.js';
import * as store from './store.js';

export const DEPLOYMENT_READ_OPERATIONS = { deployment: 'op:github.get_deployment', statuses: 'op:github.list_deployment_statuses' } as const;

const refusedCodes = new Set(['policy_denied', 'policy_unavailable', 'tenant_not_active', 'approval_required', 'obligation_unsupported', 'capability_unavailable', 'simulation_only']);

/** `run` and `pdp` are for tests; the running app uses the executor and the configured policy decision point. */
export function gatedDeploymentReader(run?: StepRunner, pdp?: PolicyDecisionPoint): DeploymentReader {
  return async (tenantId, operationId): Promise<DeploymentReads> => {
    const refused = (code: string): DeploymentReads => ({ failed: 'read_refused', code });
    const op = store.getOperation(tenantId, operationId);
    if (!op) return refused('operation_not_found');
    if (op.mode !== 'live' || op.state !== 'verifying') return refused('operation_not_being_verified');
    const approval = store.getApproval(tenantId, operationId);
    if (!approval || approval.decision !== 'approved' || approval.planDigest !== op.planDigest) return refused('approval_required');
    const { sourceRepository, deploymentId } = op.plan;
    if (!sourceRepository || deploymentId === undefined) return refused('nothing_to_read');
    if (sourceRepository.provider !== 'github') return refused('provider_not_supported');

    const parameters = { owner: sourceRepository.owner, repo: sourceRepository.repo, deploymentId };
    const context = { workflowId: operationId, planId: op.planId ?? '', intentId: op.intentId ?? '', variables: new Map<string, unknown>(), stepOutputs: new Map<string, Record<string, unknown>>() };
    const read = async (which: keyof typeof DEPLOYMENT_READ_OPERATIONS): Promise<{ body: unknown } | DeploymentReads> => {
      const step: PlanStep = {
        stepId: `${operationId}-read-${which}`, planId: context.planId, sequenceNumber: 0, action: 'read_deployment', description: `Read the ${which} of deployment ${deploymentId}`,
        toolAdapter: DEPLOYMENT_READ_OPERATIONS[which], parameters, sideEffect: false, dependencies: [], requiredCapabilities: [],
        idempotencyKey: `${operationId}-read-${which}`, estimatedCost: 0, estimatedDuration: 1, riskLevel: 'low', approvalRequired: false, timeout: 15_000,
      };
      const result = await authorizedDeclaredRead(step, context, { tenantId, approved: true }, run, pdp);
      if (result.status === 'completed') return { body: result.outputs['body'] };
      // A stable code, or the status the source host answered with; never its text.
      const code = result.errorCode ?? /^(http_status_[0-9]{3}):/.exec(result.error ?? '')?.[1] ?? 'step_failed';
      return { failed: refusedCodes.has(code) ? 'read_refused' : 'read_failed', code };
    };
    const deployment = await read('deployment');
    if ('failed' in deployment) return deployment;
    const statuses = await read('statuses');
    if ('failed' in statuses) return statuses;
    return { deployment: (deployment as { body: unknown }).body, statuses: (statuses as { body: unknown }).body };
  };
}
