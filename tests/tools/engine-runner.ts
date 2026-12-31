/**
 * Used by tests/workflow/competing-processes.test.ts: one process with its own
 * workflow engine that starts a workflow already stored in the database
 * named in DATABASE_PATH. Each time its executor is handed a step it adds a
 * row to the test's `test_sends` table, waits, and answers "done".
 *   tsx tests/tools/engine-runner.ts <workflowId> <name> <start at, ms since the epoch> [happened|did_not_happen]
 * With the last argument it does not start the workflow: it resolves it, as a person does for a workflow held
 * at a write with an unknown outcome.
 * RUNNER_FREEZE_AFTER=<n>: once the nth step has returned and before the engine stores that, the process
 * writes a row (step_id FROZEN, its pid in `at`) and stops itself with SIGSTOP, as a frozen container would be.
 * Prints one line: the status it ended with, or what it threw.
 */
process.env['LOG_LEVEL'] ??= 'fatal';

async function main(): Promise<void> {
  const [workflowId, name, startAt] = [process.argv[2]!, process.argv[3]!, Number(process.argv[4] ?? '0')];
  const { execute, queryOne } = await import('../../src/core/database.js');
  const { WorkflowEngine } = await import('../../src/workflow/index.js');
  type Plan = import('../../src/core/types.js').PlanManifest;
  const row = queryOne<Record<string, string | number>>(
    'SELECT p.* FROM plans p JOIN workflows w ON w.plan_id = p.plan_id WHERE w.workflow_id = ?', [workflowId]);
  if (!row) throw new Error('no such workflow');
  const plan = {
    planId: row['plan_id'], intentId: row['intent_id'], version: row['version'], createdAt: row['created_at'], updatedAt: row['updated_at'],
    steps: JSON.parse(row['steps'] as string), totalEstimatedCost: 0, totalEstimatedDuration: 1, riskLevel: 'low', approvalRequired: false, checksum: row['checksum'],
  } as unknown as Plan;
  const engine = new WorkflowEngine();
  await engine.initialize();
  engine.setStepExecutor(async (step) => {
    execute('INSERT INTO test_sends (runner, step_id, at) VALUES (?, ?, ?)', [name, step.stepId, new Date().toISOString()]);
    // RUNNER_HANG: the service has the request and never answers; the test kills this process meanwhile.
    if (process.env['RUNNER_HANG']) await new Promise((resolve) => setTimeout(resolve, 600_000));
    await new Promise((resolve) => setTimeout(resolve, 60));
    return { stepId: step.stepId, status: 'completed', outputs: { ok: true }, durationMs: 60, costIncurred: 0 };
  });
  const freezeAfter = Number(process.env['RUNNER_FREEZE_AFTER'] ?? '0');
  if (freezeAfter > 0) {
    // Between a step's return and the engine's next write of the workflow: the engine records each step here.
    const inner = engine as unknown as { recordStepExecution: (...args: unknown[]) => Promise<void> };
    const original = inner.recordStepExecution.bind(engine);
    let returned = 0;
    inner.recordStepExecution = async (...args) => {
      await original(...args);
      if (++returned !== freezeAfter) return;
      execute('INSERT INTO test_sends (runner, step_id, at) VALUES (?, ?, ?)', [name, 'FROZEN', String(process.pid)]);
      process.kill(process.pid, 'SIGSTOP');
      // The stop lands while this thread waits here; the wait ends after the process is woken.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
    };
  }
  while (Date.now() < startAt) { /* spin: both runners should reach the engine in the same instant */ }
  let line: string;
  const resolution = process.argv[5];
  try {
    line = resolution
      ? (await engine.resolveUncertainStep(workflowId, plan, { happened: resolution === 'happened', resolvedBy: name, note: 'checked at the service' })).status
      : (await engine.startWorkflow(workflowId, plan)).status;
  } catch (error) { line = `threw: ${error instanceof Error ? error.message : 'unknown'}`; }
  console.log(`RESULT ${line}`);
}

main().then(() => process.exit(0), (error: unknown) => {
  console.error(error instanceof Error ? error.message : 'the runner failed');
  process.exit(1);
});

// A module of its own, so that its names are not shared with the other tools when they are type-checked together.
export {};
