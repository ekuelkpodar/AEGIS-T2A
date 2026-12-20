/**
 * Input DLP for plan step parameters (F15).
 *
 * Every step's parameters go through `DLPFilter` before the tool runs:
 *
 * - The record copy (step_executions.inputs, the step audit event, logs) is
 *   always the redacted one.
 * - The tool receives the redacted value too, except in fields listed in
 *   DLP_TOOL_ORIGINAL_FIELDS, which pass through unchanged. A field whose
 *   name matches `always_redact_fields` (password, secret, token, api_key,
 *   credential) never reaches a tool unredacted, listed or not.
 * - A credential pattern (AWS key, GitHub token, JWT, private key, ...) in
 *   the parameters fails the step: credentials belong in Vault, not in plans.
 * - Shadow mode (DLP_SHADOW_MODE=true) changes no values anywhere and fails
 *   nothing; it only records the findings.
 *
 * Findings carry the pattern, the field path and the action, never the
 * matched value.
 */

import { getConfig } from '../core/config.js';
import type { StepDlpFinding } from '../core/types.js';
import { DLPFilter, defaultDLPConfig, type DLPFinding } from './dlp-filter.js';

/** Re-exported so callers need not reach into core types. */
export type InputDlpFinding = StepDlpFinding;

export interface InputDlpResult {
  /** Parameters handed to the tool. */
  forTool: Record<string, unknown>;
  /** Parameters written to step records, audit and logs. */
  forRecord: Record<string, unknown>;
  findings: InputDlpFinding[];
  shadow: boolean;
  /** Set when the step must not run; names the pattern, never the value. */
  blockReason?: string;
}

export interface InputDlpOptions {
  shadow: boolean;
  toolOriginalFields: string[];
}

export function inputDlpOptionsFromConfig(): InputDlpOptions {
  const config = getConfig();
  return { shadow: config.dlpShadowMode, toolOriginalFields: config.dlpToolOriginalFields };
}

let enforcingFilter: DLPFilter | null = null;

async function getEnforcingFilter(): Promise<DLPFilter> {
  if (!enforcingFilter) {
    // Always run the filter enforcing, so findings and the redacted copy are
    // complete; shadow mode is applied here by not using that copy.
    const filter = new DLPFilter({ shadow_mode: false, redaction_method: 'token' });
    await filter.initialize();
    enforcingFilter = filter;
  }
  return enforcingFilter;
}

function isAlwaysRedactField(key: string): boolean {
  const lower = key.toLowerCase();
  return defaultDLPConfig.always_redact_fields.some((f) => lower.includes(f.toLowerCase()));
}

/**
 * Build the tool's copy from the redacted one, putting back the original
 * value of fields allowed to pass through (at any depth).
 */
function restoreAllowedFields(original: unknown, redacted: unknown, allowed: Set<string>): unknown {
  if (Array.isArray(original) && Array.isArray(redacted)) {
    return redacted.map((item, i) => restoreAllowedFields(original[i], item, allowed));
  }
  if (
    original && typeof original === 'object' && !Array.isArray(original) &&
    redacted && typeof redacted === 'object' && !Array.isArray(redacted)
  ) {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(redacted as Record<string, unknown>)) {
      const source = (original as Record<string, unknown>)[key];
      out[key] = allowed.has(key.toLowerCase()) && !isAlwaysRedactField(key)
        ? source
        : restoreAllowedFields(source, value, allowed);
    }
    return out;
  }
  return redacted;
}

function fieldNames(path: string): string[] {
  return path.split('.').map((part) => part.replace(/\[\d+\]$/, '').toLowerCase());
}

function summarize(finding: DLPFinding, allowed: Set<string>, shadow: boolean): InputDlpFinding {
  const path = finding.location.path ?? '';
  let action: InputDlpFinding['action'];
  if (shadow) {
    action = 'recorded_only';
  } else if (finding.action_taken === 'blocked') {
    action = 'blocked';
  } else {
    const names = fieldNames(path);
    const passes = finding.pattern_id !== 'field-name-match' &&
      names.some((name) => allowed.has(name)) &&
      !names.some((name) => isAlwaysRedactField(name));
    action = passes ? 'passed_to_tool' : 'redacted';
  }
  return {
    path,
    patternId: finding.pattern_id,
    dataType: finding.data_type,
    classification: finding.classification,
    action,
  };
}

export async function applyInputDlp(
  params: Record<string, unknown>,
  options: InputDlpOptions = inputDlpOptionsFromConfig()
): Promise<InputDlpResult> {
  const filter = await getEnforcingFilter();
  const { data: redacted, scan_result } = await filter.filter(params, { trusted: false, destination: 'external' });
  const allowed = new Set(options.toolOriginalFields.map((f) => f.trim().toLowerCase()).filter(Boolean));
  const findings = scan_result.findings.map((f) => summarize(f, allowed, options.shadow));

  if (options.shadow) {
    return { forTool: params, forRecord: params, findings, shadow: true };
  }

  return {
    forTool: restoreAllowedFields(params, redacted, allowed) as Record<string, unknown>,
    forRecord: redacted,
    findings,
    shadow: false,
    blockReason: scan_result.blocked
      ? `DLP blocked the step: ${scan_result.block_reason ?? 'credential in parameters'}`
      : undefined,
  };
}
