#!/usr/bin/env node
/**
 * AEGIS-T2A CLI
 *
 * Command-line interface for the Text-to-Action Anywhere Platform.
 */

import { Command } from 'commander';
import { getConfig } from '../core/config.js';
import { runMigrations } from '../core/database.js';
import { setKeystore } from '../core/crypto.js';
import { bootstrapKeystore, Keystore, KeystoreError, resolveKek } from '../core/keystore.js';
import { issueDevToken, resolveAuthSettings, ROLES, type Role } from '../api/auth.js';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkAgainstCheckpoint, takeAuditCheckpoint } from '../audit/checkpoint.js';
import { verifyKeptCheckpoints } from '../audit/checkpoint-verify.js';
import { buildAuditExport } from '../audit/export.js';
import { verifyAuditExport } from '../audit/export-verify.js';
import { registerReleaseCommands } from './release.js';
import { cliCancel, cliReject, cliReleaseFromWaiting, cliStatus } from './workflow-actions.js';
import { loadCatalog, CatalogValidationError } from '../compliance/catalog.js';
import { checkRuleMappings, computeGaps, formatGapReport } from '../compliance/catalog-gaps.js';
import { listRegoRules } from '../compliance/rego-rules.js';
import { TESTED_RULES_FILE, testedRulesDocument, testedRulesFromRego, testedRulesProblems } from '../compliance/tested-rules.js';

// Component imports
import { initializeGateway, getGateway } from '../gateway/index.js';
import { initializePlanner, getPlanner } from '../planner/index.js';
import { initializeSimulator, getSimulator } from '../simulation/index.js';
import { initializeWorkflowEngine, getWorkflowEngine } from '../workflow/index.js';
import { initializeExecutor, getExecutor } from '../executor/index.js';
import { authorizedStepExecutor } from '../executor/authorized-step.js';
import { initializeRegistry, getRegistry } from '../registry/index.js';
import { initializeAuditLedger, getAuditLedger } from '../audit/index.js';
import { initializeSecretsVault } from '../secrets/index.js';

const program = new Command();

// =============================================================================
// Initialization
// =============================================================================

async function initializeAll(): Promise<void> {
  const config = getConfig();
  const { keystore, source } = bootstrapKeystore({
    nodeEnv: config.nodeEnv,
    dir: config.keystoreDir,
    kekHex: config.kek,
    kekFile: config.kekFile,
    profile: config.signingAlgorithm,
  });
  setKeystore(keystore);
  if (source === 'ephemeral') {
    console.error('Warning: in-memory keystore; set AEGIS_KEK to persist keys.');
  }

  runMigrations();

  await initializeRegistry();
  await initializeSecretsVault();
  await initializeAuditLedger();
  await initializeGateway();
  await initializePlanner();
  await initializeSimulator();
  await initializeExecutor();
  await initializeWorkflowEngine();
}

// =============================================================================
// Commands
// =============================================================================

program
  .name('aegis')
  .description('AEGIS-T2A: Text-to-Action Anywhere Platform CLI')
  .version('0.1.0');

