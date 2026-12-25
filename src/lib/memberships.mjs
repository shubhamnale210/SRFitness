// Membership, renewal and payment rules. All writes happen in one database
// transaction and leave an audit entry. Historical rows are never edited:
// corrections are new rows (reversals, refunds) that point at the original.

import { randomBytes } from 'node:crypto';
import { addDays, addMonths, financialYear, isIsoDate, nowStamp, today as todayIST } from './dates.mjs';
import { audit } from './audit.mjs';
import { getSettings, setSetting } from './settings.mjs';

export const PAYMENT_METHODS = ['cash', 'upi', 'card', 'bank', 'other'];
const REFERENCE_REQUIRED = new Set(['upi', 'bank']);

export class RuleError extends Error {
  /** @param {Record<string,string>} fields field -> message */
  constructor(fields) {
    super(Object.values(fields).join(' '));
    this.fields = fields;
  }
}

/** Last day of a period that starts on `start`. Calendar months; end is inclusive. */
export function periodEnd(start, plan) {
  return plan.months ? addDays(addMonths(start, plan.months), -1) : addDays(start, plan.days - 1);
}

/**
 * Work out the next period for a renewal.
 * Policy 'after_expiry' (owner decision 2026-12-05): the new period starts the
 * day after the current expiry, whether the member renews early or late.
 * An owner may set a different start date with a reason.
 */
export function renewalPeriod({ currentExpiry, plan, today = todayIST(), overrideStart = null }) {
  let start;
  let basis;
  if (overrideStart) {
    start = overrideStart;
    basis = 'override';
  } else if (currentExpiry) {
    start = addDays(currentExpiry, 1);
    basis = 'after_expiry';
  } else {
    start = today;
    basis = 'no_previous';
  }
  const end = periodEnd(start, plan);
  return { start, end, basis, endsInPast: end < today, lapsedDays: currentExpiry && currentExpiry < today ? daysDiff(currentExpiry, today) : 0 };
}

const daysDiff = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 86_400_000);

/** Sequential receipt numbers per Indian financial year: SRF/2026-27/00001 */
export function nextReceiptNo(db, date) {
  const fy = financialYear(date);
  const key = `receipt_seq_${fy}`;
  const current = Number(getSettings(db)[key] ?? 0) + 1;
  setSetting(db, key, String(current));
  return `SRF/${fy}/${String(current).padStart(5, '0')}`;
}

export function newMemberId(db) {
  for (;;) {
    const id = `mem${randomBytes(4).toString('hex')}`;
    if (!db.prepare('SELECT 1 FROM members WHERE member_id = ?').get(id)) return id;
  }
}

export const newQrToken = () => randomBytes(16).toString('base64url');

/** Normalise an Indian mobile number: strips spaces, dashes, +91 / 0 prefix. */
export function normalisePhone(input) {
  let s = String(input ?? '').replace(/[\s\-().]/g, '');
  if (s.startsWith('+91')) s = s.slice(3);
  else if (s.length === 12 && s.startsWith('91')) s = s.slice(2);
  else if (s.length === 11 && s.startsWith('0')) s = s.slice(1);
  return s;
}
export const isValidPhone = (s) => /^[6-9]\d{9}$/.test(s);

const int = (v) => (v === '' || v === null || v === undefined ? NaN : Number(v));

/**
 * Validate the money part of a form. Returns numbers or throws RuleError.
 * Amounts are whole rupees.
 */
export function validateMoney({ fee, discount, amount_paid, method, reference }, { requirePayment = false } = {}) {
  const errors = {};
  const f = int(fee), d = discount === '' || discount == null ? 0 : int(discount), p = amount_paid === '' || amount_paid == null ? 0 : int(amount_paid);
  if (!Number.isInteger(f) || f < 0) errors.fee = 'Enter the fee in whole rupees.';
  if (!Number.isInteger(d) || d < 0) errors.discount = 'Enter the discount in whole rupees, or leave it empty.';
  else if (Number.isInteger(f) && d > f) errors.discount = 'Discount can’t be more than the fee.';
  const due = Number.isInteger(f) && Number.isInteger(d) ? Math.max(f - d, 0) : 0;
  if (!Number.isInteger(p) || p < 0) errors.amount_paid = 'Enter the amount received in whole rupees.';
  else if (p > due) errors.amount_paid = `Amount received can’t be more than the amount due (₹${due}).`;
  else if (requirePayment && p === 0) errors.amount_paid = 'Enter the amount received.';
  const ref = String(reference ?? '').trim();
  if (p > 0) {
    if (!PAYMENT_METHODS.includes(method)) errors.method = 'Choose how the member paid.';
    else if (REFERENCE_REQUIRED.has(method) && !/^[A-Za-z0-9/-]{6,40}$/.test(ref)) {
      errors.reference = method === 'upi'
        ? 'Enter the UPI transaction ID (UTR) from the payment screen, so the payment can be checked.'
        : 'Enter the bank reference number.';
    }
  }
  if (Object.keys(errors).length) throw new RuleError(errors);
  return { fee: f, discount: d, due, paid: p, method: p > 0 ? method : null, reference: ref || null };
}

