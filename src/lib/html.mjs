// Auto-escaping HTML templates. Every interpolated value is escaped unless it
// is itself the result of html`` or raw(). Arrays are joined.

class Safe {
  constructor(s) { this.s = s; }
  toString() { return this.s; }
}

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

export function escape(v) {
  if (v === null || v === undefined || v === false) return '';
  if (v instanceof Safe) return v.s;
  if (Array.isArray(v)) return v.map(escape).join('');
  return String(v).replace(/[&<>"']/g, (c) => ESC[c]);
}

export const html = (strings, ...values) =>
  new Safe(strings.reduce((out, s, i) => out + s + (i < values.length ? escape(values[i]) : ''), ''));

/** Mark a trusted string as HTML. Never pass user input. */
export const raw = (s) => new Safe(String(s));

export const isSafe = (v) => v instanceof Safe;
