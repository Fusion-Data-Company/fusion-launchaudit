/**
 * Delivery of a graded paid audit: render the PDF, park a durable copy in Vercel
 * Blob (optional private backup), and email the buyer with the PDF attached. Runs right after
 * the grade lands, inside the same serverless invocation, and is idempotent on
 * the row: a second call after a successful send does nothing.
 *
 * Every outcome is recorded in paid_audits.delivery_json so the success page,
 * the operator and STATUS.md can all say exactly what happened:
 *   email.status = "sent" | "skipped" (no SMTP configured) | "error"
 *
 * Customer links always use the payment-guarded PDF route, regenerated from
 * grade_json. Optional Blob copies are private and never customer-facing links.
 * Legacy Blob metadata is retained for operator cleanup, not redistributed.
 */
import { randomUUID } from "node:crypto";
import type { SqlClient } from "./db.ts";
import type { DeepGrade } from "./deep-grade.ts";
import type { InstantGrade } from "./instant-grade.ts";
import { sendMail } from "./mailer.ts";
import { formatUsd, tierInfo } from "./checkout-input.ts";
import { renderAuditReportPdf, reportFilename } from "./audit-report-pdf.ts";
import type { PaidAuditRow } from "./paid-audits.ts";
import { handsOnState } from './hands-on-work.ts';

export const SITE_URL = (process.env.PUBLIC_SITE_URL || "https://80-20.dev").replace(/\/$/, "");

export type DeliveryRecord = {
  attempt?: { token: string; state: "preparing" | "sending" | "done" | "retryable" | "uncertain"; started_at: string };
  delivered_at: string;
  pdf_bytes: number;
  blob: { url: string; pathname: string } | null;
  email: { status: "sent" | "skipped" | "error"; detail: string | null; to: string; at: string; subject: string; preview: string; captured?: string | null; provider_message_id?: string | null };
  hands_on: { required: boolean; status: "not_applicable" | "pending_scope" | "scoped" | "report_delivered" | "complete" | "scheduled_by_email" } ;
};

type OkGrade = (InstantGrade | DeepGrade) & { ok: true };

function hostOf(url: string): string { try { return new URL(url).host; } catch { return url; } }

export function orderPageUrl(sessionId: string): string {
  return `${SITE_URL}/order/success?session_id=${encodeURIComponent(sessionId)}`;
}
export function orderReportRouteUrl(sessionId: string): string {
  return `${SITE_URL}/api/order-report?session_id=${encodeURIComponent(sessionId)}`;
}

/** Fix & Verify: the Agent Fix Pack download, guarded by the same session id as the order page. */
export function orderFixPackUrl(sessionId: string): string {
  return `${SITE_URL}/api/order-fix?session_id=${encodeURIComponent(sessionId)}&action=pack`;
}

const BAND_LABEL: Record<string, string> = { green: "URL checks clear", yellow: "needs work", red: "not ready" };