// Intent command
program
  .command('intent')
  .description('Process a natural language intent')
  .argument('<text>', 'The intent text to process')
  .option('-u, --user <userId>', 'User ID', 'cli-user')
  .option('-e, --env <environment>', 'Environment (development/staging/production)', 'development')
  .option('--execute', 'Execute the workflow after planning')
  .option('--dry-run', 'Run in dry-run mode')
  .action(async (text: string, options) => {
    try {
      await initializeAll();

      console.log('\n📝 Processing intent:', text);
      console.log('─'.repeat(60));

      // Process intent
      const gateway = getGateway();
      const intentResult = await gateway.processRequest({
        userId: options.user,
        text,
        environment: options.env,
      });

      if (!intentResult.success || !intentResult.intent) {
        console.error('❌ Intent processing failed:', intentResult.error);
        if (intentResult.clarificationNeeded) {
          console.log('\n❓ Clarification needed:');
          intentResult.clarificationQuestions?.forEach((q: string) => console.log(`   • ${q}`));
        }
        process.exit(1);
      }

      console.log('✅ Intent created:', intentResult.intent.intentId);
      console.log('   Risk level:', intentResult.intent.riskLevel);
      console.log('   Approval required:', intentResult.intent.approvalRequired);

      // Generate plan
      console.log('\n📋 Generating plan...');
      const planner = getPlanner();
      const planResult = await planner.generatePlan(intentResult.intent);

      if (!planResult.success || !planResult.plan) {
        console.error('❌ Plan generation failed:', planResult.error);
        process.exit(1);
      }

      console.log('✅ Plan generated:', planResult.plan.planId);
      console.log('   Steps:', planResult.plan.steps.length);
      console.log('   Estimated cost: $', planResult.plan.totalEstimatedCost.toFixed(2));
      console.log('   Risk level:', planResult.plan.riskLevel);

      // Show steps
      console.log('\n📌 Plan steps:');
      planResult.plan.steps.forEach((step, i) => {
        console.log(`   ${i + 1}. [${step.riskLevel}] ${step.action}`);
        console.log(`      └─ ${step.description}`);
      });

      // Simulate
      console.log('\n🧪 Running simulation...');
      const simulator = getSimulator();
      const simResult = await simulator.simulate(planResult.plan);

      console.log('✅ Simulation completed');
      console.log('   Status:', simResult.status);
      console.log('   Risk score:', simResult.riskScore);
      console.log('   Blast radius:', simResult.blastRadius);

      if (simResult.anomalies.length > 0) {
        console.log('   ⚠️  Anomalies:');
        simResult.anomalies.forEach((a: string) => console.log(`      • ${a}`));
      }

      // Execute if requested
      if (options.execute) {
        console.log('\n🚀 Creating workflow...');
        const workflowEngine = getWorkflowEngine();
        const workflow = await workflowEngine.createWorkflow(planResult.plan);

        console.log('✅ Workflow created:', workflow.workflowId);
        console.log('   Status:', workflow.status);

        if (workflow.status === 'awaiting_approval') {
          console.log('\n⏳ Workflow requires approval before execution');
          console.log('   Use: aegis workflow approve', workflow.workflowId);
        } else {
          console.log('\n▶️  Starting execution...');
          const executor = getExecutor();
          workflowEngine.setStepExecutor(authorizedStepExecutor((step, ctx) => executor.executeStep(step, ctx)));

          await workflowEngine.startWorkflow(workflow.workflowId, planResult.plan, {
            dryRun: options.dryRun,
          });

          const final = await workflowEngine.getWorkflow(workflow.workflowId);
          console.log('✅ Execution completed');
          console.log('   Final status:', final?.status);
          console.log('   Completed steps:', final?.completedSteps.length);
        }
      }

      console.log('\n' + '─'.repeat(60));
      console.log('Done!');

    } catch (error) {
      console.error('Error:', error instanceof Error ? error.message : error);
      process.exit(1);
    }
  });

// Workflow commands
program
  .command('workflow')
  .description('Manage workflows')
  .argument('<action>', 'Action: list, status, approve, reject, cancel')
  .argument('[workflowId]', 'Workflow ID')
  .option('-r, --reason <reason>', 'Reason for rejection')
  .action(async (action: string, workflowId: string | undefined, options) => {
    try {
      await initializeAll();

      const workflowEngine = getWorkflowEngine();

      switch (action) {
        case 'status': {
          if (!workflowId) {
            console.error('Workflow ID required');
            process.exit(1);
          }
          console.log(JSON.stringify(await cliStatus(workflowEngine, workflowId), null, 2));
          break;
        }

        case 'approve':
          if (!workflowId) {
            console.error('Workflow ID required');
            process.exit(1);
          }
          // This command has no authenticated identity, so it records no approval: 'cli-user' is nobody.
          // It only releases the workflow from waiting. Steps that need an approval stay held at the step gate.
          for (const line of (await cliReleaseFromWaiting(workflowEngine, getAuditLedger(), workflowId)).lines) console.log(line);
          break;

        case 'reject':
          if (!workflowId) {
            console.error('Workflow ID required');
            process.exit(1);
          }
          for (const line of (await cliReject(workflowEngine, getAuditLedger(), workflowId, options.reason ?? 'Rejected via CLI')).lines) console.log(line);
          break;

        case 'cancel':
          if (!workflowId) {
            console.error('Workflow ID required');
            process.exit(1);
          }
          for (const line of (await cliCancel(workflowEngine, getAuditLedger(), workflowId)).lines) console.log(line);
          break;

        default:
          console.error('Unknown action:', action);
          process.exit(1);
      }
    } catch (error) {
      console.error('Error:', error instanceof Error ? error.message : error);
      process.exit(1);
    }
  });

