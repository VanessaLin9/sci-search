import { visiblePapers } from "../domain/life-science/email/visibility.js";
import {
  describeLlmModelOutcome,
  type LlmModelUsage,
} from "../llm/llmModelUsage.js";
import type { ProcessedPapersFile } from "../processedData.js";
import type { SourceStatus } from "./sourceStatus.js";
import { sourceCoverageLine } from "./sourceCoverage.js";

export type EmailOutcome =
  | "pending"
  | "sent"
  | "skipped-empty"
  | "failed"
  | "dry-run";
type Completion = { completed: number; total: number; percent: number | null };
type ModelStatus = {
  stage: string;
  requested: number;
  primarySucceeded?: number;
  fallbackSucceeded?: number;
  failed?: number;
  primaryModel: string;
  fallbackModel: string;
  keywordFallback?: number;
  fallbackReasons?: LlmModelUsage["fallbackReasons"];
  issues?: string[];
};
export type DigestQuality = {
  reportDate: string;
  status: "complete" | "attention";
  issues: string[];
  selected: { featured: number; overflow: number };
  chinese: { featuredSummary: Completion; overflowTitle: Completion };
  sources: {
    known: boolean;
    succeeded: number;
    failed: string[];
    unread: string[];
    details?: SourceStatus[];
  };
  furtherReadingCapped: { total: number; bySource: Record<string, number> };
  models: ModelStatus[];
  email: EmailOutcome;
};

function completion(completed: number, total: number): Completion {
  return {
    completed,
    total,
    percent: total ? Math.round((completed / total) * 1000) / 10 : null,
  };
}

