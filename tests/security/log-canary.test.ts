/**
 * Enterprise M5: redaction "across logs", verified with synthetic canary
 * strings. A separate process logs by every route a secret takes into a
 * log line; nothing it writes may hold one. The canaries are never printed
 * by this test: a failure names which route leaked, by number.
 */
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'child_process';
import { randomBytes, randomUUID } from 'crypto';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { logRedaction, redactForLog } from '../../src/core/logger.js';

const root = join(__dirname, '../..');
const ROUTES = ['a failed step\'s error', 'an Error object', 'a field with a secret-looking name', 'a nested header', 'a nested field in a list', 'the message itself'];

describe('secrets in log lines', () => {
  it('a process that logs secrets by six routes writes none of them, in either log format', () => {
    for (const nodeEnv of ['test', 'production']) {
      const dir = mkdtempSync(join(tmpdir(), 'aegis-log-canary-'));
      const canaries = ROUTES.map(() => `CANARY${randomBytes(8).toString('hex')}`);
      try {
        const run = spawnSync(join(root, 'node_modules/.bin/tsx'), [join(root, 'tests/tools/log-canary.ts')], {
          cwd: root, encoding: 'utf8', timeout: 60_000,
          env: { ...process.env, NODE_ENV: nodeEnv, LOG_LEVEL: 'debug', LOG_CANARIES: canaries.join(','), DATABASE_PATH: join(dir, `log-${randomUUID()}.db`) },
        });
        const written = `${run.stdout}\n${run.stderr}`;
        // The process ran to its end and its lines are there to be read.
        expect([nodeEnv, run.status, written.includes('LOG-CANARY-DONE')]).toEqual([nodeEnv, 0, true]);
        expect(written).toContain('[REDACTED]');
        expect(written).toContain('1234'); // the count beside the secret is still logged
        expect(ROUTES.filter((_, i) => written.includes(canaries[i]!)), nodeEnv).toEqual([]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }, 180_000);

  it('the redaction itself: errors keep their kind and message, cycles and non-plain objects do not break it', () => {
    const cyclic: Record<string, unknown> = { name: 'loop' };
    cyclic['self'] = cyclic;
    const socket = new (class Socket { secret = 'left to the serializers'; })();
    const out = redactForLog({ error: new TypeError('bad password=hunter2x'), cyclic, socket, tokens: 7, token: 'abc', list: ['Bearer abcdefgh12345678'] }) as Record<string, unknown>;
    expect(out['error']).toMatchObject({ type: 'TypeError', message: 'bad [REDACTED]' });
    expect(JSON.stringify((out['error'] as { stack: string }).stack)).not.toContain('hunter2x');
    expect([out['tokens'], out['token'], out['list'], out['socket']]).toEqual([7, '[REDACTED]', ['[REDACTED]'], socket]);
    expect(logRedaction.formatLog({ password: 'x' })).toEqual({ password: '[REDACTED]' });
  });
});