// Audit commands
program
  .command('audit')
  .description('View audit logs')
  .option('-n, --limit <number>', 'Number of events to show', '20')
  .option('-w, --workflow <workflowId>', 'Filter by workflow ID')
  .option('-i, --intent <intentId>', 'Filter by intent ID')
  .option('--verify', 'Verify audit chain integrity')
  .option('--checkpoint', 'Print a signed checkpoint of the audit ledger, to keep somewhere other than the database')
  .option('--against <file>', 'Check that the ledger still holds everything a checkpoint kept earlier covers')
  .option('--verify-checkpoints <dir>', 'Check a directory of kept checkpoints with public keys alone; opens no database or key store')
  .option('--trusted-keys <file>', 'With --verify-checkpoints or --verify-export: the public keys to trust, instead of those kept beside what is checked')
  .option('--export <file>', 'Write every audit event, in order, with the public keys that signed them, to a new file')
  .option('--redact-stored', 'Rewrite the stored error texts of workflows and step executions that look like they hold a secret; never the ledger')
  .option('--scan-secrets', 'List the events whose stored text looks like it holds a secret (ids and field names only)')
  .option('--verify-export <file>', 'Check an export with public keys alone (and against a checkpoint given with --against); opens no database or key store')
  .action(async (options) => {
    try {
      if (options.verifyCheckpoints) {
        // Before anything is initialized: this needs only the directory.
        const report = verifyKeptCheckpoints(options.verifyCheckpoints, options.trustedKeys);
        console.log('Checkpoints:', report.checkpoints);
        console.log('Tenants\' own checkpoints:', report.tenantCheckpoints, 'for', report.tenants, 'tenant(s)');
        console.log('Events covered by the newest:', report.eventsCovered ?? 'none');
        console.log('Taken between:', report.oldest ?? 'n/a', 'and', report.newest ?? 'n/a');
        console.log(`Public keys (${report.keys.source === 'given' ? 'given with --trusted-keys' : 'read from the directory'}) that signed them:`);
        report.keys.signedWith.forEach((id: string) => console.log(`  ${id}`));
        console.log('Verified:', report.ok);
        report.problems.forEach((p: string) => console.log(`  • ${p}`));
        console.log('Not established by this check:');
        report.limits.forEach((l: string) => console.log(`  - ${l}`));
        if (!report.ok) process.exitCode = 1;
        return;
      }
      if (options.verifyExport) {
        const report = verifyAuditExport(options.verifyExport, { trustedKeysFile: options.trustedKeys, checkpointFile: options.against });
        console.log('Events:', report.events);
        console.log('Signatures verified:', report.signatures.verified, 'failed:', report.signatures.failed, 'by an unknown key:', report.signatures.unknownKey, 'in an older form that cannot be checked:', report.signatures.legacy);
        if (report.startsAtFirstEvent === false) console.log('The copy does not start at the ledger\'s first event.');
        if (report.tenantSequence) {
          console.log('One tenant\'s copy. Its numbers run with none missing:', report.tenantSequence.unbroken, `(${report.tenantSequence.numbered} numbered, ${report.tenantSequence.unnumbered} from before numbering)`);
        } else {
          console.log('Chain unbroken:', report.chainUnbroken);
        }
        console.log('Checkpoint:', report.checkpoint === 'not_given' ? 'none given' : report.checkpoint === 'holds' ? 'the export holds everything it covers' : 'the export does NOT hold what it covers');
        console.log(`Public keys (${report.keys.source === 'given' ? 'given with --trusted-keys' : 'read from the export'}) that signed:`);
        report.keys.signedWith.forEach((id: string) => console.log(`  ${id}`));
        console.log('Verified:', report.ok);
        report.problems.forEach((p: string) => console.log(`  • ${p}`));
        console.log('Not established by this check:');
        report.limits.forEach((l: string) => console.log(`  - ${l}`));
        if (!report.ok) process.exitCode = 1;
        return;
      }
      await initializeAll();

      const auditLedger = getAuditLedger();

      if (options.export) {
        const file = buildAuditExport();
        // A new file only: an export is not written over another.
        writeFileSync(options.export, `${JSON.stringify(file)}\n`, { flag: 'wx', mode: 0o640 });
        console.log(`Exported ${file.eventCount} event(s) and ${file.publicKeys.length} public key(s) to ${options.export}`);
        return;
      }


      if (options.checkpoint) {
        // Only the checkpoint goes to standard output, so that it can be redirected to a file.
        console.log(JSON.stringify(takeAuditCheckpoint(), null, 2));
        return;
      }

      if (options.against) {
        const check = checkAgainstCheckpoint(JSON.parse(readFileSync(options.against, 'utf8')));
        console.log('Holds:', check.holds);
        console.log('Events written after the checkpoint (not covered by it):', check.eventsSince);
        check.problems.forEach((p: string) => console.log(`  • ${p}`));
        if (!check.holds) process.exitCode = 1;
        return;
      }

      if (options.redactStored) {
        const { redactStoredErrors } = await import('../audit/secret-scan.js');
        const { userInfo } = await import('node:os');
        // Who ran it, from the machine and not from what was typed.
        const report = await redactStoredErrors(`local:${userInfo().username}`);
        console.log('Stored error texts rewritten: workflows', report.workflows, 'step executions', report.stepExecutions);
        if (report.leftActive > 0) console.log(`Left as they are, because their workflow is still running: ${report.leftActive}. Run this again once it has ended.`);
        console.log('The ledger was not changed: an event cannot be. See what it holds with: aegis audit --scan-secrets');
        return;
      }

      if (options.scanSecrets) {
        const { scanLedgerForSecrets } = await import('../audit/secret-scan.js');
        const report = scanLedgerForSecrets();
        console.log('Events scanned:', report.eventsScanned);
        console.log('Events holding secret-looking text:', new Set(report.matches.map((m) => m.eventId)).size);
        // Ids and field names only: the text itself is not printed.
        report.matches.forEach((m) => console.log(`  • ${m.eventId}: ${m.field}`));
        console.log('Stored error texts holding secret-looking text (workflows, step executions):', report.storedErrors.length);
        report.storedErrors.forEach((r) => console.log(`  • ${r.table}: ${r.id}`));
        if (report.storedErrors.length > 0) process.exitCode = 1;
        if (report.matches.length > 0) {
          console.log('An event cannot be changed or removed. Treat each credential these events may hold as disclosed and rotate it (docs/enterprise/recovery.md).');
          process.exitCode = 1;
        }
        return;
      }

      if (options.verify) {
        console.log('Verifying audit chain...');
        const result = await auditLedger.verifyChain();
        console.log('Valid:', result.valid);
        console.log('Events checked:', result.eventsChecked);
        if (result.errors.length > 0) {
          console.log('Errors:');
          result.errors.forEach((e: string) => console.log(`  • ${e}`));
        }
        // A script that runs this must be able to tell: a ledger that does not verify is not a success.
        if (!result.valid) process.exitCode = 1;
        return;
      }

      const events = await auditLedger.query({
        limit: parseInt(options.limit),
        workflowId: options.workflow,
        intentId: options.intent,
      });

      console.log(`Showing ${events.length} events:\n`);
      events.forEach((event) => {
        const status = event.success ? '✅' : '❌';
        console.log(`${status} [${event.timestamp}] ${event.eventType}`);
        console.log(`   Action: ${event.action}`);
        if (event.workflowId) console.log(`   Workflow: ${event.workflowId}`);
        console.log();
      });
    } catch (error) {
      console.error('Error:', error instanceof Error ? error.message : error);
      process.exit(1);
    }
  });

