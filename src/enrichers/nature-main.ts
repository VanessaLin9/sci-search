import {
  isExcludedArticleType,
  normalizeArticleType,
} from "../domain/life-science/articleTypes.js";
import { fetchHtml } from "../fetchHtml.js";
import type { Paper } from "../types.js";
import { extractNatureDcType } from "./htmlMeta.js";
import {
  enrichNatureAbstract,
  fetchNatureArticleHtml,
} from "./nature-methods.js";

export function isNatureMainIncludedType(dcType: string | undefined): boolean {
  if (!normalizeArticleType(dcType)) return false;
  return !isExcludedArticleType(dcType);
}

/**
 * Nature main RSS has no dc:type and mixes magazine items with research.
 * Fetch article HTML once for type gating and abstract enrichment.
 */
export async function enrichNatureMainPaper(
  paper: Paper,
  htmlFetcher = fetchHtml,
): Promise<Paper | null> {
  const html = await fetchNatureArticleHtml(paper, htmlFetcher);
  // enrichPapers already retains the paper on HTML transport failure, when type is unknown.
  if (html === undefined) return enrichNatureAbstract(paper);

  const articleType = extractNatureDcType(html);

  if (!isNatureMainIncludedType(articleType)) {
    return null;
  }

  const enriched = await enrichNatureAbstract({ ...paper, articleType }, html);
  return { ...enriched, abstract: enriched.abstract?.trim() || undefined };
}
