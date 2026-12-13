/**
 * Fix & Verify tier ($299, tier id "fix"): fully automated, no person in the loop.
 *
 *   1. Agent Fix Pack: one markdown file generated from the order's own findings,
 *      using the same report workbench code as the developer repair brief
 *      (public/assets/report-tools.js), so the browser export and the paid pack never drift.
 *   2. Verify my fixes: re-runs the same site-wide grader (runDeepGrade) against the same
 *      target URL the order was graded on and diffs the result against the original grade by
 *      a stable finding key. Limits: 10 runs, 30 days from payment, 60 s between runs, one in
 *      flight. Every run is stored in audit_fix_verifications (db/migrations/011).
 *   3. Proof link: a run with no critical, high or medium findings left earns an opaque proof
 *      id that renders a small public page (site, date, before/after score, count fixed).
 *      No email, no findings text, not indexed.
 *
 * We never touch the buyer's code: their coding agent applies the fixes; we only re-check.
 */
import { randomBytes, randomUUID } from "node:crypto";
import type { SqlClient } from "./db.ts";
import type { Finding, GradeFailure, InstantGrade, Sev } from "./instant-grade.ts";
import { parseTargetUrl } from "./instant-grade.ts";
import type { DeepGrade } from "./deep-grade.ts";
import { runDeepGrade } from "./deep-grade.ts";
import { withAuditDeadline } from "./audit-deadline.ts";
import { isClosedPaymentStatus } from "./payment-lifecycle.ts";
import { fixVerificationsSchemaSql } from "./storage-contract.ts";
import type { PaidAuditRow } from "./paid-audits.ts";
import "../../public/assets/report-tools.js";

type ReportTools = {
  snapshot: (g: unknown, opts?: { reportId?: string; reportedAt?: string }) => unknown;
  fixPack: (d: unknown, opts?: { orderUrl?: string }) => string;
};
const tools = () => (globalThis as unknown as { AuditReportTools: ReportTools }).AuditReportTools;

export const FIX_TIER = "fix";
export const FIX_VERIFY_LIMITS = { maxRuns: 10, windowDays: 30, minSpacingSec: 60, staleRunMinutes: 10 } as const;

type OkGrade = (InstantGrade | DeepGrade) & { ok: true };

export function okGrade(value: unknown): OkGrade | null {
  const g = value as { ok?: unknown; findings?: unknown } | null;
  return g && g.ok === true && Array.isArray(g.findings) ? (g as OkGrade) : null;
}

// ---- Agent Fix Pack -----------------------------------------------------------

export function fixPackFilename(url: string): string {
  let host = url;
  try { host = new URL(url).host; } catch { /* keep */ }
  const safe = host.toLowerCase().replace(/[^a-z0-9.-]+/g, "-").replace(/^-+|-+$/g, "") || "site";
  return `launch-fix-${safe}.md`;
}

/** The markdown file a buyer hands to their coding agent. Never empty: zero findings says so plainly. */
export function renderFixPack(grade: OkGrade, opts: { orderUrl?: string; reportedAt?: string | null; reportId?: string } = {}): string {
  const t = tools();
  const snap = t.snapshot(grade, { reportId: opts.reportId ?? "", reportedAt: opts.reportedAt ?? "" });
  return t.fixPack(snap, { orderUrl: opts.orderUrl });
}

// ---- Diff ---------------------------------------------------------------------

/**
 * Stable identity for a finding across runs. Titles carry counts ("3 broken internal links"
 * vs "1 broken internal link"), so numbers and simple plurals are normalised away; the
 * category keeps two same-titled checks in different areas apart.
 */