// Registry commands
program
  .command('registry')
  .description('View registered tool adapters')
  .action(async () => {
    try {
      await initializeAll();

      const registry = getRegistry();
      const adapters = registry.getAllAdapters();

      console.log(`Registered adapters (${adapters.length}):\n`);
      adapters.forEach((adapter) => {
        console.log(`📦 ${adapter.name} (${adapter.adapterId})`);
        console.log(`   Version: ${adapter.version}`);
        console.log(`   Risk level: ${adapter.riskLevel}`);
        console.log(`   Capabilities: ${adapter.capabilities.join(', ')}`);
        console.log();
      });
    } catch (error) {
      console.error('Error:', error instanceof Error ? error.message : error);
      process.exit(1);
    }
  });

// Key management commands (F6)
function requireKek(): Buffer {
  const config = getConfig();
  const kek = resolveKek({ kekHex: config.kek, kekFile: config.kekFile });
  if (!kek) {
    throw new KeystoreError('Set AEGIS_KEK or AEGIS_KEK_FILE to manage the keystore');
  }
  return kek;
}

function printKeys(keystore: Keystore): void {
  for (const key of keystore.verificationKeys()) {
    const state = key.key_id === keystore.activeSigningKeyId ? 'active' : `retired ${key.retired_at}`;
    console.log(`${key.key_id}  ${key.algorithm}  created ${key.created_at}  ${state}`);
  }
}

