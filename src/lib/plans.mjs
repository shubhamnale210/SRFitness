// Interpretation of the legacy transactions.membership_plan column.
// The raw value is always kept; this only adds a duration where the meaning
// is clear from the data (see docs/phase-1-findings.md, finding 7).

const MONTH_CODES = new Map([[1, 1], [2, 2], [3, 3], [6, 6], [12, 12]]);

/**
 * @returns {{months: number|null, days: number|null, label: string, known: boolean}}
 */
export function interpretLegacyPlan(raw) {
  const text = raw === null || raw === undefined ? '' : String(raw).trim().toLowerCase();
  const n = /^\d+$/.test(text) ? Number(text) : null;
  if (n !== null && MONTH_CODES.has(n)) {
    const months = MONTH_CODES.get(n);
    return { months, days: null, label: `${months} month${months > 1 ? 's' : ''}`, known: true };
  }
  if (text === '1month') return { months: 1, days: null, label: '1 month', known: true };
  if (n === 15) return { months: null, days: 15, label: '15 days', known: true };
  if (n === 7 || text === '7day' || text === '1 week') return { months: null, days: 7, label: '7 days', known: true };
  if (text === '10 day') return { months: null, days: 10, label: '10 days', known: true };
  return { months: null, days: null, label: text === '' ? 'Unknown (blank)' : `Unknown (code ${raw})`, known: false };
}

/** Current price list, supplied by the owner on 2026-12-05. Seeded once; editable in Settings. */
export const DEFAULT_PLANS = [
  { name: 'Monthly', months: 1, fee: 500, sort: 1 },
  { name: 'Quarterly', months: 3, fee: 1500, sort: 2 },
  { name: 'Half-yearly', months: 6, fee: 2500, sort: 3 },
  { name: 'Yearly', months: 12, fee: 5000, sort: 4 },
];
