/**
 * YouTube's daily quota resets at midnight Pacific time, not UTC, so "quota
 * used today" has to be measured in Pacific days. These helpers use Intl
 * (built into workerd), so DST is handled without a timezone library.
 */

const QUOTA_TIME_ZONE = "America/Los_Angeles";

const offsetFormat = new Intl.DateTimeFormat("en-US", { timeZone: QUOTA_TIME_ZONE, timeZoneName: "shortOffset" });
const dateFormat = new Intl.DateTimeFormat("en-CA", {
  timeZone: QUOTA_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/** Pacific's UTC offset in whole hours at `at`: -8 (PST) or -7 (PDT). */
export function pacificOffsetHours(at: Date): number {
  const name = offsetFormat.formatToParts(at).find((p) => p.type === "timeZoneName")?.value ?? "";
  const m = /^GMT([+-]\d{1,2})(?::(\d{2}))?$/.exec(name);
  return m ? Number(m[1]) : -8;
}

/** The Pacific calendar date at `at`, as YYYY-MM-DD. */
export function pacificDate(at: Date): string {
  return dateFormat.format(at);
}

/** When the quota day containing `at` began (midnight Pacific), as an ISO 8601 UTC timestamp. */
export function quotaDayStart(at: Date): string {
  const midnightAsUtc = Date.parse(`${pacificDate(at)}T00:00:00Z`);
  // Use the offset in force at that midnight, not at `at`: they differ on DST-switch days.
  const offset = pacificOffsetHours(new Date(midnightAsUtc - pacificOffsetHours(at) * 3_600_000));
  return new Date(midnightAsUtc - offset * 3_600_000).toISOString();
}