const keys = program.command('keys').description('Manage the signing and data keys');

keys
  .command('init')
  .description('Create the keystore (signing key and data key) under the KEK')
  .action(() => {
    try {
      const config = getConfig();
      const keystore = Keystore.create(config.keystoreDir, requireKek(), config.signingAlgorithm);
      console.log(`Created ${Keystore.pathIn(config.keystoreDir)}`);
      printKeys(keystore);
    } catch (error) {
      console.error('Error:', error instanceof Error ? error.message : error);
      process.exit(1);
    }
  });

keys
  .command('rotate')
  .description('Retire the active signing key and create a new one')
  .option('--algorithm <algorithm>', 'ed25519 or ecdsa-p256 (default: the current key\'s)')
  .action((options: { algorithm?: string }) => {
    try {
      if (options.algorithm && options.algorithm !== 'ed25519' && options.algorithm !== 'ecdsa-p256') {
        throw new KeystoreError('--algorithm must be ed25519 or ecdsa-p256');
      }
      const keystore = Keystore.open(getConfig().keystoreDir, requireKek());
      keystore.rotateSigningKey(options.algorithm as 'ed25519' | 'ecdsa-p256' | undefined);
      printKeys(keystore);
    } catch (error) {
      console.error('Error:', error instanceof Error ? error.message : error);
      process.exit(1);
    }
  });

keys
  .command('list')
  .description('List signing keys (public information only)')
  .action(() => {
    try {
      printKeys(Keystore.open(getConfig().keystoreDir, requireKek()));
    } catch (error) {
      console.error('Error:', error instanceof Error ? error.message : error);
      process.exit(1);
    }
  });

keys
  .command('export')
  .description('Write the public verification keys as JSON, to hand to whoever verifies evidence')
  .requiredOption('--out <file>', 'file to write')
  .action((options: { out: string }) => {
    try {
      const keystore = Keystore.open(getConfig().keystoreDir, requireKek());
      const exported = keystore.verificationKeys();
      writeFileSync(options.out, `${JSON.stringify({ format: 'aegis-verification-keys/v1', keys: exported }, null, 2)}\n`);
      console.log(`Wrote ${exported.length} public key(s) to ${options.out}`);
    } catch (error) {
      console.error('Error:', error instanceof Error ? error.message : error);
      process.exit(1);
    }
  });

// Development tokens (F9): HS256 only, refused in production
const tokenCommand = program.command('token').description('Development API tokens');
tokenCommand
  .command('issue')
  .description('Mint an HS256 bearer token for local use (not in production)')
  .requiredOption('--sub <id>', 'principal id (the token subject)')
  .requiredOption('--role <roles...>', `one or more of: ${ROLES.join(', ')}`)
  .option('--ttl <ttl>', 'lifetime, e.g. 15m, 1h, 8h', '1h')
  .action((options: { sub: string; role: string[]; ttl: string }) => {
    try {
      const unknown = options.role.filter((r) => !(ROLES as readonly string[]).includes(r));
      if (unknown.length > 0) {
        throw new Error(`Unknown role(s): ${unknown.join(', ')}`);
      }
      const config = getConfig();
      const token = issueDevToken(resolveAuthSettings(config), config.nodeEnv, {
        sub: options.sub,
        roles: options.role as Role[],
        ttl: options.ttl,
      });
      console.log(token);
    } catch (error) {
      console.error('Error:', error instanceof Error ? error.message : error);
      process.exit(1);
    }
  });

