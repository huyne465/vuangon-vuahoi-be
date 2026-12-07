// Asia/Ho_Chi_Minh is a fixed UTC+7 with no daylight saving, so a constant offset is exact.
const VN_OFFSET_MS = 7 * 60 * 60 * 1000;

/** Vietnam calendar date (YYYY-MM-DD) of an instant. */
export function vnDate(now: Date = new Date()): string {
  return new Date(now.getTime() + VN_OFFSET_MS).toISOString().slice(0, 10);
}

/** The instant of a VN wall-clock time (HH:mm) on a VN date. */
export function vnAt(date: string, hhmm: string): Date {
  return new Date(`${date}T${hhmm}:00+07:00`);
}

export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
