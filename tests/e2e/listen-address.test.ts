/**
 * The address the app listens on. With nothing set it listens on every
 * interface of the machine, as it did before the setting existed; with
 * AEGIS_LISTEN_HOST it listens on that address only. The real app is started
 * as a child, with a database and keystore of its own that are removed
 * afterwards.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { resetConfig, getConfig } from '../../src/core/config.js';
import { fetchSoon, startOnFreePort, waitFor } from '../../src/demo/start-on-port.js';

const dir = mkdtempSync(join(tmpdir(), 'aegis-listen-'));
const children: ChildProcess[] = [];
afterAll(() => {
  for (const child of children) if (child.exitCode === null) child.kill('SIGKILL');
  rmSync(dir, { recursive: true, force: true });
});

/**
 * A second address of this machine. Tests here may reach loopback only, so it is a second loopback address: a
 * server on every interface answers on it and a server on 127.0.0.1 does not. Not every system routes it, so it
 * is tried first with a server of this test's own.
 */
const OTHER = '127.0.0.2';
async function otherAddressWorks(): Promise<boolean> {
  const server = createServer();
  await new Promise<void>((r) => server.listen(0, '0.0.0.0', r));
  try {
    return await accepts(OTHER, (server.address() as { port: number }).port);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}

function environment(name: string, port: number, listenHost: string | undefined): NodeJS.ProcessEnv {
  return {
    PATH: process.env['PATH'], HOME: process.env['HOME'],
    NODE_ENV: 'development', LOG_LEVEL: 'warn', PORT: String(port),
    DATABASE_PATH: join(dir, `${name}.db`), AEGIS_KEYSTORE_DIR: join(dir, `${name}-keys`),
    JWT_SECRET: 'listen-address-test-secret-0123456789abcdef',
    AEGIS_OFFLINE: 'true', LLM_PROVIDER: 'ollama', OLLAMA_BASE_URL: 'http://127.0.0.1:9',
    ...(listenHost === undefined ? {} : { AEGIS_LISTEN_HOST: listenHost }),
  };
}

async function startApp(name: string, listenHost: string | undefined, entry = 'src/index.ts', health = '/api/v1/health'): Promise<number> {
  const started = await startOnFreePort<ChildProcess>({
    attempts: 4,
    start: (port) => {
      const child = spawn(process.execPath, ['--import', 'tsx', entry], { stdio: 'ignore', env: environment(name, port, listenHost) });
      children.push(child);
      return child;
    },
    ready: (port, child) => waitFor(async () => (await fetchSoon(`http://127.0.0.1:${port}${health}`)).ok, () => 'The app', 60_000, () => child.exitCode !== null),
    stop: async (child) => { if (child.exitCode === null) child.kill('SIGKILL'); },
  });
  return started.port;
}

/** Whether a connection to the address and port is accepted. */
function accepts(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    const done = (answer: boolean): void => { socket.destroy(); resolve(answer); };
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
    socket.setTimeout(3000, () => done(false));
  });
}