// A local OpenID Connect issuer (Enterprise M2), to try provider sign-in without a real provider
tokenCommand
  .command('local-issuer')
  .description('Run a local OIDC test issuer on loopback and print a token it signed (not in production)')
  .requiredOption('--sub <id>', 'principal id (the token subject)')
  .requiredOption('--role <roles...>', `one or more of: ${ROLES.join(', ')}`)
  .option('--audience <audience>', 'the audience AEGIS expects (JWT_AUDIENCE)', 'aegis-t2a-dev')
  .option('--port <port>', 'port to listen on', '8089')
  .option('--ttl-seconds <seconds>', 'token lifetime', '3600')
  .action(async (options: { sub: string; role: string[]; audience: string; port: string; ttlSeconds: string }) => {
    try {
      const unknown = options.role.filter((r) => !(ROLES as readonly string[]).includes(r));
      if (unknown.length > 0) throw new Error(`Unknown role(s): ${unknown.join(', ')}`);
      const { startLocalIssuer } = await import('../dev/local-oidc-issuer.js');
      const idp = await startLocalIssuer({ port: Number(options.port) });
      console.error(`Local OIDC test issuer at ${idp.issuer} (signs whatever it is asked to; for trying things out only).`);
      console.error(`Start AEGIS with:  OIDC_ISSUER_URL=${idp.issuer} JWT_AUDIENCE=${options.audience}`);
      console.error('A token follows. Its signing key lives in this process: stop it (Ctrl-C) and the token stops working within the hour.');
      console.log(idp.issue({ sub: options.sub, roles: options.role, audience: options.audience, ttlSeconds: Number(options.ttlSeconds) }));
      process.once('SIGINT', () => { void idp.close().then(() => process.exit(0)); });
    } catch (error) {
      console.error('Error:', error instanceof Error ? error.message : error);
      process.exit(1);
    }
  });

// A tenant's graph: observations from an outside source (Enterprise M6). Host operations, like the audit ones.
const graphCmd = program.command('graph').description('A tenant\'s operational graph: observations imported from an outside source (host operator)');

graphCmd
  .command('import')
  .description('Import dependency observations from a JSON file into one tenant; safe to repeat')
  .requiredOption('--tenant <tenantId>', 'The tenant the observations belong to')
  .requiredOption('--source <name>', 'A short lower-case name for where they came from')
  .requiredOption('--file <path>', 'A JSON array of observations, or an object with an "observations" array')
  .option('--contract <name>', 'Read the file as an outside contract instead: cloud-ontology or network-dynamics')
  .action(async (options) => {
    try {
      await initializeAll();
      const { importObservationsFile } = await import('../graph/observations.js');
      const { userInfo } = await import('node:os');
      // Who ran it, from the machine and not from what was typed or from the file.
      const result = await importObservationsFile({ tenantId: options.tenant, source: options.source, file: options.file, by: `local:${userInfo().username}`, contract: options.contract });
      console.log(`Imported from ${result.source} into ${options.tenant}: ${result.created} new, ${result.updated} changed, ${result.unchanged} unchanged.`);
      console.log('Nothing was removed: an observation the source no longer sends stays, with its last observed time.');
    } catch (error) {
      console.error('Import failed:', (error as Error).message);
      process.exitCode = 1;
    }
  });

graphCmd
  .command('observations')
  .description('List one tenant\'s imported observations and where each stands against its window')
  .requiredOption('--tenant <tenantId>', 'The tenant')
  .option('--environment <environment>', 'development, staging or production')
  .action(async (options) => {
    try {
      await initializeAll();
      const { listObservations } = await import('../graph/observations.js');
      const rows = listObservations(options.tenant, { environment: options.environment });
      if (rows.length === 0) console.log('No imported observation for this tenant.');
      for (const o of rows) {
        console.log(`${o.environment}  ${o.from} ${o.relation} ${o.to}  [${o.source} ${o.externalId}]  observed ${o.observedAt}  window: ${o.validity.replace(/_/g, ' ')}${o.confidence ? `  source says: ${o.confidence}` : ''}`);
      }
    } catch (error) {
      console.error('Listing failed:', (error as Error).message);
      process.exitCode = 1;
    }
  });

