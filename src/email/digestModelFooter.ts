/**
 * Digest footer 組字（PR #40）：名稱只來自 persisted usage，禁止硬編碼 provider id。
 * 缺 models／殘缺欄位 fail-open：省略該行，不讓 render 炸掉。
 */
import type {
  DigestLlmModelsSnapshot,
  LlmModelUsage,
} from "../llm/llmModelUsage.js";
import { describeLlmModelOutcome } from "../llm/llmModelUsage.js";

export type DigestModelFooterSource = {
  routing?: {
    enabled: boolean;
    stats?: { llmClassified?: number };
    model?: LlmModelUsage;
  };
  digest?: {
    tagging?: { llmTagged?: number };
    models?: DigestLlmModelsSnapshot;
  };
};

export function toDigestModelFooterLines(source: DigestModelFooterSource | undefined): string[] {
  if (!source) return [];

  const lines: string[] = [];
  const routingLine = formatRoutingLine(source.routing);
  if (routingLine) lines.push(routingLine);

  const models = source.digest?.models;
  if (!models) return lines;

  const spatialLine = formatSpatialLine(models.spatial, source.digest?.tagging?.llmTagged);
  if (spatialLine) lines.push(spatialLine);

  const summarizeLine = formatSummarizeLine(models.summarize);
  if (summarizeLine) lines.push(summarizeLine);

  const translateLine = formatTranslateLine(models.translate);
  if (translateLine) lines.push(translateLine);

  return lines;
}

function formatRoutingLine(
  routing: DigestModelFooterSource["routing"],
): string | undefined {
  if (!routing) return undefined;
  if (!routing.enabled) return "routing: off";
  if (!routing.model?.requested) return undefined;

  const llm = routing.stats?.llmClassified;
  const name = describeLlmModelOutcome(routing.model, llm);
  if (llm == null) return `routing: ${name}`;
  return `routing: ${name} · llm ${llm}`;
}

function formatSpatialLine(
  spatial: DigestLlmModelsSnapshot["spatial"],
  llmTaggedFromStats?: number,
): string | undefined {
  if (!spatial?.requested) return undefined;
  const llm = spatial.llmTagged ?? llmTaggedFromStats;
  const name = describeLlmModelOutcome(spatial, llm);
  if (llm == null) return `spatial: ${name}`;
  return `spatial: ${name} · llm ${llm}`;
}

function formatSummarizeLine(
  summarize: DigestLlmModelsSnapshot["summarize"],
): string | undefined {
  if (!summarize || summarize.requested <= 0) return undefined;

  const total = summarize.requested;
  const primaryName = describeLlmModelOutcome(
    summarize.primary,
    summarize.primary.succeeded,
  );
  // 分母是精選篇數；每篇只算 primary 或 fallback 一側。fallback 未設定則省略子句（PR #40）
  let line = `summarize: ${primaryName} ${summarize.primary.succeeded}/${total}`;

  if (summarize.fallback) {
    const fallbackName = describeLlmModelOutcome(
      summarize.fallback,
      summarize.fallback.succeeded,
    );
    line += `，fallback: ${fallbackName} ${summarize.fallback.succeeded}/${total}`;
  }
  if (summarize.failed > 0) {
    line += `，failed ${summarize.failed}`;
  }
  return line;
}

function formatTranslateLine(
  translate: DigestLlmModelsSnapshot["translate"],
): string | undefined {
  if (!translate || translate.requested <= 0) return undefined;
  const primarySucceeded =
    translate.primarySucceeded ??
    (translate.fallback
      ? translate.succeeded - translate.fallback.succeeded
      : translate.succeeded);
  const name = describeLlmModelOutcome(translate.model, primarySucceeded);
  // 沒有 fallback 紀錄時分子用 succeeded，舊信尾格式不變（PR #41）。
  if (!translate.fallback) {
    return `translate: ${name} ${translate.succeeded}/${translate.requested}`;
  }

  let line =
    `translate: ${name} ${primarySucceeded}/${translate.requested}` +
    `，fallback: ${describeLlmModelOutcome(translate.fallback, translate.fallback.succeeded)} ${translate.fallback.succeeded}/${translate.requested}`;
  if (translate.failed > 0) {
    line += `，failed ${translate.failed}`;
  }
  return line;
}