function insertPayment(db, { memberId, membershipId, kind, amount, method, reference, note, userId, paidAt, reversesId = null }) {
  const at = paidAt ?? nowStamp();
  const receiptNo = kind === 'payment' ? nextReceiptNo(db, at.slice(0, 10)) : null;
  const id = db.prepare(`INSERT INTO payments
    (member_id, membership_id, kind, amount, method, reference, receipt_no, paid_at, reverses_payment_id, source, note, created_by, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'app', ?, ?, ?)`)
    .run(memberId, membershipId, kind, amount, method, reference, receiptNo, at, reversesId, note ?? null, userId, nowStamp()).lastInsertRowid;
  return { id: Number(id), receiptNo };
}

function insertMembership(db, { memberId, plan, start, end, money, kind, userId, notes }) {
  return Number(db.prepare(`INSERT INTO memberships
    (member_id, plan_id, plan_label, start_date, end_date, fee, discount, amount_due, kind, source, notes, created_by, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'app', ?, ?, ?)`)
    .run(memberId, plan.id, plan.name, start, end, money.fee, money.discount, money.due, kind, notes ?? null, userId, nowStamp()).lastInsertRowid);
}

export const getPlan = (db, id) => db.prepare('SELECT * FROM plans WHERE id = ? AND active = 1').get(Number(id));

/**
 * Register a member with their first membership and (optionally) a payment.
 * @returns {{memberId: string, membershipId: number, payment: {id:number, receiptNo:string}|null}}
 */
export function registerMember(db, userId, input) {
  return db.transaction(() => {
    const plan = getPlan(db, input.plan_id);
    if (!plan) throw new RuleError({ plan_id: 'Choose a plan.' });
    const money = validateMoney(input);
    const start = input.start_date;
    const end = periodEnd(start, plan);
    const memberId = newMemberId(db);
    const now = nowStamp();
    db.prepare(`INSERT INTO members (member_id, name, phone_number, registration_date, expiration_date, status, notes, qr_token,
        whatsapp_opt_in, whatsapp_opt_in_at, source, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, 'app', ?, ?)`)
      .run(memberId, input.name, input.phone_number, input.registration_date, end, input.notes || null, newQrToken(),
        input.whatsapp_opt_in ? 1 : null, input.whatsapp_opt_in ? now : null, now, now);
    const membershipId = insertMembership(db, { memberId, plan, start, end, money, kind: 'new', userId });
    const payment = money.paid > 0
      ? insertPayment(db, { memberId, membershipId, kind: 'payment', amount: money.paid, method: money.method, reference: money.reference, userId })
      : null;
    audit(db, { userId, action: 'register_member', entity: 'member', entityId: memberId,
      details: { after: { name: input.name, phone_number: input.phone_number, plan: plan.name, start, end, ...money } } });
    return { memberId, membershipId, payment };
  })();
}

/** Renew a membership according to the configured policy. */
export function renewMembership(db, user, memberId, input) {
  return db.transaction(() => {
    const member = db.prepare('SELECT * FROM members WHERE member_id = ?').get(memberId);
    if (!member) throw new RuleError({ member: 'Member not found.' });
    if (member.status === 'archived') throw new RuleError({ member: 'This member is archived. Restore them before renewing.' });
    const plan = getPlan(db, input.plan_id);
    if (!plan) throw new RuleError({ plan_id: 'Choose a plan.' });
    let overrideStart = null;
    if (input.override_start) {
      if (user.role !== 'owner') throw new RuleError({ override_start: 'Only the owner can change the start date.' });
      if (!isIsoDate(input.override_start)) throw new RuleError({ override_start: 'Enter a valid start date.' });
      if (!String(input.override_reason ?? '').trim()) throw new RuleError({ override_reason: 'Give a reason for changing the start date.' });
      overrideStart = input.override_start;
    }
    const money = validateMoney(input);
    const period = renewalPeriod({ currentExpiry: member.expiration_date, plan, overrideStart });
    const membershipId = insertMembership(db, {
      memberId, plan, start: period.start, end: period.end, money, kind: 'renewal', userId: user.id,
      notes: overrideStart ? `Start date set by owner: ${input.override_reason.trim()}` : null,
    });
    const payment = money.paid > 0
      ? insertPayment(db, { memberId, membershipId, kind: 'payment', amount: money.paid, method: money.method, reference: money.reference, userId: user.id })
      : null;
    // Expiry only ever moves forward through renewals.
    const newExpiry = !member.expiration_date || period.end > member.expiration_date ? period.end : member.expiration_date;
    db.prepare('UPDATE members SET expiration_date = ?, updated_at = ? WHERE member_id = ?').run(newExpiry, nowStamp(), memberId);
    audit(db, { userId: user.id, action: 'renew_membership', entity: 'member', entityId: memberId, details: {
      before: { expiration_date: member.expiration_date },
      after: { expiration_date: newExpiry, plan: plan.name, start: period.start, end: period.end, basis: period.basis, ...money },
      reason: overrideStart ? input.override_reason.trim() : undefined,
    } });
    return { membershipId, payment, period };
  })();
}

