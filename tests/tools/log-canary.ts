/**
 * Writes log lines that carry the secrets given in LOG_CANARIES (comma
 * separated; synthetic), by the routes a secret takes into a log: a failed
 * step's error, an Error object, a field with a secret-looking name, a
 * nested one, and the message itself. The test reads this process's output.
 */
import { runMigrations } from '../../src/core/database.js';
import { componentLogger, logger } from '../../src/core/logger.js';
import type { StepExecutionResult } from '../../src/core/types.js';
import { WorkflowEngine } from '../../src/workflow/index.js';
import { seedWorkflow } from '../helpers/workflow-seed.js';

const [a, b, c, d, e, f] = (process.env['LOG_CANARIES'] ?? '').split(',') as [string, string, string, string, string, string];

async function main(): Promise<void> {
  runMigrations();
  const engine = new WorkflowEngine();
  await engine.initialize();
  engine.setStepExecutor(async (s): Promise<StepExecutionResult> => ({ stepId: s.stepId, status: 'failed', outputs: {}, error: `connect failed: password=${a}`, durationMs: 1, costIncurred: 0 }));
  const { workflowId, plan } = await seedWorkflow(engine);
  await engine.startWorkflow(workflowId, plan);

  const log = componentLogger('log-canary');
  log.error({ error: new Error(`upstream said: Authorization: Bearer ${b}`) }, 'An Error object');
  log.warn({ apiKey: c, attempt: 2, inputTokens: 1234 }, 'A field with a secret-looking name, beside a count');
  log.info({ request: { headers: { authorization: `Basic ${d}` }, items: [{ clientSecret: e }] } }, 'Nested');
  logger.info(`In the message itself: token=${f}`);
  log.info({ marker: 'LOG-CANARY-DONE' }, 'done');
}

void main();