/** Counts rendered fields, rather than assuming a successful process produced Chinese text. */
export function buildDigestQuality(
  input: Pick<
    ProcessedPapersFile,
    "reportDate" | "papers" | "routing" | "digest" | "sourceStatus"
  >,
  email: EmailOutcome = "pending",
): DigestQuality {
  const visible = visiblePapers(input.papers);
  const featured = visible.filter((paper) => paper.featured);
  const overflow = visible.filter((paper) => !paper.featured);
  const chinese = {
    featuredSummary: completion(
      featured.filter((p) => p.summaryZh?.trim()).length,
      featured.length,
    ),
    overflowTitle: completion(
      overflow.filter((p) => p.titleZh?.trim()).length,
      overflow.length,
    ),
  };
  const sources = {
    ...(input.sourceStatus ? { details: input.sourceStatus } : {}),
    known: Boolean(input.sourceStatus?.length),
    succeeded:
      input.sourceStatus?.filter((s) => s.status === "succeeded").length ?? 0,
    failed:
      input.sourceStatus
        ?.filter((s) => s.status === "failed")
        .map((s) => s.sourceId) ?? [],
    unread:
      input.sourceStatus
        ?.filter((s) => s.status === "not-attempted")
        .map((s) => s.sourceId) ?? [],
  };
  const models: ModelStatus[] = [];
  function addModel(
    stage: string,
    requested: number,
    primarySucceeded: number | undefined,
    fallbackSucceeded: number | undefined,
    failed: number | undefined,
    primary?: LlmModelUsage,
    fallback?: LlmModelUsage,
    keywordFallback?: number,
  ) {
    if (requested <= 0) return;
    models.push({
      stage,
      requested,
      primarySucceeded,
      fallbackSucceeded,
      failed,
      primaryModel: describeLlmModelOutcome(primary, primarySucceeded),
      keywordFallback,
      fallbackReasons: primary?.fallbackReasons,
      issues: [...modelUnavailableIssues(stage, primary, fallback), ...fallbackReasonIssues(stage, primary)],
      fallbackModel:
        !fallback && (stage === "routing" || stage === "spatial")
          ? "規則備援"
          : describeLlmModelOutcome(fallback, fallbackSucceeded),
    });
  }
  const r = input.routing;
  if (r?.enabled) {
    addModel(
      "routing",
      r.stats.llmClassified + r.stats.keywordFallbackClassified,
      r.model?.primarySucceeded ?? r.stats.llmClassified,
      r.model?.fallback ? r.model.fallback.succeeded : r.stats.keywordFallbackClassified,
      undefined,
      r.model,
      r.model?.fallback,
      r.stats.keywordFallbackClassified,
    );
  }
  const d = input.digest;
  if (d) {
    addModel(
      "spatial",
      Math.max(
        d.tagging.llmClassified,
        d.tagging.llmTagged + d.tagging.fallback,
      ),
      d.models?.spatial?.primarySucceeded ?? d.tagging.llmTagged,
      d.models?.spatial?.fallback ? d.models.spatial.fallback.succeeded : d.tagging.fallback,
      d.tagging.failures,
      d.models?.spatial,
      d.models?.spatial?.fallback,
      d.tagging.fallback,
    );
    const s = d.summarize;
    const sm = d.models?.summarize;
    if (s)
      addModel(
        "summarize",
        s.requested,
        s.primarySucceeded ?? sm?.primary.succeeded,
        s.fallbackSucceeded ?? sm?.fallback?.succeeded,
        s.failed,
        sm?.primary,
        sm?.fallback,
      );
    const t = d.translate;
    const tm = d.models?.translate;
    if (t)
      addModel(
        "translate",
        t.requested,
        t.primarySucceeded ?? tm?.primarySucceeded,
        t.fallbackSucceeded ?? tm?.fallback?.succeeded,
        t.failed,
        tm?.model,
        tm?.fallback,
      );
  }
  const issues: string[] = [];
  if (!visible.length) issues.push("empty-digest");
  if (Object.values(chinese).some((c) => c.completed < c.total))
    issues.push("chinese-incomplete");
  if (!sources.known) issues.push("source-status-unknown");
  if (sources.failed.length) issues.push("source-failed");
  if (sources.unread.length) issues.push("source-not-attempted");
  if (sources.details?.some((s) => s.coverage?.missingDateCount))
    issues.push("source-date-unusable");
  if (models.some((m) => (m.fallbackSucceeded ?? 0) > 0))
    issues.push("llm-fallback");
  if (models.some((m) => (m.failed ?? 0) > 0)) issues.push("llm-failed");
  if (
    !d ||
    !r ||
    models.some(
      (m) => m.primarySucceeded == null || m.fallbackSucceeded == null,
    )
  ) {
    issues.push("llm-status-unknown");
  }
  if (email !== "sent") issues.push(`email-${email}`);
  issues.push(...models.flatMap((model) => model.issues ?? []));
  if (!issues.includes("llm-fallback") && models.some((m) => (m.keywordFallback ?? 0) > 0))
    issues.push("llm-fallback");
  return {
    reportDate: input.reportDate,
    status: issues.length ? "attention" : "complete",
    issues,
    selected: { featured: featured.length, overflow: overflow.length },
    chinese,
    sources,
    furtherReadingCapped: {
      total: input.sourceStatus?.reduce(
        (sum, source) => sum + (source.furtherReadingCapped ?? 0), 0,
      ) ?? 0,
      bySource: Object.fromEntries(
        (input.sourceStatus ?? []).map((source) => [
          source.sourceId,
          source.furtherReadingCapped ?? 0,
        ]),
      ),
    },
    models,
    email,
  };
}

