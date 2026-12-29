/**
 * The governed release service as the running app uses it.
 *
 * Off unless GOVERNED_RELEASE_ENABLED is set. When off, or when no release
 * service is configured, callers get `capability_unavailable`: there is no
 * fallback that pretends to release.
 */
import { getConfig } from '../core/config.js';
import { getPolicyDecisionPoint } from '../core/pdp.js';
import { HttpReleaseServiceAdapter, RELEASE_ADAPTER_ID, type ReleaseAdapter } from './adapter.js';
import { gatedDeploymentReader } from './deployment-read.js';
import { GovernedReleaseService } from './service.js';
import { ReleaseError } from './types.js';

let service: GovernedReleaseService | null = null;

export function governedReleaseEnabled(): boolean {
  return getConfig().governedReleaseEnabled;
}

export function getReleaseService(): GovernedReleaseService {
  const config = getConfig();
  if (!config.governedReleaseEnabled) {
    throw new ReleaseError('capability_unavailable', 503, 'Governed release is not enabled on this system');
  }
  if (!service) {
    let adapter: ReleaseAdapter | null = null;
    service = new GovernedReleaseService({
      pdp: getPolicyDecisionPoint(),
      approvalTtlMs: config.releaseApprovalTtlSeconds * 1000,
      verification: { windowMs: config.releaseVerifyWindowMs, intervalMs: 250 },
      // A deployment named in a request is read through the two operations the installation declares for it.
      // Where they are not declared, or the tenant has not enabled them, the record says the read was refused.
      readDeployment: gatedDeploymentReader(),
      adapterFor: (target) => {
        if (target.adapterId !== RELEASE_ADAPTER_ID || !config.releaseServiceUrl || !config.releaseServiceToken) {
          throw new ReleaseError('capability_unavailable', 503, `No ${target.adapterId} adapter is configured on this system`);
        }
        adapter ??= new HttpReleaseServiceAdapter({
          baseUrl: config.releaseServiceUrl,
          credential: () => config.releaseServiceToken!,
          writeTimeoutMs: config.releaseWriteTimeoutMs,
        });
        return adapter;
      },
    });
  }
  return service;
}

/** Forget the service (tests). */
export function resetReleaseService(): void {
  service = null;
}