graphCmd
  .command('notices')
  .description('Set an outside source\'s notices of framework changes against the catalog; changes nothing')
  .requiredOption('--file <path>', 'A JSON document of the regulatory-intelligence contract')
  .action(async (options) => {
    try {
      const { readFileSync, statSync } = await import('node:fs');
      const { regulatoryNoticesAgainstCatalog } = await import('../graph/outside-sources.js');
      const { loadCatalog } = await import('../compliance/catalog.js');
      let document: unknown;
      try {
        if (statSync(options.file).size > 2 * 1024 * 1024) throw new Error('too large');
        document = JSON.parse(readFileSync(options.file, 'utf8'));
      } catch {
        throw new Error('The file could not be read as JSON of at most 2097152 bytes');
      }
      const report = regulatoryNoticesAgainstCatalog(document, loadCatalog());
      if (report.notices.length === 0) console.log('The document holds no notice.');
      for (const n of report.notices) {
        const against = n.standing === 'not_in_catalog' ? 'the catalog holds no framework of this id'
          : n.standing === 'same_version' ? `the catalog holds the same version text (${n.catalogVersion})`
            : `the catalog holds "${n.catalogVersion}"`;
        console.log(`${n.framework}  ${n.kind} "${n.noticeVersion}" on ${n.publishedAt.slice(0, 10)}  [${n.noticeId}]  ${against}`);
      }
      console.log(report.note);
    } catch (error) {
      console.error('Reading notices failed:', (error as Error).message);
      process.exitCode = 1;
    }
  });

// Rate cards for model usage (Enterprise M7). Host operations.
const ratesCmd = program.command('rates').description('Rate cards: what model tokens are charged at, as this installation records it (host operator)');

ratesCmd
  .command('record')
  .description('Record one version of a rate card from a JSON file; a recorded version is never changed')
  .requiredOption('--file <path>', 'A JSON document of aegis.rate-card/v1')
  .action(async (options) => {
    try {
      await initializeAll();
      const { recordRateCardFile } = await import('../providers/llm/rate-card.js');
      const { userInfo } = await import('node:os');
      const { card, outcome } = await recordRateCardFile(options.file, `local:${userInfo().username}`);
      console.log(outcome === 'recorded'
        ? `Recorded ${card.cardId} version ${card.version}: ${card.prices.length} price(s) in ${card.currency}, from ${card.effectiveFrom}.`
        : `${card.cardId} version ${card.version} is already recorded with this content; nothing changed.`);
      console.log(`Digest ${card.digest}`);
    } catch (error) {
      console.error('Recording failed:', (error as Error).message);
      process.exitCode = 1;
    }
  });

ratesCmd
  .command('list')
  .description('List the recorded rate card versions by the day each starts')
  .action(async () => {
    try {
      await initializeAll();
      const { listRateCards } = await import('../providers/llm/rate-card.js');
      const cards = listRateCards();
      if (cards.length === 0) console.log('No rate card is recorded: every cost reads as unknown.');
      for (const c of cards) console.log(`${c.effectiveFrom}  ${c.cardId} version ${c.version}  ${c.currency}  ${c.prices.length} price(s)  recorded by ${c.recordedBy} at ${c.recordedAt}  ${c.digest}`);
    } catch (error) {
      console.error('Listing failed:', (error as Error).message);
      process.exitCode = 1;
    }
  });

// The API reference, generated from the routes (Enterprise M8).
program
  .command('api-reference')
  .description('Print the OpenAPI document generated from the routes, or write it to docs/api/openapi.json')
  .option('--write', 'Write docs/api/openapi.json instead of printing')
  .action(async (options) => {
    try {
      const { readFileSync, writeFileSync } = await import('node:fs');
      const { renderOpenApi } = await import('../api/openapi.js');
      const { createRouter } = await import('../api/routes.js');
      // The routes do not depend on the token settings; these exist only so the router can be built, and verify nothing.
      const settings = resolveAuthSettings({ nodeEnv: 'test', jwtSecret: 'not-a-secret-only-for-listing-routes-0000', jwtAlgorithm: 'HS256', jwtPublicKeyFile: undefined, jwtIssuer: undefined, jwtAudience: undefined });
      const version = (JSON.parse(readFileSync('package.json', 'utf8')) as { version: string }).version;
      const text = renderOpenApi(createRouter(settings), version);
      if (options.write) { writeFileSync('docs/api/openapi.json', text); console.log('Wrote docs/api/openapi.json'); } else process.stdout.write(text);
    } catch (error) {
      console.error('Generating the reference failed:', (error as Error).message);
      process.exitCode = 1;
    }
  });

// Compliance control catalog (WS2 M1)
const catalogCmd = program.command('catalog').description('Compliance control catalog');

