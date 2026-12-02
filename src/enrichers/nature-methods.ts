import { fetchHtml } from "../fetchHtml.js";
import { isNatureRssTeaserAbstract } from "../normalizers/rss/nature-encoded.js";
import { normalizeWhitespace } from "../normalizers/shared.js";
import type { Paper } from "../types.js";
import {
  extractMetaByName,
  extractMetaByProperty,
  extractNatureAbs1Section,
  extractNatureDcType,
} from "./htmlMeta.js";

export function extractNatureMethodsAbstractFromHtml(html: string): string | undefined {
  const candidates = [
    extractMetaByName(html, "description"),
    extractMetaByName(html, "dc.description"),
    extractMetaByProperty(html, "og:description"),
    extractNatureAbs1Section(html),
  ];

  for (const candidate of candidates) {
    const normalized = normalizeWhitespace(candidate ?? "");
    if (normalized) return normalized;
  }

  return undefined;
}

/** Attach type metadata for digest skip and fill missing/teaser abstracts across Nature journals. */
export async function enrichNatureMethodsPaper(paper: Paper): Promise<Paper> {
  const html = await fetchHtml(paper.url);
  const articleType = extractNatureDcType(html) ?? paper.articleType;
  const existing = paper.abstract?.trim();
  const abstract =
    existing && !isNatureRssTeaserAbstract(existing)
      ? paper.abstract
      : extractNatureMethodsAbstractFromHtml(html) ?? paper.abstract;

  return { ...paper, articleType, abstract };
}
