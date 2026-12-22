/** Shared setup for tests that run the release-service fixture. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ReleaseServiceFixture, type FixtureArtifact, type FixtureMode,
} from '../../src/fixtures/release-service/server.js';

const digest = (c: string): string => `sha256:${c.repeat(64)}`;

/** Synthetic artifacts for billing-api. */
export const ARTIFACTS = {
  current: { version: '1.4.2', digest: digest('a') },
  next: { version: '1.5.0', digest: digest('b') },
  hotfix: { version: '1.4.3', digest: digest('c') },
  unlisted: { version: '9.9.9', digest: digest('d') },
} satisfies Record<string, FixtureArtifact>;

export interface RunningFixture {
  fixture: ReleaseServiceFixture;
  url: string;
  token: string;
  dir: string;
  stateFile: string;
  stop: () => Promise<void>;
}

export async function startFixture(mode: FixtureMode = 'healthy', hangMs = 5000): Promise<RunningFixture> {
  const dir = mkdtempSync(join(tmpdir(), 'aegis-release-fixture-'));
  const stateFile = join(dir, 'release-state.json');
  const fixture = new ReleaseServiceFixture({
    stateFile,
    mode,
    hangMs,
    seed: [{
      service: 'billing-api',
      environment: 'staging',
      current: ARTIFACTS.current,
      allowlist: [ARTIFACTS.current, ARTIFACTS.next, ARTIFACTS.hotfix],
      outOfBand: ARTIFACTS.hotfix,
    }],
  });
  const { url, token } = await fixture.start();
  return {
    fixture, url, token, dir, stateFile,
    stop: async () => {
      await fixture.stop();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