export function sourceQualityLines(
  sources: DigestQuality["sources"],
): string[] {
  if (!sources.known)
    return ["來源完整性未知：此檔案未記錄來源讀取狀態，不能確認已完整查遍。"];
  const describeFailure = (id: string) => {
    const source = sources.details?.find((s) => s.sourceId === id);
    return source?.sourceName
      ? `${source.sourceName}（抓取失敗${source.reason ? `：${source.reason}` : ""}）`
      : id;
  };
  const capped = (sources.details ?? []).filter((source) => source.furtherReadingCapped);
  const cappedDescription = capped
    .map((source) => `${source.sourceName ?? source.sourceId} ${source.furtherReadingCapped} 篇`)
    .join("、");
  const cappedTotal = capped.reduce((sum, source) => sum + (source.furtherReadingCapped ?? 0), 0);
  return [
    ...(capped.length
      ? [`延伸閱讀超過上限未收：${cappedDescription}（共 ${cappedTotal} 篇）`]
      : []),
    `來源讀取成功 ${sources.succeeded}；失敗 ${sources.failed.length}；未讀取 ${sources.unread.length}。`,
    ...(sources.failed.length
      ? [`來源失敗：${sources.failed.map(describeFailure).join("、")}`]
      : []),
    ...(sources.unread.length
      ? [`未讀取來源：${sources.unread.join("、")}`]
      : []),
    ...(sources.details ?? []).flatMap((source) => {
      if (!source.coverage) return [];
      const line = sourceCoverageLine(
        source.sourceName ?? source.sourceId,
        source.coverage,
      );
      return line
        ? [`${source.status === "failed" ? "部分資料（來源仍缺席）：" : ""}${line}`]
        : [];
    }),
  ];
}

const EMAIL_LABELS: Record<EmailOutcome, string> = {
  pending: "尚未寄送",
  sent: "已寄（Resend 已接受，非收件確認）",
  "skipped-empty": "因空信未寄",
  failed: "寄送失敗",
  "dry-run": "演練，未實際寄送",
};
export function digestQualityLines(quality: DigestQuality): string[] {
  const count = (c: Completion) =>
    `${c.completed}/${c.total}（${c.percent == null ? "不適用" : `${c.percent}%`}）`;
  return [
    `品質狀態：${quality.status === "complete" ? "完整" : "需注意"}；${quality.issues.join("、") || "無降級項目"}`,
    `精選 ${quality.selected.featured} 篇；延伸 ${quality.selected.overflow} 篇`,
    `精選中文摘要 summaryZh：${count(quality.chinese.featuredSummary)}`,
    `延伸中文譯名 titleZh：${count(quality.chinese.overflowTitle)}`,
    ...sourceQualityLines(quality.sources),
    ...quality.models.map(
      (m) =>
        `${m.stage}：主成功 ${m.primarySucceeded ?? "未知"}/${m.requested}；備援 ${m.fallbackSucceeded ?? "未知"}；失敗 ${m.failed ?? "未知"}；主模型 ${m.primaryModel}；備援模型 ${m.fallbackModel}${m.keywordFallback == null ? "" : `；規則備援 ${m.keywordFallback}`}${m.issues?.length ? `；${m.issues.join("、")}` : ""}`,
    ),
    `寄送結果：${EMAIL_LABELS[quality.email]}`,
  ];
}

function modelUnavailableIssues(stage: string, primary?: LlmModelUsage, fallback?: LlmModelUsage): string[] {
  const label = ({ routing: "路由", spatial: "空間分類", summarize: "摘要", translate: "翻譯" } as Record<string, string>)[stage] ?? stage;
  return ([["主", primary], ["備援", fallback]] as const).flatMap(([role, usage]) =>
    usage?.unavailable ? [`${label}${role}模型 ${usage.requested} 已下線或不存在（HTTP ${usage.unavailable.status}）`] : [],
  );
}

function fallbackReasonIssues(stage: string, primary?: LlmModelUsage): string[] {
  const label = ({ routing: "路由", spatial: "空間分類", summarize: "摘要", translate: "翻譯" } as Record<string, string>)[stage] ?? stage;
  const reasons = primary?.fallbackReasons;
  const labels = { rate_limit: "限流", model_unavailable: "模型下線或不存在", provider_error: "伺服器或連線失敗／逾時", parse_or_other: "回應缺漏或格式問題" };
  return (Object.keys(labels) as Array<keyof typeof labels>).flatMap((kind) =>
    reasons?.[kind] ? [`${label}因${labels[kind]}改用備援 ${reasons[kind]} 次`] : [],
  );
}
