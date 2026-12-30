/**
 * AEGIS-T2A Database
 *
 * SQLite-based persistence with migration support.
 */

import Database from 'better-sqlite3';
import { getConfig } from './config.js';
import { componentLogger } from './logger.js';
import path from 'path';
import fs from 'fs';

const logger = componentLogger('database');

// =============================================================================
// Database Instance
// =============================================================================

let db: Database.Database | null = null;

/**
 * Get the database instance (singleton)
 */
export function getDatabase(): Database.Database {
  if (!db) {
    const config = getConfig();
    const dbPath = config.databasePath;

    // Ensure directory exists
    const dir = path.dirname(dbPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    db = new Database(dbPath);
    db.pragma('journal_mode = WAL');
    db.pragma('foreign_keys = ON');
    db.pragma('synchronous = NORMAL');

    logger.info({ path: dbPath }, 'Database initialized');
  }
  return db;
}

/**
 * Close the database connection
 */
export function closeDatabase(): void {
  if (db) {
    db.close();
    db = null;
    logger.info('Database closed');
  }
}

// =============================================================================
// Migration System
// =============================================================================

const MIGRATIONS: Array<{ version: number; name: string; sql: string }> = [
  {
    version: 1,
    name: 'initial_schema',
    sql: `
      -- Intents table
      CREATE TABLE IF NOT EXISTS intents (
        intent_id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        nl_text TEXT NOT NULL,
        typed_intent TEXT NOT NULL,
        risk_level TEXT NOT NULL,
        sensitivity TEXT NOT NULL,
        budget TEXT NOT NULL,
        policy_status TEXT NOT NULL DEFAULT 'pending',
        confidence REAL NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_intents_user_id ON intents(user_id);
      CREATE INDEX IF NOT EXISTS idx_intents_created_at ON intents(created_at);

      -- Plans table
      CREATE TABLE IF NOT EXISTS plans (
        plan_id TEXT PRIMARY KEY,
        intent_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        steps TEXT NOT NULL,
        total_estimated_cost REAL NOT NULL,
        total_estimated_duration INTEGER NOT NULL,
        risk_level TEXT NOT NULL,
        approval_required INTEGER NOT NULL,
        checksum TEXT NOT NULL,
        signature TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (intent_id) REFERENCES intents(intent_id)
      );
      CREATE INDEX IF NOT EXISTS idx_plans_intent_id ON plans(intent_id);

      -- Workflows table
      CREATE TABLE IF NOT EXISTS workflows (
        workflow_id TEXT PRIMARY KEY,
        intent_id TEXT NOT NULL,
        plan_id TEXT NOT NULL,
        plan_version INTEGER NOT NULL,
        status TEXT NOT NULL,
        current_step_id TEXT,
        completed_steps TEXT NOT NULL DEFAULT '[]',
        failed_steps TEXT NOT NULL DEFAULT '[]',
        compensation_stack TEXT NOT NULL DEFAULT '[]',
        checkpoint_data TEXT,
        error TEXT,
        started_at TEXT,
        updated_at TEXT NOT NULL,
        completed_at TEXT,
        FOREIGN KEY (intent_id) REFERENCES intents(intent_id),
        FOREIGN KEY (plan_id) REFERENCES plans(plan_id)
      );
      CREATE INDEX IF NOT EXISTS idx_workflows_status ON workflows(status);
      CREATE INDEX IF NOT EXISTS idx_workflows_intent_id ON workflows(intent_id);

      -- Step executions table
      CREATE TABLE IF NOT EXISTS step_executions (
        execution_id TEXT PRIMARY KEY,
        workflow_id TEXT NOT NULL,
        step_id TEXT NOT NULL,
        status TEXT NOT NULL,
        inputs TEXT NOT NULL,
        outputs TEXT,
        error TEXT,
        started_at TEXT NOT NULL,
        completed_at TEXT,
        duration_ms INTEGER,
        cost_incurred REAL DEFAULT 0,
        retry_count INTEGER DEFAULT 0,
        FOREIGN KEY (workflow_id) REFERENCES workflows(workflow_id)
      );
      CREATE INDEX IF NOT EXISTS idx_step_executions_workflow_id ON step_executions(workflow_id);

      -- Approvals table
      CREATE TABLE IF NOT EXISTS approvals (
        approval_id TEXT PRIMARY KEY,
        workflow_id TEXT NOT NULL,
        step_id TEXT,
        risk_level TEXT NOT NULL,
        approver_id TEXT NOT NULL,
        approver_identity TEXT NOT NULL,
        decision TEXT NOT NULL,
        rationale TEXT,
        modifications TEXT,
        signature TEXT NOT NULL,
        previous_approval_hash TEXT,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        FOREIGN KEY (workflow_id) REFERENCES workflows(workflow_id)
      );
      CREATE INDEX IF NOT EXISTS idx_approvals_workflow_id ON approvals(workflow_id);

      -- Audit events table (append-only)
      CREATE TABLE IF NOT EXISTS audit_events (
        event_id TEXT PRIMARY KEY,
        timestamp TEXT NOT NULL,
        event_type TEXT NOT NULL,
        intent_id TEXT,
        plan_id TEXT,
        plan_version INTEGER,
        step_id TEXT,
        workflow_id TEXT,
        actor_id TEXT NOT NULL,
        actor_type TEXT NOT NULL,
        action TEXT NOT NULL,
        target_resource TEXT,
        inputs_hash TEXT NOT NULL,
        outputs_hash TEXT,
        success INTEGER NOT NULL,
        error_code TEXT,
        error_message TEXT,
        risk_level TEXT,
        cost_incurred REAL,
        duration_ms INTEGER,
        signature TEXT NOT NULL,
        previous_event_hash TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_audit_events_timestamp ON audit_events(timestamp);
      CREATE INDEX IF NOT EXISTS idx_audit_events_intent_id ON audit_events(intent_id);
      CREATE INDEX IF NOT EXISTS idx_audit_events_workflow_id ON audit_events(workflow_id);
      CREATE INDEX IF NOT EXISTS idx_audit_events_event_type ON audit_events(event_type);

      -- Tool adapters registry
      CREATE TABLE IF NOT EXISTS tool_adapters (
        adapter_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        version TEXT NOT NULL,
        description TEXT NOT NULL,
        capabilities TEXT NOT NULL,
        input_schema TEXT NOT NULL,
        output_schema TEXT NOT NULL,
        side_effects INTEGER NOT NULL,
        compensation_supported INTEGER NOT NULL,
        risk_level TEXT NOT NULL,
        timeout INTEGER NOT NULL,
        rate_limits TEXT,
        sbom_hash TEXT,
        signature TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_tool_adapters_name ON tool_adapters(name);

      -- Ephemeral credentials
      CREATE TABLE IF NOT EXISTS ephemeral_credentials (
        credential_id TEXT PRIMARY KEY,
        workflow_id TEXT NOT NULL,
        step_id TEXT NOT NULL,
        scope TEXT NOT NULL,
        encrypted_value TEXT NOT NULL,
        nonce TEXT NOT NULL,
        issued_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        revoked INTEGER NOT NULL DEFAULT 0,
        FOREIGN KEY (workflow_id) REFERENCES workflows(workflow_id)
      );
      CREATE INDEX IF NOT EXISTS idx_ephemeral_credentials_workflow_id ON ephemeral_credentials(workflow_id);
      CREATE INDEX IF NOT EXISTS idx_ephemeral_credentials_expires_at ON ephemeral_credentials(expires_at);

      -- Policy rules
      CREATE TABLE IF NOT EXISTS policy_rules (
        rule_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        condition TEXT NOT NULL,
        action TEXT NOT NULL,
        risk_level TEXT,
        priority INTEGER NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_policy_rules_enabled ON policy_rules(enabled);

      -- Simulations
      CREATE TABLE IF NOT EXISTS simulations (
        simulation_id TEXT PRIMARY KEY,
        plan_id TEXT NOT NULL,
        status TEXT NOT NULL,
        blast_radius TEXT NOT NULL,
        risk_score REAL NOT NULL,
        estimated_cost REAL NOT NULL,
        anomalies TEXT NOT NULL,
        step_results TEXT NOT NULL,
        human_review_required INTEGER NOT NULL,
        recommendations TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (plan_id) REFERENCES plans(plan_id)
      );
      CREATE INDEX IF NOT EXISTS idx_simulations_plan_id ON simulations(plan_id);

      -- Idempotency keys
      CREATE TABLE IF NOT EXISTS idempotency_keys (
        key TEXT PRIMARY KEY,
        result TEXT,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_idempotency_keys_expires_at ON idempotency_keys(expires_at);

      -- Schema version tracking
      CREATE TABLE IF NOT EXISTS schema_version (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TEXT NOT NULL
      );
    `,
  },
  {
    version: 2,
    name: 'audit_spiffe_fields',
    sql: `
      ALTER TABLE audit_events ADD COLUMN actor_spiffe_id TEXT;
      ALTER TABLE audit_events ADD COLUMN parent_spiffe_id TEXT;
      ALTER TABLE audit_events ADD COLUMN svid_serial_number TEXT;
      CREATE INDEX IF NOT EXISTS idx_audit_events_actor_spiffe_id ON audit_events(actor_spiffe_id);
    `,
  },
  {
    version: 3,
    name: 'workflow_payloads',
    sql: `
      CREATE TABLE IF NOT EXISTS workflow_payloads (
        payload_id TEXT PRIMARY KEY,
        plan_id TEXT NOT NULL,
        intent_id TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_workflow_payloads_plan_id ON workflow_payloads(plan_id);
      CREATE INDEX IF NOT EXISTS idx_workflow_payloads_expires_at ON workflow_payloads(expires_at);
    `,
  },
  {
    version: 4,
    name: 'knowledge_store',
    sql: `
      CREATE TABLE IF NOT EXISTS knowledge_documents (
        doc_id TEXT PRIMARY KEY,
        title TEXT,
        source TEXT,
        content_hash TEXT NOT NULL UNIQUE,
        metadata TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS knowledge_chunks (
        chunk_id TEXT PRIMARY KEY,
        doc_id TEXT NOT NULL,
        chunk_index INTEGER NOT NULL,
        text TEXT NOT NULL,
        token_count INTEGER NOT NULL,
        terms TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (doc_id) REFERENCES knowledge_documents(doc_id)
      );
      CREATE INDEX IF NOT EXISTS idx_knowledge_chunks_doc_id ON knowledge_chunks(doc_id);

      CREATE TABLE IF NOT EXISTS knowledge_embeddings (
        chunk_id TEXT PRIMARY KEY,
        vector_json TEXT NOT NULL,
        norm REAL NOT NULL,
        FOREIGN KEY (chunk_id) REFERENCES knowledge_chunks(chunk_id)
      );

      CREATE TABLE IF NOT EXISTS knowledge_terms (
        term TEXT PRIMARY KEY,
        df INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS knowledge_stats (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `,
  },
  {
    version: 5,
    name: 'memory_store',
    sql: `
      CREATE TABLE IF NOT EXISTS memory_entries (
        entry_id TEXT PRIMARY KEY,
        namespace_id TEXT NOT NULL,
        memory_type TEXT NOT NULL,
        key TEXT NOT NULL,
        value_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        valid_from TEXT,
        valid_to TEXT,
        recorded_at TEXT NOT NULL,
        confidence REAL,
        source TEXT,
        metadata TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_memory_entries_namespace ON memory_entries(namespace_id);
      CREATE INDEX IF NOT EXISTS idx_memory_entries_type ON memory_entries(memory_type);
      CREATE INDEX IF NOT EXISTS idx_memory_entries_key ON memory_entries(key);
      CREATE INDEX IF NOT EXISTS idx_memory_entries_valid_to ON memory_entries(valid_to);
    `,
  },
  {
    version: 6,
    name: 'ontology_store',
    sql: `
      CREATE TABLE IF NOT EXISTS ontology_classes (
        class_id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        description TEXT,
        parent_class_id TEXT,
        metadata TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_ontology_classes_parent ON ontology_classes(parent_class_id);

      CREATE TABLE IF NOT EXISTS ontology_properties (
        property_id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        description TEXT,
        domain_class_id TEXT,
        range_class_id TEXT,
        metadata TEXT
      );

      CREATE TABLE IF NOT EXISTS ontology_instances (
        instance_id TEXT PRIMARY KEY,
        class_id TEXT NOT NULL,
        label TEXT,
        properties TEXT NOT NULL,
        metadata TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_ontology_instances_class ON ontology_instances(class_id);

      CREATE TABLE IF NOT EXISTS ontology_edges (
        edge_id TEXT PRIMARY KEY,
        from_instance_id TEXT NOT NULL,
        to_instance_id TEXT NOT NULL,
        predicate TEXT NOT NULL,
        metadata TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_ontology_edges_from ON ontology_edges(from_instance_id);
      CREATE INDEX IF NOT EXISTS idx_ontology_edges_to ON ontology_edges(to_instance_id);
      CREATE INDEX IF NOT EXISTS idx_ontology_edges_predicate ON ontology_edges(predicate);
    `,
  },
  {
    version: 7,
    name: 'integration_catalog',
    sql: `
      CREATE TABLE IF NOT EXISTS integration_tools (
        tool_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        category TEXT NOT NULL,
        subcategory TEXT,
        description TEXT,
        auth_type TEXT,
        sensitivity TEXT NOT NULL,
        tier TEXT NOT NULL,
        metadata TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_integration_tools_name ON integration_tools(name);
      CREATE INDEX IF NOT EXISTS idx_integration_tools_category ON integration_tools(category);

      CREATE TABLE IF NOT EXISTS integration_entries (
        entry_id TEXT PRIMARY KEY,
        tool_id TEXT NOT NULL,
        capability_key TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT,
        kind TEXT NOT NULL,
        token_count INTEGER NOT NULL,
        terms TEXT NOT NULL,
        vector_json TEXT NOT NULL,
        norm REAL NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (tool_id) REFERENCES integration_tools(tool_id),
        UNIQUE (tool_id, capability_key)
      );
      CREATE INDEX IF NOT EXISTS idx_integration_entries_tool ON integration_entries(tool_id);
      CREATE INDEX IF NOT EXISTS idx_integration_entries_kind ON integration_entries(kind);

      CREATE TABLE IF NOT EXISTS integration_terms (
        term TEXT PRIMARY KEY,
        df INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS integration_stats (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS integration_fallbacks (
        primary_adapter TEXT NOT NULL,
        fallback_adapter TEXT NOT NULL,
        match_type TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (primary_adapter, fallback_adapter, match_type)
      );
      CREATE INDEX IF NOT EXISTS idx_integration_fallbacks_primary ON integration_fallbacks(primary_adapter);
    `,
  },
  {
    version: 8,
    name: 'compliance_records',
    sql: `
      CREATE TABLE IF NOT EXISTS ropa_records (
        ropa_id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        system_name TEXT NOT NULL,
        purpose TEXT NOT NULL,
        data_categories TEXT NOT NULL,
        data_subjects TEXT NOT NULL,
        recipients TEXT NOT NULL,
        retention_period TEXT,
        processing_basis TEXT,
        cross_border_transfers INTEGER NOT NULL DEFAULT 0,
        security_measures TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_ropa_tenant ON ropa_records(tenant_id);
      CREATE INDEX IF NOT EXISTS idx_ropa_system ON ropa_records(system_name);

      CREATE TABLE IF NOT EXISTS dpia_templates (
        template_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT,
        sections_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_dpia_templates_name ON dpia_templates(name);
    `,
  },
  {
    // Enterprise M1. Additive: new tables only, nothing existing is altered.
    // Rollback: drop the four triggers, then operation_events, operation_attempts,
    // operation_approvals, governed_operations, release_targets and
    // governed_principals, and delete schema_version row 9.
    version: 9,
    name: 'governed_release',
    sql: `
      -- Who AEGIS knows, and which tenant each belongs to. Tenant comes from here, never from a request.
      CREATE TABLE IF NOT EXISTS governed_principals (
        principal_id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('user', 'agent')),
        status TEXT NOT NULL CHECK (status IN ('active', 'suspended')),
        display_name TEXT,
        scopes TEXT NOT NULL DEFAULT '[]',
        delegators TEXT NOT NULL DEFAULT '[]',
        synthetic INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_governed_principals_tenant ON governed_principals(tenant_id);

      -- Where a release may go, and which immutable artifacts are allowed there.
      CREATE TABLE IF NOT EXISTS release_targets (
        tenant_id TEXT NOT NULL,
        project TEXT NOT NULL,
        service TEXT NOT NULL,
        environment TEXT NOT NULL,
        owner TEXT NOT NULL,
        accountable_team TEXT NOT NULL,
        adapter_id TEXT NOT NULL,
        adapter_version TEXT NOT NULL,
        allowed_artifacts TEXT NOT NULL DEFAULT '[]',
        dependencies TEXT NOT NULL DEFAULT '[]',
        synthetic INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (tenant_id, project, service, environment)
      );

      -- One row per logical operation. (tenant_id, idempotency_key) makes it unique.
      CREATE TABLE IF NOT EXISTS governed_operations (
        operation_id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        mode TEXT NOT NULL CHECK (mode IN ('live', 'simulated')),
        idempotency_key TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        requester_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        intent_id TEXT,
        plan_id TEXT,
        plan_revision INTEGER NOT NULL,
        plan_digest TEXT NOT NULL,
        plan TEXT NOT NULL,
        state TEXT NOT NULL,
        reason_code TEXT,
        reason_detail TEXT,
        policy TEXT NOT NULL,
        simulation TEXT NOT NULL,
        receipt TEXT,
        verification TEXT,
        recovery TEXT,
        outcome_counted INTEGER NOT NULL DEFAULT 0,
        row_version INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        UNIQUE (tenant_id, idempotency_key)
      );
      CREATE INDEX IF NOT EXISTS idx_governed_operations_tenant_state ON governed_operations(tenant_id, state);
      CREATE INDEX IF NOT EXISTS idx_governed_operations_plan ON governed_operations(plan_id);

      -- One decision per operation, bound to the exact plan it was made on.
      CREATE TABLE IF NOT EXISTS operation_approvals (
        approval_id TEXT PRIMARY KEY,
        operation_id TEXT NOT NULL UNIQUE,
        tenant_id TEXT NOT NULL,
        reviewer_id TEXT NOT NULL,
        requester_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        decision TEXT NOT NULL CHECK (decision IN ('approved', 'rejected')),
        reason TEXT,
        plan_revision INTEGER NOT NULL,
        plan_digest TEXT NOT NULL,
        target TEXT NOT NULL,
        artifact_digest TEXT NOT NULL,
        adapter_id TEXT NOT NULL,
        adapter_version TEXT NOT NULL,
        policy_revision TEXT NOT NULL,
        decided_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        signature TEXT NOT NULL,
        FOREIGN KEY (operation_id) REFERENCES governed_operations(operation_id)
      );

      -- Every provider write AEGIS intends, recorded before it is sent.
      CREATE TABLE IF NOT EXISTS operation_attempts (
        attempt_id INTEGER PRIMARY KEY AUTOINCREMENT,
        operation_id TEXT NOT NULL,
        tenant_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('deploy', 'restore')),
        provider_key TEXT NOT NULL,
        status TEXT NOT NULL,
        request TEXT NOT NULL,
        receipt TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (operation_id) REFERENCES governed_operations(operation_id)
      );
      CREATE INDEX IF NOT EXISTS idx_operation_attempts_operation ON operation_attempts(operation_id);

      -- The decision timeline: append-only, hash-linked per operation, signed.
      CREATE TABLE IF NOT EXISTS operation_events (
        operation_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        tenant_id TEXT NOT NULL,
        type TEXT NOT NULL,
        occurred_at TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        actor_type TEXT NOT NULL,
        payload TEXT NOT NULL,
        prev_hash TEXT NOT NULL,
        record_hash TEXT NOT NULL,
        signature TEXT NOT NULL,
        PRIMARY KEY (operation_id, seq),
        FOREIGN KEY (operation_id) REFERENCES governed_operations(operation_id)
      );
      CREATE TRIGGER IF NOT EXISTS operation_events_no_update BEFORE UPDATE ON operation_events
        BEGIN SELECT RAISE(ABORT, 'operation_events is append-only'); END;
      CREATE TRIGGER IF NOT EXISTS operation_events_no_delete BEFORE DELETE ON operation_events
        BEGIN SELECT RAISE(ABORT, 'operation_events is append-only'); END;
      CREATE TRIGGER IF NOT EXISTS operation_approvals_no_update BEFORE UPDATE ON operation_approvals
        BEGIN SELECT RAISE(ABORT, 'operation_approvals is immutable'); END;
      CREATE TRIGGER IF NOT EXISTS operation_approvals_no_delete BEFORE DELETE ON operation_approvals
        BEGIN SELECT RAISE(ABORT, 'operation_approvals is immutable'); END;
    `,
  },
  {
    // Enterprise M2. Additive: two new tables, two triggers and one nullable column.
    // Rollback: drop triggers registry_events_no_update and registry_events_no_delete,
    // drop tables registry_events and tenants, delete schema_version row 10. The
    // owner_id column on governed_principals can stay (it is nullable and unused by
    // version 9 code); on SQLite 3.35+ it can be removed with ALTER TABLE ... DROP COLUMN.
    version: 10,
    name: 'tenant_registry',
    sql: `
      CREATE TABLE IF NOT EXISTS tenants (
        tenant_id TEXT PRIMARY KEY,
        display_name TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('active', 'suspended')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      -- Agents: the user accountable for the agent.
      ALTER TABLE governed_principals ADD COLUMN owner_id TEXT;

      -- Every change to a tenant's registry, hash-linked per tenant and signed.
      CREATE TABLE IF NOT EXISTS registry_events (
        tenant_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        type TEXT NOT NULL,
        occurred_at TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        actor_type TEXT NOT NULL,
        subject TEXT NOT NULL,
        payload TEXT NOT NULL,
        prev_hash TEXT NOT NULL,
        record_hash TEXT NOT NULL,
        signature TEXT NOT NULL,
        PRIMARY KEY (tenant_id, seq)
      );
      CREATE TRIGGER IF NOT EXISTS registry_events_no_update BEFORE UPDATE ON registry_events
      BEGIN SELECT RAISE(ABORT, 'registry_events is append-only'); END;
      CREATE TRIGGER IF NOT EXISTS registry_events_no_delete BEFORE DELETE ON registry_events
      BEGIN SELECT RAISE(ABORT, 'registry_events is append-only'); END;
    `,
  },
  {
    // Rollback: none needed for version 10 code, which ignores the column; on
    // SQLite 3.35+ it can be removed with ALTER TABLE governed_principals DROP
    // COLUMN roles. Then delete schema_version row 11.
    // Upgrade note: existing users start with no roles. Give them back with
    // `aegis tenant host-set-roles` on the host (pre-1.0 data is not migrated).
    version: 11,
    name: 'registry_roles',
    sql: `
      -- Users: the roles this tenant grants. A token role counts only if it is also here.
      ALTER TABLE governed_principals ADD COLUMN roles TEXT NOT NULL DEFAULT '[]';
    `,
  },
  {
    // Rollback: drop table registry_proposals and delete schema_version row 12.
    // The retired_at column can stay (nullable, unused by version 11 code); on
    // SQLite 3.35+ it can be removed with ALTER TABLE ... DROP COLUMN. A
    // retired principal is also stored as suspended, so older code still
    // refuses it.
    version: 12,
    name: 'registry_retirement_and_proposals',
    sql: `
      -- Set once, never cleared: a retired principal cannot be reactivated and its id is never reused.
      ALTER TABLE governed_principals ADD COLUMN retired_at TEXT;

      -- Changes that need a second administrator before they take effect.
      CREATE TABLE IF NOT EXISTS registry_proposals (
        proposal_id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        type TEXT NOT NULL CHECK (type IN ('remove_admin_role', 'retire_user')),
        subject TEXT NOT NULL,
        payload TEXT NOT NULL,
        reason TEXT NOT NULL,
        proposed_by TEXT NOT NULL,
        proposed_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending', 'confirmed', 'rejected', 'expired')),
        decided_by TEXT,
        decided_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_registry_proposals_tenant ON registry_proposals(tenant_id, status);
    `,
  },
  {
    // Rollback: drop table agent_credentials and delete schema_version row 13.
    // The credential_required column can stay (default 0, unused by version 12
    // code); on SQLite 3.35+ it can be removed with ALTER TABLE ... DROP COLUMN.
    version: 13,
    name: 'agent_credentials',
    sql: `
      -- Agents: whether a release request through this agent must carry the agent's own credential.
      ALTER TABLE governed_principals ADD COLUMN credential_required INTEGER NOT NULL DEFAULT 0;

      -- One row per credential issued. The credential itself is never stored: it is
      -- verified by its signature, and this row says whether it is still accepted.
      CREATE TABLE IF NOT EXISTS agent_credentials (
        credential_id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        issued_by TEXT NOT NULL,
        issued_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        revoked_at TEXT,
        revoked_by TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_agent_credentials_agent ON agent_credentials(tenant_id, agent_id);
    `,
  },
  {
    // Rollback: drop table agent_records and delete schema_version row 14.
    // Version 13 code does not read it; agents then act as before.
    version: 14,
    name: 'agent_records',
    sql: `
      -- What the tenant has recorded and decided about an agent. An agent with no row
      -- predates this table (seed data) and is treated as governed and active.
      CREATE TABLE IF NOT EXISTS agent_records (
        tenant_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        purpose TEXT NOT NULL DEFAULT '',
        accountable_team TEXT NOT NULL DEFAULT '',
        approved_models TEXT NOT NULL DEFAULT '[]',
        data_classes TEXT NOT NULL DEFAULT '[]',
        autonomy_ceiling TEXT NOT NULL CHECK (autonomy_ceiling IN ('read_only', 'propose', 'act_with_approval')),
        budget_minor INTEGER,
        governance TEXT NOT NULL CHECK (governance IN ('governed', 'inventory_only')),
        lifecycle TEXT NOT NULL CHECK (lifecycle IN ('registered', 'approved', 'active')),
        registered_by TEXT NOT NULL,
        approved_by TEXT,
        approved_at TEXT,
        last_review_at TEXT,
        next_review_at TEXT,
        version INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (tenant_id, agent_id)
      );
    `,
  },
  {
    // Rollback: drop table delegation_grants and delete schema_version row 15.
    // Version 14 code does not read it; only an agent's listed delegators can then act through it.
    version: 15,
    name: 'delegation_grants',
    sql: `
      -- A temporary, narrower right to act through an agent, passed on by someone who holds that right.
      CREATE TABLE IF NOT EXISTS delegation_grants (
        grant_id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        grantor_id TEXT NOT NULL,
        grantee_id TEXT NOT NULL,
        scopes TEXT NOT NULL,
        parent_grant_id TEXT,
        depth INTEGER NOT NULL,
        reason TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        revoked_at TEXT,
        revoked_by TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_delegation_grants_grantee ON delegation_grants(tenant_id, agent_id, grantee_id);
    `,
  },
  {
    // Rollback: the two columns can stay (version 15 code ignores them) or be dropped with
    // ALTER TABLE ... DROP COLUMN after dropping the two indexes; then delete schema_version row 16.
    version: 16,
    name: 'tenant_on_intents_and_audit_events',
    sql: `
      -- The tenant a record belongs to, written when the record is made. Empty for records made
      -- before this version and in a single-tenant installation.
      ALTER TABLE intents ADD COLUMN tenant_id TEXT;
      ALTER TABLE audit_events ADD COLUMN tenant_id TEXT;
      CREATE INDEX IF NOT EXISTS idx_intents_tenant ON intents(tenant_id);
      CREATE INDEX IF NOT EXISTS idx_audit_events_tenant ON audit_events(tenant_id, timestamp);
    `,
  },
  {
    // Rollback: drop tables policy_changes and tenant_policy and delete schema_version row 17.
    // Version 16 code does not read them; every tenant is then back on the installation's defaults.
    version: 17,
    name: 'tenant_policy',
    sql: `
      -- A tenant's own limits on releases. They can only tighten what the installation's policy allows.
      CREATE TABLE IF NOT EXISTS tenant_policy (
        tenant_id TEXT PRIMARY KEY,
        version INTEGER NOT NULL,
        release_freeze INTEGER NOT NULL DEFAULT 0,
        max_cost_ceiling_minor INTEGER,
        updated_at TEXT NOT NULL,
        updated_by TEXT NOT NULL
      );
      -- A change to those limits, proposed by a policy author and approved by someone else.
      CREATE TABLE IF NOT EXISTS policy_changes (
        change_id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        base_version INTEGER NOT NULL,
        changes TEXT NOT NULL,
        reason TEXT NOT NULL,
        proposed_by TEXT NOT NULL,
        proposed_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'expired', 'superseded')),
        decided_by TEXT,
        decided_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_policy_changes_tenant ON policy_changes(tenant_id, status);
    `,
  },
  {
    // Rollback: the two columns can stay (version 17 code ignores them) or be dropped with
    // ALTER TABLE ... DROP COLUMN after dropping the two indexes; then delete schema_version row 18.
    version: 18,
    name: 'tenant_on_plans_and_workflows',
    sql: `
      -- The tenant of the intent a plan or workflow belongs to, written when it is stored.
      ALTER TABLE plans ADD COLUMN tenant_id TEXT;
      ALTER TABLE workflows ADD COLUMN tenant_id TEXT;
      CREATE INDEX IF NOT EXISTS idx_plans_tenant ON plans(tenant_id);
      CREATE INDEX IF NOT EXISTS idx_workflows_tenant ON workflows(tenant_id);
    `,
  },
  {
    // Rollback: the column can stay (version 18 code ignores it) or be dropped with
    // ALTER TABLE approvals DROP COLUMN plan_checksum; then delete schema_version row 19.
    version: 19,
    name: 'plan_checksum_on_approvals',
    sql: `
      -- What a workflow approval was given for: the checksum of the plan as it stood.
      ALTER TABLE approvals ADD COLUMN plan_checksum TEXT;
    `,
  },
  {
    // Rollback: the column can stay (version 19 code ignores it) or be dropped with
    // ALTER TABLE audit_events DROP COLUMN policy_decision; then delete schema_version row 20.
    // Events written with it are signed over it and no longer verify under code that does not read it.
    version: 20,
    name: 'policy_decision_on_audit_events',
    sql: `
      -- The policy decision an event records, as "policy/rule/outcome". Signed with the event.
      ALTER TABLE audit_events ADD COLUMN policy_decision TEXT;
    `,
  },
  {
    // Rollback: the column can stay (version 20 code ignores it) or be dropped with
    // ALTER TABLE tenant_policy DROP COLUMN trusted_operations; then delete schema_version row 21.
    // Under version 20 code no operation is trusted, so credentialed writes wait for an approval again.
    version: 21,
    name: 'trusted_operations_on_tenant_policy',
    sql: `
      -- Named operations (ids, as a JSON array) whose credentialed writes this tenant lets run without a
      -- recorded approval. NULL means none. Changed only through a two-person policy change.
      ALTER TABLE tenant_policy ADD COLUMN trusted_operations TEXT;
    `,
  },
  {
    // Rollback: the column can stay (version 21 code ignores it) or be dropped with
    // ALTER TABLE tenant_policy DROP COLUMN enabled_operations; then delete schema_version row 22.
    // Under version 21 code every tenant can again use every named operation the installation declares.
    version: 22,
    name: 'enabled_operations_on_tenant_policy',
    sql: `
      -- Named operations (ids, as a JSON array) this tenant's plans may use. NULL means none.
      -- Changed only through a two-person policy change.
      ALTER TABLE tenant_policy ADD COLUMN enabled_operations TEXT;
    `,
  },
  {
    // Rollback: the column can stay (version 22 code ignores it) or be dropped with
    // ALTER TABLE tenant_policy DROP COLUMN enabled_operation_digests; then delete schema_version row 23.
    // Under version 22 code an enabled operation stays usable after its declaration changes.
    version: 23,
    name: 'enabled_operation_digests_on_tenant_policy',
    sql: `
      -- For each enabled operation, the digest of the declaration the tenant reviewed (a JSON object, id to
      -- digest). An enabled operation with no digest here, or a different one, is denied at the step gate.
      ALTER TABLE tenant_policy ADD COLUMN enabled_operation_digests TEXT;
    `,
  },
  {
    // Rollback: the column can stay (version 23 code ignores it) or be dropped with
    // ALTER TABLE tenant_policy DROP COLUMN approved_models; then delete schema_version row 24.
    // Under version 23 code only the installation's list limits which models a tenant's prompts go to.
    version: 24,
    name: 'approved_models_on_tenant_policy',
    sql: `
      -- Models this tenant approves (a JSON array of "<provider>:<model>" or "<provider>:*"). NULL or
      -- empty means the tenant sets no limit of its own. Changed only through a two-person policy change.
      ALTER TABLE tenant_policy ADD COLUMN approved_models TEXT;
    `,
  },
  {
    // Rollback: DROP TABLE model_usage; then delete schema_version row 25. Version 24 code neither
    // writes nor reads it. The totals it held are lost; the model_called audit events are not.
    version: 25,
    name: 'model_usage',
    sql: `
      -- Measured model usage per tenant and day: calls a model answered and the token counts the
      -- provider reported. tenant_id '' means no tenant. Nothing in it is estimated.
      CREATE TABLE IF NOT EXISTS model_usage (
        tenant_id TEXT NOT NULL DEFAULT '',
        day TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        purpose TEXT NOT NULL,
        calls INTEGER NOT NULL DEFAULT 0,
        unreported_calls INTEGER NOT NULL DEFAULT 0,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (tenant_id, day, provider, model, purpose)
      );
    `,
  },
  {
    // Rollback: the column can stay (version 25 code ignores it) or be dropped with
    // ALTER TABLE tenant_policy DROP COLUMN daily_token_limit; then delete schema_version row 26.
    // Under version 25 code no tenant has a token limit.
    version: 26,
    name: 'daily_token_limit_on_tenant_policy',
    sql: `
      -- Tokens per UTC day for model calls made for this tenant. NULL means no limit.
      -- Changed only through a two-person policy change.
      ALTER TABLE tenant_policy ADD COLUMN daily_token_limit INTEGER;
    `,
  },
  {
    // Rollback: DROP TABLE step_attempts; then delete schema_version row 27. Version 26 code neither
    // writes nor reads it, and sends a writing step again after an error or a timeout.
    version: 27,
    name: 'step_attempts',
    sql: `
      -- One row per time the native engine hands a workflow step to the executor. Written before the
      -- step is sent and closed when it ends, so a send whose end was never seen stays 'running'.
      -- operation_id names the logical operation: the plan, the step and the step's idempotency key.
      CREATE TABLE IF NOT EXISTS step_attempts (
        attempt_id TEXT PRIMARY KEY,
        workflow_id TEXT NOT NULL,
        step_id TEXT NOT NULL,
        operation_id TEXT NOT NULL,
        attempt INTEGER NOT NULL,
        writes INTEGER NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('running', 'completed', 'failed', 'refused', 'uncertain')),
        error_code TEXT,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        UNIQUE (workflow_id, step_id, attempt)
      );
      -- Within one workflow a step that writes completes at most once.
      CREATE UNIQUE INDEX IF NOT EXISTS idx_step_attempts_one_completion ON step_attempts(workflow_id, step_id) WHERE state = 'completed' AND writes = 1;
      CREATE INDEX IF NOT EXISTS idx_step_attempts_operation ON step_attempts(operation_id);
    `,
  },
  {
    // Rollback: the columns can stay (version 27 code ignores them) or be dropped with
    // ALTER TABLE step_attempts DROP COLUMN ...; then delete schema_version row 28. Under version 27
    // code a write with an unknown outcome fails the workflow and the earlier steps are undone.
    version: 28,
    name: 'resolution_on_step_attempts',
    sql: `
      -- What a person said about an attempt whose outcome was not known: 'happened' or 'did_not_happen'.
      ALTER TABLE step_attempts ADD COLUMN resolution TEXT;
      ALTER TABLE step_attempts ADD COLUMN resolved_by TEXT;
      ALTER TABLE step_attempts ADD COLUMN resolved_at TEXT;
      ALTER TABLE step_attempts ADD COLUMN resolution_note TEXT;
    `,
  },
  {
    // Rollback: the columns can stay (version 28 code ignores them) or be dropped with
    // ALTER TABLE step_attempts DROP COLUMN ...; then delete schema_version row 29. Under version 28
    // code an engine that starts treats every running workflow as interrupted, whoever is running it.
    version: 29,
    name: 'owner_on_step_attempts',
    sql: `
      -- Which engine opened the attempt, and when it last said it was still at it.
      ALTER TABLE step_attempts ADD COLUMN owner TEXT;
      ALTER TABLE step_attempts ADD COLUMN heartbeat_at TEXT;
    `,
  },
  {
    // Rollback: ALTER TABLE step_attempts DROP COLUMN provider_receipt; then delete schema_version row 30.
    // Version 29 code neither reads nor writes the column.
    version: 30,
    name: 'provider_receipt_on_step_attempts',
    sql: `
      -- What a declared write's answer said: its HTTP status and the provider's own reference, as JSON.
      ALTER TABLE step_attempts ADD COLUMN provider_receipt TEXT;
    `,
  },
  {
    // Rollback: ALTER TABLE release_targets DROP COLUMN source_repository; then delete schema_version row 31.
    // Version 30 code neither reads nor writes the column.
    version: 31,
    name: 'source_repository_on_release_targets',
    sql: `
      -- Where a target's source lives, when the tenant records it: JSON {provider, owner, repo}.
      ALTER TABLE release_targets ADD COLUMN source_repository TEXT;
    `,
  },
  {
    // Rollback: ALTER TABLE step_attempts DROP COLUMN plan_checksum, then deadline_at, then approval_id;
    // then delete schema_version row 32. Version 31 code neither reads nor writes the columns.
    version: 32,
    name: 'plan_deadline_approval_on_step_attempts',
    sql: `
      -- The plan the attempt was made under, as its checksum when the attempt was opened.
      ALTER TABLE step_attempts ADD COLUMN plan_checksum TEXT;
      -- When the engine stops waiting for the attempt: its start plus the step's timeout.
      ALTER TABLE step_attempts ADD COLUMN deadline_at TEXT;
      -- The usable approval on record for the workflow when the attempt was opened, if any.
      ALTER TABLE step_attempts ADD COLUMN approval_id TEXT;
    `,
  },
  {
    // Rollback: DROP TRIGGER audit_events_no_update; DROP TRIGGER audit_events_no_delete; then delete
    // schema_version row 33. No data changes; version 32 code never updates or deletes an audit event.
    version: 33,
    name: 'audit_events_append_only',
    sql: `
      -- The audit ledger is only ever added to. These stop this program, and a mistake in it, from changing or
      -- removing an event. They do not stop someone who can write to the database file: that person can drop
      -- them, and verification (signatures and chain links) is what shows the change afterwards.
      CREATE TRIGGER IF NOT EXISTS audit_events_no_update BEFORE UPDATE ON audit_events
        BEGIN SELECT RAISE(ABORT, 'audit_events is append-only'); END;
      CREATE TRIGGER IF NOT EXISTS audit_events_no_delete BEFORE DELETE ON audit_events
        BEGIN SELECT RAISE(ABORT, 'audit_events is append-only'); END;
    `,
  },
  {
    // Rollback: DROP TRIGGER workflow_outbox_on_insert; DROP TRIGGER workflow_outbox_on_status; DROP TABLE
    // workflow_outbox_consumed; DROP TABLE workflow_outbox; then delete schema_version row 34. Nothing else
    // reads these tables, so version 33 code runs unchanged without them.
    version: 34,
    name: 'workflow_outbox',
    sql: `
      -- One row for each change of a workflow's stored status, written by the statement that makes the change
      -- and so in its transaction: the change and its announcement are stored together or not at all.
      CREATE TABLE IF NOT EXISTS workflow_outbox (
        outbox_id TEXT PRIMARY KEY,          -- <workflow id>:<seq>; stable, and what a consumer dedupes on
        workflow_id TEXT NOT NULL,
        tenant_id TEXT,
        seq INTEGER NOT NULL,                -- 1, 2, 3 ... within the workflow
        topic TEXT NOT NULL,
        payload TEXT NOT NULL,               -- JSON; ids, statuses and a time only, no error text
        created_at TEXT NOT NULL,
        -- Delivery. A consumer holds a row for a short time; the attempt number is its fencing token.
        claimed_by TEXT,
        claimed_until TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        delivered_at TEXT,
        last_error TEXT,
        UNIQUE (workflow_id, seq)
      );
      CREATE INDEX IF NOT EXISTS idx_workflow_outbox_undelivered ON workflow_outbox (created_at) WHERE delivered_at IS NULL;

      -- What a named consumer has already acted on, so that a row delivered twice is acted on once.
      CREATE TABLE IF NOT EXISTS workflow_outbox_consumed (
        consumer TEXT NOT NULL,
        outbox_id TEXT NOT NULL,
        consumed_at TEXT NOT NULL,
        PRIMARY KEY (consumer, outbox_id)
      );

      -- A row is added when the stored status is not the one announced last for that workflow. The engine
      -- stores a workflow with INSERT OR REPLACE at every checkpoint, so "changed" cannot be told from the
      -- statement; it is told from the outbox itself.
      CREATE TRIGGER IF NOT EXISTS workflow_outbox_on_insert AFTER INSERT ON workflows
        WHEN NEW.status IS NOT (SELECT json_extract(payload, '$.status') FROM workflow_outbox WHERE workflow_id = NEW.workflow_id ORDER BY seq DESC LIMIT 1)
        BEGIN
          INSERT INTO workflow_outbox (outbox_id, workflow_id, tenant_id, seq, topic, payload, created_at)
          SELECT NEW.workflow_id || ':' || n.seq, NEW.workflow_id, NEW.tenant_id, n.seq, 'workflow.status',
                 json_object('workflowId', NEW.workflow_id, 'planId', NEW.plan_id, 'intentId', NEW.intent_id, 'status', NEW.status,
                             'previousStatus', (SELECT json_extract(payload, '$.status') FROM workflow_outbox WHERE workflow_id = NEW.workflow_id ORDER BY seq DESC LIMIT 1),
                             'currentStepId', NEW.current_step_id, 'at', NEW.updated_at),
                 NEW.updated_at
          FROM (SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM workflow_outbox WHERE workflow_id = NEW.workflow_id) n;
        END;
      CREATE TRIGGER IF NOT EXISTS workflow_outbox_on_status AFTER UPDATE OF status ON workflows
        WHEN NEW.status IS NOT (SELECT json_extract(payload, '$.status') FROM workflow_outbox WHERE workflow_id = NEW.workflow_id ORDER BY seq DESC LIMIT 1)
        BEGIN
          INSERT INTO workflow_outbox (outbox_id, workflow_id, tenant_id, seq, topic, payload, created_at)
          SELECT NEW.workflow_id || ':' || n.seq, NEW.workflow_id, NEW.tenant_id, n.seq, 'workflow.status',
                 json_object('workflowId', NEW.workflow_id, 'planId', NEW.plan_id, 'intentId', NEW.intent_id, 'status', NEW.status,
                             'previousStatus', (SELECT json_extract(payload, '$.status') FROM workflow_outbox WHERE workflow_id = NEW.workflow_id ORDER BY seq DESC LIMIT 1),
                             'currentStepId', NEW.current_step_id, 'at', NEW.updated_at),
                 NEW.updated_at
          FROM (SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM workflow_outbox WHERE workflow_id = NEW.workflow_id) n;
        END;
    `,
  },
  {
    // Rollback: DROP TABLE workflow_runs; then delete schema_version row 35. Version 34 code runs unchanged
    // without it; runs are then no longer fenced.
    version: 35,
    name: 'workflow_runs',
    sql: `
      -- The fencing token of a workflow's run. Raised by each claim of a run and by each engine that takes a
      -- run over as interrupted. An engine writes the workflow's state only while the number is the one it got.
      CREATE TABLE IF NOT EXISTS workflow_runs (
        workflow_id TEXT PRIMARY KEY,
        token INTEGER NOT NULL,
        owner TEXT NOT NULL,                 -- the engine that raised it last
        raised_at TEXT NOT NULL
      );
    `,
  },
  {
    // Rollback: DROP INDEX idx_audit_events_tenant_seq; ALTER TABLE audit_events DROP COLUMN tenant_seq; then
    // delete schema_version row 36. Only on a ledger that holds no numbered event: the number is inside what
    // an event's signature covers, and version 35 code does not put it back when it verifies
    // (docs/enterprise/adr/0004-a-sequence-number-for-each-tenants-audit-events.md).
    version: 36,
    name: 'audit_events_tenant_seq',
    sql: `
      -- A tenant's own count of its events: 1, 2, 3, ... in the order written. NULL for an event of no tenant
      -- and for every event written before this migration.
      ALTER TABLE audit_events ADD COLUMN tenant_seq INTEGER;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_audit_events_tenant_seq ON audit_events(tenant_id, tenant_seq) WHERE tenant_seq IS NOT NULL;
    `,
  },
  {
    // Rollback: DROP TABLE legal_holds; then delete schema_version row 37. Version 36 code runs unchanged
    // and purges as before, so a hold in force stops being respected
    // (docs/enterprise/adr/0005-legal-holds-and-what-is-removed.md).
    version: 37,
    name: 'legal_holds',
    sql: `
      CREATE TABLE IF NOT EXISTS legal_holds (
        hold_id TEXT PRIMARY KEY,
        tenant_id TEXT,                      -- NULL: the whole installation
        reason TEXT NOT NULL,
        placed_by TEXT NOT NULL,
        placed_at TEXT NOT NULL,
        released_by TEXT,
        released_at TEXT                     -- NULL while the hold is in force; a hold is never deleted
      );
      CREATE INDEX IF NOT EXISTS idx_legal_holds_active ON legal_holds(tenant_id) WHERE released_at IS NULL;
    `,
  },
  {
    // Rollback: ALTER TABLE release_targets DROP COLUMN sensitivity, then business_service; then delete
    // schema_version row 38. Version 37 code neither reads nor writes the columns; what was recorded in them is lost.
    version: 38,
    name: 'business_service_and_sensitivity_on_release_targets',
    sql: `
      -- Set by the tenant's administrator, when they record them; NULL means not recorded, never "none".
      ALTER TABLE release_targets ADD COLUMN business_service TEXT;
      ALTER TABLE release_targets ADD COLUMN sensitivity TEXT;
    `,
  },
  {
    // Rollback: DROP TABLE graph_observations; then delete schema_version row 39. Version 38 code runs unchanged;
    // the imported observations are lost (docs/enterprise/adr/0006-imported-graph-observations.md).
    version: 39,
    name: 'graph_observations',
    sql: `
      CREATE TABLE IF NOT EXISTS graph_observations (
        tenant_id TEXT NOT NULL,
        source TEXT NOT NULL,                -- the outside source's name
        external_id TEXT NOT NULL,           -- the source's own id for this observation
        environment TEXT NOT NULL,
        from_service TEXT NOT NULL,          -- the service the observation sits on
        to_service TEXT NOT NULL,
        relation TEXT NOT NULL,              -- as the source words it
        observed_at TEXT NOT NULL,
        valid_from TEXT,
        valid_until TEXT,
        confidence TEXT,                     -- the source's own statement, never worked out here
        imported_by TEXT NOT NULL,
        imported_at TEXT NOT NULL,
        PRIMARY KEY (tenant_id, source, external_id)
      );
      CREATE INDEX IF NOT EXISTS idx_graph_observations_tenant_env ON graph_observations(tenant_id, environment);
    `,
  },
  {
    // Rollback: DROP TABLE rate_cards; then delete schema_version row 40. Version 39 code runs unchanged;
    // the recorded cards are lost and every cost reads as unknown again (docs/enterprise/adr/0007-rate-cards.md).
    version: 40,
    name: 'rate_cards',
    sql: `
      -- What model tokens are charged at, as the installation recorded it. A version is never changed.
      CREATE TABLE IF NOT EXISTS rate_cards (
        card_id TEXT NOT NULL,
        version TEXT NOT NULL,
        currency TEXT NOT NULL,
        effective_from TEXT NOT NULL UNIQUE,  -- first UTC day it applies to; one card per starting day
        source TEXT NOT NULL,                 -- where the prices came from, in the recorder's words
        prices TEXT NOT NULL,                 -- JSON; prices are decimal text, never binary fractions
        digest TEXT NOT NULL,
        recorded_by TEXT NOT NULL,
        recorded_at TEXT NOT NULL,
        PRIMARY KEY (card_id, version)
      );
    `,
  },
  {
    // Rollback: DROP TABLE model_calls; then delete schema_version row 41. Version 40 code runs unchanged;
    // the per-call rows are lost, the per-day totals and the model_called audit events are not
    // (docs/enterprise/adr/0008-model-call-ledger.md).
    version: 41,
    name: 'model_calls',
    sql: `
      -- One row per request sent to a model provider. No prompt and no reply. tenant_id '' means no tenant.
      CREATE TABLE IF NOT EXISTS model_calls (
        call_id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL DEFAULT '',
        at TEXT NOT NULL,
        day TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        purpose TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        intent_id TEXT,
        outcome TEXT NOT NULL CHECK (outcome IN ('answered', 'blocked', 'no_answer')),
        input_tokens INTEGER,                -- NULL: the provider reported no counts
        output_tokens INTEGER,
        prompt_template_digest TEXT,         -- of the system messages; NULL when there were none
        data_classification TEXT,            -- the stored intent's sensitivity; NULL when there was no intent
        policy_decision TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_model_calls_tenant_day ON model_calls(tenant_id, day);
      CREATE INDEX IF NOT EXISTS idx_model_calls_intent ON model_calls(intent_id);
    `,
  },
];

/**
 * Run database migrations
 */
export function runMigrations(): void {
  const database = getDatabase();

  // Create schema_version table if not exists
  database.exec(`
    CREATE TABLE IF NOT EXISTS schema_version (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    )
  `);

  // Get current version
  const currentVersion = database
    .prepare('SELECT MAX(version) as version FROM schema_version')
    .get() as { version: number | null } | undefined;

  const startVersion = currentVersion?.version ?? 0;

  // Apply pending migrations
  for (const migration of MIGRATIONS) {
    if (migration.version > startVersion) {
      logger.info({ version: migration.version, name: migration.name }, 'Applying migration');

      database.transaction(() => {
        database.exec(migration.sql);
        database
          .prepare('INSERT INTO schema_version (version, name, applied_at) VALUES (?, ?, ?)')
          .run(migration.version, migration.name, new Date().toISOString());
      })();

      logger.info({ version: migration.version, name: migration.name }, 'Migration applied');
    }
  }
}

// =============================================================================
// Query Helpers
// =============================================================================

/**
 * Execute a query and return all results
 */
export function queryAll<T>(sql: string, params: unknown[] = []): T[] {
  return getDatabase().prepare(sql).all(...params) as T[];
}

/**
 * Execute a query and return the first result
 */
export function queryOne<T>(sql: string, params: unknown[] = []): T | undefined {
  return getDatabase().prepare(sql).get(...params) as T | undefined;
}

/**
 * Execute an insert/update/delete statement
 */
export function execute(sql: string, params: unknown[] = []): Database.RunResult {
  return getDatabase().prepare(sql).run(...params);
}

/**
 * Execute multiple statements in a transaction
 */
export function transaction<T>(fn: () => T): T {
  // The write lock is taken when the transaction begins, not at its first write. A transaction that reads
  // and then writes (the next sequence number of a record stream, say) would otherwise fail with "database
  // is locked" whenever another process wrote in between: it cannot upgrade a stale read, and the busy
  // timeout does not apply. Begun this way it waits its turn, up to that timeout. Inside another
  // transaction this is a savepoint, as before.
  return getDatabase().transaction(fn).immediate();
}

export default getDatabase;
