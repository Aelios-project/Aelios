export function nowIso(): string {
  return new Date().toISOString();
}

export function isCalendarDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith("0000-")) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

/**
 * One Intl.DateTimeFormat per time zone, built on first use and reused. Constructing one costs far more than
 * formatting with it (tens of microseconds in V8), and recall's date handling (week blocks, date labels) formats
 * hundreds of dates per request. A formatter is immutable, so reusing it gives the same parts. A zone it rejects
 * throws from the constructor on every call, as before, and is never stored. The cap only bounds memory against
 * many distinct zones; dropping the cache costs a rebuild, nothing else.
 */
export function formatterFor(cache: Map<string, Intl.DateTimeFormat>, timeZone: string,
  make: (timeZone: string) => Intl.DateTimeFormat): Intl.DateTimeFormat {
  let format = cache.get(timeZone);
  if (!format) {
    format = make(timeZone);
    if (cache.size >= 64) cache.clear();
    cache.set(timeZone, format);
  }
  return format;
}

const DATE_LABEL_FORMATS = new Map<string, Intl.DateTimeFormat>();

/**
 * YYYY-MM-DD in a time zone, assembled from date parts.
 *
 * `Intl.DateTimeFormat(locale).format()` only renders an ISO-shaped string when the
 * runtime ships full ICU data for that locale. Node builds with small-icu (and any
 * runtime missing `en-CA`) fall back to `en`, which renders `M/D/YYYY`. Every date
 * *label* in this repo is compared and parsed as `YYYY-MM-DD`, so labels are built
 * from `formatToParts` instead of trusting the locale's rendering.
 */
export function formatDateLabel(date: Date, timeZone: string): string {
  const parts = formatterFor(DATE_LABEL_FORMATS, timeZone, (zone) => new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  })).formatToParts(date);
  const values = new Map(parts.map((part) => [part.type, part.value]));
  return `${values.get("year")}-${values.get("month")}-${values.get("day")}`;
}
