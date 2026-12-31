/**
 * Starts a real OPA with the repository's policies for a test, on a free
 * loopback port. A port that was free when it was picked can be taken before
 * OPA listens on it (other test files run beside this one), so a start that
 * does not become ready is made again on a new port: see
 * src/demo/start-on-port.ts.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { fetchSoon, startOnFreePort, waitFor } from '../../src/demo/start-on-port.js';

export interface RealOpa {
  url: string;
  port: number;
  /** Why earlier starts were given up; empty when the first one worked. */
  givenUp: string[];
  stop: () => void;
}

export async function startRealOpa(opaBin: string = process.env['AEGIS_OPA_BIN'] ?? 'opa'): Promise<RealOpa> {
  const started = await startOnFreePort<ChildProcess>({
    attempts: 4,
    start: (port) => spawn(opaBin, ['run', '--server', '--addr', `127.0.0.1:${port}`, 'src/governance/policy/opa'], { stdio: 'ignore' }),
    ready: async (port, child) => {
      const at = `http://127.0.0.1:${port}`;
      await waitFor(async () => (await fetchSoon(`${at}/health`)).ok, () => 'OPA', 30_000, () => child.exitCode !== null);
      // It is the OPA started here, with the repository's policies, that answers, and not another server on the port.
      const loaded = (await (await fetchSoon(`${at}/v1/policies`)).json().catch(() => null)) as { result?: unknown } | null;
      if (!loaded || !Array.isArray(loaded.result) || loaded.result.length === 0 || child.exitCode !== null) throw new Error('the port is answered by another server, not by the OPA started here');
    },
    stop: async (child) => { if (child.exitCode === null) child.kill('SIGKILL'); },
  });
  return { url: `http://127.0.0.1:${started.port}`, port: started.port, givenUp: started.givenUp, stop: () => { if (started.child.exitCode === null) started.child.kill(); } };
}
