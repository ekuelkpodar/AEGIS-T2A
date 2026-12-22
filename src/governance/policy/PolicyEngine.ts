/**
 * AEGIS-T2A Policy Engine
 *
 * Decides agent tool calls by asking OPA (policy `aegis.authz`) through the
 * policy decision point. Fail closed (F7): when OPA cannot give a valid
 * decision the result is DENY with the failure recorded. There is no local
 * fallback; the former local condition evaluator was removed.
 *
 * Bundles (YAML rule files) are still loaded and listed by the governance
 * API, but they no longer affect any decision.
 */

import { EventEmitter } from 'events';
import * as crypto from 'crypto';
import {
  PolicyRequest,
  PolicyResult,
  PolicyBundle,
  PolicyEngineConfig,
} from '../types';
import { OpaPdp, type PolicyDecisionPoint } from '../../core/pdp.js';

/** OPA path of the tool-call decision. */
export const AUTHZ_POLICY_PATH = 'aegis.authz.decision';

/**
 * Policy cache entry
 */
interface CacheEntry {
  result: PolicyResult;
  timestamp: Date;
  key: string;
}

/**
 * Policy Engine for evaluating agent actions
 */
export class PolicyEngine extends EventEmitter {
  private config: PolicyEngineConfig;
  private bundles: Map<string, PolicyBundle> = new Map();
  private cache: Map<string, CacheEntry> = new Map();
  private policyVersion: string = '0.0.0';
  private lastReload: Date = new Date();
  private reloadTimer?: NodeJS.Timeout;
  private readonly pdp: PolicyDecisionPoint;
  /** Last known OPA reachability, from health checks and decisions. */
  private opaAvailable = false;

  constructor(config: PolicyEngineConfig, pdp?: PolicyDecisionPoint) {
    super();
    this.config = config;
    this.pdp = pdp ?? new OpaPdp({ url: config.opa_url, timeoutMs: 5000 });

    // Start hot-reload if enabled
    if (config.hot_reload) {
      this.startHotReload();
    }

    // Clean cache periodically
    setInterval(() => this.cleanCache(), 30000);
  }

  /**
   * Initialize the policy engine
   */
  async initialize(): Promise<void> {
    // Check OPA availability
    await this.checkOPAHealth();

    // Load initial policies
    await this.loadPolicies();

    this.emit('initialized', { version: this.policyVersion });
  }

  /**
   * Check whether OPA answers. While it does not, every decision is DENY.
   */
  private async checkOPAHealth(): Promise<boolean> {
    const health = await this.pdp.checkHealth();
    this.opaAvailable = health.ok;
    if (!health.ok) {
      this.emit('opa_unavailable', { url: this.config.opa_url, detail: health.detail });
    }
    return health.ok;
  }

  /**
   * Evaluate a policy request
   */
  async evaluate(request: PolicyRequest): Promise<PolicyResult> {
    const startTime = Date.now();

    // Check cache first
    const cacheKey = this.generateCacheKey(request);
    const cached = this.getFromCache(cacheKey);
    if (cached) {
      return {
        ...cached,
        evaluation_ms: Date.now() - startTime,
      };
    }

    const { result, failed } = await this.evaluateWithOPA(request);

    result.evaluation_ms = Date.now() - startTime;
    result.policy_version = this.policyVersion;

    // Never cache a denial caused by an OPA failure: it must clear once OPA
    // answers again.
    if (failed) {
      this.emit('opa_error', { request, failure: result.metadata?.['pdp_failure'] });
    } else {
      this.setCache(cacheKey, result);
    }

    // Emit evaluation event
    this.emit('evaluation', {
      request,
      result,
      evaluation_ms: result.evaluation_ms,
    });

    return result;
  }

