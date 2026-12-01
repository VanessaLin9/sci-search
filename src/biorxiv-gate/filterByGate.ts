import type { Paper } from "../types.js";
import type { BiorxivGateVerdict } from "./types.js";

export type BiorxivGateExcluded = {
  paper: Paper;
  verdict: BiorxivGateVerdict;
};

export type BiorxivGateFilterResult = {
  included: Paper[];
  excluded: BiorxivGateExcluded[];
  yes: number;
  no: number;
  notSure: number;
};

/**
 * Fine screen 通過規則：僅 `yes` 進 digest；`not_sure` 與 `no` 一律排除（比 routing 更嚴）。
 * 原因：預印本量體大、假陽性成本高。PR #14
 * 無可靠 verdict 的 degraded 篇保留 keyword 結果；已有 verdict 仍依上述規則處理。
 */
export function filterPapersByBiorxivGate(
  papers: Paper[],
  verdictById: ReadonlyMap<string, BiorxivGateVerdict>,
  degradedPaperIds: ReadonlySet<string> = new Set(),
): BiorxivGateFilterResult {
  const included: Paper[] = [];
  const excluded: BiorxivGateExcluded[] = [];
  let yes = 0;
  let no = 0;
  let notSure = 0;

  for (const paper of papers) {
    const verdict = verdictById.get(paper.id);
    if (!verdict) {
      if (degradedPaperIds.has(paper.id)) {
        included.push(paper);
        continue;
      }
      throw new Error(`Missing bioRxiv gate verdict for ${paper.id}`);
    }

    if (verdict === "yes") {
      yes += 1;
      included.push(paper);
      continue;
    }

    if (verdict === "no") no += 1;
    if (verdict === "not_sure") notSure += 1;
    excluded.push({ paper, verdict });
  }

  return { included, excluded, yes, no, notSure };
}
