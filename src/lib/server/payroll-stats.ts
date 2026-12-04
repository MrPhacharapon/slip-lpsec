import { payrollDb } from "./payroll-db";
import { hashPeriodReader } from "./payroll-stats-hash";
import { validAccount, validPeriod } from "./route-guards";

export type PayrollUsageEvent =
  | "page_view"
  | "search"
  | "pdf_view"
  | "pdf_download";

/**
 * Best-effort, Zero-PII usage counter. Any missing-migration or transient DB
 * error is swallowed so analytics never block or degrade staff slip access.
 */
export async function recordPayrollUsageEvent(
  event: PayrollUsageEvent,
  options?: { month?: string; year?: string; bankAccount?: string },
): Promise<void> {
  try {
    const month = options?.month;
    const year = options?.year;
    const hasPeriod = validPeriod(month, year) && typeof year === "string";
    const accountHash =
      hasPeriod && options?.bankAccount && validAccount(options.bankAccount)
        ? hashPeriodReader(month, year, options.bankAccount)
        : null;

    await payrollDb().rpc("record_payroll_usage_event", {
      p_event: event,
      p_month: hasPeriod ? month : null,
      p_year: hasPeriod ? year : null,
      p_account_hash: accountHash,
    });
  } catch {
    // Analytics must be fail-open and never expose errors or block core routes.
  }
}
