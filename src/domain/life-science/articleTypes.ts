/** Normalize spelling only: case, ampersand/And, and whitespace. */
export function normalizeArticleType(articleType: string | undefined): string {
  return (articleType ?? "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Shared dc.type / articleType exclusions for digest skip and Nature-main gating. */
const EXCLUDED_ARTICLE_TYPES = new Set(
  [
    "Book Review",
    "Nature Podcast",
    "Nature Careers Podcast",
    "Futures",
    "Editorial",
    "Comment",
    "World View",
    "Career Column",
    "Books & Arts",
    "Outlook",
    "News",
    "News & Views",
    "News Feature",
    "Publisher Correction",
    "Author Correction",
    "Corrigendum",
    "Erratum",
  ].map(normalizeArticleType),
);

export function isExcludedArticleType(
  articleType: string | undefined,
): boolean {
  return EXCLUDED_ARTICLE_TYPES.has(normalizeArticleType(articleType));
}
