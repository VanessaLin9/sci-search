import { fetchAbstractFromCrossref } from "../crossref.js";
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

export function extractNatureMethodsAbstractFromHtml(
  html: string,
): string | undefined {
  const candidates = [
    extractMetaByName(html, "description"),
    extractMetaByName(html, "dc.description"),
    extractMetaByProperty(html, "og:description"),
    extractNatureAbs1Section(html),
  ];

  for (const candidate of candidates) {
    const normalized = normalizeWhitespace(candidate ?? "");
    if (normalized && !isNatureRssTeaserAbstract(normalized)) return normalized;
  }

  return undefined;
}

function paperLabel(paper: Paper): string {
  return `${paper.sourceId}/${paper.doi ?? paper.id}: ${paper.title}`;
}

export async function fetchNatureArticleHtml(
  paper: Paper,
  htmlFetcher = fetchHtml,
): Promise<string | undefined> {
  try {
    return await htmlFetcher(paper.url);
  } catch (error) {
    console.warn(`Nature HTML failed (${paperLabel(paper)}):`, error);
    return undefined;
  }
}

/** Keep the featured abstract requirement; discard teasers even if both sources fail. */
export async function enrichNatureAbstract(
  paper: Paper,
  html?: string,
): Promise<Paper> {
  const existing = paper.abstract?.trim();
  if (existing && !isNatureRssTeaserAbstract(existing)) return paper;

  if (html !== undefined) {
    const abstract = extractNatureMethodsAbstractFromHtml(html);
    if (abstract) {
      console.info(`Nature HTML abstract used (${paperLabel(paper)})`);
      return { ...paper, abstract };
    }
    console.warn(
      `Nature HTML abstract failed (${paperLabel(paper)}): no usable abstract`,
    );
  }

  const withoutAbstract = { ...paper, abstract: undefined };
  if (!paper.doi) {
    console.warn(
      `Nature Crossref fallback unavailable (${paperLabel(paper)}): no DOI`,
    );
    return withoutAbstract;
  }

  try {
    const abstract = await fetchAbstractFromCrossref(paper.doi);
    if (abstract && !isNatureRssTeaserAbstract(abstract)) {
      console.info(
        `Nature Crossref fallback abstract used (${paperLabel(paper)})`,
      );
      return { ...paper, abstract };
    }
    console.warn(
      `Nature Crossref abstract failed (${paperLabel(paper)}): no usable abstract`,
    );
  } catch (error) {
    console.warn(
      `Nature Crossref abstract failed (${paperLabel(paper)}):`,
      error,
    );
  }

  return withoutAbstract;
}

/**
 * Attach type metadata for digest skip, and fill missing/teaser abstracts
 * (HTML first, then Crossref) across Nature-family journals.
 */
export async function enrichNatureMethodsPaper(
  paper: Paper,
  htmlFetcher = fetchHtml,
): Promise<Paper> {
  const html = await fetchNatureArticleHtml(paper, htmlFetcher);
  const extracted = html !== undefined ? extractNatureDcType(html) : undefined;
  const next = extracted ? { ...paper, articleType: extracted } : paper;
  return enrichNatureAbstract(next, html);
}
