import { createHmac } from "node:crypto";

const VALID_MONTHS = new Set([
  "มกราคม", "กุมภาพันธ์", "มีนาคม", "เมษายน", "พฤษภาคม", "มิถุนายน",
  "กรกฎาคม", "สิงหาคม", "กันยายน", "ตุลาคม", "พฤศจิกายน", "ธันวาคม",
]);

/**
 * Produces an irreversible HMAC-SHA256 digest scoped to (year, month, account)
 * so the system can count how many distinct staff members have opened/downloaded
 * a month's slip without ever storing or logging raw bank account numbers.
 */
export function hashPeriodReader(
  month: string,
  year: string,
  bankAccount: string,
): string | null {
  const secret = process.env.PAYROLL_RATE_LIMIT_SECRET;
  if (!secret || secret.length < 32) return null;
  if (typeof month !== "string" || !VALID_MONTHS.has(month) ||
      typeof year !== "string" || !/^25\d{2}$/.test(year) ||
      typeof bankAccount !== "string" || !/^\d{10}$/.test(bankAccount)) {
    return null;
  }
  return createHmac("sha256", secret)
    .update(`payroll-period-reader:${year}:${month}:${bankAccount}`)
    .digest("hex");
}
