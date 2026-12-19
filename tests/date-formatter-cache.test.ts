import { strict as assert } from "node:assert";
import { test } from "node:test";
import { addDaysToDateLabel, getDateRangeForLabel } from "../src/memory/dreamDates";
import { formatDateLabel } from "../src/utils/time";

// formatDateLabel and dreamDates' zone offsets now reuse one Intl.DateTimeFormat per zone instead of building one
// per call. The references below are the previous code, verbatim: a fresh formatter every time.
function freshLabel(date: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(date);
  const values = new Map(parts.map((part) => [part.type, part.value]));
  return `${values.get("year")}-${values.get("month")}-${values.get("day")}`;
}
function freshOffset(date: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit",
    minute: "2-digit", second: "2-digit", hour12: false }).formatToParts(date);
  const values = new Map(parts.map((part) => [part.type, part.value]));
  const zonedAsUtc = Date.UTC(Number(values.get("year")), Number(values.get("month")) - 1, Number(values.get("day")),
    Number(values.get("hour")) % 24, Number(values.get("minute")), Number(values.get("second")));
  return zonedAsUtc - date.getTime();
}
function freshWallToUtc(input: { year: number; month: number; day: number; hour: number; timeZone: string }): Date {
  const wallClockUtc = Date.UTC(input.year, input.month - 1, input.day, input.hour, 0, 0);
  let utc = wallClockUtc;
  for (let i = 0; i < 3; i += 1) {
    const next = wallClockUtc - freshOffset(new Date(utc), input.timeZone);
    if (Math.abs(next - utc) < 1000) break;
    utc = next;
  }
  return new Date(utc);
}
const split = (label: string) => { const [year, month, day] = label.split("-").map(Number); return { year, month, day }; };
function freshAddDays(label: string, days: number, timeZone: string): string {
  const noon = freshWallToUtc({ ...split(label), hour: 12, timeZone });
  return freshLabel(new Date(noon.getTime() + days * 86400000), timeZone);
}
function freshRange(label: string, timeZone: string) {
  return {
    startIso: freshWallToUtc({ ...split(label), hour: 0, timeZone }).toISOString(),
    endIso: freshWallToUtc({ ...split(freshAddDays(label, 1, timeZone)), hour: 0, timeZone }).toISOString()
  };
}

// DST zones both sides of the equator, half-hour and 45-minute offsets, the date line, and UTC.
const ZONES = ["Asia/Singapore", "Asia/Shanghai", "America/New_York", "Europe/London", "Australia/Sydney", "Asia/Kolkata",
  "Asia/Kathmandu", "Pacific/Chatham", "Pacific/Kiritimati", "Pacific/Pago_Pago", "America/St_Johns", "UTC"];
// Around DST changes (2026: US Mar 8 / Nov 1, EU Mar 29 / Oct 25, AU Apr 5 / Oct 4), year ends, a leap day.
const LABELS = ["2026-03-07", "2026-03-08", "2026-03-09", "2026-03-28", "2026-03-29", "2026-04-04", "2026-04-05",
  "2026-10-03", "2026-10-04", "2026-10-24", "2026-10-25", "2026-10-31", "2026-11-01", "2026-12-31", "2027-01-01", "2028-02-29"];

test("formatDateLabel gives the label a fresh formatter gives, zones interleaved", () => {
  for (let t = Date.UTC(2026, 0, 1); t < Date.UTC(2027, 0, 3); t += 3 * 3600_000 + 17 * 60_000) {
    for (const zone of ZONES) assert.equal(formatDateLabel(new Date(t), zone), freshLabel(new Date(t), zone), `${new Date(t).toISOString()} ${zone}`);
  }
});

test("date ranges and day steps match the per-call formatter version, across DST changes", () => {
  for (const zone of ZONES) {
    for (const label of LABELS) {
      assert.deepEqual(getDateRangeForLabel(label, zone), freshRange(label, zone), `${label} ${zone}`);
      for (const days of [-1, 1, 7]) assert.equal(addDaysToDateLabel(label, days, zone), freshAddDays(label, days, zone), `${label}${days} ${zone}`);
    }
  }
});

test("a rejected zone still throws on every call, and more zones than the cache holds still format correctly", () => {
  for (let i = 0; i < 2; i++) {
    assert.throws(() => formatDateLabel(new Date(0), "Not/AZone"), RangeError);
    assert.throws(() => getDateRangeForLabel("2026-01-01", "Not/AZone"), RangeError);
  }
  const zones = Intl.supportedValuesOf("timeZone").slice(0, 150);
  for (const round of [0, 1]) {
    for (const zone of zones) {
      const date = new Date(Date.UTC(2026, 6, 1, round * 11));
      assert.equal(formatDateLabel(date, zone), freshLabel(date, zone), zone);
      assert.deepEqual(getDateRangeForLabel("2026-07-01", zone), freshRange("2026-07-01", zone), zone);
    }
  }
});
