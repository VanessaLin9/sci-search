import { sortPapersByDigestRank } from "../domain/life-science/digest/selection.js";
import type { ClassifiedPaper } from "../types.js";

/** Cap only non-featured candidates, after selection; preserve the existing display order. */
export function capOverflow(
  papers: ClassifiedPaper[],
  maxPerSource: number,
  priorityBySourceId: ReadonlyMap<string, number>,
) {
  const counts = new Map<string, number>();
  const capped: ClassifiedPaper[] = [];
  for (const paper of sortPapersByDigestRank(papers, priorityBySourceId)) {
    if (paper.featured || !paper.digestLine || paper.digestLine === "skip")
      continue;
    const count = counts.get(paper.sourceId) ?? 0;
    if (count >= maxPerSource) capped.push(paper);
    counts.set(paper.sourceId, count + 1);
  }
  const ids = new Set(capped.map((paper) => paper.id));
  return { papers: papers.filter((paper) => !ids.has(paper.id)), capped };
}
