import { FRESHNESS_LIMIT_MS } from './SourcePriorityResolver';

export const WRITER_CLOCK_SKEW_TOLERANCE_MS = 5 * 1000;

export type WriterFreshness = 'fresh' | 'stale' | 'unknown';

// Strict RFC 3339 instead of Date.parse: Date.parse reads a zone-less string in
// the host's own zone and silently rolls an impossible date such as 30 February
// forward, so the same snapshot could read differently on two machines.
const RFC3339_DATE_TIME =
  /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(?:([Zz])|([+-])(\d{2}):(\d{2}))$/;

function daysInMonth(year: number, month: number): number {
  if (month === 2) {
    return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 29 : 28;
  }
  return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31;
}

export function parseWriterTimestamp(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const match = RFC3339_DATE_TIME.exec(value);
  if (match === null) return undefined;
  const [, y, mo, d, h, mi, s, fraction, zulu, sign, offH, offM] = match;
  const year = Number(y);
  const month = Number(mo);
  const day = Number(d);
  const hour = Number(h);
  const minute = Number(mi);
  const second = Number(s);
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) return undefined;
  if (hour > 23 || minute > 59 || second > 59) return undefined;
  let offsetMinutes = 0;
  if (zulu === undefined) {
    const offsetHour = Number(offH);
    const offsetMinute = Number(offM);
    if (offsetHour > 23 || offsetMinute > 59) return undefined;
    offsetMinutes = (sign === '-' ? -1 : 1) * (offsetHour * 60 + offsetMinute);
  }
  const ms = fraction === undefined ? 0 : Number(fraction.slice(0, 3).padEnd(3, '0'));
  const date = new Date(0);
  // setUTCFullYear rather than Date.UTC, which maps years 0-99 to 1900-1999.
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, ms);
  const epochMs = date.getTime() - offsetMinutes * 60_000;
  return Number.isFinite(epochMs) ? epochMs : undefined;
}

// Stateless on purpose: a reload or loop rebuild must never make questionable
// evidence fresh, and re-reading an unchanged snapshot can never extend its
// freshness past its timestamp plus the freshness limit. A writer clock running
// ahead therefore reads unknown until this clock is within the tolerance of it.
export function writerSampleAnchorMs(
  capturedAtMs: number | undefined,
  nowMs: number,
): number | undefined {
  if (capturedAtMs === undefined || !Number.isFinite(capturedAtMs)) return undefined;
  if (capturedAtMs - nowMs > WRITER_CLOCK_SKEW_TOLERANCE_MS) return undefined;
  return capturedAtMs;
}

export function classifyWriterFreshness(
  capturedAtMs: number | undefined,
  nowMs: number,
): WriterFreshness {
  const anchorMs = writerSampleAnchorMs(capturedAtMs, nowMs);
  if (anchorMs === undefined) return 'unknown';
  return Math.max(0, nowMs - anchorMs) <= FRESHNESS_LIMIT_MS ? 'fresh' : 'stale';
}
