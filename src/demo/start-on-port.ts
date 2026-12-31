/**
 * Starting a child process on a free loopback port, for the demonstrations.
 *
 * A port is picked by listening on one the system chooses, closing it and
 * handing its number to the child. Between the close and the child's own
 * listen, something else on the machine (a test running beside this one) can
 * be given the same port. The child then cannot listen and exits, or the
 * readiness check is answered by that other server. Neither can be ruled
 * out, so a start is tried again on a new port, and the caller's readiness
 * check is asked to make sure it is its own child that answers.
 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

/** A port that was free a moment ago. It may not be by the time it is used: see `startOnFreePort`. */
export async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((r) => server.close(() => r()));
  return port;
}

/**
 * Waits until `check` answers true. A check that throws is not ready yet, and neither is one that has not
 * answered within `tryMs`: a server that accepts a connection and then says nothing must not hold the wait
 * open. `gone` says that what is waited for can no longer become ready (its process has exited): the wait then
 * ends at once, not at the deadline.
 */
export async function waitFor(check: () => Promise<boolean>, what: () => string, ms: number, gone: () => boolean = () => false, tryMs = 3000): Promise<void> {
  const deadline = Date.now() + ms;
  const once = async (): Promise<boolean> => {
    let timer: NodeJS.Timeout | undefined;
    const silent = new Promise<boolean>((r) => { timer = setTimeout(() => r(false), tryMs); });
    try {
      return await Promise.race([check().catch(() => false), silent]);
    } finally {
      clearTimeout(timer);
    }
  };
  while (!(await once())) {
    if (gone()) throw new Error(`${what()} exited before it was ready`);
    if (Date.now() > deadline) throw new Error(`${what()} did not become ready in ${ms} ms`);
    await new Promise((r) => setTimeout(r, 150));
  }
}

/** A read that gives up after a few seconds, for a readiness check: a port can be answered by a server that never replies. */
export function fetchSoon(url: string, init: RequestInit = {}, ms = 3000): Promise<Response> {
  return fetch(url, { ...init, signal: AbortSignal.timeout(ms) });
}

export interface StartOnFreePort<T> {
  /** Starts the child on this port and returns at once. */
  start: (port: number) => T;
  /** Resolves once this child, and not another server on the port, answers. Rejects when it will not. */
  ready: (port: number, child: T) => Promise<void>;
  /** Stops a child whose start is given up. */
  stop: (child: T) => Promise<void>;
  /** How many starts to make in all, each on a new port. Two unless said otherwise. */
  attempts?: number;
  pick?: () => Promise<number>;
}

export interface StartedOnPort<T> {
  port: number;
  child: T;
  /** Why each earlier start was given up, in order; empty when the first one worked. */
  givenUp: string[];
}

/**
 * Picks a port, starts the child on it and waits for it. A child that does not become ready is stopped and the
 * start is made again on a new port, up to `attempts` in all. When none works, the error says why each was given
 * up; every child that was started has been stopped by then.
 */
export async function startOnFreePort<T>(options: StartOnFreePort<T>): Promise<StartedOnPort<T>> {
  const attempts = Math.max(1, options.attempts ?? 2);
  const pick = options.pick ?? freePort;
  const givenUp: string[] = [];
  for (;;) {
    const port = await pick();
    const child = options.start(port);
    try {
      await options.ready(port, child);
      return { port, child, givenUp };
    } catch (error) {
      await options.stop(child);
      givenUp.push(`port ${port}: ${error instanceof Error ? error.message : String(error)}`);
      if (givenUp.length >= attempts) throw new Error(`Not started after ${attempts} attempt${attempts === 1 ? '' : 's'}, each on a new port. ${givenUp.join('; ')}`);
    }
  }
}
