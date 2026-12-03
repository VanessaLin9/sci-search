import { buildSourcePriorityById } from "../digest/selectFeatured.js";
import { loadSources } from "../config.js";
import { buildDigestSubject } from "../domain/life-science/email/subject.js";
import { isVisibleInDigest } from "../domain/life-science/email/visibility.js";
import type { ClassifiedPaper } from "../types.js";
import { loadEmailConfig } from "./config.js";
import { renderDigestHtml } from "./renderDigestHtml.js";
import { sendWithResend } from "./sendWithResend.js";
import type { DigestModelFooterSource } from "./digestModelFooter.js";

export type SendDigestEmailOptions = {
  reportDate: string;
  papers: ClassifiedPaper[];
  generatedAt?: string;
  dryRun?: boolean;
  modelFooter?: DigestModelFooterSource;
};

export type SendDigestEmailResult = {
  status: "sent" | "dry-run" | "skipped-empty";
  skipped?: "empty-digest";
  subject: string;
  to: string[];
  paperCount: number;
  emailId?: string;
  dryRun: boolean;
};

export async function sendDigestEmail(
  options: SendDigestEmailOptions,
  sendEmail: typeof sendWithResend = sendWithResend,
): Promise<SendDigestEmailResult> {
  const visibleCount = options.papers.filter(isVisibleInDigest).length;
  // Skip before validating credentials or rendering: an empty day needs no email service.
  if (visibleCount === 0) {
    return {
      status: "skipped-empty",
      skipped: "empty-digest",
      subject: "",
      to: [],
      paperCount: 0,
      dryRun: Boolean(options.dryRun),
    };
  }
  const config = loadEmailConfig();
  const subject = buildDigestSubject(
    options.reportDate,
    visibleCount,
    config.subjectPrefix,
  );
  const sources = await loadSources();
  const priorityBySourceId = buildSourcePriorityById(sources);
  const html = renderDigestHtml({
    reportDate: options.reportDate,
    papers: options.papers,
    generatedAt: options.generatedAt,
    priorityBySourceId,
    modelFooter: options.modelFooter,
  });

  if (options.dryRun) {
    return {
      status: "dry-run",
      subject,
      to: config.to,
      paperCount: visibleCount,
      dryRun: true,
    };
  }

  const { id } = await sendEmail(config, { subject, html });

  return {
    status: "sent",
    subject,
    to: config.to,
    paperCount: visibleCount,
    emailId: id,
    dryRun: false,
  };
}