describe('the address the app listens on', () => {
  it('with nothing set, it is reached on more than one address of the machine, as before', async (ctx) => {
    if (!(await otherAddressWorks())) { ctx.skip(`This system does not route ${OTHER}, so a second address could not be tried.`); return; }
    const port = await startApp('default', undefined);
    expect([await accepts('127.0.0.1', port), await accepts(OTHER, port)]).toEqual([true, true]);
  }, 90_000);

  it('set to one address, it is reached there and refused on another', async (ctx) => {
    const port = await startApp('loopback', '127.0.0.1');
    expect((await fetchSoon(`http://127.0.0.1:${port}/api/v1/health`)).status).toBe(200);
    if (!(await otherAddressWorks())) { ctx.skip(`This system does not route ${OTHER}, so a refusal could not be tried.`); return; }
    expect(await accepts(OTHER, port)).toBe(false);
  }, 90_000);

  it('a value that is not an address stops the app at start, and says which setting', async () => {
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], { stdio: ['ignore', 'pipe', 'pipe'], env: environment('refused', 1, 'localhost') });
    children.push(child);
    let output = '';
    child.stdout?.on('data', (c) => { output += String(c); });
    child.stderr?.on('data', (c) => { output += String(c); });
    const code = await new Promise<number | null>((resolve) => child.once('exit', resolve));
    expect(code).not.toBe(0);
    expect(output).toContain('AEGIS_LISTEN_HOST must be an IP address');
  }, 60_000);

  it('the setting is read as an address or as nothing', () => {
    const before = process.env['AEGIS_LISTEN_HOST'];
    const read = (value: string | undefined): string | undefined => {
      if (value === undefined) delete process.env['AEGIS_LISTEN_HOST']; else process.env['AEGIS_LISTEN_HOST'] = value;
      resetConfig();
      return getConfig().listenHost;
    };
    try {
      expect([read(undefined), read(''), read('  '), read('127.0.0.1'), read(' ::1 '), read('0.0.0.0')]).toEqual([undefined, undefined, undefined, '127.0.0.1', '::1', '0.0.0.0']);
      for (const refused of ['localhost', 'example.test', '127.0.0.1:3000', '127.0.0.1; id', '999.1.1.1']) expect(() => read(refused), refused).toThrow('Invalid configuration');
    } finally {
      if (before === undefined) delete process.env['AEGIS_LISTEN_HOST']; else process.env['AEGIS_LISTEN_HOST'] = before;
      resetConfig();
    }
  });
});

/** The second server, the governance proxy that deploy/docker/Dockerfile.proxy runs, reads the same setting. */
describe('the address the governance proxy listens on', () => {
  const PROXY = 'src/governance/server.ts';

  it('with nothing set, it is reached on more than one address of the machine, as before', async (ctx) => {
    if (!(await otherAddressWorks())) { ctx.skip(`This system does not route ${OTHER}, so a second address could not be tried.`); return; }
    const port = await startApp('proxy-default', undefined, PROXY, '/health');
    expect([await accepts('127.0.0.1', port), await accepts(OTHER, port)]).toEqual([true, true]);
  }, 90_000);

  it('set to one address, it is reached there and refused on another', async (ctx) => {
    const port = await startApp('proxy-loopback', '127.0.0.1', PROXY, '/health');
    expect((await fetchSoon(`http://127.0.0.1:${port}/health`)).status).toBe(200);
    // Its management routes still ask for an operator's token; the address changes nothing about that.
    expect((await fetchSoon(`http://127.0.0.1:${port}/api/v1/governance/policies`)).status).toBe(401);
    if (!(await otherAddressWorks())) { ctx.skip(`This system does not route ${OTHER}, so a refusal could not be tried.`); return; }
    expect(await accepts(OTHER, port)).toBe(false);
  }, 90_000);

  it('answers a request from any website with permission to read it, where the app gives none (open question 25)', async () => {
    // Today's answers, pinned and not judged: the proxy sends "*" to any origin; the app sends nothing for an
    // origin that is not in CORS_ORIGINS. Both ask for a token on their management routes all the same.
    const origin = { origin: 'https://elsewhere.example.test' };
    const proxy = await startApp('proxy-origin', '127.0.0.1', PROXY, '/health');
    const app = await startApp('app-origin', '127.0.0.1');
    const fromProxy = await fetchSoon(`http://127.0.0.1:${proxy}/api/v1/governance/policies`, { headers: origin });
    const fromApp = await fetchSoon(`http://127.0.0.1:${app}/api/v1/health`, { headers: origin });
    expect([fromProxy.status, fromProxy.headers.get('access-control-allow-origin')]).toEqual([401, '*']);
    expect([fromApp.status, fromApp.headers.get('access-control-allow-origin')]).toEqual([200, null]);
  }, 120_000);
});