/** Plain-text email body. Plain hyphens, straight quotes, no filler. */
export function deliveryEmail(row: PaidAuditRow, grade: OkGrade, links: { report: string; page: string }): { subject: string; text: string } {
  const info = tierInfo(row.tier);
  const host = hostOf(grade.url);
  const top = grade.findings.slice(0, 5).map((f, i) => `${i + 1}. [${f.severity.toUpperCase()}] ${f.title}`).join("\n");
  const pages = "pages_scanned" in grade ? grade.pages_scanned : 1;
  const work = row.delivery_json?.hands_on?.status;
  const next = work === 'complete' ? 'Your hands-on work is recorded as complete. Reply if you need help with the delivered findings.'
    : work === 'report_delivered' ? 'Your hands-on report is delivered. The Pro walkthrough and re-audit remain tracked separately until completed.'
    : work === 'scoped' ? 'Your hands-on scope is confirmed. The separately delivered browser report follows the agreed scope schedule.'
    : info.next;
  const lines = [
    `Hi,`,
    ``,
    info.handsOn ? `Your automated URL report for ${grade.url} is ready.`
      : `Your ${info.label} audit of ${grade.url} is finished.`,
    ``,
    `Score: ${grade.score}/100 (${BAND_LABEL[grade.band] ?? grade.band}). ${grade.summary}`,
    `Pages scanned: ${pages}. Checks passed: ${grade.passed}. Findings: ${grade.findings.length}.`,
    `This automated URL report does not verify signed-in workflows, payments, or authorization. Hands-on work, when included, is delivered separately.`,
    ``,
    grade.findings.length ? `Top findings:\n${top}` : `No findings at the URL level. Every check that can be answered from outside the app came back clean.`,
    ``,
    `The full report is attached as a PDF and also lives here:`,
    links.report,
    ``,
    `Your order page keeps working and re-renders the report any time:`,
    links.page,
    ``,
    ...(row.tier === "fix" ? [
      `Your Agent Fix Pack (one markdown file for Claude Code, Cursor or Codex, ordered worst first):`,
      orderFixPackUrl(row.stripe_session_id),
      ``,
    ] : []),
    info.handsOn
      ? `What happens next: ${next}`
      : row.tier === "fix"
        ? `What happens next: hand the Fix Pack to your coding agent. We do not touch your code; your agent applies the fixes. Once they are live, open your order page and press Verify my fixes: we re-run the same audit and mark every finding Fixed or Still open. You have up to 10 verification runs within 30 days of payment, and a shareable proof page once no critical, high or medium issues remain.`
        : `What happens next: nothing you need to do. If we could not read part of the site, the report says so plainly rather than guessing.`,
    ``,
    `Order: ${row.id}, ${info.label}, ${formatUsd(row.amount_cents)}, site ${host}.`,
    ``,
    `Questions? Reply to this email or write to rob@fusiondataco.com.`,
    ``,
    `Rob Yeager`,
    `Fusion Data Company`,
    `80/20 Launch Audit - https://80-20.dev`,
  ];
  return { subject: `Your 80/20 Launch Audit report: ${host} scored ${grade.score}/100`, text: lines.join("\n") };
}

async function uploadPdf(row: PaidAuditRow, host: string, pdf: Buffer): Promise<{ url: string; pathname: string } | null> {
  const token = process.env.BLOB_READ_WRITE_TOKEN;
  if (!token) return null;
  try {
    const blob = await import("@vercel/blob");
    const pathname = `launchaudit/orders/${row.id}/${reportFilename(host)}`;
    // Never create an unguarded public copy of a paid report. An incompatible
    // store rejects this optional backup; the guarded PDF route still works.
    const r = await blob.put(pathname, pdf, { access: "private", addRandomSuffix: true, contentType: "application/pdf", token });
    return { url: r.url, pathname: r.pathname };
  } catch {
    return null;
  }
}

/** Only pre-send work or a definite rejection can retry automatically. SMTP uncertainty stays held. */
export const DELIVERY_RECOVERY_PREDICATE = `status = 'delivered' and delivered_email_at is null
  and coalesce(delivery_json->'email'->>'status','') <> 'sent'
  and (delivery_json is null
    or (delivery_json->'attempt'->>'state' in ('preparing','retryable')
      and (delivery_json->'attempt'->>'started_at')::timestamptz < now() - interval '10 minutes')
    or (delivery_json->'attempt' is null and delivery_json->'email'->>'status' = 'skipped'))`;

/** Read-only operator queue: never release these records automatically. */
export const DELIVERY_ATTENTION_PREDICATE = `status = 'delivered' and (
  delivery_json->'attempt'->>'state' = 'uncertain'
  or (delivery_json->'attempt'->>'state' = 'sending'
    and (delivery_json->'attempt'->>'started_at')::timestamptz < now() - interval '10 minutes')
  or (delivery_json->'attempt' is null and delivery_json->'email'->>'status' = 'error'))`;

