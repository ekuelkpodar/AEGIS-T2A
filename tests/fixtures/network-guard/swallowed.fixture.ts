// Run only by tests/security/network-guard.test.ts: the code under test
// swallows the connection error, and the guard must still fail the test.
import { it } from 'vitest';

it('swallows a blocked fetch', async () => {
  try {
    await fetch('https://api.anthropic.com/v1/messages');
  } catch {
    // ignored on purpose
  }
});
