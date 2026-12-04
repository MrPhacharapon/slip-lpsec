import { NextRequest } from "next/server";
import { payrollDb } from "@/lib/server/payroll-db";
import { reply, requireAdmin } from "@/lib/server/route-guards";

export const dynamic = "force-dynamic";

type CounterGroup = {
  pageViews: number;
  searches: number;
  pdfViews: number;
  pdfDownloads: number;
};

type PeriodStatItem = {
  month: string;
  year: string;
  totalSlips: number;
  uniqueReaders: number;
  viewCount: number;
  downloadCount: number;
};

const EMPTY_COUNTERS: CounterGroup = {
  pageViews: 0,
  searches: 0,
  pdfViews: 0,
  pdfDownloads: 0,
};

function safeCounter(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
}

function normalizeCounters(raw: unknown): CounterGroup {
  if (!raw || typeof raw !== "object") return { ...EMPTY_COUNTERS };
  const obj = raw as Record<string, unknown>;
  return {
    pageViews: safeCounter(obj.pageViews),
    searches: safeCounter(obj.searches),
    pdfViews: safeCounter(obj.pdfViews),
    pdfDownloads: safeCounter(obj.pdfDownloads),
  };
}

export async function GET(req: NextRequest) {
  const rejected = requireAdmin(req);
  if (rejected) return rejected;

  try {
    const { data, error } = await payrollDb().rpc("get_payroll_usage_summary");
    if (error) {
      // Graceful fallback when the additive usage-stats SQL migration has not
      // yet been applied on the target Supabase database.
      if (error.code === "PGRST202" || error.code === "42883" || error.code === "42P01") {
        return reply({
          schemaReady: false,
          todayDate: null,
          today: { ...EMPTY_COUNTERS },
          totals: { ...EMPTY_COUNTERS },
          periods: [] as PeriodStatItem[],
        });
      }
      return reply({ error: "ไม่สามารถโหลดสถิติการใช้งานได้" }, 503);
    }

    const payload = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
    const rawPeriods = Array.isArray(payload.periods) ? payload.periods : [];
    const periods: PeriodStatItem[] = rawPeriods
      .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
      .map(item => ({
        month: typeof item.month === "string" ? item.month : "",
        year: typeof item.year === "string" ? item.year : "",
        totalSlips: safeCounter(item.totalSlips),
        uniqueReaders: safeCounter(item.uniqueReaders),
        viewCount: safeCounter(item.viewCount),
        downloadCount: safeCounter(item.downloadCount),
      }))
      .filter(item => item.month.length > 0 && item.year.length > 0);

    return reply({
      schemaReady: true,
      todayDate: typeof payload.todayDate === "string" ? payload.todayDate : null,
      today: normalizeCounters(payload.today),
      totals: normalizeCounters(payload.totals),
      periods,
    });
  } catch {
    return reply({ error: "ไม่สามารถโหลดสถิติการใช้งานได้" }, 503);
  }
}
