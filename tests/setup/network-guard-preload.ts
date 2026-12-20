/**
 * The same guard for a child process (the app under e2e test): load with
 * `node --import tsx --import ./tests/setup/network-guard-preload.ts`.
 * Violations are refused and reported on stderr, where the test reads them.
 */
import { installNetworkGuard } from './network-guard-core.ts';

export const VIOLATION_MARKER = 'NETWORK_GUARD_VIOLATION';
installNetworkGuard((message) => process.stderr.write(`${VIOLATION_MARKER} ${message}\n`));