export function findingKey(f: Pick<Finding, "category" | "title">): string {
  const norm = (s: string) => String(s || "").toLowerCase()
    .replace(/\d+(?:\.\d+)?/g, "#")
    .replace(/[^a-z0-9#]+/g, " ")
    .split(" ").filter(Boolean)
    .map((w) => (w.length > 3 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w))
    .join(" ");
  return `${norm(f.category)}::${norm(f.title)}`;
}

export type DiffFinding = { key: string; severity: Sev; category: string; title: string; state: "fixed" | "open" };
export type VerificationDiff = {
  score_before: number;
  score_after: number;
  score_delta: number;
  findings: DiffFinding[];
  new_findings: Array<{ key: string; severity: Sev; category: string; title: string }>;
  counts: { fixed: number; still_open: number; new: number };
  remaining_blocking: number;
};

const RANK: Record<Sev, number> = { critical: 0, high: 1, medium: 2, low: 3 };
const BLOCKING: Sev[] = ["critical", "high", "medium"];

export function diffGrades(before: OkGrade, after: OkGrade): VerificationDiff {
  const afterByKey = new Map<string, number>();
  for (const f of after.findings) afterByKey.set(findingKey(f), (afterByKey.get(findingKey(f)) ?? 0) + 1);
  const beforeKeys = new Set<string>();
  const findings: DiffFinding[] = before.findings.slice()
    .sort((a, b) => RANK[a.severity] - RANK[b.severity])
    .map((f) => {
      const key = findingKey(f);
      beforeKeys.add(key);
      const left = afterByKey.get(key) ?? 0;
      if (left > 0) afterByKey.set(key, left - 1);
      return { key, severity: f.severity, category: f.category, title: f.title, state: left > 0 ? "open" : "fixed" };
    });
  const new_findings = after.findings
    .filter((f) => !beforeKeys.has(findingKey(f)))
    .sort((a, b) => RANK[a.severity] - RANK[b.severity])
    .map((f) => ({ key: findingKey(f), severity: f.severity, category: f.category, title: f.title }));
  const fixed = findings.filter((f) => f.state === "fixed").length;
  return {
    score_before: before.score,
    score_after: after.score,
    score_delta: after.score - before.score,
    findings,
    new_findings,
    counts: { fixed, still_open: findings.length - fixed, new: new_findings.length },
    remaining_blocking: after.findings.filter((f) => BLOCKING.includes(f.severity)).length,
  };
}

/** A proof page is earned only when no critical, high or medium finding is left. */
export function proofEligible(grade: { findings: Array<{ severity: Sev }> }): boolean {
  return !grade.findings.some((f) => BLOCKING.includes(f.severity));
}

// ---- Storage ------------------------------------------------------------------

export type VerificationRow = {
  id: string;
  order_id: string;
  run_number: number;
  status: "running" | "done" | "failed";
  started_at: string;
  finished_at: string | null;
  grade_json: OkGrade | null;
  diff_json: VerificationDiff | null;
  error: string | null;
  proof_id: string | null;
};

export async function ensureFixVerificationsTable(sql: SqlClient): Promise<void> {
  for (const stmt of fixVerificationsSchemaSql.split(";").map((s) => s.trim()).filter(Boolean)) await sql(stmt);
}

export async function listVerifications(sql: SqlClient, orderId: string): Promise<VerificationRow[]> {
  return (await sql(`select * from audit_fix_verifications where order_id=$1 order by run_number asc`, [orderId])) as VerificationRow[];
}

// ---- Eligibility --------------------------------------------------------------

export type Refusal = { ok: false; status: number; error: string; retry_after_sec?: number };

function iso(v: unknown): number { return new Date(v as string).getTime(); }

/** Order-level gate shared by the Fix Pack download and verification. */
export function fixOrderGate(row: PaidAuditRow | null): { ok: true; grade: OkGrade } | Refusal {
  if (!row) return { ok: false, status: 404, error: "No order for that session id." };
  if (isClosedPaymentStatus(row.status)) return { ok: false, status: 410, error: `This order was ${row.status}; Fix & Verify is no longer available on it.` };
  if (row.tier !== FIX_TIER) return { ok: false, status: 403, error: "Fix & Verify is not part of this order's tier." };
  const grade = row.status === "delivered" ? okGrade(row.grade_json) : null;
  if (!grade) return { ok: false, status: 409, error: "The audit report is not ready yet. This page updates itself; try again once the report shows." };
  return { ok: true, grade };
}

/** Pure: may another verification run start now? `runs` is every stored run for the order. */
export function checkVerifyAllowed(row: PaidAuditRow, runs: Array<Pick<VerificationRow, "status" | "started_at">>, now = Date.now()): { ok: true } | Refusal {
  const gate = fixOrderGate(row);
  if (!gate.ok) return gate;
  const paid = iso((row as PaidAuditRow & { paid_at?: string | null }).paid_at ?? row.created_at);
  if (!Number.isFinite(paid) || now - paid > FIX_VERIFY_LIMITS.windowDays * 86400_000)
    return { ok: false, status: 403, error: `Verification runs are available for ${FIX_VERIFY_LIMITS.windowDays} days after payment, and that window has closed.` };
  const staleBefore = now - FIX_VERIFY_LIMITS.staleRunMinutes * 60_000;
  if (runs.some((r) => r.status === "running" && iso(r.started_at) > staleBefore))
    return { ok: false, status: 409, error: "A verification run is already in progress. It takes about a minute; this page shows the result when it lands." };
  if (runs.length >= FIX_VERIFY_LIMITS.maxRuns)
    return { ok: false, status: 403, error: `All ${FIX_VERIFY_LIMITS.maxRuns} verification runs on this order have been used.` };
  const last = runs.reduce((m, r) => Math.max(m, iso(r.started_at)), 0);
  const wait = Math.ceil((last + FIX_VERIFY_LIMITS.minSpacingSec * 1000 - now) / 1000);
  if (last && wait > 0) return { ok: false, status: 429, error: `Runs are spaced at least ${FIX_VERIFY_LIMITS.minSpacingSec} seconds apart. Try again in ${wait}s.`, retry_after_sec: wait };
  return { ok: true };
}

// ---- Run ----------------------------------------------------------------------

export type Grader = (url: URL) => Promise<DeepGrade | GradeFailure>;
const defaultGrader: Grader = (url) => withAuditDeadline(runDeepGrade(url));

function newProofId(): string { return "pf_" + randomBytes(18).toString("base64url"); }

/**
 * Claim a run slot (database-fenced: one running row per order, unique run numbers, limits
 * re-checked inside the insert), grade the same target, store the diff, and mint a proof id
 * when nothing critical, high or medium remains.
 */
export async function runVerification(sql: SqlClient, row: PaidAuditRow, grader: Grader = defaultGrader, now = Date.now()):
  Promise<{ ok: true; run: VerificationRow } | Refusal> {
  await ensureFixVerificationsTable(sql);
  // Release a run whose function died before it could record an outcome.
  await sql(`update audit_fix_verifications set status='failed', finished_at=now(), error='The run did not finish in time. It still counts as an attempt.'
    where order_id=$1 and status='running' and started_at < now() - ($2 || ' minutes')::interval`, [row.id, String(FIX_VERIFY_LIMITS.staleRunMinutes)]);
  const runs = await listVerifications(sql, row.id);
  const allowed = checkVerifyAllowed(row, runs, now);
  if (!allowed.ok) return allowed;
  const original = okGrade(row.grade_json)!;
  const id = "fv_" + randomUUID().replace(/-/g, "").slice(0, 20);
  let claimed: Record<string, unknown>[] = [];
  try {
    claimed = await sql(`insert into audit_fix_verifications (id, order_id, run_number, status)
      select $1, $2, coalesce(max(run_number), 0) + 1, 'running' from audit_fix_verifications where order_id=$2
      having count(*) < $3
        and coalesce(max(started_at), 'epoch'::timestamptz) < now() - ($4 || ' seconds')::interval
        and count(*) filter (where status='running') = 0
      returning *`, [id, row.id, FIX_VERIFY_LIMITS.maxRuns, String(FIX_VERIFY_LIMITS.minSpacingSec)]);
  } catch {
    claimed = []; // unique (order_id, run_number) or the one-running index lost a race
  }
  if (!claimed.length) return { ok: false, status: 409, error: "Another verification run just started. This page shows its result when it lands." };

  const parsed = parseTargetUrl(row.target_url);
  let result: DeepGrade | GradeFailure;
  try {
    result = parsed.ok ? await grader(parsed.url) : { ok: false, status: 400, error: parsed.error };
  } catch (e) {
    result = { ok: false, status: 500, error: e instanceof Error ? e.message : "The verification run failed." };
  }
  if (result.ok) {
    const diff = diffGrades(original, result as OkGrade);
    const proof = proofEligible(result) ? newProofId() : null;
    await sql(`update audit_fix_verifications set status='done', finished_at=now(), grade_json=$2::jsonb, diff_json=$3::jsonb, proof_id=$4
      where id=$1 and status='running'`, [id, JSON.stringify(result), JSON.stringify(diff), proof]);
  } else {
    await sql(`update audit_fix_verifications set status='failed', finished_at=now(), error=$2 where id=$1 and status='running'`,
      [id, result.error || "The verification run failed."]);
  }
  const run = (await sql(`select * from audit_fix_verifications where id=$1`, [id]))[0] as VerificationRow;
  return { ok: true, run };
}

// ---- Public projections -------------------------------------------------------

export function proofPath(proofId: string): string { return `/proof/${proofId}`; }

/** What the order page sees for one run. No raw grade blob; the diff carries what the UI needs. */
export function publicVerification(run: VerificationRow) {
  return {
    run_number: run.run_number,
    status: run.status,
    started_at: run.started_at,
    finished_at: run.finished_at,
    error: run.status === "failed" ? run.error : null,
    diff: run.status === "done" ? run.diff_json : null,
    proof_url: run.status === "done" && run.proof_id ? proofPath(run.proof_id) : null,
  };
}

export function verificationSummary(row: PaidAuditRow, runs: VerificationRow[], now = Date.now()) {
  const paid = iso((row as PaidAuditRow & { paid_at?: string | null }).paid_at ?? row.created_at);
  const closesAt = Number.isFinite(paid) ? new Date(paid + FIX_VERIFY_LIMITS.windowDays * 86400_000).toISOString() : null;
  const allowed = checkVerifyAllowed(row, runs, now);
  const proof = [...runs].reverse().find((r) => r.status === "done" && r.proof_id);
  return {
    limits: { max_runs: FIX_VERIFY_LIMITS.maxRuns, window_days: FIX_VERIFY_LIMITS.windowDays, min_spacing_sec: FIX_VERIFY_LIMITS.minSpacingSec },
    runs_used: runs.length,
    runs_left: Math.max(0, FIX_VERIFY_LIMITS.maxRuns - runs.length),
    window_closes_at: closesAt,
    can_verify: allowed.ok,
    blocked_reason: allowed.ok ? null : allowed.error,
    retry_after_sec: allowed.ok ? null : allowed.retry_after_sec ?? null,
    proof_url: proof ? proofPath(proof.proof_id!) : null,
    runs: runs.map(publicVerification).reverse(),
  };
}

export type ProofView = { site: string; verified_at: string; score_before: number; score_after: number; fixed: number };

/** Public proof data by opaque id. Closed (refunded/disputed/failed) orders stop serving it. */
export async function getProof(sql: SqlClient, proofId: string): Promise<ProofView | null> {
  if (!/^pf_[A-Za-z0-9_-]{16,64}$/.test(proofId)) return null;
  await ensureFixVerificationsTable(sql);
  const rows = await sql(`select v.finished_at, v.diff_json, v.grade_json, a.target_url, a.status as order_status, a.tier
    from audit_fix_verifications v join paid_audits a on a.id=v.order_id
    where v.proof_id=$1 and v.status='done' limit 1`, [proofId]);
  const r = rows[0] as { finished_at: string; diff_json: VerificationDiff; grade_json: OkGrade; target_url: string; order_status: string; tier: string } | undefined;
  if (!r || isClosedPaymentStatus(r.order_status) || r.tier !== FIX_TIER) return null;
  let site = r.target_url;
  try { site = new URL(r.grade_json?.url || r.target_url).host; } catch { /* keep */ }
  return {
    site,
    verified_at: new Date(r.finished_at).toISOString(),
    score_before: r.diff_json.score_before,
    score_after: r.diff_json.score_after,
    fixed: r.diff_json.counts.fixed,
  };
}
