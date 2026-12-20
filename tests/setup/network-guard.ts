/**
 * Network guard for the test suite (F12 / WS5 G1).
 *
 * Every test file runs with this loaded. It wraps the points where Node opens
 * outbound connections, so that net.connect, tls.connect, http(s).request and
 * global fetch (undici) are all covered: net.Socket#connect, global fetch, and
 * dns.lookup. Any target other than loopback or a Unix socket is refused and
 * recorded, and the test that caused it fails in afterEach, even if the code
 * under test swallowed the connection error.
 */
import dns from 'node:dns';
import net from 'node:net';
import { afterEach } from 'vitest';
import { isLoopbackHost, NetworkGuardViolation } from './network-guard-core.js';

const violations: string[] = [];

function refuse(kind: string, target: string): NetworkGuardViolation {
  const err = new NetworkGuardViolation(kind, target);
  violations.push(err.message);
  return err;
}

type ConnectArgs = Parameters<net.Socket['connect']>;
const originalConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function guardedConnect(this: net.Socket, ...args: ConnectArgs) {
  const [first, second] = args as unknown[];
  let host: string | undefined;
  let path: string | undefined;
  if (typeof first === 'object' && first !== null && !Array.isArray(first)) {
    // Node passes [options, cb] or, internally, [[options, cb]].
    const opts = first as { host?: string; path?: string };
    host = opts.host;
    path = opts.path;
  } else if (Array.isArray(first)) {
    const opts = (first[0] ?? {}) as { host?: string; path?: string };
    host = opts.host;
    path = opts.path;
  } else if (typeof first === 'string' && typeof second !== 'string' && Number.isNaN(Number(first))) {
    path = first; // connect(path, cb)
  } else if (typeof second === 'string') {
    host = second; // connect(port, host, cb)
  }
  if (!path && !isLoopbackHost(host ?? 'localhost')) {
    const err = refuse('socket', String(host));
    process.nextTick(() => this.destroy(err));
    return this;
  }
  return originalConnect.apply(this, args);
} as typeof net.Socket.prototype.connect;

const originalFetch = globalThis.fetch;
globalThis.fetch = async function guardedFetch(input: Parameters<typeof fetch>[0], init?: RequestInit) {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  let hostname: string;
  try {
    hostname = new URL(url).hostname;
  } catch {
    return originalFetch(input, init);
  }
  if (!isLoopbackHost(hostname)) throw refuse('fetch', url);
  return originalFetch(input, init);
} as typeof fetch;

const originalLookup = dns.lookup;
(dns as { lookup: unknown }).lookup = function guardedLookup(hostname: string, ...rest: unknown[]) {
  if (!isLoopbackHost(hostname) && net.isIP(hostname) === 0) {
    const cb = rest[rest.length - 1];
    const err = refuse('dns', hostname);
    if (typeof cb === 'function') {
      process.nextTick(() => (cb as (e: Error) => void)(err));
      return undefined;
    }
    throw err;
  }
  return (originalLookup as (...a: unknown[]) => unknown)(hostname, ...rest);
};
const originalPromisesLookup = dns.promises.lookup;
(dns.promises as { lookup: unknown }).lookup = async function guardedPromisesLookup(
  hostname: string,
  ...rest: unknown[]
) {
  if (!isLoopbackHost(hostname) && net.isIP(hostname) === 0) throw refuse('dns', hostname);
  return (originalPromisesLookup as (...a: unknown[]) => Promise<unknown>)(hostname, ...rest);
};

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
