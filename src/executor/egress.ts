/**
 * Outbound HTTP for executor tool handlers (F10).
 *
 * Every request made on behalf of a plan step goes through `egressFetch`:
 *
 * - Only http and https URLs are allowed.
 * - The host must be on SANDBOX_ALLOWED_DOMAINS. This allowlist is on by
 *   default (SANDBOX_ENFORCE_EGRESS_ALLOWLIST=true), so with no domains
 *   configured nothing leaves the host.
 * - Link-local and cloud metadata addresses (169.254.0.0/16, fe80::/10,
 *   fd00:ec2::254, 100.100.100.200), unspecified, multicast and broadcast
 *   addresses are always refused, whatever the allowlist says. Loopback is
 *   refused unless SANDBOX_ALLOW_LOCALHOST=true.
 * - Addresses are checked twice: an IP literal in the URL before connecting,
 *   and every address a hostname resolves to inside the lookup the socket
 *   actually connects with, so DNS cannot answer one address for the check
 *   and another for the connection.
 * - Redirects are not followed; a 3xx is returned to the caller as-is, so a
 *   redirect cannot lead to an address that was never checked.
 */

import { lookup as dnsLookup, type LookupAddress, type LookupOptions } from 'dns';
import { request as httpRequest, type IncomingMessage } from 'http';
import { request as httpsRequest } from 'https';
import { BlockList, isIP } from 'net';
import { getConfig } from '../core/config.js';

export interface EgressPolicy {
  /** Require the host to match `allowedDomains`. */
  enforceAllowlist: boolean;
  /** Permit loopback addresses (localhost, 127.0.0.0/8, ::1). */
  allowLocalhost: boolean;
  /** Exact hostnames or `*.example.com` wildcards. */
  allowedDomains: string[];
}

/**
 * The request was handed to the network in full and no complete answer was read: a timeout, a dropped
 * connection, an answer cut short. Whether the other side acted on it is not known.
 */
export class AnswerLostError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AnswerLostError';
  }
}

export class EgressBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EgressBlockedError';
  }
}

export function egressPolicyFromConfig(): EgressPolicy {
  const config = getConfig();
  return {
    enforceAllowlist: config.sandboxEnforceEgressAllowlist,
    allowLocalhost: config.sandboxAllowLocalhost,
    allowedDomains: config.sandboxAllowedDomains,
  };
}

// Never reachable from a tool handler, allowlisted or not.
const ALWAYS_BLOCKED = new BlockList();
ALWAYS_BLOCKED.addSubnet('0.0.0.0', 8, 'ipv4'); // "this network" / unspecified
ALWAYS_BLOCKED.addSubnet('169.254.0.0', 16, 'ipv4'); // link-local, incl. AWS/GCP/Azure metadata
ALWAYS_BLOCKED.addAddress('100.100.100.200', 'ipv4'); // Alibaba Cloud metadata
ALWAYS_BLOCKED.addSubnet('224.0.0.0', 4, 'ipv4'); // multicast
ALWAYS_BLOCKED.addAddress('255.255.255.255', 'ipv4'); // broadcast
ALWAYS_BLOCKED.addAddress('::', 'ipv6'); // unspecified
ALWAYS_BLOCKED.addSubnet('fe80::', 10, 'ipv6'); // link-local
ALWAYS_BLOCKED.addAddress('fd00:ec2::254', 'ipv6'); // AWS metadata over IPv6
ALWAYS_BLOCKED.addSubnet('ff00::', 8, 'ipv6'); // multicast

const LOOPBACK = new BlockList();
LOOPBACK.addSubnet('127.0.0.0', 8, 'ipv4');
LOOPBACK.addAddress('::1', 'ipv6');

/** If `ip` is an IPv4-mapped IPv6 address (::ffff:a.b.c.d), the IPv4 part. */
function unmapIpv4(ip: string): string | null {
  const match = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (match) return match[1]!;
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(ip);
  if (hex) {
    const high = parseInt(hex[1]!, 16);
    const low = parseInt(hex[2]!, 16);
    return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
  }
  return null;
}

/** Why `ip` may not be contacted, or null if it may. */
export function blockedAddressReason(ip: string, allowLocalhost: boolean): string | null {
  const mapped = unmapIpv4(ip);
  const address = mapped ?? ip;
  const family = isIP(address) === 6 ? 'ipv6' : 'ipv4';
  if (ALWAYS_BLOCKED.check(address, family)) {
    return `address ${ip} is link-local, metadata or otherwise never allowed`;
  }
  if (!allowLocalhost && LOOPBACK.check(address, family)) {
    return `address ${ip} is loopback (SANDBOX_ALLOW_LOCALHOST is off)`;
  }
  return null;
}

