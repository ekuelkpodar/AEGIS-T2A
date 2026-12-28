/**
 * What each executor handler really does (Enterprise M0).
 *
 * A handler is `live` when it can change or read something outside this
 * process, and `simulated` when it only returns a canned result. A simulated
 * result is never a verified outcome: the executor refuses a step that names
 * a simulated handler with `simulation_only` (Enterprise M3). A live handler must name the contract
 * tests that exercise it; `tests/executor/handler-capabilities.test.ts`
 * fails when a registered handler is missing here or a live handler has no
 * contract test.
 */

export const CAPABILITY_MATURITY = [
  'planned',
  'simulated',
  'local_integration_tested',
  'sandbox_verified',
  'production_validated',
] as const;
export type CapabilityMaturity = (typeof CAPABILITY_MATURITY)[number];

export interface HandlerCapability {
  /** The adapter name the handler is registered under. */
  adapter: string;
  mode: 'live' | 'simulated';
  maturity: CapabilityMaturity;
  /** Repo-relative test files that call the handler against a real endpoint. */
  contractTests: string[];
  /** Why a live handler has no contract test yet. Only for handlers that predate this check. */
  missingContractReason?: string;
  note: string;
}

export const HANDLER_CAPABILITIES: readonly HandlerCapability[] = [
  {
    adapter: 'http',
    mode: 'live',
    maturity: 'local_integration_tested',
    contractTests: ['tests/security/egress.test.ts'],
    note: 'Real outbound request through the egress guard.',
  },
  {
    adapter: 'webhook',
    mode: 'live',
    maturity: 'local_integration_tested',
    contractTests: ['tests/security/egress.test.ts'],
    note: 'Real outbound POST through the egress guard.',
  },
  {
    adapter: 'zapier',
    mode: 'live',
    maturity: 'planned',
    contractTests: [],
    missingContractReason:
      'Predates the contract-test check. Calls the configured Zapier MCP endpoint; with none configured the step fails with capability_unavailable.',
    note: 'Zapier MCP client. Not verified against any endpoint.',
  },
  { adapter: 'shell', mode: 'simulated', maturity: 'simulated', contractTests: [], note: 'Returns a canned result. Runs no command.' },
  { adapter: 'file', mode: 'simulated', maturity: 'simulated', contractTests: [], note: 'Returns a canned result. Touches no file.' },
  { adapter: 'database', mode: 'simulated', maturity: 'simulated', contractTests: [], note: 'Returns a canned result. Runs no query.' },
  { adapter: 'aws', mode: 'simulated', maturity: 'simulated', contractTests: [], note: 'Returns a canned result. Calls no AWS API.' },
  { adapter: 'github', mode: 'simulated', maturity: 'simulated', contractTests: [], note: 'Returns a canned result. Calls no GitHub API.' },
  { adapter: 'notification', mode: 'simulated', maturity: 'simulated', contractTests: [], note: 'Returns a canned result. Sends nothing.' },
];

export function handlerCapability(adapter: string): HandlerCapability | undefined {
  return HANDLER_CAPABILITIES.find((c) => c.adapter === adapter);
}
