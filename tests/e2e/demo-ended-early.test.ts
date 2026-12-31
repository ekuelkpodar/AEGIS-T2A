/**
 * The demonstration's command, told to end while it runs: it stops the
 * policy engine and the app it started and removes its temporary files.
 * Before this it left both processes running without a parent.
 */
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

const opaBin = process.env['AEGIS_OPA_BIN'] ?? 'opa';
const haveOpa = spawnSync(opaBin, ['version'], { encoding: 'utf8' }).status === 0;
const havePgrep = spawnSync('pgrep', ['-P', String(process.pid)], { encoding: 'utf8' }).status !== null;

const temporary = mkdtempSync(join(tmpdir(), 'aegis-demo-ended-'));
const seen = new Set<number>();
afterAll(() => {
  // Only processes this test saw as children of the command it started.
  for (const pid of seen) { try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ } }
  rmSync(temporary, { recursive: true, force: true });
});

const childrenOf = (pid: number): number[] => spawnSync('pgrep', ['-P', String(pid)], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean).map(Number);
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };

async function endedBy(signal: NodeJS.Signals): Promise<{ code: number | null; output: string; children: number[]; stillAlive: number[]; left: string[] }> {
  const home = mkdtempSync(join(temporary, 'run-'));
  const command = spawn(process.execPath, ['--import', 'tsx', 'src/demo/governed-release-cli.ts', '--scenario', 'all'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    // The command's temporary files go under a folder of this test's own, so what it leaves can be counted.
    env: { ...process.env, TMPDIR: home, AEGIS_OPA_BIN: opaBin },
  });
  let output = '';
  command.stdout.on('data', (c) => { output += String(c); });
  command.stderr.on('data', (c) => { output += String(c); });
  const exited = new Promise<number | null>((resolve) => command.once('exit', resolve));

  // Wait until it is in the middle of a scenario with both children running: the policy engine and an app.
  const deadline = Date.now() + 90_000;
  let children: number[] = [];
  while (Date.now() < deadline && command.exitCode === null) {
    children = childrenOf(command.pid!);
    for (const pid of children) seen.add(pid);
    if (children.length >= 2 && output.includes('pending_review')) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  command.kill(signal);
  const code = await exited;
  // What is left in the temporary folder, apart from the cache the TypeScript loader (tsx) keeps there for itself.
  // Children are told to end and waited for before the command exits; allow a moment for the system to reap them.
  for (let i = 0; i < 50 && children.some(alive); i += 1) await new Promise((r) => setTimeout(r, 100));
  return { code, output, children, stillAlive: children.filter(alive), left: readdirSync(home).filter((name) => !name.startsWith('tsx-')) };
}

describe.skipIf(!haveOpa || !havePgrep)('the demonstration told to end while it runs', () => {
  it.each([['SIGTERM', 143], ['SIGINT', 130]] as const)('on %s it stops its children, removes its files and exits %i without calling it a result', async (signal, expected) => {
    const run = await endedBy(signal);
    expect(run.children.length, run.output.slice(-600)).toBeGreaterThanOrEqual(2);
    expect(run.stillAlive).toEqual([]);
    expect(run.left).toEqual([]);
    expect(run.code).toBe(expected);
    expect(run.output).toContain(`Told to end (${signal})`);
    expect(run.output).toContain('Ended early.');
    expect(run.output).not.toContain('All checks passed');
  }, 150_000);
});
