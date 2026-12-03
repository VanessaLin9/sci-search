import {
  isExcludedArticleType,
  normalizeArticleType,
} from "../articleTypes.js";
import { isPreprintSource } from "../sources.js";
import type { PaperSection } from "../types.js";

const TITLE_NON_RESEARCH =
  /^(editorial(\s+note)?|author correction|publisher correction|corrigendum|erratum|obituary|reply to)\b/i;

const TITLE_CAREER_ADVICE = /\b(trainee advice|career advice|career column)\b/i;

const OBITUARY_YEARS = /\(\d{4}\s*[–-]\s*\d{4}\)\s*$/;

// Full-title news roundups observed on 2026-12-01 and 2026-11-10.
// Apply only to typeless Nature-family items; a DOI prefix alone is not a news signal.
const NATURE_NEWS_ROUNDUP =
  /^(top\s+ten\s+news\s+stories\s+in\s+\d{4}|biotech\s+news\s+from\s+around\s+the\s+world)$/i;

export type DigestSkipInput = {
  title: string;
  sourceId: string;
  abstract?: string;
  articleType?: string;
  matchedKeywords?: readonly string[];
  section?: PaperSection;
};

/**
 * Deterministic non-research skip before spatial A/B（PR #38）。
 * 只用明確 non-research 訊號（articleType / title markers），不以標題長度推測；
 * 缺 abstract 不是 skip——只影響 featured 資格，仍可進 overflow（PR #27 / #38）。
 */
export function shouldSkipForDigest(paper: DigestSkipInput): boolean {
  if (isPreprintSource(paper.sourceId)) return false;

  const title = paper.title.trim();

  if (isExcludedArticleType(paper.articleType)) {
    return true;
  }

  if (
    !normalizeArticleType(paper.articleType) &&
    (paper.sourceId === "nature" || paper.sourceId.startsWith("nature-")) &&
    NATURE_NEWS_ROUNDUP.test(title)
  ) {
    return true;
  }

  if (
    TITLE_NON_RESEARCH.test(title) ||
    TITLE_CAREER_ADVICE.test(title) ||
    OBITUARY_YEARS.test(title)
  ) {
    return true;
  }

  return false;
}
