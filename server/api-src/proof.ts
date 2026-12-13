/**
 * /proof/<id> (rewritten to /api/proof?id=<id>): the public Fix & Verify proof page.
 * Shows only the site, the date verified, the before and after score and how many findings
 * were fixed. No email, no findings text, no order ids. Not indexed (X-Robots-Tag, meta
 * robots, and robots.txt Disallow: /proof/). ?format=json returns the same data as JSON.
 * A proof stops being served once its order is refunded, disputed or failed.
 */
import { getSqlClient } from "../../src/lib/db.ts";
import { ensurePaidAuditsTable } from "../../src/lib/paid-audits.ts";
import { getProof, type ProofView } from "../../src/lib/fix-verify.ts";

type Req = { method?: string; query?: Record<string, string | string[] | undefined>; url?: string };
type Res = { status: (n: number) => Res; setHeader?: (k: string, v: string) => void; json: (b: unknown) => void; end: (b?: Buffer | string) => void };

function esc(s: unknown): string {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
}

function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="UTF-8" /><meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${esc(title)}</title><meta name="robots" content="noindex, nofollow" /><meta name="color-scheme" content="dark" />
<link rel="icon" href="/favicon-32.png" type="image/png" />
<style>
  body{margin:0;background:#08080C;color:#F5F6FB;font-family:Inter,system-ui,sans-serif;line-height:1.55;-webkit-font-smoothing:antialiased;}
  .wrap{max-width:640px;margin:0 auto;padding:48px 22px 80px;}
  .brand{display:flex;align-items:center;gap:10px;color:#F5F6FB;text-decoration:none;font-weight:700;margin-bottom:36px;}
  .brand img{height:26px;}
  .kicker{display:inline-block;font-family:ui-monospace,Menlo,monospace;font-size:11px;font-weight:600;letter-spacing:.14em;text-transform:uppercase;color:#CFD3FF;padding:5px 12px;border-radius:999px;border:1px solid rgba(201,206,219,.17);margin-bottom:14px;}
  h1{font-size:clamp(26px,4.4vw,36px);letter-spacing:-.02em;line-height:1.15;margin:0 0 10px;word-break:break-word;}
  p{color:#C8CBD8;margin:0 0 18px;}
  .card{border-radius:16px;background:#101017;box-shadow:inset 0 0 0 1px rgba(201,206,219,.10);padding:22px;margin:22px 0;}
  .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:12px;}
  .cell{border-radius:11px;background:#17171F;box-shadow:inset 0 0 0 1px rgba(201,206,219,.10);padding:14px;}
  .v{font-family:ui-monospace,Menlo,monospace;font-size:26px;font-weight:700;line-height:1.1;}
  .k{font-size:11px;letter-spacing:.09em;text-transform:uppercase;color:#9DA1B2;margin-top:6px;}
  .ok{color:#4ECB8A;}
  .fine{font-size:12.5px;color:#9DA1B2;}
  a{color:#CFD3FF;}
</style></head><body><div class="wrap">
<a class="brand" href="/"><img src="/logo-80-20.png" alt="80/20" /><span>Launch Audit</span></a>
${body}
</div></body></html>`;
}

export function renderProofPage(p: ProofView): string {
  const date = p.verified_at.slice(0, 10);
  return page(`${p.site} verified - 80/20 Launch Audit`, `<div class="kicker">Fix &amp; Verify proof</div>
<h1><span class="ok">&#10003;</span> ${esc(p.site)}</h1>
<p>Re-audited on ${esc(date)} with the same automated site-wide URL audit that produced the original report. No critical, high or medium findings remained.</p>
<div class="card"><div class="grid">
  <div class="cell"><div class="v">${esc(p.score_before)}</div><div class="k">Score before</div></div>
  <div class="cell"><div class="v ok">${esc(p.score_after)}</div><div class="k">Score after</div></div>
  <div class="cell"><div class="v">${esc(p.fixed)}</div><div class="k">Findings fixed</div></div>
  <div class="cell"><div class="v">${esc(date)}</div><div class="k">Date verified</div></div>
</div></div>
<p class="fine">This proof covers URL-level checks on public pages (headers, TLS, exposed files, accessibility basics, SEO and launch blockers and more). It does not test signed-in workflows, payments or authorization. <a href="/">About 80/20 Launch Audit</a>.</p>`);
}

export default async function handler(req: Req, res: Res) {
  res.setHeader?.("x-robots-tag", "noindex, nofollow");
  if (req.method !== "GET") { res.status(405).json({ error: "GET /proof/<id>" }); return; }
  let id = req.query?.id; if (Array.isArray(id)) id = id[0];
  let format = req.query?.format; if (Array.isArray(format)) format = format[0];
  if (req.url) {
    const sp = new URL(req.url, "http://x").searchParams;
    id = id || (sp.get("id") ?? undefined);
    format = format || (sp.get("format") ?? undefined);
  }
  const json = format === "json";
  const notFound = () => {
    res.setHeader?.("cache-control", "no-store");
    if (json) { res.status(404).json({ error: "No proof at this link." }); return; }
    res.setHeader?.("content-type", "text/html; charset=utf-8");
    res.status(404).end(page("Proof not found - 80/20 Launch Audit", `<h1>No proof at this link.</h1><p>The link may be mistyped, or the order it belonged to is closed.</p><p><a href="/">80/20 Launch Audit</a></p>`));
  };
  if (!id || !/^pf_[A-Za-z0-9_-]{16,64}$/.test(id)) { notFound(); return; }
  const sql = await getSqlClient();
  if (!sql) { res.setHeader?.("cache-control", "no-store"); res.status(503).json({ error: "Proof pages are temporarily unavailable." }); return; }
  try {
    await ensurePaidAuditsTable(sql);
    const proof = await getProof(sql, id);
    if (!proof) { notFound(); return; }
    // Short cache: a refund or dispute must take the proof down promptly.
    res.setHeader?.("cache-control", "public, max-age=60");
    if (json) { res.status(200).json({ ok: true, ...proof }); return; }
    res.setHeader?.("content-type", "text/html; charset=utf-8");
    res.status(200).end(renderProofPage(proof));
  } catch (e) {
    res.setHeader?.("cache-control", "no-store");
    res.status(500).json({ error: e instanceof Error ? e.message : "Could not load the proof." });
  }
}