/** Pay off (part of) the balance of an existing membership period. */
export function recordDuePayment(db, userId, membershipId, input) {
  return db.transaction(() => {
    const b = db.prepare('SELECT * FROM membership_balances WHERE membership_id = ?').get(Number(membershipId));
    if (!b) throw new RuleError({ membership: 'Membership period not found.' });
    if (b.balance === null) throw new RuleError({ membership: 'This is a legacy period with no recorded fee, so a due can’t be paid against it.' });
    if (b.balance <= 0) throw new RuleError({ amount_paid: 'Nothing is due on this period.' });
    const money = validateMoney({ fee: b.balance, discount: 0, amount_paid: input.amount_paid, method: input.method, reference: input.reference }, { requirePayment: true });
    const payment = insertPayment(db, { memberId: b.member_id, membershipId: b.membership_id, kind: 'payment', amount: money.paid, method: money.method, reference: money.reference, userId, note: input.note });
    audit(db, { userId, action: 'record_payment', entity: 'payment', entityId: payment.id,
      details: { after: { member_id: b.member_id, membership_id: b.membership_id, amount: money.paid, method: money.method, reference: money.reference } } });
    return payment;
  })();
}

/** Cancel a payment entered in error. Owner only. The original row is kept. */
export function reversePayment(db, user, paymentId, reason) {
  return db.transaction(() => {
    if (user.role !== 'owner') throw new RuleError({ reason: 'Only the owner can reverse a payment.' });
    if (!String(reason ?? '').trim()) throw new RuleError({ reason: 'Give a reason for the reversal.' });
    const p = db.prepare('SELECT * FROM payments WHERE id = ?').get(Number(paymentId));
    if (!p || p.kind !== 'payment') throw new RuleError({ reason: 'Only a payment can be reversed.' });
    if (p.amount === null || p.amount === 0) throw new RuleError({ reason: 'This payment has no amount to reverse.' });
    if (db.prepare('SELECT 1 FROM payments WHERE reverses_payment_id = ?').get(p.id)) throw new RuleError({ reason: 'This payment has already been reversed.' });
    const r = insertPayment(db, { memberId: p.member_id, membershipId: p.membership_id, kind: 'reversal', amount: -p.amount, method: p.method === 'online_legacy' ? 'other' : p.method, reference: null, userId: user.id, note: reason.trim(), reversesId: p.id });
    audit(db, { userId: user.id, action: 'reverse_payment', entity: 'payment', entityId: p.id, details: { reason: reason.trim(), after: { reversal_id: r.id, amount: -p.amount } } });
    return r;
  })();
}

/** Money returned to a member. Owner only. Does not reopen a due. */
export function recordRefund(db, user, memberId, { amount, method, reference, reason, membership_id }) {
  return db.transaction(() => {
    if (user.role !== 'owner') throw new RuleError({ amount: 'Only the owner can record a refund.' });
    const errors = {};
    const a = Number(amount);
    if (!Number.isInteger(a) || a <= 0) errors.amount = 'Enter the refunded amount in whole rupees.';
    if (!PAYMENT_METHODS.includes(method)) errors.method = 'Choose how the money was returned.';
    if (!String(reason ?? '').trim()) errors.reason = 'Give a reason for the refund.';
    const collected = db.prepare(`SELECT coalesce(sum(amount), 0) s FROM payments WHERE member_id = ?`).get(memberId).s;
    if (!errors.amount && a > collected) errors.amount = `Refund can’t be more than the member’s net payments (₹${collected}).`;
    if (Object.keys(errors).length) throw new RuleError(errors);
    const msId = membership_id ? Number(membership_id) : null;
    if (msId && !db.prepare('SELECT 1 FROM memberships WHERE id = ? AND member_id = ?').get(msId, memberId)) throw new RuleError({ membership_id: 'That period belongs to another member.' });
    const r = insertPayment(db, { memberId, membershipId: msId, kind: 'refund', amount: -a, method, reference: String(reference ?? '').trim() || null, userId: user.id, note: reason.trim() });
    audit(db, { userId: user.id, action: 'refund', entity: 'member', entityId: memberId, details: { reason: reason.trim(), after: { refund_id: r.id, amount: -a, method } } });
    return r;
  })();
}

/** Membership status for display. */
export function memberStatus(member, { today = todayIST(), soonDays = 7 } = {}) {
  if (member.status === 'archived') return 'archived';
  if (member.is_trainer === 1 && member.trainer_status === 'active' && !member.expiration_date) return 'active';
  if (!member.expiration_date) return 'none';
  if (member.expiration_date < today) return 'expired';
  if (member.expiration_date <= addDays(today, soonDays)) return 'expiring';
  return 'active';
}

export const soonDaysOf = (settings) => Number(settings?.expiring_soon_days ?? 7) || 7;
