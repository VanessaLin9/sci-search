import { z } from "zod";
import type { Source } from "../types.js";
import { sourceCoverageSchema, type SourceCoverage } from "./sourceCoverage.js";

export const sourceStatusSchema = z.object({
  furtherReadingCapped: z.number().int().nonnegative().optional(),
  sourceId: z.string(),
  status: z.enum(["succeeded", "failed", "not-attempted"]),
  reason: z.string().optional(),
  sourceName: z.string().optional(),
  coverage: sourceCoverageSchema.optional(),
});

export type SourceStatus = z.infer<typeof sourceStatusSchema>;

/** Include configured sources that the current collector does not attempt (e.g. CSV). */
export function summarizeSourceStatuses(
  sources: Source[],
  results: {
    stats: { sourceId: string };
    status: "succeeded" | "failed";
    reason?: string;
    coverage?: SourceCoverage;
  }[],
  capped: ReadonlyArray<{ sourceId: string }> = [],
): SourceStatus[] {
  return sources.map((source) => {
    const result = results.find((entry) => entry.stats.sourceId === source.id);
    if (!result) {
      return {
        sourceId: source.id,
        sourceName: source.name,
        status: "not-attempted",
        reason: "not-collected",
      };
    }
    return {
      sourceId: source.id,
      sourceName: source.name,
      status: result.status,
      furtherReadingCapped: capped.filter((paper) => paper.sourceId === source.id)
        .length,
      ...(result.coverage ? { coverage: result.coverage } : {}),
      ...(result.status === "failed"
        ? { reason: result.reason ?? "source-processing-failed" }
        : {}),
    };
  });
}
