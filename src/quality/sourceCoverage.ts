import { formatInTimeZone } from "date-fns-tz";
import { z } from "zod";
import { TIME_ZONE } from "../date.js";

export const sourceCoverageSchema = z.object({
  intakeCount: z.number().int().nonnegative().optional(),
  rawItemCount: z.number().int().nonnegative(),
  missingDateCount: z.number().int().nonnegative(),
  reportDateItemCount: z.number().int().nonnegative(),
  onReportDateCount: z.number().int().nonnegative(),
  latestItemDate: z.string().optional(),
  zeroReason: z
    .enum([
      "empty-feed",
      "unusable-dates",
      "feed-behind",
      "date-mismatch",
      "filtered-out",
    ])
    .optional(),
});

export type SourceCoverage = z.infer<typeof sourceCoverageSchema>;

/** Inspect raw items before skip rules / bioRxiv keyword and fine screening. */
export function buildSourceCoverage(
  dates: (string | undefined)[],
  reportDate: string,
  onReportDateCount: number,
  intakeCount?: number,
): SourceCoverage {
  const usableDates: string[] = [];
  for (const date of dates) {
    if (!date?.trim() || !Number.isFinite(Date.parse(date))) continue;
    usableDates.push(formatInTimeZone(new Date(date), TIME_ZONE, "yyyy-MM-dd"));
  }
  const reportDateItemCount = usableDates.filter(
    (date) => date === reportDate,
  ).length;
  const latestItemDate = usableDates.sort().at(-1);
  let zeroReason: SourceCoverage["zeroReason"];
  if ((intakeCount ?? onReportDateCount) === 0) {
    if (!dates.length) zeroReason = "empty-feed";
    else if (!usableDates.length) zeroReason = "unusable-dates";
    else if (reportDateItemCount) zeroReason = "filtered-out";
    else if (latestItemDate! < reportDate) zeroReason = "feed-behind";
    else zeroReason = "date-mismatch";
  }
  return {
    ...(intakeCount !== undefined ? { intakeCount } : {}),
    rawItemCount: dates.length,
    missingDateCount: dates.length - usableDates.length,
    reportDateItemCount,
    onReportDateCount,
    ...(latestItemDate ? { latestItemDate } : {}),
    ...(zeroReason ? { zeroReason } : {}),
  };
}

/** Keep the useful failure reason without echoing an HTML response body. */
export function sourceFailureReason(error: unknown): string {
  return (error instanceof Error ? error.message : String(error))
    .split(" (got:")[0]!
    .replace(/\s+/g, " ")
    .slice(0, 180);
}

export function sourceCoverageLine(
  name: string,
  coverage: SourceCoverage,
): string | undefined {
  if (!coverage.zeroReason && !coverage.missingDateCount) return undefined;
  const reasons = {
    "empty-feed": "來源回傳空清單，無法據此確認沒有新文",
    "unusable-dates": "文章日期無法判讀，不能確認當日是否有新文",
    "feed-behind":
      "但沒有符合今天日期的；最新日期早於報告日，feed 可能尚未更新，不能確認沒有新文",
    "date-mismatch": "但沒有符合今天日期的（日期不符）",
    "filtered-out": `其中 ${coverage.reportDateItemCount} 篇符合報告日，但經既有篩選後為零篇`,
  };
  const acceptedDescription = coverage.intakeCount === undefined
    ? `篩選後 ${coverage.onReportDateCount} 篇符合報告日`
    : `日期篩選後 ${coverage.intakeCount} 篇可收錄（含晚到文章）`;
  return `${name}：抓到 ${coverage.rawItemCount} 篇，${coverage.zeroReason ? reasons[coverage.zeroReason] : acceptedDescription}；最新文章日期 ${coverage.latestItemDate ?? "未知"}（台北時區）${coverage.missingDateCount ? `；${coverage.missingDateCount} 篇沒有可用日期` : ""}。`;
}