type DeliveryDependencies = { send?: typeof sendMail; upload?: typeof uploadPdf };
function definitelyRejected(error: string): boolean {
  const rejection = /^SMTP step (\d+) expected \d+, got: [45]\d\d(?:[ -]|$)/.exec(error);
  // Step 9 is QUIT: DATA was already accepted, so its failure must never resend.
  return Boolean(rejection && Number(rejection[1]) <= 8)
    || /^Gmail authorization (rejected|unavailable)/.test(error)
    || /^Gmail send rejected: HTTP 4\d\d\./.test(error)
    || /^(MONITOR_SMTP_URL is not a valid URL|Only smtps:\/\/)/.test(error);
}

export type UrlRequestRecord = {
  token: string;
  state: 'preparing' | 'sending' | 'done' | 'retryable' | 'uncertain';
  started_at: string;
  provider_message_id?: string | null;
  detail?: string | null;
};

export const URL_RECEIPT_RECOVERY_PREDICATE = `status = 'awaiting_url' and (
  url_request_json is null or (url_request_json->>'state' in ('preparing','retryable')
    and (url_request_json->>'started_at')::timestamptz < now() - interval '10 minutes'))`;

/** Preserve the order link when checkout happened before a target was named.
 * Its separate receipt cannot suppress the later PDF delivery. */
export async function sendOrderUrlReceipt(sql: SqlClient, row: PaidAuditRow,
  deps: Pick<DeliveryDependencies, 'send'> = {}): Promise<PaidAuditRow> {
  if (row.status !== 'awaiting_url') return row;
  const record: UrlRequestRecord = {token: randomUUID(), state: 'preparing', started_at: new Date().toISOString()};
  const current = async () => ((await sql('select * from paid_audits where id=$1', [row.id]))[0] as PaidAuditRow) ?? row;
  const claim = await sql(`update paid_audits set url_request_json=$2::jsonb
    where id=$1 and ${URL_RECEIPT_RECOVERY_PREDICATE} returning *`, [row.id, JSON.stringify(record)]);
  if (!claim.length) return current();
  row = claim[0] as PaidAuditRow;
  const info = tierInfo(row.tier);
  record.state = 'sending';
  const sending = await sql(`update paid_audits set url_request_json=$2::jsonb
    where id=$1 and status='awaiting_url' and url_request_json->>'token'=$3 returning id`,
    [row.id, JSON.stringify(record), record.token]);
  if (!sending.length) return current();
  try {
    const sent = await (deps.send ?? sendMail)({to: row.email,
      subject: 'Your 80/20 order is saved: add your website to begin',
      text: `Hi,\n\nYour ${info.label} payment of ${formatUsd(row.amount_cents)} is confirmed.\n\n` +
        `One step remains: tell us which website to audit. Your audit has not started yet.\n\n` +
        `Open your saved order, enter your website, and start the audit:\n${orderPageUrl(row.stripe_session_id)}\n\n` +
        `After you submit it, the automated report runs even if you close the page. We will email the PDF when it is ready.\n\n` +
        `Included: ${info.includes}\n${info.handsOn ? 'After you submit your site, we will email within one business day to confirm the hands-on scope and arrange any test access.\n' : ''}\n` +
        `Keep this private order link for your records. Questions? Reply to this email.\n\nRob Yeager\nFusion Data Company\n80/20 Launch Audit`,
    });
    record.state = 'ok' in sent ? (sent.ok ? 'done' : definitelyRejected(sent.error) ? 'retryable' : 'uncertain') : 'retryable';
    record.detail = 'ok' in sent ? (sent.ok ? null : sent.error) : sent.skipped;
    record.provider_message_id = 'ok' in sent && sent.ok ? sent.id ?? null : null;
  } catch {
    record.state = 'uncertain';
    record.detail = 'Email acceptance is unconfirmed. Check the sender before retrying.';
  }
  // Record acceptance even if the buyer submitted the URL while mail was sending.
  await sql(`update paid_audits set url_request_json=$2::jsonb
    where id=$1 and url_request_json->>'token'=$3`, [row.id, JSON.stringify(record), record.token]);
  return current();
}

