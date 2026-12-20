import { describe, it, expect } from 'vitest';
import { DLPFilter } from '../../src/executor/dlp-filter.js';

describe('DLPFilter blocking', () => {
  it('redacts a blocked match in the filtered copy', async () => {
    const filter = new DLPFilter({ redaction_method: 'token' });
    await filter.initialize();
    const token = 'ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8';
    const { data, scan_result } = await filter.filter({ note: `use ${token}` }, { trusted: false });
    expect(scan_result.blocked).toBe(true);
    expect(JSON.stringify(data)).not.toContain(token);
    expect(scan_result.findings[0]).toMatchObject({ action_taken: 'blocked' });
  });
});
