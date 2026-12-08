/** Google OpenAI-compatible errors may wrap google.rpc.RetryInfo / QuotaFailure.
 * Facts supplied by owner, verified 2026-12-07: project/model RPM quota 15,
 * GenerateRequestsPerMinutePerProjectPerModel-FreeTier quotaValue=15,
 * observed retryDelay="52s". Public docs do not publish free-tier RPD/TPM.
 * https://ai.google.dev/gemini-api/docs/rate-limits
 */
export function readGoogleRateLimitDetails(error: unknown): {
  retryDelayMs?: number;
  perDay: boolean;
} {
  let retryDelayMs: number | undefined;
  let perDay = false;
  const visited = new Set<object>();
  function visit(value: unknown, depth: number): void {
    if (!value || typeof value !== "object" || depth > 10 || visited.has(value))
      return;
    visited.add(value);
    if (Array.isArray(value)) {
      for (const entry of value) visit(entry, depth + 1);
      return;
    }
    const row = value as Record<string, unknown>;
    if (typeof row.quotaId === "string" && /PerDay/i.test(row.quotaId))
      perDay = true;
    if (
      typeof row.retryDelay === "string" &&
      /^\d+(?:\.\d+)?s$/.test(row.retryDelay)
    ) {
      const ms = Number(row.retryDelay.slice(0, -1)) * 1000;
      if (Number.isFinite(ms))
        retryDelayMs = Math.max(retryDelayMs ?? 0, Math.ceil(ms));
    }
    // Only traverse provider error containers, never headers, requests or credentials.
    for (const key of ["error", "details", "violations"])
      visit(row[key], depth + 1);
  }
  visit(error, 0);
  return { ...(retryDelayMs == null ? {} : { retryDelayMs }), perDay };
}