export function matchesDomain(hostname: string, entry: string): boolean {
  const normalized = entry.trim().toLowerCase();
  const target = hostname.toLowerCase();
  if (normalized.startsWith('*.')) {
    const base = normalized.slice(2);
    return target === base || target.endsWith(`.${base}`);
  }
  return target === normalized;
}

function isLoopbackName(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
}

/**
 * Parse and check a URL before any connection is made. Hostnames are checked
 * again, per resolved address, when the socket connects.
 */
export function checkEgressUrl(rawUrl: string, policy: EgressPolicy): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new EgressBlockedError(`Egress blocked: not a valid URL`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new EgressBlockedError(`Egress blocked: scheme ${url.protocol} is not allowed`);
  }
  // URL keeps IPv6 literals in brackets; the WHATWG parser has already turned
  // decimal, octal and hex IPv4 forms into dotted quads.
  const hostname = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();

  if (isIP(hostname)) {
    const reason = blockedAddressReason(hostname, policy.allowLocalhost);
    if (reason) throw new EgressBlockedError(`Egress blocked: ${reason}`);
  }

  const localhostAllowed = policy.allowLocalhost && isLoopbackName(hostname);
  if (policy.enforceAllowlist && !localhostAllowed) {
    if (policy.allowedDomains.length === 0) {
      throw new EgressBlockedError(`Egress blocked (no allowlist configured): ${hostname}`);
    }
    if (!policy.allowedDomains.some((entry) => matchesDomain(hostname, entry))) {
      throw new EgressBlockedError(`Egress blocked to domain: ${hostname}`);
    }
  }
  return url;
}

type LookupCallback = (
  error: NodeJS.ErrnoException | null,
  address: string | LookupAddress[],
  family?: number
) => void;

/** A dns.lookup that refuses to hand blocked addresses to the socket. */
export function guardedLookup(policy: EgressPolicy) {
  return (hostname: string, options: LookupOptions, callback: LookupCallback): void => {
    dnsLookup(hostname, { ...options, all: true }, (error, addresses) => {
      if (error) {
        callback(error, '');
        return;
      }
      for (const entry of addresses) {
        const reason = blockedAddressReason(entry.address, policy.allowLocalhost);
        if (reason) {
          callback(new EgressBlockedError(`Egress blocked: ${hostname} resolves to ${reason}`), '');
          return;
        }
      }
      if (options.all) {
        callback(null, addresses);
      } else {
        const first = addresses[0]!;
        callback(null, first.address, first.family);
      }
    });
  };
}

export interface EgressRequest {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  maxResponseBytes?: number;
}

export interface EgressResponse {
  status: number;
  statusText: string;
  headers: Record<string, string>;
  body: string;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_RESPONSE_BYTES = 5 * 1024 * 1024;

export function egressFetch(
  rawUrl: string,
  init: EgressRequest = {},
  policy: EgressPolicy = egressPolicyFromConfig()
): Promise<EgressResponse> {
  const url = checkEgressUrl(rawUrl, policy);
  const request = url.protocol === 'https:' ? httpsRequest : httpRequest;
  const timeoutMs = init.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = init.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;

  return new Promise<EgressResponse>((resolve, reject) => {
    let settled = false;
    let sent = false;
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      req.destroy();
      // Before the request has left, nothing can have happened on the other side. After, it may have.
      reject(sent && !(error instanceof EgressBlockedError) ? new AnswerLostError(error.message) : error);
    };
    const req = request(
      url,
      {
        method: init.method ?? 'GET',
        headers: init.headers,
        lookup: guardedLookup(policy) as never,
        timeout: timeoutMs,
      },
      (res: IncomingMessage) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > maxBytes) {
            fail(new Error(`Response exceeds ${maxBytes} bytes`));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          if (settled) return;
          settled = true;
          const headers: Record<string, string> = {};
          for (const [name, value] of Object.entries(res.headers)) {
            if (value !== undefined) headers[name] = Array.isArray(value) ? value.join(', ') : value;
          }
          resolve({
            status: res.statusCode ?? 0,
            statusText: res.statusMessage ?? '',
            headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
        res.on('error', fail);
      }
    );
    req.on('finish', () => { sent = true; });
    req.on('timeout', () => fail(new Error(`Request timed out after ${timeoutMs} ms`)));
    req.on('error', fail);
    if (init.body !== undefined) req.write(init.body);
    req.end();
  });
}
