import { appendFile } from "node:fs/promises";
import { digestQualityLines, type DigestQuality } from "./digestQuality.js";

/** Escape untrusted source/model text before appending it to GitHub's Markdown summary. */
export function digestQualityMarkdown(quality: DigestQuality): string {
  const escape = (line: string) =>
    line
      .replace(
        /[&<>]/g,
        (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]!,
      )
      .replace(/([\\`*_[\]#|])/g, "\\$1")
      .replace(/[\r\n]+/g, " ");
  return `\n### 電子報品質 ${escape(quality.reportDate)}\n\n${digestQualityLines(
    quality,
  )
    .map((line) => `- ${escape(line)}`)
    .join("\n")}\n`;
}

export async function reportDigestQuality(
  quality: DigestQuality,
): Promise<void> {
  console.log(digestQualityLines(quality).join("\n"));
  if (process.env.GITHUB_STEP_SUMMARY) {
    await appendFile(
      process.env.GITHUB_STEP_SUMMARY,
      digestQualityMarkdown(quality),
      "utf8",
    );
  }
}
