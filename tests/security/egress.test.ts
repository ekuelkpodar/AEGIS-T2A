import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createServer, type Server } from 'http';
import type { AddressInfo } from 'net';
import {
  blockedAddressReason,
  checkEgressUrl,
  egressFetch,
  egressPolicyFromConfig,
  EgressBlockedError,
  type EgressPolicy,
} from '../../src/executor/egress.js';
import { resetConfig } from '../../src/core/config.js';
import { Executor } from '../../src/executor/index.js';

const open: EgressPolicy = { enforceAllowlist: false, allowLocalhost: false, allowedDomains: [] };

describe('blockedAddressReason', () => {
  it.each([
    '169.254.169.254', // AWS, GCP, Azure metadata
    '169.254.0.1',
    '100.100.100.200', // Alibaba metadata
    '0.0.0.0',
    '224.0.0.1',
    '255.255.255.255',
    'fe80::1',
    'fd00:ec2::254', // AWS metadata over IPv6
    '::',
    'ff02::1',
    '::ffff:169.254.169.254',
    '::ffff:a9fe:a9fe', // 169.254.169.254, hex-mapped
  ])('always blocks %s', (ip) => {
    expect(blockedAddressReason(ip, true)).not.toBeNull();
  });

  it('blocks loopback unless localhost is allowed', () => {
    for (const ip of ['127.0.0.1', '127.1.2.3', '::1', '::ffff:127.0.0.1']) {
      expect(blockedAddressReason(ip, false)).toMatch(/loopback/);
      expect(blockedAddressReason(ip, true)).toBeNull();
    }
  });

  it('leaves ordinary addresses to the allowlist', () => {
    for (const ip of ['93.184.216.34', '10.0.0.5', '2606:4700::1111']) {
      expect(blockedAddressReason(ip, false)).toBeNull();
    }
  });
});

describe('checkEgressUrl', () => {
  it.each([
    'http://169.254.169.254/latest/meta-data/iam/security-credentials/',
    'http://2852039166/latest/meta-data/', // decimal 169.254.169.254
    'http://0xa9fea9fe/', // hex
    'http://0251.0376.0251.0376/', // octal
    'http://[::ffff:169.254.169.254]/',
    'http://[fd00:ec2::254]/latest/meta-data/',
    'http://100.100.100.200/latest/meta-data/',
  ])('blocks the metadata address %s even with the allowlist off', (url) => {
    expect(() => checkEgressUrl(url, open)).toThrow(EgressBlockedError);
  });

  it('blocks metadata even when someone allowlists it', () => {
    const policy = { enforceAllowlist: true, allowLocalhost: true, allowedDomains: ['169.254.169.254'] };
    expect(() => checkEgressUrl('http://169.254.169.254/', policy)).toThrow(/link-local, metadata/);
  });

  it('blocks a host that is not on the allowlist', () => {
    const policy = { enforceAllowlist: true, allowLocalhost: false, allowedDomains: ['api.example.com', '*.corp.example'] };
    expect(() => checkEgressUrl('https://evil.example.net/x', policy)).toThrow(/Egress blocked to domain: evil.example.net/);
    expect(() => checkEgressUrl('https://api.example.com.evil.net/', policy)).toThrow(/Egress blocked to domain/);
    expect(checkEgressUrl('https://api.example.com/v1', policy).hostname).toBe('api.example.com');
    expect(checkEgressUrl('https://svc.corp.example/', policy).hostname).toBe('svc.corp.example');
  });

  it('blocks everything when the allowlist is on but empty', () => {
    const policy = { enforceAllowlist: true, allowLocalhost: false, allowedDomains: [] };
    expect(() => checkEgressUrl('https://api.example.com/', policy)).toThrow(/no allowlist configured/);
  });

  it('refuses non-http schemes and junk', () => {
    expect(() => checkEgressUrl('file:///etc/passwd', open)).toThrow(/scheme file:/);
    expect(() => checkEgressUrl('gopher://example.com/', open)).toThrow(/scheme/);
    expect(() => checkEgressUrl('not a url', open)).toThrow(/not a valid URL/);
  });
});

describe('egress defaults', () => {
  beforeEach(() => {
    delete process.env['SANDBOX_ENFORCE_EGRESS_ALLOWLIST'];
    delete process.env['SANDBOX_ALLOWED_DOMAINS'];
    delete process.env['SANDBOX_ALLOW_LOCALHOST'];
    resetConfig();
  });

  it('enforces an empty allowlist out of the box', () => {
    expect(egressPolicyFromConfig()).toEqual({ enforceAllowlist: true, allowLocalhost: false, allowedDomains: [] });
  });
});