export async function deliverPaidAudit(sql: SqlClient, row: PaidAuditRow, deps: DeliveryDependencies = {}): Promise<PaidAuditRow> {
  if (row.status !== "delivered") return row;
  const grade = row.grade_json && "ok" in row.grade_json && row.grade_json.ok ? (row.grade_json as OkGrade) : null;
  if (!grade) return row;
  const token = randomUUID();
  const at = new Date().toISOString();
  const routeUrl = orderReportRouteUrl(row.stripe_session_id);
  const info = tierInfo(row.tier);
  const record: DeliveryRecord = {
    attempt: { token, state: 'preparing', started_at: at }, delivered_at: at, pdf_bytes: 0, blob: row.delivery_json?.blob ?? null,
    email: { status: 'skipped', detail: 'Preparing report delivery.', to: row.email, at, subject: '', preview: '' },
    hands_on: { required: info.handsOn, status: info.handsOn ? await handsOnState(sql,row.id) : 'not_applicable' },
  };
  // Persist the regenerable PDF link and claim before upload/render/mail. A crash cannot hide the report.
  const claimed = await sql(`update paid_audits set report_url=$2, report_pdf_url=$2,
    delivery_json=$3::jsonb where id=$1 and ${DELIVERY_RECOVERY_PREDICATE} returning *`,
    [row.id, routeUrl, JSON.stringify(record)]);
  if (!claimed.length) return ((await sql('select * from paid_audits where id=$1', [row.id]))[0] as PaidAuditRow) ?? row;
  row = claimed[0] as PaidAuditRow;
  const host = hostOf(grade.url);
  const pdf = renderAuditReportPdf({
    grade,
    order: { id: row.id, tier: row.tier, tierLabel: info.label, amountCents: row.amount_cents, email: row.email, targetUrl: row.target_url, createdAt: row.created_at, completedAt: row.completed_at, includes: info.includes, next: info.next, handsOn: info.handsOn },
    links: { page: orderPageUrl(row.stripe_session_id), report: routeUrl },
  });
  const blob = record.blob ?? await (deps.upload ?? uploadPdf)(row, host, pdf);
  // Neither private storage URLs nor legacy public copies may bypass payment checks.
  const reportUrl = routeUrl;
  const mail = deliveryEmail(row, grade, { report: reportUrl, page: orderPageUrl(row.stripe_session_id) });
  record.pdf_bytes = pdf.length; record.blob = blob;
  record.attempt!.state = 'sending';
  record.email = { status: 'error', detail: 'Email acceptance is unconfirmed. Hold for operator review; do not resend automatically.', to: row.email, at, subject: mail.subject, preview: mail.text.slice(0,900) };
  const sending = await sql(`update paid_audits set report_url=$2, delivery_json=$3::jsonb
    where id=$1 and status='delivered' and delivery_json->'attempt'->>'token'=$4 returning id`,
    [row.id, reportUrl, JSON.stringify(record), token]);
  if (sending.length) {
    try {
      const sent = await (deps.send ?? sendMail)({ to: row.email, subject: mail.subject, text: mail.text, attachments: [{ filename: reportFilename(host), contentType: 'application/pdf', content: pdf }] });
      record.email.status = 'ok' in sent ? (sent.ok ? 'sent' : 'error') : 'skipped';
      record.email.detail = 'ok' in sent ? (sent.ok ? null : sent.error) : sent.skipped;
      record.email.captured = sent.captured ?? null;
      record.email.provider_message_id = 'ok' in sent && sent.ok ? sent.id ?? null : null;
      record.attempt!.state = 'ok' in sent ? (sent.ok ? 'done' : definitelyRejected(sent.error) ? 'retryable' : 'uncertain') : 'retryable';
    } catch {
      record.attempt!.state = 'uncertain';
    }
    await sql(`update paid_audits set delivery_json=$2::jsonb,
      delivered_email_at=case when $3::boolean then now() else delivered_email_at end
      where id=$1 and status='delivered' and delivery_json->'attempt'->>'token'=$4`,
      [row.id, JSON.stringify(record), record.email.status === 'sent', token]);
  }
  return ((await sql('select * from paid_audits where id=$1', [row.id]))[0] as PaidAuditRow) ?? row;
}
