import { PAPER_SECTIONS, classifySection, matchKeywords } from "./domain/life-science/index.js";
import type { ClassifiedPaper, Paper, PaperSection } from "./types.js";
import { formatInTimeZone } from "date-fns-tz";
import { publicationDateInTaipei, reportDateDaysAgo, TIME_ZONE } from "./date.js";
import { isPaperSeen, paperIdentityKeys } from "./paperIdentity.js";

const SECTIONS: PaperSection[] = [...PAPER_SECTIONS];

export { matchKeywords, classifySection as classifyPaperSection };

export function dedupePapers(papers: Paper[]): Paper[] {
  const seen = new Set<string>();
  const result: Paper[] = [];

  for (const paper of papers) {
    const duplicate = isPaperSeen(paper, seen);
    for (const key of paperIdentityKeys(paper)) seen.add(key);
    if (duplicate) continue;
    result.push(paper);
  }

  return result;
}

export function isPaperOnReportDate(paper: Paper, reportDate: string): boolean {
  return formatInTimeZone(paper.publishedDate, TIME_ZONE, "yyyy-MM-dd") === reportDate;
}

export function filterPapersByDate(papers: Paper[], targetDate: string): Paper[] {
  return papers.filter((paper) => isPaperOnReportDate(paper, targetDate));
}

/** Include today's papers and previously unseen arrivals up to N calendar days old. */
export function filterPapersByIntakeWindow(
  papers: Paper[],
  reportDate: string,
  days: number,
): Paper[] {
  const oldest = reportDateDaysAgo(reportDate, days);
  return papers.filter((paper) => {
    const date = publicationDateInTaipei(paper.publishedDate);
    return date !== undefined && date >= oldest && date <= reportDate;
  });
}

export function countPapersBySection(papers: ClassifiedPaper[]): Record<PaperSection, number> {
  const counts: Record<PaperSection, number> = {
    "single-cell-spatial": 0,
    biology: 0,
    other: 0,
  };

  for (const paper of papers) {
    counts[paper.section] += 1;
  }

  return counts;
}

export function getPaperSections(): PaperSection[] {
  return SECTIONS;
}
