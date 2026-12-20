/**
 * Network guard for the test suite (F12 / WS5 G1).
 *
 * Every test file runs with this loaded (vitest setupFiles). Any connection
 * to a non-loopback host is refused, and the test that caused it fails in
 * afterEach, even if the code under test swallowed the connection error.
 */
import { afterEach } from 'vitest';
import { installNetworkGuard } from './network-guard-core.js';

const violations: string[] = [];
installNetworkGuard((message) => violations.push(message));

/** Drain recorded violations (used by the guard's own tests). */
export function takeNetworkGuardViolations(): string[] {
  return violations.splice(0);
}

afterEach(() => {
  if (violations.length > 0) {
    const found = violations.splice(0);
    throw new Error(`Network guard: this test tried to reach non-loopback hosts:\n  ${found.join('\n  ')}`);
  }
});
