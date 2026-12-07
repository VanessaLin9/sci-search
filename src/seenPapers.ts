import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { readProcessedPapersFile } from "./processedData.js";
import { paperIdentityKeys } from "./paperIdentity.js";

/** Read retained reports only. Never include today's file, even on reruns. */
export async function readSeenPaperKeys(
  reportDate: string,
  root = "data/processed",
): Promise<Set<string>> {
  const seen = new Set<string>();
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    console.warn(
      `Paper history unavailable: ${root}; continuing without history`,
    );
    return seen;
  }
  for (const entry of entries) {
    if (
      !entry.isDirectory() ||
      !/^\d{4}-\d{2}-\d{2}$/.test(entry.name) ||
      entry.name >= reportDate
    )
      continue;
    const path = join(root, entry.name, "papers.json");
    try {
      const file = await readProcessedPapersFile(path);
      if (file.reportDate !== entry.name)
        throw new Error("history report date mismatch");
      const papers = [
        ...file.papers,
        ...(file.excludedPapers ?? []).map((entry) => entry.paper),
        ...(file.furtherReadingCapped ?? []),
      ];
      for (const paper of papers)
        for (const key of paperIdentityKeys(paper)) seen.add(key);
    } catch {
      console.warn(`Paper history skipped: ${path} (missing or invalid)`);
    }
  }
  return seen;
}
