-- Fix & Verify ($299, tier 'fix'): every "Verify my fixes" re-audit run, keyed to the paid order.
-- Limits (10 runs, 30 days, 60 s spacing, one in flight) are enforced in src/lib/fix-verify.ts;
-- the unique run number and the one-running partial index fence concurrent requests.
-- Applied idempotently at runtime by ensureFixVerificationsTable; this file is the migration of record.
create table if not exists audit_fix_verifications (
  id text primary key,
  order_id text not null references paid_audits(id),
  run_number integer not null check (run_number between 1 and 10),
  status text not null default 'running' check (status in ('running','done','failed')),
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  grade_json jsonb,
  diff_json jsonb,
  error text,
  proof_id text unique,
  unique (order_id, run_number)
);
create unique index if not exists audit_fix_verifications_one_running on audit_fix_verifications (order_id) where status = 'running';
create index if not exists audit_fix_verifications_order_idx on audit_fix_verifications (order_id, started_at desc);