catalogCmd
  .command('validate')
  .description('Check compliance/catalog against its schemas and references')
  .option('--dir <path>', 'catalog directory (default: ./compliance/catalog)')
  .action((options: { dir?: string }) => {
    try {
      const catalog = loadCatalog(options.dir);
      const controls = catalog.frameworks.reduce((n, f) => n + f.controls.length, 0);
      const refs = catalog.mappings.reduce((n, m) => n + m.controls.length, 0);
      console.log(
        `Catalog OK: ${catalog.frameworks.length} framework(s), ${controls} control(s), ` +
          `${catalog.mappings.length} mapped rule(s), ${refs} control reference(s)`
      );
      for (const f of catalog.frameworks) {
        console.log(`  ${f.id}  ${f.name} ${f.version}: ${f.controls.length} control(s)`);
      }
    } catch (error) {
      if (error instanceof CatalogValidationError) {
        console.error(error.message);
      } else {
        console.error('Error:', error instanceof Error ? error.message : error);
      }
      process.exit(1);
    }
  });

catalogCmd
  .command('rules')
  .description('Check that every rule the Rego can emit is mapped, every mapping names a real rule, and the record of which rules a test names is current (needs opa)')
  .option('--write-tested', 'Write compliance/catalog/tested-rules.json again from the Rego tests')
  .action((options: { writeTested?: boolean }) => {
    try {
      const rego = listRegoRules();
      const catalog = loadCatalog();
      if (options.writeTested) {
        const { tested } = testedRulesFromRego(rego);
        writeFileSync(join(catalog.dir, TESTED_RULES_FILE), testedRulesDocument(tested));
        console.log(`Wrote ${TESTED_RULES_FILE}: ${tested.length} rule(s) named in a test of their policy`);
      }
      const { unmapped, unknown } = checkRuleMappings(catalog, rego);
      const total = [...rego.values()].reduce((n, p) => n + p.ruleIds.length, 0);
      for (const r of unmapped) console.error(`not mapped: ${r}`);
      for (const r of unknown) console.error(`mapped but not in the Rego: ${r}`);
      const testedProblems = testedRulesProblems(catalog.dir, rego);
      for (const p of testedProblems) console.error(p);
      if (unmapped.length || unknown.length || testedProblems.length) process.exit(1);
      console.log(`Rule mappings OK: ${total} rule(s) across ${rego.size} polic(ies), each mapped exactly once`);
      console.log(`Tested rules OK: each of the ${total} rule(s) is named in a test of its policy, as ${TESTED_RULES_FILE} records`);
    } catch (error) {
      console.error(error instanceof Error ? error.message : error);
      process.exit(1);
    }
  });

catalogCmd
  .command('gaps')
  .description('Report, per framework, which controls no AEGIS rule maps to')
  .option('--framework <id>', 'only this framework')
  .option('--json', 'machine-readable output')
  .action((options: { framework?: string; json?: boolean }) => {
    try {
      const catalog = loadCatalog();
      if (options.framework && !catalog.getFramework(options.framework)) {
        throw new Error(`unknown framework "${options.framework}"; known: ${catalog.frameworks.map((f) => f.id).join(', ')}`);
      }
      const report = computeGaps(catalog);
      if (options.json) {
        const frameworks = report.frameworks
          .filter((f) => !options.framework || f.framework === options.framework)
          .map((f) => ({
            framework: f.framework,
            name: f.name,
            version: f.version,
            leaf_controls: f.leafControls,
            mapped: f.covered.length,
            by_coverage: f.byCoverage,
            covered: f.covered.map((c) => ({ control: c.control.id, coverage: c.coverage, rules: c.rules })),
            unmapped: f.gaps.map((c) => ({ control: c.id, title: c.title })),
          }));
        console.log(JSON.stringify({ frameworks, unmapped_rules: report.unmappedRules }, null, 2));
      } else {
        console.log(formatGapReport(report, options.framework));
      }
    } catch (error) {
      console.error('Error:', error instanceof Error ? error.message : error);
      process.exit(1);
    }
  });

// Governed releases (Enterprise M1): a client of the running API
registerReleaseCommands(program);

// Parse and run
program.parseAsync().catch((error: unknown) => {
  console.error('Error:', error instanceof Error ? error.message : error);
  process.exit(1);
});
