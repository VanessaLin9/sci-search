import { extractDoi } from "./doi.js";
import type { Paper } from "./types.js";

export type PaperIdentity = Pick<Paper, "id" | "doi" | "url">;

function normalizedUrl(value: string): string {
  try {
    const url = new URL(value);
    url.hash = "";
    url.pathname = url.pathname.replace(/\/+$/, "") || "/";
    url.searchParams.sort();
    return url.href;
  } catch {
    return value.trim();
  }
}

/** DOI first (same extraction as RSS normalization), then existing id, then URL aliases. */
export function paperIdentityKeys(paper: PaperIdentity): string[] {
  const doi =
    extractDoi(paper.doi) ?? extractDoi(paper.id) ?? extractDoi(paper.url);
  return [
    ...(doi ? [`doi:${doi.toLowerCase()}`] : []),
    ...(paper.id.trim() ? [`id:${paper.id.trim()}`] : []),
    ...(paper.url.trim() ? [`url:${normalizedUrl(paper.url)}`] : []),
  ];
}

export function isPaperSeen(
  paper: PaperIdentity,
  seen: ReadonlySet<string>,
): boolean {
  return paperIdentityKeys(paper).some((key) => seen.has(key));
}
