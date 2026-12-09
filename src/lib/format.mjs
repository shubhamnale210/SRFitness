const inr = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 0 });

/** 6408754 -> '₹64,08,754'. null -> 'Unknown'. */
export const rupees = (n) => (n === null || n === undefined ? 'Unknown' : `${n < 0 ? '−' : ''}₹${inr.format(Math.abs(n))}`);
export const count = (n) => inr.format(n ?? 0);

/** Display a stored name in title case without changing the stored value. */
export function displayName(name) {
  const s = String(name ?? '').trim().replace(/\s+/g, ' ');
  if (!s) return '(no name)';
  if (s === '(deleted member)') return 'Deleted member';
  return s.toLowerCase().replace(/(^|[\s.'-])(\p{L})/gu, (_, sep, ch) => sep + ch.toUpperCase());
}

export const METHOD_LABELS = {
  cash: 'Cash', upi: 'UPI', card: 'Card', bank: 'Bank transfer', other: 'Other', online_legacy: 'Online (legacy)',
};

export const formatPhone = (p) => {
  const s = String(p ?? '');
  if (s.startsWith('erased:')) return '—';
  return /^\d{10}$/.test(s) ? `${s.slice(0, 5)} ${s.slice(5)}` : s || '—';
};