  /**
   * Evaluate with OPA through the decision point. `failed` is true when OPA
   * could not decide and the DENY comes from the decision point.
   */
  private async evaluateWithOPA(
    request: PolicyRequest
  ): Promise<{ result: PolicyResult; failed: boolean }> {
    const input = {
      agent: {
        id: request.agent.agent_id,
        tenant_id: request.agent.tenant_id,
        role: request.agent.role,
        scopes: request.agent.scopes,
      },
      action: {
        tool: request.tool,
        action: request.action,
        parameters: request.parameters,
      },
      context: {
        timestamp: request.context.timestamp.toISOString(),
        environment: request.context.environment,
        correlation_id: request.context.correlation_id,
        budget_usage: request.context.budget_usage,
        rate_status: request.context.rate_status,
      },
    };

    const decision = await this.pdp.decide(AUTHZ_POLICY_PATH, input);
    const approvalConfig = decision.result?.['approval_config'];
    const modifications = decision.result?.['modifications'];

    const result: PolicyResult = {
      decision: decision.outcome,
      reason: decision.reason,
      matched_policy: decision.ruleId,
      policy_version: this.policyVersion,
      evaluation_ms: decision.evaluationMs,
      ...(modifications && typeof modifications === 'object'
        ? { modified_parameters: modifications as Record<string, unknown> }
        : {}),
      metadata: {
        policy_id: decision.policyId,
        rule_id: decision.ruleId,
        rule_ids: decision.ruleIds,
        ...(approvalConfig ? { approval_config: approvalConfig } : {}),
        ...(decision.failure ? { pdp_failure: decision.failure } : {}),
      },
    };
    const kind = decision.failure?.kind;
    this.opaAvailable = kind !== 'unreachable' && kind !== 'timeout';
    return { result, failed: decision.failure !== undefined };
  }

  /**
   * Get applicable bundles for a tenant
   */
  private getApplicableBundles(tenantId: string): PolicyBundle[] {
    const result: PolicyBundle[] = [];

    // Tenant-specific bundles first
    for (const bundle of this.bundles.values()) {
      if (bundle.tenant_id === tenantId) {
        result.push(bundle);
      }
    }

    // Global bundles (tenant_id is null)
    for (const bundle of this.bundles.values()) {
      if (bundle.tenant_id === null) {
        result.push(bundle);
      }
    }

    return result;
  }

  /**
   * Load policies from bundle path
   */
  async loadPolicies(): Promise<void> {
    try {
      const fs = await import('fs/promises');
      const path = await import('path');
      const yaml = await import('js-yaml');

      const bundlePath = this.config.bundle_path;

      // Check if path exists
      try {
        await fs.access(bundlePath);
      } catch {
        // Create default bundle if path doesn't exist
        this.createDefaultBundle();
        return;
      }

      const stats = await fs.stat(bundlePath);

      if (stats.isDirectory()) {
        // Load all YAML files from directory
        const files = await fs.readdir(bundlePath);
        for (const file of files) {
          if (file.endsWith('.yaml') || file.endsWith('.yml')) {
            const filePath = path.join(bundlePath, file);
            const content = await fs.readFile(filePath, 'utf-8');
            const bundle = yaml.load(content) as PolicyBundle;
            if (bundle && bundle.id) {
              this.bundles.set(bundle.id, bundle);
            }
          }
        }
      } else {
        // Load single file
        const content = await fs.readFile(bundlePath, 'utf-8');
        const bundle = yaml.load(content) as PolicyBundle;
        if (bundle && bundle.id) {
          this.bundles.set(bundle.id, bundle);
        }
      }

      // Calculate new version hash
      this.policyVersion = this.calculateVersionHash();
      this.lastReload = new Date();

      this.emit('policies_loaded', {
        bundle_count: this.bundles.size,
        version: this.policyVersion,
      });
    } catch (error) {
      this.emit('load_error', { error });
      // Create default bundle on error
      this.createDefaultBundle();
    }
  }

  /**
   * Create a default deny-all bundle
   */
  private createDefaultBundle(): void {
    const defaultBundle: PolicyBundle = {
      id: 'default',
      version: '1.0.0',
      name: 'Default Policy Bundle',
      description: 'Default deny-all policy',
      tenant_id: null,
      rules: [
        {
          id: 'allow-readonly',
          name: 'Allow Read-Only Operations',
          description: 'Allow read-only operations for all authenticated agents',
          priority: 100,
          enabled: true,
          conditions: [
            { field: 'action', operator: 'matches', value: '^(get|list|read|describe|status)' },
          ],
          effect: {
            decision: 'ALLOW',
            reason_template: 'Read-only operation allowed',
          },
        },
        {
          id: 'require-approval-destructive',
          name: 'Require Approval for Destructive Operations',
          description: 'Require human approval for delete/destroy operations',
          priority: 50,
          enabled: true,
          conditions: [
            { field: 'action', operator: 'matches', value: '^(delete|destroy|remove|drop)' },
          ],
          effect: {
            decision: 'AWAIT_APPROVAL',
            reason_template: 'Destructive operation requires approval',
          },
          approval_config: {
            required_approvers: ['tenant_admin', 'operator'],
            min_approvals: 1,
            timeout_seconds: 3600,
            notify_channels: ['slack'],
            auto_deny_on_timeout: true,
          },
        },
      ],
      default_decision: 'DENY',
      metadata: {
        created_at: new Date(),
        updated_at: new Date(),
        created_by: 'system',
        checksum: '',
        tags: ['default'],
      },
    };

    this.bundles.set(defaultBundle.id, defaultBundle);
    this.policyVersion = this.calculateVersionHash();
  }

