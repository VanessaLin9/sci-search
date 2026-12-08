import { summarizeSourceStatuses } from "./quality/sourceStatus.js";
import { buildDigestQuality } from "./quality/digestQuality.js";
import { reportDigestQuality } from "./quality/reportDigestQuality.js";
import { loadEnvFile } from "./loadEnv.js";
import { loadSources, loadKeywords } from "./config.js";

loadEnvFile();
import { defaultReportDateInTaipei, todayInTaipei } from "./date.js";
import {
  isDebugEnabled,
  logClassifiedSample,
  logEnrichSummary,
  logRoutingSummary,
  logRunHeader,
  logSectionSummary,
  logSourceDetails,
  logSourceSummary,
} from "./debug.js";
import { logDigest } from "./digest/digestLog.js";
import { runPipeline } from "./pipeline.js";
import { logRouting } from "./routing/routingLog.js";
import { buildSourceScopeById } from "./routing/sourceScope.js";
import { toProcessedPapersFile } from "./processedData.js";
import { writeJsonFile } from "./writeJson.js";

type CliOptions = {
  reportDate?: string;
};

function parseCliArgs(argv: string[]): CliOptions {
  const options: CliOptions = {};

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--date" && argv[index + 1]) {
      options.reportDate = argv[index + 1];
      index += 1;
      continue;
    }
    if (arg.startsWith("--date=")) {
      options.reportDate = arg.slice("--date=".length);
    }
  }

  return options;
}

async function main() {
  const cli = parseCliArgs(process.argv.slice(2));
  const today = todayInTaipei();
  const reportDate = cli.reportDate ?? defaultReportDateInTaipei();
  const sources = await loadSources();
  const keywords = await loadKeywords();
  const scopeBySourceId = buildSourceScopeById(sources);

  logRunHeader(today, reportDate, sources.length);

  const result = await runPipeline({
    sources,
    keywords,
    reportDate,
    scopeBySourceId,
  });

  for (const sourceResult of result.sourceResults) {
    logSourceSummary(sourceResult.stats);
    if (isDebugEnabled()) {
      logSourceDetails(sourceResult.stats, sourceResult.normalized);
    }
  }

  if (result.routing.enabled) {
    logRouting(
      `before enrich: ${result.routing.included.length} to enrich, ${result.routing.excluded.length} skipped`,
    );
  }
  logRoutingSummary(result.routing.stats, result.routing.enabled);
  logEnrichSummary(result.enrich);

  if (isDebugEnabled()) {
    logClassifiedSample(result.papers);
  }
  logSectionSummary(result.papers);

  if (result.digest.llmTagging) {
    logDigest(
      `spatial-classify: LLM A ${result.digest.tagging.llmLineA} / B ${result.digest.tagging.llmLineB}, ` +
        `fallback A ${result.digest.tagging.fallbackLineA} / B ${result.digest.tagging.fallbackLineB}, ` +
        `failures ${result.digest.tagging.failures} (threshold ${result.digest.tagging.threshold})`,
    );
  }
  logDigest(
    `featured ${result.digest.selection.featured}/${result.digest.selection.candidates} candidates ` +
      `(line-a ${result.digest.selection.lineA}, line-b ${result.digest.selection.lineB}, ` +
      `preprint ${result.digest.selection.preprint}, skip ${result.digest.selection.skip})`,
  );
  logDigest(
    `featured pools: A ${result.digest.selection.featuredLineA} / B ${result.digest.selection.featuredLineB} / preprint ${result.digest.selection.featuredPreprint}; ` +
      `overflow A ${result.digest.selection.overflowLineA} / B ${result.digest.selection.overflowLineB} / preprint ${result.digest.selection.overflowPreprint}`,
  );
  if (result.digest.llmTagging) {
    logDigest(
      `summarize: ${result.digest.summarize.llmSummarized}/${result.digest.summarize.requested} featured` +
        ` (primary ${result.digest.summarize.primarySucceeded}, fallback ${result.digest.summarize.fallbackSucceeded})` +
        (result.digest.summarize.failed > 0 ? `, ${result.digest.summarize.failed} failed` : ""),
    );
    if (result.digest.translate.requested > 0) {
      logDigest(
        `translate: ${result.digest.translate.llmTranslated}/${result.digest.translate.requested} overflow` +
          ` (primary ${result.digest.translate.primarySucceeded}, fallback ${result.digest.translate.fallbackSucceeded})` +
          (result.digest.translate.failed > 0 ? `, ${result.digest.translate.failed} without titleZh` : ""),
      );
    }
  }

  const outputPath = `data/processed/${reportDate}/papers.json`;
  const processed = toProcessedPapersFile({
    sourceStatus: summarizeSourceStatuses(sources, result.sourceResults, result.digest.furtherReadingCapped),
    reportDate,
    generatedAt: new Date().toISOString(),
    papers: result.papers,
    routing: result.routing,
    digest: result.digest,
  });
  await writeJsonFile(outputPath, processed);
  await reportDigestQuality(buildDigestQuality(processed));

  console.log(
    `Wrote ${outputPath} (${result.papers.length} papers` +
      (result.routing.excluded.length > 0
        ? `, ${result.routing.excluded.length} routing-excluded`
        : "") +
      ")",
  );
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
