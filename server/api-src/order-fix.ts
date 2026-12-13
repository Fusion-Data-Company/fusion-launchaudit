/**
 * /api/order-fix: Fix & Verify tier endpoints, scoped to one paid order.
 *
 *   GET  ?session_id=cs_…&action=pack     the Agent Fix Pack (markdown download)
 *   GET  ?session_id=cs_…&action=history  verification runs, limits and the proof link
 *   POST { session_id }                    run "Verify my fixes" now (same grader, same URL)
 *
 * Same access model as /api/order-status and /api/order-report: the unguessable Stripe
 * session id is the key. Closed orders (payment_failed, refunded, disputed) get 410; any
 * tier other than "fix" gets 403. Run limits live in src/lib/fix-verify.ts.
 */
import { getSqlClient } from "../../src/lib/db.ts";
import { clientIp, consumeAttempt } from "../../src/lib/rate-limit.ts";
import { reconcilePaymentState } from "../../src/lib/payment-lifecycle.ts";
import { ensurePaidAuditsTable, getPaidAuditBySession } from "../../src/lib/paid-audits.ts";
import { orderPageUrl } from "../../src/lib/audit-delivery.ts";
import {
  ensureFixVerificationsTable, fixOrderGate, fixPackFilename, listVerifications, publicVerification,
  renderFixPack, runVerification, verificationSummary, type Grader,
} from "../../src/lib/fix-verify.ts";

type Req = { method?: string; headers?: Record<string, string | string[] | undefined>; query?: Record<string, string | string[] | undefined>; url?: string; body?: unknown };
type Res = { status: (n: number) => Res; setHeader?: (k: string, v: string) => void; json: (b: unknown) => void; end: (b?: Buffer | string) => void };

const SID = /^cs_[A-Za-z0-9_]{8,200}$/;

function queryParam(req: Req, name: string): string | undefined {
  let v = req.query?.[name];
  if (Array.isArray(v)) v = v[0];
  if (!v && req.url) v = new URL(req.url, "http://x").searchParams.get(name) ?? undefined;
  return v;
}

export function createOrderFixHandler(deps: { grader?: Grader } = {}) {
  return async function handler(req: Req, res: Res) {
    res.setHeader?.("cache-control", "private, no-store");
    const isPost = req.method === "POST";
    if (req.method !== "GET" && !isPost) { res.status(405).json({ error: "GET ?session_id=&action=pack|history, or POST { session_id } to verify." }); return; }
    const body = (req.body && typeof req.body === "object" ? req.body : {}) as { session_id?: unknown };
    const sid = isPost ? (typeof body.session_id === "string" ? body.session_id.trim() : "") : queryParam(req, "session_id") ?? "";
    const action = isPost ? "verify" : queryParam(req, "action") ?? "history";
    if (!SID.test(sid)) { res.status(400).json({ error: "Provide a valid session_id." }); return; }
    if (!isPost && action !== "pack" && action !== "history") { res.status(400).json({ error: "action must be \"pack\" or \"history\"." }); return; }
    if (isPost) {
      const rl = consumeAttempt({ scope: "order-fix-verify", key: clientIp(req.headers), limit: 20, windowMs: 10 * 60_000 });
      if (!rl.ok) { res.status(429).json({ error: `Too many attempts. Try again in ${rl.retryAfterSec}s.` }); return; }
    }

    const sql = await getSqlClient();
    if (!sql) { res.status(503).json({ error: "Fix & Verify is temporarily unavailable." }); return; }
    try {
      await ensurePaidAuditsTable(sql);
      await reconcilePaymentState(sql, sid);
      const row = await getPaidAuditBySession(sql, sid);
      const gate = fixOrderGate(row);
      if (!gate.ok) { res.status(gate.status).json({ error: gate.error }); return; }

      if (action === "pack") {
        const md = renderFixPack(gate.grade, { orderUrl: orderPageUrl(sid), reportedAt: row!.completed_at ? new Date(row!.completed_at).toISOString() : null, reportId: row!.id });
        res.setHeader?.("content-type", "text/markdown; charset=utf-8");
        res.setHeader?.("content-disposition", `attachment; filename="${fixPackFilename(gate.grade.url)}"`);
        res.status(200).end(md);
        return;
      }

      await ensureFixVerificationsTable(sql);
      if (action === "history") {
        res.status(200).json({ ok: true, ...verificationSummary(row!, await listVerifications(sql, row!.id)) });
        return;
      }

      const out = await runVerification(sql, row!, deps.grader);
      if (!out.ok) {
        if (out.retry_after_sec) res.setHeader?.("retry-after", String(out.retry_after_sec));
        res.status(out.status).json({ error: out.error, retry_after_sec: out.retry_after_sec ?? null });
        return;
      }
      res.status(200).json({ ok: true, run: publicVerification(out.run), ...verificationSummary(row!, await listVerifications(sql, row!.id)) });
    } catch (e) {
      res.status(500).json({ error: e instanceof Error ? e.message : "Fix & Verify request failed." });
    }
  };
}

export default createOrderFixHandler();
