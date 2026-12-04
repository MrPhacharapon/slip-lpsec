import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createClient } from "@supabase/supabase-js";
import { hashPeriodReader } from "../src/lib/server/payroll-stats-hash.ts";
import { startMockSupabase, setMockState, getMockUsageStats } from "./mock-supabase-server.mjs";

test("hashPeriodReader produces deterministic 64-hex HMAC scoped to period without leaking account", () => {
  const prevSecret = process.env.PAYROLL_RATE_LIMIT_SECRET;
  try {
    process.env.PAYROLL_RATE_LIMIT_SECRET = "synthetic-rate-limit-key-for-CI-not-production-2026";
    const sentinel = "1234567890";
    const h1 = hashPeriodReader("พฤศจิกายน", "2569", sentinel);
    const h2 = hashPeriodReader("พฤศจิกายน", "2569", sentinel);
    const hOtherMonth = hashPeriodReader("ตุลาคม", "2569", sentinel);
    const hOtherAccount = hashPeriodReader("พฤศจิกายน", "2569", "0987654321");

    assert.match(String(h1), /^[0-9a-f]{64}$/);
    assert.equal(h1, h2);
    assert.notEqual(h1, hOtherMonth, "reader digest must differ across months");
    assert.notEqual(h1, hOtherAccount, "reader digest must differ across accounts");
    assert.ok(!String(h1).includes(sentinel), "digest must never contain raw account");

    assert.equal(hashPeriodReader("พฤศจิกายน", "2569", "invalid"), null);
    assert.equal(hashPeriodReader("invalid", "2569", sentinel), null);

    process.env.PAYROLL_RATE_LIMIT_SECRET = "short";
    assert.equal(hashPeriodReader("พฤศจิกายน", "2569", sentinel), null);
  } finally {
    if (prevSecret === undefined) delete process.env.PAYROLL_RATE_LIMIT_SECRET;
    else process.env.PAYROLL_RATE_LIMIT_SECRET = prevSecret;
  }
});

test("Usage stats SQL migration enforces RLS, service_role-only grants, and Zero-PII schema", () => {
  const sql = readFileSync("docs/payroll-usage-stats-migration.sql", "utf8");
  for (const table of [
    "payroll_usage_daily",
    "payroll_period_stats",
    "payroll_period_unique_readers",
  ]) {
    assert.match(sql, new RegExp(`alter table public\\.${table} enable row level security`, "i"));
    assert.match(sql, new RegExp(`revoke all on table public\\.${table} from public, anon, authenticated`, "i"));
    assert.match(sql, new RegExp(`grant select, insert, update, delete on table public\\.${table} to service_role`, "i"));
  }
  assert.match(sql, /revoke all on function public\.record_payroll_usage_event\(text, text, text, text\)\s+from public, anon, authenticated/i);
  assert.match(sql, /revoke all on function public\.get_payroll_usage_summary\(\)\s+from public, anon, authenticated/i);
  assert.match(sql, /set search_path = ''/i);
  assert.doesNotMatch(sql, /bank_account\s+text/i, "stats tables must never store raw bank_account");
  assert.doesNotMatch(sql, /ip_address/i, "stats tables must never store raw IP addresses");
});

test("Admin stats and public telemetry wiring enforce auth and fail-open analytics", () => {
  const route = readFileSync("src/app/api/admin/stats/route.ts", "utf8");
  const authIdx = route.indexOf("requireAdmin(req)");
  const dbIdx = route.indexOf("payrollDb()");
  assert.ok(authIdx >= 0 && dbIdx > authIdx, "GET /api/admin/stats must authenticate first");
  assert.match(route, /PGRST202/);
  assert.match(route, /schemaReady:\s*false/);

  const statsHelper = readFileSync("src/lib/server/payroll-stats.ts", "utf8");
  assert.match(statsHelper, /hashPeriodReader\(month,\s*year,\s*options\.bankAccount\)/);
  assert.match(statsHelper, /record_payroll_usage_event/);
  assert.doesNotMatch(statsHelper, /p_bank_account/, "RPC must never receive raw bank_account");

  const pdfRoute = readFileSync("src/app/api/payroll/pdf/route.ts", "utf8");
  assert.match(pdfRoute, /mode === "download" \? "pdf_download" : "pdf_view"/);
});

test("Mock Supabase usage RPCs increment counters, deduplicate readers, and return pure aggregates", async () => {
  const server = await startMockSupabase();
  const prevSecret = process.env.PAYROLL_RATE_LIMIT_SECRET;
  try {
    process.env.PAYROLL_RATE_LIMIT_SECRET = "synthetic-rate-limit-key-for-CI-not-production-2026";
    setMockState({
      rows: [
        { id: "1", month: "พฤศจิกายน", year: "2569", bank_account: "1234567890" },
        { id: "2", month: "พฤศจิกายน", year: "2569", bank_account: "0987654321" },
      ],
      history: [
        { id: "h1", month: "พฤศจิกายน", year: "2569", file_name: "nov.pdf", storage_path: null },
      ],
    });
    const db = createClient("http://127.0.0.1:3200", "synthetic-key", {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    });

    await db.rpc("record_payroll_usage_event", { p_event: "page_view" });
    await db.rpc("record_payroll_usage_event", { p_event: "search" });
    await db.rpc("record_payroll_usage_event", {
      p_event: "pdf_view", p_month: "พฤศจิกายน", p_year: "2569",
      p_account_hash: hashPeriodReader("พฤศจิกายน", "2569", "1234567890"),
    });
    await db.rpc("record_payroll_usage_event", {
      p_event: "pdf_download", p_month: "พฤศจิกายน", p_year: "2569",
      p_account_hash: hashPeriodReader("พฤศจิกายน", "2569", "1234567890"),
    });
    await db.rpc("record_payroll_usage_event", {
      p_event: "pdf_download", p_month: "พฤศจิกายน", p_year: "2569",
      p_account_hash: hashPeriodReader("พฤศจิกายน", "2569", "0987654321"),
    });

    const summary = await db.rpc("get_payroll_usage_summary");
    assert.equal(summary.error, null);
    assert.deepEqual(summary.data.totals, {
      pageViews: 1, searches: 1, pdfViews: 1, pdfDownloads: 2,
    });
    assert.deepEqual(summary.data.periods, [{
      month: "พฤศจิกายน", year: "2569", totalSlips: 2,
      uniqueReaders: 2, viewCount: 1, downloadCount: 2,
    }]);

    const stats = getMockUsageStats();
    for (const digest of stats.usageReaders.get("2569:พฤศจิกายน")) {
      assert.match(digest, /^[0-9a-f]{64}$/);
      assert.ok(!digest.includes("1234567890"));
    }
  } finally {
    if (prevSecret === undefined) delete process.env.PAYROLL_RATE_LIMIT_SECRET;
    else process.env.PAYROLL_RATE_LIMIT_SECRET = prevSecret;
    await new Promise((resolve, reject) =>
      server.close(error => error ? reject(error) : resolve())
    );
  }
});
