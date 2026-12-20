import dns from 'node:dns';
import net from 'node:net';

const LOOPBACK_NAMES = new Set(['localhost', 'localhost.localdomain', 'ip6-localhost', 'ip6-loopback']);

/** True for loopback names and addresses (127.0.0.0/8, ::1, ::ffff:127.x). */
export function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (LOOPBACK_NAMES.has(h) || h.endsWith('.localhost')) return true;
  if (h === '::1') return true;
  const v4 = h.startsWith('::ffff:') ? h.slice(7) : h;
  return net.isIPv4(v4) && v4.startsWith('127.');
}

export class NetworkGuardViolation extends Error {
  constructor(kind: string, target: string) {
    super(`blocked ${kind} connection to ${target} (tests may only reach loopback)`);
    this.name = 'NetworkGuardViolation';
  }
}

let installed = false;

/**
 * Wrap the points where Node opens outbound connections: net.Socket#connect
 * (net, tls, http(s), undici), global fetch, dns.lookup and
 * dns.promises.lookup. Non-loopback targets are refused and reported to
 * onViolation. Installed once per process.
 */
export function installNetworkGuard(onViolation: (message: string) => void): void {
  if (installed) return;
  installed = true;

  const refuse = (kind: string, target: string): NetworkGuardViolation => {
    const err = new NetworkGuardViolation(kind, target);
    onViolation(err.message);
    return err;
  };

  type ConnectArgs = Parameters<net.Socket['connect']>;
  const originalConnect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function guardedConnect(this: net.Socket, ...args: ConnectArgs) {
    const [first, second] = args as unknown[];
    let host: string | undefined;
    let path: string | undefined;
    if (typeof first === 'object' && first !== null && !Array.isArray(first)) {
      const opts = first as { host?: string; path?: string };
      host = opts.host;
      path = opts.path;
    } else if (Array.isArray(first)) {
      // Node passes [[options, cb]] internally.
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
}
