// All business dates are India Standard Time. The legacy data stores naive
// local timestamps ('YYYY-MM-DD HH:MM:SS.ffffff'); new rows use the same format
// so that string comparison and SQLite date() keep working across old and new.

export const TIME_ZONE = 'Asia/Kolkata';

const parts = (d) => Object.fromEntries(
  new Intl.DateTimeFormat('en-GB', {
    timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(d).map((p) => [p.type, p.value]),
);

/** Today's date in IST as 'YYYY-MM-DD'. */
export function today(now = new Date()) {
  const p = parts(now);
  return `${p.year}-${p.month}-${p.day}`;
}

/** Current IST timestamp in the legacy format, microsecond precision. */
export function nowStamp(now = new Date()) {
  const p = parts(now);
  const us = String(now.getMilliseconds()).padStart(3, '0') + '000';
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}.${us}`;
}

export const isIsoDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s)
  && !Number.isNaN(Date.parse(s + 'T00:00:00Z'))
  && new Date(s + 'T00:00:00Z').toISOString().startsWith(s);

const toUtc = (s) => new Date(s + 'T00:00:00Z');
const fmt = (d) => d.toISOString().slice(0, 10);

export function addDays(date, n) {
  const d = toUtc(date);
  d.setUTCDate(d.getUTCDate() + n);
  return fmt(d);
}

/** Calendar months, clamped to the last day of the target month (31 Jan + 1 month = 28/29 Feb). */
export function addMonths(date, n) {
  const d = toUtc(date);
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + n);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  return fmt(d);
}

export const daysBetween = (a, b) => Math.round((toUtc(b) - toUtc(a)) / 86_400_000);

/** Indian financial year label for a date, e.g. '2026-27' for 2026-12-05. */
export function financialYear(date) {
  const y = Number(date.slice(0, 4));
  const m = Number(date.slice(5, 7));
  const start = m >= 4 ? y : y - 1;
  return `${start}-${String((start + 1) % 100).padStart(2, '0')}`;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** '2026-12-05' -> '5 Dec 2026'. Returns '—' for empty values. */
export function displayDate(s) {
  if (!s) return '—';
  const [y, m, d] = String(s).slice(0, 10).split('-');
  if (!y || !m || !d) return String(s);
  return `${Number(d)} ${MONTHS[Number(m) - 1]} ${y}`;
}

/** '2026-12-05 18:04:11.123000' -> '5 Dec 2026, 6:04 pm'. */
export function displayDateTime(s) {
  if (!s) return '—';
  const str = String(s);
  const time = str.slice(11, 16);
  if (!time) return displayDate(str);
  let [h, min] = time.split(':').map(Number);
  const ampm = h >= 12 ? 'pm' : 'am';
  h = h % 12 || 12;
  return `${displayDate(str)}, ${h}:${String(min).padStart(2, '0')} ${ampm}`;
}
