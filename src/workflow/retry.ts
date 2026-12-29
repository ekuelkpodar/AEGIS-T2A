/**
 * Which failures of a read are worth sending again, and how long to wait (Enterprise M4).
 *
 * Only reads are retried. A write is never sent again by the engine: see `step_attempts`.
 */

/** No single wait is longer than this, whatever the step's retry policy multiplies up to. */
export const MAX_BACKOFF_MS = 30_000;
/** No retry of a step starts later than this after its first attempt began. */
export const RETRY_WINDOW_MS = 5 * 60_000;

const TRANSIENT = [
  /^http_status_(408|429|502|503|504)\b/, // the service says: not now
  /timed out/i,
  /socket hang up/i,
  /connection (was )?(reset|closed|lost|refused)/i,
  /\b(ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|EPIPE)\b/,
];

/**
 * Whether a failure may pass by itself: a timeout, a lost or refused connection, or an answer of
 * 408, 429, 502, 503 or 504. Anything else (another status, a refusal, an error in this program)
 * would fail the same way again.
 */
export function isTransient(error: string | undefined): boolean {
  return error !== undefined && TRANSIENT.some((pattern) => pattern.test(error));
}

/**
 * The wait before retry number `attempt` (0 for the first): the policy's backoff, multiplied up per
 * attempt, capped, then cut by a random share of up to half so that many steps do not retry at once.
 */
export function backoffMs(
  attempt: number, policy: { backoffMs?: number; backoffMultiplier?: number } | undefined, random: () => number = Math.random,
): number {
  const full = Math.min((policy?.backoffMs ?? 1000) * Math.pow(policy?.backoffMultiplier ?? 2, attempt), MAX_BACKOFF_MS);
  return Math.round(full * (0.5 + 0.5 * random()));
}