describe('egressFetch against a local server', () => {
  let server: Server;
  let port: number;
  const hits: string[] = [];

  beforeAll(async () => {
    server = createServer((req, res) => {
      hits.push(`${req.method} ${req.url}`);
      if (req.url === '/redirect') {
        res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' });
        res.end();
        return;
      }
      if (req.url === '/big') {
        res.end('x'.repeat(2048));
        return;
      }
      if (req.url === '/broken' || req.url === '/forbidden') {
        res.writeHead(req.url === '/broken' ? 500 : 403, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'no' }));
        return;
      }
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, method: req.method, body }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const local: EgressPolicy = { enforceAllowlist: true, allowLocalhost: true, allowedDomains: [] };

  it('fetches from an allowed host', async () => {
    const res = await egressFetch(`http://127.0.0.1:${port}/echo`, { method: 'POST', body: 'hi' }, local);
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ ok: true, method: 'POST', body: 'hi' });
  });

  it('checks the addresses a hostname resolves to, not just the name', async () => {
    // "localhost" is allowlisted by name but resolves to loopback, which this policy refuses.
    const policy = { enforceAllowlist: true, allowLocalhost: false, allowedDomains: ['localhost'] };
    const before = hits.length;
    await expect(egressFetch(`http://localhost:${port}/echo`, {}, policy)).rejects.toThrow(/resolves to address .* loopback/);
    expect(hits.length).toBe(before);
  });

  it('does not follow a redirect to the metadata address', async () => {
    const res = await egressFetch(`http://127.0.0.1:${port}/redirect`, {}, local);
    expect(res.status).toBe(302);
    expect(res.headers['location']).toContain('169.254.169.254');
  });

  it('caps the response size', async () => {
    await expect(
      egressFetch(`http://127.0.0.1:${port}/big`, { maxResponseBytes: 1024 }, local)
    ).rejects.toThrow(/exceeds 1024 bytes/);
  });

  describe('through the executor http and webhook handlers', () => {
    beforeEach(() => {
      delete process.env['SANDBOX_ENFORCE_EGRESS_ALLOWLIST'];
      delete process.env['SANDBOX_ALLOWED_DOMAINS'];
      delete process.env['SANDBOX_ALLOW_LOCALHOST'];
      resetConfig();
    });

    afterAll(() => {
      delete process.env['SANDBOX_ALLOW_LOCALHOST'];
      resetConfig();
    });

    function handler(executor: Executor, name: string) {
      return (executor as unknown as { toolHandlers: Map<string, (p: Record<string, unknown>) => Promise<Record<string, unknown>>> })
        .toolHandlers.get(name)!;
    }

    it('refuses by default, then allows once localhost is permitted', async () => {
      const executor = new Executor();
      await executor.initialize();
      const url = `http://127.0.0.1:${port}/echo`;
      for (const name of ['http', 'webhook']) {
        await expect(handler(executor, name)({ url })).rejects.toThrow(/loopback/);
        await expect(handler(executor, name)({ url: 'http://169.254.169.254/' })).rejects.toThrow(/metadata/);
        await expect(handler(executor, name)({ url: 'https://example.com/' })).rejects.toThrow(/no allowlist configured/);
      }

      process.env['SANDBOX_ALLOW_LOCALHOST'] = 'true';
      resetConfig();
      const result = await handler(executor, 'webhook')({ url, body: { a: 1 } });
      expect(result).toMatchObject({ status: 200, body: { ok: true, method: 'POST', body: '{"a":1}' } });
    });

    it('an answer outside 2xx is a failed step, not a completed one with a bad status inside (Enterprise M3)', async () => {
      process.env['SANDBOX_ALLOW_LOCALHOST'] = 'true';
      resetConfig();
      const executor = new Executor({ dlpEnabled: false });
      await executor.initialize();
      const step = (path: string, toolAdapter: string) => ({
        stepId: 'stp_t', planId: 'pln_t', sequenceNumber: 0, action: 'call', description: 'call', toolAdapter, parameters: { url: `http://127.0.0.1:${port}${path}` },
        sideEffect: true, dependencies: [], requiredCapabilities: [], idempotencyKey: 'k', estimatedCost: 2, estimatedDuration: 1, riskLevel: 'low' as const,
        approvalRequired: false, timeout: 2000,
      });
      const context = { workflowId: 'wfl_t', planId: 'pln_t', intentId: 'int_t', variables: new Map(), stepOutputs: new Map() };
      for (const [path, status] of [['/broken', 500], ['/forbidden', 403], ['/redirect', 302]] as const) {
        for (const adapter of ['http', 'webhook']) {
          const result = await executor.executeStep(step(path, adapter), context);
          expect(result, `${adapter} ${path}`).toMatchObject({ status: 'failed', outputs: {}, costIncurred: 0 });
          expect(result.error, `${adapter} ${path}`).toContain(`http_status_${status}`);
        }
      }
      const fine = await executor.executeStep(step('/echo', 'http'), context);
      expect(fine).toMatchObject({ status: 'completed', outputs: { status: 200 } });
    });
  });
});
