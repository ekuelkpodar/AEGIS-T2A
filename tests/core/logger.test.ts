/**
 * Errors logged as `{ error }` keep their message and stack in JSON logs.
 */

import { describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import { join } from 'path';

describe('logger error serialization', () => {
  it('writes the message and stack of an Error logged under `error`', () => {
    const script =
      "import { logger } from './src/core/logger.ts';" +
      "logger.error({ error: new TypeError('keystore missing at /x') }, 'Failed to start');";
    const out = execFileSync(join('node_modules', '.bin', 'tsx'), ['-e', script], {
      env: { ...process.env, NODE_ENV: 'production', LOG_LEVEL: 'info' },
      encoding: 'utf8',
    });
    const line = JSON.parse(out.trim().split('\n').pop()!);
    expect(line.msg).toBe('Failed to start');
    expect(line.error.type).toBe('TypeError');
    expect(line.error.message).toBe('keystore missing at /x');
    expect(line.error.stack).toContain('TypeError: keystore missing at /x');
  });
});
