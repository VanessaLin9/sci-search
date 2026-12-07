import { subDays } from "date-fns";
import { formatInTimeZone } from "date-fns-tz";

export const TIME_ZONE = "Asia/Taipei";

/** Calendar dates in Taipei, also used for first-seen intake and email labels. */
export function publicationDateInTaipei(value: string): string | undefined {
  if (!value.trim() || !Number.isFinite(Date.parse(value))) return undefined;
  return formatInTimeZone(new Date(value), TIME_ZONE, "yyyy-MM-dd");
}

export function reportDateDaysAgo(reportDate: string, days: number): string {
  return formatInTimeZone(
    subDays(new Date(`${reportDate}T12:00:00+08:00`), days),
    TIME_ZONE,
    "yyyy-MM-dd",
  );
}

export function todayInTaipei(now = new Date()): string {
  return formatInTimeZone(now, TIME_ZONE, "yyyy-MM-dd");
}

export function yesterdayInTaipei(now = new Date()): string {
  return formatInTimeZone(subDays(now, 1), TIME_ZONE, "yyyy-MM-dd");
}

export function defaultReportDateInTaipei(now = new Date()): string {
  return yesterdayInTaipei(now);
}
