/** Test-only HTTP mock for server->Supabase requests. Never runs in the app. */
import { createServer } from "node:http";
import { createHash, randomUUID } from "node:crypto";

let current = { rows: [], history: [] };
let rateBuckets = new Map();
let storageObjects = new Map();
let signedUploadTokens = new Map();
let usageDaily = new Map();
let usagePeriods = new Map();
let usageReaders = new Map();
export function setMockState(next) {
  current = next;
  rateBuckets = new Map();
  storageObjects = new Map();
  signedUploadTokens = new Map();
  usageDaily = new Map();
  usagePeriods = new Map();
  usageReaders = new Map();
}
export function getMockStorage() { return storageObjects; }
export function getMockUsageStats() {
  return { usageDaily, usagePeriods, usageReaders };
}

function filterRows(values, params) {
  let rows = values.slice();
  for (const [key, raw] of params.entries()) {
    if (["select", "order", "limit", "offset"].includes(key)) continue;
    if (raw === "is.null") {
      rows = rows.filter(row => row[key] === null || row[key] === undefined);
      continue;
    }
    if (!raw.startsWith("eq.")) continue;
    const expected = raw.slice(3);
    rows = rows.filter(row => String(row[key]) === expected);
  }
  const order = params.get("order");
  if (order?.includes("display_order.asc")) {
    rows.sort((a, b) => {
      const aUnsorted = a.display_order == null, bUnsorted = b.display_order == null;
      if (aUnsorted !== bUnsorted) return aUnsorted ? -1 : 1;
      if (!aUnsorted && a.display_order !== b.display_order)
        return a.display_order - b.display_order;
      return String(b.created_at ?? "").localeCompare(String(a.created_at ?? ""));
    });
  } else if (order?.includes("created_at.desc")) {
    rows.sort((a,b) => String(b.created_at ?? "").localeCompare(String(a.created_at ?? "")));
  }
  const limit = Number(params.get("limit"));
  if (Number.isInteger(limit) && limit > 0) rows = rows.slice(0, limit);
  const projection = params.get("select");
  if (projection && projection !== "*") {
    const keys = projection.split(",");
    rows = rows.map(row => Object.fromEntries(keys.map(k => [k,row[k]])));
  }
  return rows;
}
export async function startMockSupabase() {
  const server = createServer(async (req,res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname.startsWith("/storage/v1/object/upload/sign/slips/")) {
      const corsHeaders = {
        "Content-Type": "application/json; charset=utf-8",
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "PUT, POST, GET, DELETE, OPTIONS",
        "Access-Control-Allow-Headers": "content-type, x-upsert, authorization, apikey",
      };
      if (req.method === "OPTIONS") {
        res.writeHead(204, corsHeaders);
        res.end();
        return;
      }
      const chunks = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const rawBody = Buffer.concat(chunks);
      const objectPath = decodeURIComponent(
        url.pathname.slice("/storage/v1/object/upload/sign/slips/".length)
      );
      if (req.method === "POST") {
        const token = randomUUID();
        signedUploadTokens.set(objectPath, token);
        res.writeHead(200, corsHeaders);
        res.end(JSON.stringify({
          url: `/object/upload/sign/slips/${objectPath}?token=${token}`,
        }));
        return;
      }
      if (req.method === "PUT") {
        const token = url.searchParams.get("token");
        if (!token || signedUploadTokens.get(objectPath) !== token) {
          res.writeHead(403, corsHeaders);
          res.end(JSON.stringify({ statusCode: "403", error: "Invalid token" }));
          return;
        }
        if (req.headers["x-upsert"] !== "true" && storageObjects.has(objectPath)) {
          res.writeHead(409, corsHeaders);
          res.end(JSON.stringify({ statusCode: "409", error: "Duplicate" }));
          return;
        }
        storageObjects.set(objectPath, rawBody);
        signedUploadTokens.delete(objectPath);
        res.writeHead(200, corsHeaders);
        res.end(JSON.stringify({ Key: "slips/" + objectPath }));
        return;
      }
      res.writeHead(405, corsHeaders); res.end("{}");
      return;
    }
    if (url.pathname === "/storage/v1/object/slips" ||
        url.pathname.startsWith("/storage/v1/object/slips/")) {
      const headers = { "Content-Type": "application/json; charset=utf-8" };
      const chunks = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const rawBody = Buffer.concat(chunks);
      try {
        if (req.method === "POST" && url.pathname.startsWith("/storage/v1/object/slips/")) {
          const objectPath = decodeURIComponent(
            url.pathname.slice("/storage/v1/object/slips/".length)
          );
          if (req.headers["x-upsert"] !== "true" && storageObjects.has(objectPath)) {
            res.writeHead(409, headers);
            res.end(JSON.stringify({ statusCode: "409", error: "Duplicate", message: "Already exists" }));
            return;
          }
          storageObjects.set(objectPath, rawBody);
          res.writeHead(200, headers);
          res.end(JSON.stringify({ Key: "slips/" + objectPath }));
          return;
        }
        if (req.method === "GET" && url.pathname.startsWith("/storage/v1/object/slips/")) {
          const objectPath = decodeURIComponent(
            url.pathname.slice("/storage/v1/object/slips/".length)
          );
          const stored = storageObjects.get(objectPath);
          if (!stored) {
            res.writeHead(404, headers);
            res.end(JSON.stringify({ statusCode: "404", error: "not_found" }));
            return;
          }
          res.writeHead(200, { "Content-Type": "application/pdf" });
          res.end(stored);
          return;
        }
        if (req.method === "DELETE" && url.pathname === "/storage/v1/object/slips") {
          const { prefixes } = JSON.parse(rawBody.toString("utf8"));
          if (Array.isArray(prefixes)) {
            for (const p of prefixes) storageObjects.delete(String(p));
          }
          res.writeHead(200, headers);
          res.end("[]");
          return;
        }
        res.writeHead(405, headers); res.end("{}");
      } catch (error) {
        res.writeHead(500, headers);
        res.end(JSON.stringify({ error: String(error) }));
      }
      return;
    }
    const table = url.pathname === "/rest/v1/slips" ? "rows" :
      url.pathname === "/rest/v1/upload_history" ? "history" : null;
    const isHistoryReorderRpc =
      url.pathname === "/rest/v1/rpc/reorder_payroll_history";
    const isPayrollRpc = [
      "/rest/v1/rpc/stage_payroll_slips",
      "/rest/v1/rpc/publish_payroll_period",
    ].includes(url.pathname);
    const isRecoveryRpc = [
      "/rest/v1/rpc/inspect_unpublished_payroll_period",
      "/rest/v1/rpc/discard_unpublished_payroll_period",
    ].includes(url.pathname);
    const isPublishedDeletionRpc = [
      "/rest/v1/rpc/inspect_published_payroll_deletion",
      "/rest/v1/rpc/delete_published_payroll_period",
    ].includes(url.pathname);
    const isUsageStatsRpc = [
      "/rest/v1/rpc/record_payroll_usage_event",
      "/rest/v1/rpc/get_payroll_usage_summary",
    ].includes(url.pathname);
    if (!table && !isPayrollRpc && !isRecoveryRpc && !isPublishedDeletionRpc &&
        !isHistoryReorderRpc && !isUsageStatsRpc &&
        url.pathname !== "/rest/v1/rpc/check_payroll_rate_limit") {
      res.writeHead(404); res.end("{}"); return;
    }
    let payload = "";
    for await (const chunk of req) payload += chunk.toString();
    const headers = { "Content-Type": "application/json; charset=utf-8", "Content-Range": "*/*" };
    if (isUsageStatsRpc) {
      if (current.usageSchemaMissing) {
        res.writeHead(404, headers);
        res.end(JSON.stringify({ code: "PGRST202", message: "Could not find the function" }));
        return;
      }
      try {
        if (req.method !== "POST") { res.writeHead(405, headers); res.end("{}"); return; }
        const todayKey = new Intl.DateTimeFormat("en-CA", {
          timeZone: "Asia/Bangkok",
        }).format(new Date());
        if (url.pathname.endsWith("/record_payroll_usage_event")) {
          const { p_event, p_month, p_year, p_account_hash } = JSON.parse(payload || "{}");
          if (!["page_view", "search", "pdf_view", "pdf_download"].includes(p_event)) {
            res.writeHead(200, headers); res.end("false"); return;
          }
          const daily = usageDaily.get(todayKey) ?? {
            pageViews: 0, searches: 0, pdfViews: 0, pdfDownloads: 0,
          };
          if (p_event === "page_view") daily.pageViews += 1;
          if (p_event === "search") daily.searches += 1;
          if (p_event === "pdf_view") daily.pdfViews += 1;
          if (p_event === "pdf_download") daily.pdfDownloads += 1;
          usageDaily.set(todayKey, daily);

          if ((p_event === "pdf_view" || p_event === "pdf_download") && p_month && p_year) {
            const pKey = `${p_year}:${p_month}`;
            const pEntry = usagePeriods.get(pKey) ?? { viewCount: 0, downloadCount: 0 };
            if (p_event === "pdf_view") pEntry.viewCount += 1;
            if (p_event === "pdf_download") pEntry.downloadCount += 1;
            usagePeriods.set(pKey, pEntry);
            if (typeof p_account_hash === "string" && /^[0-9a-f]{64}$/.test(p_account_hash)) {
              const rSet = usageReaders.get(pKey) ?? new Set();
              rSet.add(p_account_hash);
              usageReaders.set(pKey, rSet);
            }
          }
          res.writeHead(200, headers); res.end("true");
          return;
        }

        // get_payroll_usage_summary
        const today = usageDaily.get(todayKey) ?? {
          pageViews: 0, searches: 0, pdfViews: 0, pdfDownloads: 0,
        };
        const totals = { pageViews: 0, searches: 0, pdfViews: 0, pdfDownloads: 0 };
        for (const d of usageDaily.values()) {
          totals.pageViews += d.pageViews;
          totals.searches += d.searches;
          totals.pdfViews += d.pdfViews;
          totals.pdfDownloads += d.pdfDownloads;
        }
        const seenPeriods = new Set();
        const periods = [];
        for (const h of current.history) {
          const pKey = `${h.year}:${h.month}`;
          if (seenPeriods.has(pKey)) continue;
          seenPeriods.add(pKey);
          const totalSlips = current.rows.filter(
            r => r.month === h.month && r.year === h.year
          ).length;
          const pStat = usagePeriods.get(pKey) ?? { viewCount: 0, downloadCount: 0 };
          const uniqueReaders = (usageReaders.get(pKey) ?? new Set()).size;
          periods.push({
            month: h.month,
            year: h.year,
            totalSlips,
            uniqueReaders,
            viewCount: pStat.viewCount,
            downloadCount: pStat.downloadCount,
          });
        }
        res.writeHead(200, headers);
        res.end(JSON.stringify({ todayDate: todayKey, today, totals, periods }));
      } catch (error) {
        res.writeHead(500, headers);
        res.end(JSON.stringify({ error: String(error) }));
      }
      return;
    }
    if (isHistoryReorderRpc) {
      try {
        if (req.method !== "POST") { res.writeHead(405, headers); res.end("{}"); return; }
        const { p_ids } = JSON.parse(payload);
        if (!Array.isArray(p_ids) || p_ids.length < 1 || p_ids.length > 120 ||
            p_ids.some(id => typeof id !== "string" || !id || id.length > 100)) {
          res.writeHead(400, headers);
          res.end(JSON.stringify({ code: "22023", message: "invalid order" }));
          return;
        }
        const known = new Set(current.history.map(row => String(row.id)));
        if (p_ids.length !== known.size || new Set(p_ids).size !== p_ids.length ||
            p_ids.some(id => !known.has(id))) {
          res.writeHead(409, headers);
          res.end(JSON.stringify({ code: "40001", message: "history changed" }));
          return;
        }
        const orderById = new Map(p_ids.map((id, index) => [id, index]));
        for (const row of current.history) row.display_order = orderById.get(String(row.id));
        res.writeHead(200, headers); res.end("true");
      } catch {
        res.writeHead(500, headers); res.end("{}");
      }
      return;
    }
    if (isPublishedDeletionRpc) {
      const fail = (status, code, message) => {
        res.writeHead(status, headers);
        res.end(JSON.stringify({ code, message }));
      };
      if (req.method !== "POST") { fail(405, "405", "POST required"); return; }
      try {
        const args = JSON.parse(payload);
        const { p_id: id, p_month: month, p_year: year } = args;
        const histories = current.history.filter(r => r.month === month && r.year === year);
        const history = histories.find(r => String(r.id) === String(id));
        if (!history) { fail(404, "P0002", "history not found"); return; }
        const slips = current.rows.filter(r => r.month === month && r.year === year);
        const protectedFile = Boolean(String(history.storage_path ?? "").trim());
        const eligible = histories.length === 1 && slips.length >= 1 && slips.length <= 500 &&
          new Set(slips.map(r => r.bank_account)).size === slips.length && !protectedFile;
        const snapshotMaterial = [
          history.id, month, year, history.file_name, history.created_at,
          ...slips.map(r => r.id + ":" + r.bank_account + ":" + r.pdf_base64).sort(),
        ].join("|");
        const snapshot = eligible
          ? createHash("sha256").update(snapshotMaterial).digest("hex") : null;
        if (url.pathname.endsWith("/inspect_published_payroll_deletion")) {
          res.writeHead(200, headers);
          res.end(JSON.stringify({
            published: true, slipCount: slips.length, historyCount: histories.length,
            storageProtected: protectedFile, eligible, snapshot,
          }));
        } else {
          if (protectedFile) { fail(409, "22023", "storage original is protected"); return; }
          if (!eligible || args.p_expected_count !== slips.length ||
              args.p_expected_snapshot !== snapshot) {
            fail(409, "40001", "preview invalid or stale"); return;
          }
          current.rows = current.rows.filter(r => r.month !== month || r.year !== year);
          current.history = current.history.filter(r => r.month !== month || r.year !== year);
          res.writeHead(200, headers); res.end(JSON.stringify(slips.length));
        }
      } catch (error) { fail(500, "MOCK_RPC_ERROR", String(error)); }
      return;
    }
    if (isRecoveryRpc) {
      const fail = (status, code, message) => {
        res.writeHead(status, headers);
        res.end(JSON.stringify({ code, message }));
      };
      if (req.method !== "POST") { fail(405, "405", "POST required"); return; }
      try {
        const args = JSON.parse(payload);
        const { p_month: month, p_year: year } = args;
        if (!month || !year) { fail(400, "22023", "invalid period"); return; }
        const published = current.history.some(r => r.month === month && r.year === year);
        const rows = current.rows.filter(r => r.month === month && r.year === year);
        const snapshot = createHash("sha256").update(rows
          .map(r => String(r.id) + ":" + r.bank_account)
          .sort().join("\n"), "utf8").digest("hex");
        if (url.pathname.endsWith("/inspect_unpublished_payroll_period")) {
          res.writeHead(200, headers);
          res.end(JSON.stringify({
            published, stagedCount: rows.length,
            snapshot: published || !rows.length ? null : snapshot,
          }));
        } else {
          if (published) { fail(409, "23505", "published period"); return; }
          if (args.p_expected_count < 1 || args.p_expected_count > 500 ||
              args.p_expected_count !== rows.length ||
              args.p_expected_snapshot !== snapshot) {
            fail(409, "40001", "staged snapshot changed"); return;
          }
          current.rows = current.rows.filter(r => r.month !== month || r.year !== year);
          res.writeHead(200, headers);
          res.end(JSON.stringify(rows.length));
        }
      } catch (error) {
        fail(500, "MOCK_RPC_ERROR", String(error));
      }
      return;
    }
    if (isPayrollRpc) {
      const fail = (status, code, message) => {
        res.writeHead(status, headers);
        res.end(JSON.stringify({ code, message }));
      };
      if (req.method !== "POST") { fail(405, "405", "POST required"); return; }
      try {
        const args = JSON.parse(payload);
        const month = args.p_month, year = args.p_year;
        const exists = current.history.some(r => r.month === month && r.year === year);
        if (exists) { fail(409, "23505", "period published"); return; }
        if (url.pathname.endsWith("/stage_payroll_slips")) {
          const rows = args.p_rows;
          if (!Array.isArray(rows) || rows.length < 1 || rows.length > 8 ||
              rows.some(r => r.month !== month || r.year !== year || !/^\d{10}$/.test(r.bank_account))) {
            fail(400, "22023", "invalid rows"); return;
          }
          // Mirror the real transactional stage RPC's cumulative 500-row cap.
          // A row limit only at publication would permit impossible-to-publish
          // staged batches to accumulate via direct Admin API calls.
          const existingCount = current.rows.filter(r => r.month === month && r.year === year).length;
          if (existingCount + rows.length > 500) {
            fail(400, "22023", "staged period exceeds 500 slips"); return;
          }
          const keys = new Set(current.rows.map(r => r.bank_account + ":" + r.month + ":" + r.year));
          if (rows.some(r => keys.has(r.bank_account + ":" + month + ":" + year)) ||
              new Set(rows.map(r => r.bank_account)).size !== rows.length) {
            fail(409, "23505", "duplicate person"); return;
          }
          for (const row of rows) current.rows.push({ ...row, id: String(current.rows.length + 1) });
          res.writeHead(200, headers); res.end(JSON.stringify(rows.length));
        } else {
          const count = args.p_expected_count;
          const rows = current.rows.filter(r => r.month === month && r.year === year);
          if (!Number.isInteger(count) || count < 1 || count > 500 ||
              rows.length !== count || new Set(rows.map(r => r.bank_account)).size !== count) {
            fail(400, "22023", "count mismatch"); return;
          }
          current.history.push({
            id: randomUUID(),
            month, year, file_name: args.p_file_name, storage_path: null,
            created_at: new Date().toISOString(),
          });
          res.writeHead(200, headers); res.end("true");
        }
      } catch (error) {
        fail(500, "MOCK_RPC_ERROR", String(error));
      }
      return;
    }
    if (url.pathname === "/rest/v1/rpc/check_payroll_rate_limit") {
      if (current.rateLimiterUnavailable) {
        res.writeHead(503, headers);
        res.end(JSON.stringify({ code: "MOCK_DB_DOWN", message: "Synthetic rate-limiter unavailable" }));
        return;
      }
      try {
        if (req.method !== "POST") { res.writeHead(405, headers); res.end("{}"); return; }
        const { p_key_hash, p_window_seconds, p_max_requests } = JSON.parse(payload);
        if (!/^[a-f0-9]{64}$/.test(p_key_hash) ||
            !Number.isInteger(p_window_seconds) || p_window_seconds < 60 || p_window_seconds > 3600 ||
            !Number.isInteger(p_max_requests) || p_max_requests < 1) {
          res.writeHead(400, headers); res.end("false"); return;
        }
        const bucket = Math.floor(Date.now() / (p_window_seconds * 1000));
        const id = p_key_hash + ":" + bucket;
        const count = (rateBuckets.get(id) || 0) + 1;
        rateBuckets.set(id, count);
        res.writeHead(200, headers); res.end(JSON.stringify(count <= p_max_requests));
      } catch {
        res.writeHead(500, headers); res.end("{}");
      }
      return;
    }
    let code = 200, result = [];
    try {
      if (req.method === "HEAD") {
        const matched = filterRows(current[table], url.searchParams);
        const range = matched.length ? `0-${matched.length - 1}/${matched.length}` : "*/0";
        res.writeHead(200, { ...headers, "Content-Range": range });
        res.end();
        return;
      } else if (req.method === "GET") {
        result = filterRows(current[table], url.searchParams);
      } else if (req.method === "POST") {
        const input = JSON.parse(payload);
        const rows = Array.isArray(input) ? input : [input];
        for (const row of rows) {
          if (table === "history") {
            row.id = randomUUID();
            row.created_at = new Date().toISOString();
          }
          if (table === "rows") {
            row.id = String(current.rows.length + 1);
          }
        }
        current[table].push(...rows);
        code = 201;
        result = rows;
      } else if (req.method === "PATCH") {
        const patch = JSON.parse(payload);
        const updated = [];
        for (const row of current[table]) {
          if (filterRows([row], url.searchParams).length) {
            Object.assign(row, patch);
            updated.push(row);
          }
        }
        const projection = url.searchParams.get("select");
        if (projection && projection !== "*") {
          const keys = projection.split(",");
          result = updated.map(row => Object.fromEntries(keys.map(k => [k, row[k]])));
        } else {
          result = updated;
        }
      } else if (req.method === "DELETE") {
        current[table] = current[table].filter(row => !filterRows([row],url.searchParams).length);
      } else { code = 405; }
      res.writeHead(code, headers);
      res.end(JSON.stringify(result));
    } catch (error) {
      res.writeHead(500, headers);
      res.end(JSON.stringify({ error: String(error) }));
    }
  });
  await new Promise((resolve,reject) => {
    server.once("error",reject);
    server.listen(3200,"127.0.0.1",resolve);
  });
  return server;
}
