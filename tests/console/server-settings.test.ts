/**
 * The Settings page of the console's first page, traced on 2026-12-31.
 * Nothing on it reached the server: every "save" wrote to the browser's own
 * storage and said "saved"; "Test Connection" called any key of more than
 * ten characters valid without testing it; a typed provider key was kept in
 * the browser's storage; and three controls (approval, session timeout,
 * retries) and a model block were read by nothing. These tests hold what it
 * does now.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const FRONTEND = join(__dirname, '..', '..', 'frontend');
const page = readFileSync(join(FRONTEND, 'index.html'), 'utf8');
const source = readFileSync(join(FRONTEND, 'js', 'server-settings.js'), 'utf8');

interface Shown { state: string; message: string; rows: Array<[string, string]> }
interface ServerSettings {
  describe(status: number, body: unknown, hadToken?: boolean): Shown;
  testResult(status: number, body: unknown): { ok: boolean; message: string };
  cloudResult(status: number, body: unknown, cloud: string): { state: string; message: string };
  checkSummary(states: string[]): { state: string; title: string; message: string };
  cloudStatus(): Promise<{ status: number; body: unknown }>;
  test(provider: string, apiKey: string, model: string): Promise<{ ok: boolean; message: string }>;
}
type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => Promise<unknown>;

function loadScript(fetchImpl?: Fetch, token = 'a-token'): ServerSettings {
  const root: { fetch: Fetch | undefined; setTimeout: typeof setTimeout; AegisServerSettings?: ServerSettings } = { fetch: fetchImpl, setTimeout };
  new Function('window', 'AegisAPI', source)(root, { getStoredToken: () => token, baseUrl: '' });
  return root.AegisServerSettings!;
}

const ANSWER = {
  llm: { provider: 'ollama', model: '', temperature: 0.7, ollamaUrl: 'http://ollama.internal:11434', hasAnthropicKey: true, hasOpenaiKey: false, hasOpenrouterKey: true, hasGeminiKey: false },
  server: { port: 3000, environment: 'production' },
  currentProvider: 'ollama',
};

describe('what Settings says the server is running', () => {
  const settings = loadScript();

  it('shows the server\'s own answer, and of a key only whether one is set', () => {
    const shown = settings.describe(200, ANSWER, true);
    expect(shown.state).toBe('loaded');
    expect(shown.rows).toEqual([
      ['Provider in use', 'ollama'],
      ['Provider configured', 'ollama'],
      ['Model', 'the provider\'s default'],
      ['Ollama address', 'http://ollama.internal:11434'],
      ['Provider keys set', 'Anthropic, OpenRouter'],
      ['Environment', 'production'],
    ]);
    expect(shown.message).toMatch(/cannot be changed from this page/);
    expect(settings.describe(200, { ...ANSWER, llm: { ...ANSWER.llm, hasAnthropicKey: false, hasOpenrouterKey: false } }, true).rows[4]).toEqual(['Provider keys set', 'none']);
    // "true" as text, or any other value, is not a key that is set.
    expect(settings.describe(200, { ...ANSWER, llm: { ...ANSWER.llm, hasOpenaiKey: 'true', hasGeminiKey: 1 } }, true).rows[4]).toEqual(['Provider keys set', 'Anthropic, OpenRouter']);
  });

  it.each([
    [401, false, 'signed-out', /^Not shown: sign in on the Dashboard/],
    [401, true, 'signed-out', /^Not shown: the server did not accept this token/],
    [403, true, 'denied', /^Not shown: only an administrator of the installation/],
    [500, true, 'unavailable', /^Unavailable/],
    [0, true, 'unavailable', /^Unavailable/],
  ])('with status %i (token held: %s) it shows no row and says why (%s)', (status, hadToken, state, message) => {
    const shown = settings.describe(status, null, hadToken);
    expect([shown.state, shown.rows]).toEqual([state, []]);
    expect(shown.message).toMatch(message);
  });

  it('an answer of 200 that is not the settings shows nothing', () => {
    for (const body of [null, 'text', {}, { llm: 'x' }, []]) expect(settings.describe(200, body, true)).toMatchObject({ state: 'unavailable', rows: [] });
  });
});

describe('the provider test is the server\'s, and its answer is what is said', () => {
  it('says passed only when the server answered success', () => {
    const settings = loadScript();
    expect(settings.testResult(200, { success: true, provider: 'anthropic' })).toEqual({ ok: true, message: 'The server reached anthropic.' });
    expect(settings.testResult(200, { success: false, provider: 'ollama' })).toEqual({ ok: false, message: 'The server could not reach ollama.' });
    for (const [status, body] of [[200, { success: 'true' }], [200, null], [401, null], [403, null], [400, null], [500, null], [0, null]] as const) {
      expect(settings.testResult(status, body).ok, String(status)).toBe(false);
    }
    expect(settings.testResult(403, null).message).toMatch(/^Not tested: only an administrator/);
    expect(settings.testResult(0, null).message).toBe('Not tested: the server did not answer.');
  });

  it('asks the server, with the key for this one test; for Ollama it sends no key and no address', async () => {
    const asked: Array<{ url: string; method: string; auth: string | undefined; body: unknown }> = [];
    const settings = loadScript(async (url, init) => {
      asked.push({ url, method: init.method, auth: init.headers['Authorization'], body: JSON.parse(init.body!) });
      return { status: 200, json: async () => ({ success: true, provider: 'x' }) };
    });
    await settings.test('anthropic', 'sk-a-key-for-the-test', 'a-model');
    await settings.test('ollama', 'a-key-left-in-the-field', '');
    expect(asked).toEqual([
      { url: '/api/v1/settings/test-llm', method: 'POST', auth: 'Bearer a-token', body: { provider: 'anthropic', apiKey: 'sk-a-key-for-the-test', model: 'a-model' } },
      { url: '/api/v1/settings/test-llm', method: 'POST', auth: 'Bearer a-token', body: { provider: 'ollama' } },
    ]);
  });

  it('with no token nothing is asked, and it says to sign in', async () => {
    let calls = 0;
    const settings = loadScript(async () => { calls += 1; return { status: 200, json: async () => ({}) }; }, '');
    expect(await settings.test('anthropic', 'k', 'm')).toEqual({ ok: false, message: 'Not tested: sign in on the Dashboard first.' });
    expect(calls).toBe(0);
  });

  it('an API that does not answer is not a pass', async () => {
    const settings = loadScript(async () => { throw new Error('offline'); });
    expect(await settings.test('openai', 'k', 'm')).toEqual({ ok: false, message: 'Not tested: the server did not answer.' });
  });
});

describe('the setup wizard\'s check step says what the server answered', () => {
  const settings = loadScript();
  const status = (providers: Record<string, unknown>) => ({ providers: { aws: { configured: false }, azure: { configured: false }, gcp: { configured: false }, onprem: { configured: false }, ...providers }, timestamp: 't' });

  it('a cloud the server has no credentials for is not called configured', () => {
    expect(settings.cloudResult(200, status({}), 'aws')).toEqual({ state: 'failed', message: 'The server has nothing configured for AWS. Choosing it here does not connect it.' });
    expect(settings.cloudResult(200, status({}), 'local').message).toMatch(/nothing configured for the local computer/);
  });

  it('says connected only where the server\'s check contacts the provider', () => {
    expect(settings.cloudResult(200, status({ azure: { configured: true, connected: true } }), 'azure')).toEqual({ state: 'passed', message: 'The server connected to Azure with its own credentials.' });
    expect(settings.cloudResult(200, status({ onprem: { configured: true, connected: true } }), 'local').state).toBe('passed');
    // The server answers "connected" for AWS and Google Cloud after looking at the form of what is configured.
    for (const [cloud, key] of [['aws', 'aws'], ['gcp', 'gcp']] as const) {
      const shown = settings.cloudResult(200, status({ [key]: { configured: true, connected: true } }), cloud);
      expect(shown.state, cloud).toBe('not-checked');
      expect(shown.message, cloud).toMatch(/form only\. .* was not contacted\.$/);
    }
    expect(settings.cloudResult(200, status({ azure: { configured: true, connected: false, error: 'x' } }), 'azure')).toEqual({ state: 'failed', message: 'The server has credentials for Azure and could not connect with them.' });
    expect(settings.cloudResult(200, status({ azure: { configured: true, connected: 'true' } }), 'azure').state).toBe('failed');
  });

  it.each([
    [401, /^Not checked: sign in/], [403, /^Not checked: only an administrator/], [500, /^Not checked: the server did not answer/], [0, /^Not checked: the server did not answer/],
  ])('with status %i nothing is called passed or failed', (code, message) => {
    const shown = settings.cloudResult(code, null, 'aws');
    expect(shown.state).toBe('not-checked');
    expect(shown.message).toMatch(message);
  });

  it('an answer that is not the status, or a cloud the server does not know, is not checked', () => {
    for (const body of [null, {}, { providers: 'x' }, { providers: { aws: 'yes' } }]) expect(settings.cloudResult(200, body, 'aws').state).toBe('not-checked');
    expect(settings.cloudResult(200, status({}), 'oracle').state).toBe('not-checked');
    expect(settings.cloudResult(200, status({}), 'constructor').state).toBe('not-checked');
  });

  it('the summary says every check passed only when every one did', () => {
    expect(settings.checkSummary(['passed', 'passed'])).toMatchObject({ state: 'passed', title: 'Every check passed' });
    expect(settings.checkSummary(['passed', 'failed', 'not-checked'])).toMatchObject({ state: 'failed', title: 'Checked: 1 of 3 passed, 1 failed, 1 not checked' });
    expect(settings.checkSummary(['passed', 'not-checked'])).toMatchObject({ state: 'not-checked', title: 'Checked: 1 of 2 passed, 1 not checked' });
    expect(settings.checkSummary(['checking'])).toMatchObject({ state: 'not-checked', title: 'Checked: 0 of 1 passed, 1 not checked' });
    expect(settings.checkSummary([])).toMatchObject({ state: 'not-checked', title: 'Checked: 0 of 0 passed' });
  });

  it('asks the server for the cloud status, and nothing without a token', async () => {
    const asked: string[] = [];
    const withToken = loadScript(async (url, init) => { asked.push(`${init.method} ${url} ${init.body ?? ''}`); return { status: 200, json: async () => status({}) }; });
    expect((await withToken.cloudStatus()).status).toBe(200);
    expect(asked).toEqual(['GET /api/v1/cloud/status ']);
    const without = loadScript(async () => { asked.push('asked'); return { status: 200, json: async () => ({}) }; }, '');
    expect((await without.cloudStatus()).status).toBe(401);
    expect(asked).toHaveLength(1);
  });

  it('frontend/index.html: the step asks no address from the browser, guesses nothing, and writes no answer as HTML', () => {
    const step = page.slice(page.indexOf('function runValidation()'), page.indexOf('function skipWizard()'));
    expect(step).toContain('settings.test(wizardState.selectedProvider');
    expect(step).toContain('settings.cloudStatus()');
    for (const gone of ['fetch(', 'innerHTML', '.length > 10', "'Configured'"]) expect(step, gone).not.toContain(gone);
    for (const gone of ['/api/tags', 'Validation Complete', 'API key configured', 'Connected to Ollama', 'Ollama not running (optional)', 'stored locally and never shared', 'Setup Complete!', "You're all set"]) expect(page, gone).not.toContain(gone);
    expect(page).toContain('Nothing on the server was changed.');
    expect(page).toContain('It is not saved, here or there.');
  });
});

describe('frontend/index.html, Settings', () => {
  it('calls no key valid by its length, and asks no Ollama from the browser to test it', () => {
    expect(page).not.toContain('API key looks valid');
    expect(page).not.toContain('Connected to Ollama!');
    const test = page.slice(page.indexOf('function testLLMConnection()'), page.indexOf('function saveLLMSettings()'));
    expect(test).toContain('AegisServerSettings.test(settingsProvider');
    expect(test).not.toContain('fetch(');
  });

  it('keeps no provider key in the browser\'s storage, and takes out one kept before', () => {
    const save = page.slice(page.indexOf('// Persist to localStorage'), page.indexOf('function loadConfig()'));
    expect(save).toContain('if (kept.llm) delete kept.llm.apiKey;');
    expect(save).toContain("localStorage.setItem('aegis-config', JSON.stringify(kept));");
    expect(page).not.toMatch(/AegisConfig\.setValue\('llm\.' \+ [^,]+ \+ '\.apiKey', config/);
    const load = page.slice(page.indexOf('function loadConfig()'), page.indexOf('function runValidation()'));
    expect(load).toContain('delete wizardState.config.llm.apiKey;');
    expect(load).toContain("AegisConfig.setValue('llm.' + p + '.apiKey', '')");
  });

  it('says a save is kept in this browser and does not change the server', () => {
    expect(page).not.toMatch(/settings saved!/);
    expect(page.match(/Saved in this browser\. The server is not changed\./g)).toHaveLength(3);
    expect(page.match(/<i class="fas fa-save"><\/i> Save in this browser/g)).toHaveLength(3);
    expect(page).toContain('id="browser-only-note"');
  });

  it('shows no control that nothing reads: each is hidden, none removed', () => {
    for (const id of ['settings-require-approval', 'settings-session-timeout', 'settings-max-retries']) {
      expect(page, id).toMatch(new RegExp(`<div class="form-group" hidden>\\s*<label>[^\\n]*</label>\\s*(?:<label class="toggle-switch">\\s*)?<input [^>]*id="${id}"`));
    }
    expect(page).toContain('<div class="model-details-panel" id="settings-model-details" hidden>');
    expect(page).toContain('<div class="model-meta-row" hidden>');
    expect(page).toContain('<div class="model-default-row" hidden>');
    expect(page).toContain('id="test-save-default-btn" hidden>');
    expect(page).toMatch(/nothing here can switch it off/);
  });

  it('has one place for settings: the cog opens the Settings page, and the old panel is kept but not loaded', () => {
    expect(page).not.toContain('<script src="js/settings-panel.js">');
    expect(() => readFileSync(join(FRONTEND, 'js', 'settings-panel.js'))).not.toThrow();
    expect(page).toContain('data-action="open-settings" title="Open Settings" aria-label="Open Settings"');
    const home = readFileSync(join(FRONTEND, 'js', 'home.js'), 'utf8');
    expect(home).toMatch(/cog\.addEventListener\('click', function \(\) \{ settingsLink\.click\(\); \}\)/);
    // A key the panel kept in the browser is taken out on load.
    expect(page).toContain("localStorage.getItem('aegis-settings')");
    expect(page).toContain('delete panelSettings.llm.apiKey;');
  });

  it('starts by saying the server\'s configuration has not been read, and loads the script that reads it', () => {
    expect(page).toContain('<p id="server-config-state" role="status" data-state="not-loaded">Not shown: ');
    expect(page).toContain('<dl id="server-config-rows"></dl>');
    expect(page).toContain('<script src="js/server-settings.js"></script>');
    expect(source).not.toContain('innerHTML');
  });
});
