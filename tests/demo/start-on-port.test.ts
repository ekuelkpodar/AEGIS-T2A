/**
 * Starting a child on a free port, as the demonstrations do. A port that was
 * free when it was picked can be taken before the child listens on it, so a
 * start that does not become ready is made again on a new port.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { fetchSoon, freePort, startOnFreePort, waitFor } from '../../src/demo/start-on-port.js';

const held: Server[] = [];
const children: ChildProcess[] = [];
afterEach(async () => {
  for (const child of children.splice(0)) if (child.exitCode === null) child.kill('SIGKILL');
  for (const server of held.splice(0)) await new Promise<void>((r) => server.close(() => r()));
});

/** A server of this test's own, listening: its port is taken. */
async function takenPort(answer: string): Promise<number> {
  const server = createServer((_req, res) => { res.end(answer); });
  held.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return (server.address() as AddressInfo).port;
}

describe('starting on a free port', () => {
  it('the first start works: nothing is tried again and nothing is stopped', async () => {
    const stopped: number[] = [];
    const started = await startOnFreePort({ pick: async () => 4001, start: (port) => port, ready: async () => undefined, stop: async (child) => { stopped.push(child); } });
    expect(started).toEqual({ port: 4001, child: 4001, givenUp: [] });
    expect(stopped).toEqual([]);
  });

  it('the first start does not become ready: it is stopped and the second, on a new port, is the one handed back', async () => {
    const ports = [4001, 4002];
    const stopped: number[] = [];
    const started = await startOnFreePort({
      pick: async () => ports.shift()!,
      start: (port) => port,
      ready: async (port) => { if (port === 4001) throw new Error('exited before it was ready'); },
      stop: async (child) => { stopped.push(child); },
    });
    expect(started).toEqual({ port: 4002, child: 4002, givenUp: ['port 4001: exited before it was ready'] });
    expect(stopped).toEqual([4001]);
  });

  it('no start works: every child is stopped and the error says why each was given up', async () => {
    const ports = [4001, 4002, 4003];
    const stopped: number[] = [];
    const tried = startOnFreePort({
      pick: async () => ports.shift()!, start: (port) => port, stop: async (child) => { stopped.push(child); },
      ready: async (port) => { throw new Error(port === 4001 ? 'exited before it was ready' : 'answered by another server'); },
    });
    await expect(tried).rejects.toThrow('Not started after 2 attempts, each on a new port. port 4001: exited before it was ready; port 4002: answered by another server');
    expect(stopped).toEqual([4001, 4002]);
    expect(ports).toEqual([4003]);
    // One attempt when one is asked for.
    await expect(startOnFreePort({ attempts: 1, pick: async () => 4003, start: (port) => port, stop: async () => undefined, ready: async () => { throw new Error('no'); } }))
      .rejects.toThrow('Not started after 1 attempt, each on a new port. port 4003: no');
  });

  it('waiting ends at once for what has exited, and at the deadline for what only stays silent', async () => {
    const began = Date.now();
    await expect(waitFor(async () => false, () => 'The child', 60_000, () => true)).rejects.toThrow('The child exited before it was ready');
    expect(Date.now() - began).toBeLessThan(2000);
    await expect(waitFor(async () => { throw new Error('refused'); }, () => 'The child', 200)).rejects.toThrow('The child did not become ready in 200 ms');
    await expect(waitFor(async () => true, () => 'The child', 0)).resolves.toBeUndefined();
  });

  it('a check that never answers is not ready, and does not hold the wait open', async () => {
    // What a port answered by a silent server looks like: the request is accepted and nothing comes back.
    const began = Date.now();
    await expect(waitFor(() => new Promise<boolean>(() => undefined), () => 'The child', 300, () => false, 100)).rejects.toThrow('The child did not become ready in 300 ms');
    expect(Date.now() - began).toBeLessThan(3000);
    // And it ends at once when the child has exited meanwhile.
    await expect(waitFor(() => new Promise<boolean>(() => undefined), () => 'The child', 60_000, () => true, 100)).rejects.toThrow('The child exited before it was ready');
    // A real silent server: it accepts and never replies. The read gives up, and so does the wait.
    const net = await import('node:net');
    const silent = net.createServer(() => undefined);
    await new Promise<void>((r) => silent.listen(0, '127.0.0.1', r));
    const port = (silent.address() as AddressInfo).port;
    try {
      await expect(fetchSoon(`http://127.0.0.1:${port}/`, {}, 200)).rejects.toThrow();
      await expect(waitFor(async () => (await fetchSoon(`http://127.0.0.1:${port}/`, {}, 200)).ok, () => 'The child', 600, () => false, 300)).rejects.toThrow('did not become ready');
    } finally {
      silent.close();
    }
  });

  it('a real child given a port that was taken in the meantime exits, and is started again on one that is free', async () => {
    // What the gap looks like: the port handed out first is held by another server by the time the child listens.
    const taken = await takenPort('someone else');
    const picks = [taken];
    const listen = "const s = require('node:http').createServer((q, r) => r.end('mine')); s.listen(Number(process.argv[1]), '127.0.0.1');";
    const started = await startOnFreePort<ChildProcess>({
      pick: async () => picks.shift() ?? freePort(),
      start: (port) => { const child = spawn(process.execPath, ['-e', listen, String(port)], { stdio: 'ignore' }); children.push(child); return child; },
      // Ready only when it is this child that answers: the other server answers on the taken port, with other words.
      ready: (port, child) => waitFor(async () => (await (await fetch(`http://127.0.0.1:${port}/`)).text()) === 'mine', () => 'The child', 20_000, () => child.exitCode !== null),
      stop: async (child) => { if (child.exitCode === null) child.kill('SIGKILL'); },
    });
    expect(started.port).not.toBe(taken);
    expect(started.givenUp).toEqual([`port ${taken}: The child exited before it was ready`]);
    expect(await (await fetch(`http://127.0.0.1:${started.port}/`)).text()).toBe('mine');
    // The other server was left alone.
    expect(await (await fetch(`http://127.0.0.1:${taken}/`)).text()).toBe('someone else');
  }, 60_000);

  it('a picked port is one that can be listened on', async () => {
    const port = await freePort();
    const server = createServer();
    held.push(server);
    await new Promise<void>((r) => server.listen(port, '127.0.0.1', r));
    expect((server.address() as AddressInfo).port).toBe(port);
  });
});
