/**
 * The test-suite network guard (F12) blocks every non-loopback connection
 * path and lets loopback through.
 */
import { execFile } from 'node:child_process';
import dns from 'node:dns';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { takeNetworkGuardViolations } from '../setup/network-guard.js';
import { isLoopbackHost } from '../setup/network-guard-core.js';

const run = promisify(execFile);

function socketError(socket: net.Socket): Promise<Error> {
  return new Promise((resolve) => socket.once('error', resolve));
}

describe('network guard', () => {
  afterEach(() => {
    // These tests trigger violations on purpose; drain them so afterEach passes.
    takeNetworkGuardViolations();
  });

  it('classifies loopback hosts', () => {
    for (const h of ['localhost', '127.0.0.1', '127.8.9.1', '::1', '[::1]', '::ffff:127.0.0.1', 'api.localhost']) {
      expect(isLoopbackHost(h), h).toBe(true);
    }
    for (const h of ['example.com', '10.0.0.1', '169.254.169.254', '0.0.0.0', '::', 'localhost.evil.com', '128.0.0.1']) {
      expect(isLoopbackHost(h), h).toBe(false);
    }
  });

  it('blocks net.connect to a public address', async () => {
    const err = await socketError(net.connect({ host: '203.0.113.7', port: 80 }));
    expect(err.name).toBe('NetworkGuardViolation');
    expect(takeNetworkGuardViolations()).toEqual([expect.stringContaining('203.0.113.7')]);
  });

  it('blocks net.connect(port, host)', async () => {
    const err = await socketError(net.connect(443, '198.51.100.1'));
    expect(err.name).toBe('NetworkGuardViolation');
  });

  it('blocks tls.connect', async () => {
    const err = await socketError(tls.connect({ host: '203.0.113.9', port: 443, servername: 'x' }));
    expect(err.name).toBe('NetworkGuardViolation');
    expect(takeNetworkGuardViolations().length).toBeGreaterThan(0);
  });

  it('blocks http.request by hostname at DNS', async () => {
    const err = await new Promise<Error>((resolve) => {
      http.get('http://example.com/', () => resolve(new Error('connected'))).on('error', resolve);
    });
    expect(err.name).toBe('NetworkGuardViolation');
    expect(takeNetworkGuardViolations()).toEqual([expect.stringContaining('example.com')]);
  });

  it('blocks global fetch', async () => {
    await expect(fetch('https://api.openai.com/v1/models')).rejects.toThrow(/api\.openai\.com/);
    expect(takeNetworkGuardViolations()).toHaveLength(1);
  });

  it('blocks dns.lookup and dns.promises.lookup', async () => {
    const err = await new Promise<Error | null>((resolve) => dns.lookup('example.org', (e) => resolve(e)));
    expect(err?.name).toBe('NetworkGuardViolation');
    await expect(dns.promises.lookup('example.net')).rejects.toThrow(/example\.net/);
    expect(takeNetworkGuardViolations()).toHaveLength(2);
  });

  it('lets loopback through', async () => {
    const server = http.createServer((_req, res) => res.end('ok'));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as net.AddressInfo;
    try {
      const res = await fetch(`http://localhost:${port}/`);
      expect(await res.text()).toBe('ok');
      const viaHttp = await new Promise<string>((resolve, reject) => {
        http.get(`http://127.0.0.1:${port}/`, (r) => {
          let body = '';
          r.on('data', (c) => (body += c));
          r.on('end', () => resolve(body));
        }).on('error', reject);
      });
      expect(viaHttp).toBe('ok');
    } finally {
      server.close();
    }
    expect(takeNetworkGuardViolations()).toEqual([]);
  });

  it('fails a test whose code swallows the blocked connection', async () => {
    const config = path.resolve(__dirname, '../fixtures/network-guard/vitest.config.ts');
    const result = await run('npx', ['vitest', 'run', '--config', config], {
      cwd: path.resolve(__dirname, '../..'),
      env: { ...process.env, CI: '1', NO_COLOR: '1' },
    }).then(
      (r) => ({ code: 0, out: r.stdout + r.stderr }),
      (e: { code: number; stdout: string; stderr: string }) => ({ code: e.code, out: e.stdout + e.stderr }),
    );
    expect(result.code).not.toBe(0);
    expect(result.out).toContain('Network guard: this test tried to reach non-loopback hosts');
    expect(result.out).toContain('api.anthropic.com');
  }, 60_000);
});
