/**
 * Enterprise M5: redaction across "traces", for the spans OpenTelemetry's
 * automatic instrumentation writes by itself. A separate process starts
 * tracing the way the program does, keeps spans in memory (nothing is
 * sent), makes one HTTP request with a synthetic secret in its URL and
 * headers, and says which parameters' values were found in the spans.
 */
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'child_process';
import { randomBytes } from 'crypto';
import { join } from 'path';
import { REDACTED_QUERY_PARAMS } from '../../src/observability/index.js';

const root = join(__dirname, '../..');
const run = (params: string[], unconfigured = false): { spans: number; seesPlain: boolean; holding: string[] } => {
  const done = spawnSync(join(root, 'node_modules/.bin/tsx'), [join(root, 'tests/tools/span-canary.ts')], {
    cwd: root, encoding: 'utf8', timeout: 90_000,
    env: { ...process.env, LOG_LEVEL: 'fatal', SPAN_CANARY: `cnry${randomBytes(6).toString('hex')}`, SPAN_PARAMS: params.join(','), SPAN_UNCONFIGURED: unconfigured ? '1' : '0' },
  });
  expect(done.status, done.stderr.slice(0, 300)).toBe(0);
  return JSON.parse(done.stdout.trim().split('\n').pop()!) as { spans: number; seesPlain: boolean; holding: string[] };
};

describe('what automatic instrumentation puts on spans', () => {
  it('with the program\'s settings: no listed parameter\'s value and no header is in a span; the rest of the URL still is', () => {
    const got = run([...REDACTED_QUERY_PARAMS, 'unlisted']);
    // Both the request made and the request received were traced, and an ordinary parameter is still readable.
    expect([got.spans, got.seesPlain]).toEqual([2, true]);
    // The limit, shown and not hidden: a secret under a name that is not on the list is not found.
    expect(got.holding).toEqual(['unlisted']);
  }, 120_000);

  it('what the settings are for: without them the instrumentation records these', () => {
    const got = run(['token', 'api_key', 'password', 'client_secret', 'code', 'sig'], true);
    expect(got.spans).toBe(2);
    expect(got.holding).toEqual(['token', 'api_key', 'password', 'client_secret', 'code']);
  }, 120_000);
});