  /**
   * Calculate version hash from all bundles
   */
  private calculateVersionHash(): string {
    const content = JSON.stringify(Array.from(this.bundles.values()));
    return crypto.createHash('sha256').update(content).digest('hex').substring(0, 16);
  }

  /**
   * Start hot-reload timer
   */
  private startHotReload(): void {
    this.reloadTimer = setInterval(async () => {
      try {
        await this.loadPolicies();
      } catch (error) {
        this.emit('reload_error', { error });
      }
    }, this.config.reload_interval_seconds * 1000);
  }

  /**
   * Stop hot-reload timer
   */
  stopHotReload(): void {
    if (this.reloadTimer) {
      clearInterval(this.reloadTimer);
      this.reloadTimer = undefined;
    }
  }

  /**
   * Generate cache key for request
   */
  private generateCacheKey(request: PolicyRequest): string {
    const keyData = {
      agent_id: request.agent.agent_id,
      tenant_id: request.agent.tenant_id,
      role: request.agent.role,
      tool: request.tool,
      action: request.action,
      params_hash: crypto
        .createHash('sha256')
        .update(JSON.stringify(request.parameters))
        .digest('hex'),
    };
    return crypto.createHash('sha256').update(JSON.stringify(keyData)).digest('hex');
  }

  /**
   * Get result from cache
   */
  private getFromCache(key: string): PolicyResult | undefined {
    const entry = this.cache.get(key);
    if (!entry) return undefined;

    const age = Date.now() - entry.timestamp.getTime();
    if (age > this.config.cache_ttl_seconds * 1000) {
      this.cache.delete(key);
      return undefined;
    }

    return entry.result;
  }

  /**
   * Set result in cache
   */
  private setCache(key: string, result: PolicyResult): void {
    this.cache.set(key, {
      result,
      timestamp: new Date(),
      key,
    });
  }

  /**
   * Clean expired cache entries
   */
  private cleanCache(): void {
    const now = Date.now();
    const ttl = this.config.cache_ttl_seconds * 1000;

    for (const [key, entry] of this.cache) {
      if (now - entry.timestamp.getTime() > ttl) {
        this.cache.delete(key);
      }
    }
  }

  /**
   * Add or update a policy bundle
   */
  addBundle(bundle: PolicyBundle): void {
    bundle.metadata.updated_at = new Date();
    this.bundles.set(bundle.id, bundle);
    this.policyVersion = this.calculateVersionHash();
    this.clearCache();
    this.emit('bundle_updated', { bundle_id: bundle.id });
  }

  /**
   * Remove a policy bundle
   */
  removeBundle(bundleId: string): boolean {
    const removed = this.bundles.delete(bundleId);
    if (removed) {
      this.policyVersion = this.calculateVersionHash();
      this.clearCache();
      this.emit('bundle_removed', { bundle_id: bundleId });
    }
    return removed;
  }

  /**
   * Get a policy bundle
   */
  getBundle(bundleId: string): PolicyBundle | undefined {
    return this.bundles.get(bundleId);
  }

  /**
   * List all policy bundles
   */
  listBundles(): PolicyBundle[] {
    return Array.from(this.bundles.values());
  }

  /**
   * Clear the policy cache
   */
  clearCache(): void {
    this.cache.clear();
  }

  /**
   * Get current policy version
   */
  getVersion(): string {
    return this.policyVersion;
  }

  /**
   * Get engine statistics
   */
  getStats(): {
    bundles: number;
    rules: number;
    cacheSize: number;
    opaAvailable: boolean;
    lastReload: Date;
    version: string;
  } {
    let totalRules = 0;
    for (const bundle of this.bundles.values()) {
      totalRules += bundle.rules.length;
    }

    return {
      bundles: this.bundles.size,
      rules: totalRules,
      cacheSize: this.cache.size,
      opaAvailable: this.opaAvailable,
      lastReload: this.lastReload,
      version: this.policyVersion,
    };
  }

  /**
   * Shutdown the policy engine
   */
  async shutdown(): Promise<void> {
    this.stopHotReload();
    this.clearCache();
    this.emit('shutdown');
  }
}

export default PolicyEngine;
