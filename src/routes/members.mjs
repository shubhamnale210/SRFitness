import multipart from '@fastify/multipart';
import QRCode from 'qrcode';
import { createReadStream, existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { html, raw } from '../lib/html.mjs';
import { addDays, displayDate, displayDateTime, isIsoDate, nowStamp, today } from '../lib/dates.mjs';
import { rupees, count, displayName, formatPhone, METHOD_LABELS } from '../lib/format.mjs';
import { audit, diff } from '../lib/audit.mjs';
import {
  ATTENDANCE_STATUS_SQL, attendanceMembership,
} from '../lib/checkin.mjs';
import {
  RuleError, registerMember, renewMembership, recordDuePayment, renewalPeriod, periodEnd, memberStatus,
  soonDaysOf, normalisePhone, isValidPhone, newQrToken, validateMoney,
} from '../lib/memberships.mjs';
import { listMembers, memberCounts, memberBalance, MEMBER_FILTERS, MEMBER_SORTS } from '../lib/queries.mjs';
import { csrfField, errorSummary, field, badge, pagination, paging, PAGE_SIZES, emptyState, person, initials, tint } from '../views/layout.mjs';
import { revokeAll } from './biometrics.mjs';
import { revokeFaces } from '../lib/face.mjs';
import { csvResponse } from './util.mjs';

// Relative to the app folder, not wherever the app was started from.
export const PHOTO_DIR = resolve(fileURLToPath(new URL('../../', import.meta.url)), process.env.SRF_PHOTOS ?? 'data/photos');
const MAX_PHOTO = 3 * 1024 * 1024;

const METHOD_CHOICES = [
  { value: 'cash', label: 'Cash' }, { value: 'upi', label: 'UPI' }, { value: 'card', label: 'Card' },
  { value: 'bank', label: 'Bank transfer' }, { value: 'other', label: 'Other' },
];

export function avatar(m, size = '') {
  return m.photo_path
    ? html`<img class="avatar ${size}" src="/members/${m.member_id}/photo?v=${m.updated_at ?? ''}" alt="">`
    : html`<span class="avatar ${size} ${size === 'avatar-xl' ? '' : tint(displayName(m.name))}" aria-hidden="true">${initials(displayName(m.name))}</span>`;
}

/** Plan radio cards. `periodFor(plan)` returns {start, end} to show under each plan. */
function planChoices({ plans, value, error, periodFor }) {
  return html`<fieldset class="${error ? 'has-error' : ''}" id="f-plan_id">
    <legend>Plan</legend>
    ${error ? html`<p class="field-error" id="f-plan_id-error"><span aria-hidden="true">!</span> ${error}</p>` : ''}
    <div class="radio-cards">
      ${plans.map((p) => {
        const per = periodFor?.(p);
        return html`<label class="radio-card">
          <input type="radio" name="plan_id" value="${p.id}" ${String(value) === String(p.id) ? raw('checked') : ''} required>
          <span><strong>${p.name}</strong> ${rupees(p.fee)}
          ${per ? html`<span class="hint">${displayDate(per.start)} – ${displayDate(per.end)}</span>` : ''}</span>
        </label>`;
      })}
    </div>
  </fieldset>`;
}

function paymentFields({ v, errors, dueLabel = 'Amount due' }) {
  return html`
    <div class="form-grid">
      ${field({ name: 'fee', label: 'Fee (₹)', type: 'number', value: v.fee, error: errors.fee, required: true, attrs: { min: 0, step: 1, inputmode: 'numeric' } })}
      ${field({ name: 'discount', label: 'Discount (₹)', type: 'number', value: v.discount, error: errors.discount, attrs: { min: 0, step: 1, inputmode: 'numeric' } })}
      ${field({ name: 'amount_paid', label: 'Amount received now (₹)', type: 'number', value: v.amount_paid, error: errors.amount_paid, required: true, hint: 'Enter less than the amount due to record a part payment.', attrs: { min: 0, step: 1, inputmode: 'numeric' } })}
    </div>
    <fieldset class="${errors.method ? 'has-error' : ''}" id="f-method">
      <legend>Payment method</legend>
      ${errors.method ? html`<p class="field-error"><span aria-hidden="true">!</span> ${errors.method}</p>` : ''}
      <div class="radio-cards">
        ${METHOD_CHOICES.map((m) => html`<label class="radio-card"><input type="radio" name="method" value="${m.value}" ${v.method === m.value ? raw('checked') : ''}><span><strong>${m.label}</strong></span></label>`)}
      </div>
    </fieldset>
    <div data-ref-field ${v.method === 'cash' ? raw('hidden') : ''}>
      ${field({ name: 'reference', label: 'Transaction ID / UTR', value: v.reference, error: errors.reference, hint: 'Required for UPI and bank transfers: copy the 12-digit UTR from the payment confirmation. Only record UPI once you have seen the money arrive.', attrs: { autocomplete: 'off', spellcheck: 'false' } })}
    </div>
    <div class="summary-box" aria-live="polite">
      <dl>
        <dt>${dueLabel}</dt><dd data-out="due">${rupees(Math.max((Number(v.fee) || 0) - (Number(v.discount) || 0), 0))}</dd>
        <dt>Received now</dt><dd data-out="paid">${rupees(Number(v.amount_paid) || 0)}</dd>
        <dt class="total">Balance left</dt><dd class="total" data-out="balance">${rupees(Math.max((Number(v.fee) || 0) - (Number(v.discount) || 0) - (Number(v.amount_paid) || 0), 0))}</dd>
        <dt>Membership period</dt><dd><span data-out="start">${v._start ? displayDate(v._start) : '—'}</span> – <span data-out="end">${v._end ? displayDate(v._end) : '—'}</span></dd>
      </dl>
    </div>`;
}

const moneyErrors = (e) => (e instanceof RuleError ? e.fields : null);

export default async function memberRoutes(app) {
  const { db } = app;
  app.register(multipart, { limits: { fileSize: MAX_PHOTO, files: 1, fields: 5 } });
  mkdirSync(PHOTO_DIR, { recursive: true });

  const plans = () => db.prepare('SELECT * FROM plans WHERE active = 1 ORDER BY sort, id').all();
  const getMember = (id) => db.prepare('SELECT * FROM members WHERE member_id = ?').get(id);
  const notFound = (reply) => reply.code(404).page({ title: 'Member not found', body: html`<p>No member has that ID. They may have been deleted.</p><p><a class="btn" href="/members">Back to members</a></p>` });

  // ----- Directory --------------------------------------------------------
  app.get('/members', async (req, reply) => {
    const soonDays = soonDaysOf(req.settings);
    const { q = '', filter = 'all', sort = 'name', dir = 'asc', page = 1 } = req.query;
    const per = PAGE_SIZES.includes(Number(req.query.per)) ? Number(req.query.per) : PAGE_SIZES[0];
    const r = listMembers(db, { q, filter, sort, dir, page, perPage: per, soonDays });
    const counts = memberCounts(db, { soonDays });
    const base = { q, filter: r.filter, sort: r.sort, dir: r.dir, per: per === PAGE_SIZES[0] ? '' : per };
    const qs = (o) => '/members?' + new URLSearchParams(Object.fromEntries(Object.entries({ ...base, ...o }).filter(([, v]) => v !== '' && v != null)));
    const sortHeader = (key, label, cls = '') => {
      const activeSort = r.sort === key;
      const nextDir = activeSort && r.dir === 'asc' ? 'desc' : 'asc';
      return html`<th scope="col" class="${cls}" ${activeSort ? raw(`aria-sort="${r.dir === 'asc' ? 'ascending' : 'descending'}"`) : ''}>
        <a class="sort-link" href="${qs({ sort: key, dir: nextDir, page: 1 })}">${label}${activeSort ? (r.dir === 'asc' ? ' ▲' : ' ▼') : ''}<span class="visually-hidden">, sort ${nextDir === 'asc' ? 'ascending' : 'descending'}</span></a></th>`;
    };
    const t = today();
    return reply.page({
      title: 'Members', active: 'members',
      actions: html`<a class="btn btn-primary" href="/members/new">Register member</a>
        ${req.user.role === 'owner' ? html`<a class="btn" href="${qs({}).replace('/members?', '/members/export.csv?')}">Export CSV</a>` : ''}`,
      body: html`
        <form class="toolbar" method="get" action="/members" role="search" aria-label="Filter this list">
          <div class="field grow">
            <label for="f-q">Search by name, member ID or phone</label>
            <input id="f-q" name="q" type="search" value="${q}" autocomplete="off">
          </div>
          <input type="hidden" name="filter" value="${r.filter}">
          <input type="hidden" name="sort" value="${r.sort}">
          <input type="hidden" name="dir" value="${r.dir}">
          <button class="btn" type="submit">Search</button>
          ${q ? html`<a class="btn btn-quiet" href="${qs({ q: '', page: 1 })}">Clear search</a>` : ''}
        </form>
        <ul class="chips" aria-label="Filter members">
          ${Object.entries(MEMBER_FILTERS).map(([k, label]) => html`<li><a href="${qs({ filter: k, page: 1 })}" ${r.filter === k ? raw('aria-current="true"') : ''}>${label} (${count(counts[k])})</a></li>`)}
        </ul>
        ${r.rows.length === 0 ? emptyState(q ? `No members match “${q}”` : 'No members in this list',
            q ? 'Check the spelling, try part of the phone number, or clear the filter.' : 'Try another filter.',
            html`<a class="btn btn-primary" href="/members/new">Register member</a>`) : html`
        <div class="table-wrap">
          <table class="table-responsive">
            <caption class="visually-hidden">Members, ${MEMBER_FILTERS[r.filter]}</caption>
            <thead><tr>
              ${sortHeader('name', 'Name')}
              <th scope="col">Member ID</th>
              <th scope="col">Phone</th>
              ${sortHeader('registered', 'Registered')}
              ${sortHeader('expiry', 'Expires')}
              <th scope="col">Status</th>
              ${sortHeader('balance', 'Due', 'num')}
              <th scope="col">Last visit</th>
            </tr></thead>
            <tbody>
              ${r.rows.map((m) => html`<tr>
                <td data-label="Name">${person({ name: displayName(m.name), href: `/members/${m.member_id}`, photo: m.photo_path ? `/members/${m.member_id}/photo?v=${m.updated_at ?? ''}` : null })}</td>
                <td data-label="Member ID" class="mono">${m.member_id}</td>
                <td data-label="Phone" class="nowrap">${formatPhone(m.phone_number)}</td>
                <td data-label="Registered" class="nowrap">${m.registration_date_approx ? html`<span title="Imported: on or before this date">≤ ${displayDate(m.registration_date)}</span>` : displayDate(m.registration_date)}</td>
                <td data-label="Expires" class="nowrap">${displayDate(m.expiration_date)}</td>
                <td data-label="Status">${badge(memberStatus(m, { today: t, soonDays }))}${m.is_trainer ? html` <span class="badge badge-ok">Trainer</span>` : ''}</td>
                <td data-label="Due" class="num">${m.balance > 0 ? rupees(m.balance) : '—'}</td>
                <td data-label="Last visit" class="nowrap">${m.last_visit ? displayDate(m.last_visit) : '—'}</td>
              </tr>`)}
            </tbody>
          </table>
        </div>
        ${pagination({ page: r.page, pages: r.pages, total: r.total, per, defaultPer: PAGE_SIZES[0], sizes: PAGE_SIZES, query: base, path: '/members', noun: 'members' })}`}`,
    });
  });

  app.get('/members/export.csv', { preHandler: app.requireOwner }, async (req, reply) => {
    const { q = '', filter = 'all', sort = 'name', dir = 'asc' } = req.query;
    const soonDays = soonDaysOf(req.settings);
    const r = listMembers(db, { q, filter, sort, dir, page: 1, perPage: 100_000, soonDays });
    audit(db, { userId: req.user.id, action: 'export_members', entity: 'member', details: { filter, q, rows: r.rows.length } });
    return csvResponse(reply, `members-${filter}-${today()}.csv`,
      ['Member ID', 'Name', 'Phone', 'Registered', 'Registration date is approximate', 'Expires', 'Status', 'Outstanding (Rs)', 'Last visit'],
      r.rows.map((m) => [m.member_id, m.name, m.phone_number, m.registration_date, m.registration_date_approx ? 'yes' : 'no', m.expiration_date,
        memberStatus(m, { soonDays }), m.balance, m.last_visit ?? '']));
  });

  // ----- Register ----------------------------------------------------------
  const registerForm = (req, v, errors = {}, duplicates = []) => {
    const ps = plans();
    const plan = ps.find((p) => String(p.id) === String(v.plan_id));
    if (plan && isIsoDate(v.start_date)) { v._start = v.start_date; v._end = periodEnd(v.start_date, plan); }
    return html`
      ${errorSummary(errors)}
      <form method="post" action="/members/new" novalidate data-membership-form data-plans="${JSON.stringify(ps.map((p) => ({ id: p.id, fee: p.fee, months: p.months, days: p.days })))}">
        ${csrfField(req)}
        <section class="panel" aria-labelledby="h-person">
          <h2 id="h-person">Member</h2>
          <div class="form-grid">
            ${field({ name: 'name', label: 'Full name', value: v.name, error: errors.name, required: true, attrs: { autocomplete: 'off', autofocus: !Object.keys(errors).length } })}
            ${field({ name: 'phone_number', label: 'Mobile number', type: 'tel', value: v.phone_number, error: errors.phone_number, required: true, hint: '10 digits, e.g. 98765 43210', attrs: { inputmode: 'numeric', autocomplete: 'off' } })}
            ${field({ name: 'registration_date', label: 'Registration date', type: 'date', value: v.registration_date, error: errors.registration_date, required: true, attrs: { max: today() } })}
          </div>
          ${duplicates.length ? html`<div class="notice notice-warn" role="alert">
              <p><strong>This mobile number is already registered:</strong></p>
              <ul>${duplicates.map((d) => html`<li><a href="/members/${d.member_id}">${displayName(d.name)}</a> (${d.member_id})${d.status === 'archived' ? ' – archived' : ''}</li>`)}</ul>
              <p>If this is the same person, open their profile and renew instead.</p>
              ${field({ name: 'confirm_duplicate', label: 'This is a different person sharing the number', type: 'checkbox', value: v.confirm_duplicate })}
            </div>` : ''}
          ${field({ name: 'whatsapp_opt_in', label: 'Member agrees to receive membership reminders on WhatsApp', type: 'checkbox', value: v.whatsapp_opt_in, hint: 'Ask the member. Leave unticked if they say no or you didn’t ask.' })}
          ${field({ name: 'notes', label: 'Notes', type: 'textarea', value: v.notes, error: errors.notes, wide: true })}
        </section>
        <section class="panel" aria-labelledby="h-plan">
          <h2 id="h-plan">Membership and payment</h2>
          ${planChoices({ plans: ps, value: v.plan_id, error: errors.plan_id })}
          <div class="form-grid">
            ${field({ name: 'start_date', label: 'Membership starts', type: 'date', value: v.start_date, error: errors.start_date, required: true })}
          </div>
          ${paymentFields({ v, errors })}
        </section>
        <div class="btn-row">
          <button class="btn btn-primary" type="submit">Register member</button>
          <a class="btn btn-quiet" href="/members">Cancel</a>
        </div>
      </form>`;
  };

  app.get('/members/new', async (req, reply) => {
    const ps = plans();
    const first = ps[0];
    return reply.page({
      title: 'Register member', active: 'members', crumbs: [{ href: '/members', label: 'Members' }],
      body: registerForm(req, { registration_date: today(), start_date: today(), plan_id: first?.id, fee: first?.fee, discount: '', amount_paid: first?.fee, method: 'cash' }),
    });
  });

  app.post('/members/new', async (req, reply) => {
    const v = { ...req.body };
    const errors = {};
    v.name = String(v.name ?? '').trim().replace(/\s+/g, ' ');
    v.phone_number = normalisePhone(v.phone_number);
    if (v.name.length < 2) errors.name = 'Enter the member’s full name.';
    else if (v.name.length > 100) errors.name = 'Use 100 characters or fewer.';
    if (!isValidPhone(v.phone_number)) errors.phone_number = 'Enter a 10-digit mobile number starting with 6, 7, 8 or 9.';
    if (!isIsoDate(v.registration_date)) errors.registration_date = 'Enter the registration date.';
    else if (v.registration_date > today()) errors.registration_date = 'Registration date can’t be in the future.';
    if (!isIsoDate(v.start_date)) errors.start_date = 'Enter the date the membership starts.';
    if (String(v.notes ?? '').length > 1000) errors.notes = 'Use 1,000 characters or fewer.';
    try { validateMoney(v); } catch (e) { if (!moneyErrors(e)) throw e; Object.assign(errors, e.fields); }

    let duplicates = [];
    if (!errors.phone_number) {
      duplicates = db.prepare('SELECT member_id, name, status FROM members WHERE phone_number = ? ORDER BY name').all(v.phone_number);
      const sameName = duplicates.find((d) => d.name.trim().toLowerCase() === v.name.toLowerCase());
      if (sameName) errors.phone_number = `${displayName(sameName.name)} is already registered with this number (${sameName.member_id}). Renew their membership instead.`;
      else if (duplicates.length && !v.confirm_duplicate) errors.confirm_duplicate = 'This number belongs to another member. Confirm this is a different person.';
    }
    const render = (code) => reply.code(code).page({ title: 'Register member', active: 'members', crumbs: [{ href: '/members', label: 'Members' }], body: registerForm(req, v, errors, duplicates) });
    if (Object.keys(errors).length) return render(422);
    try {
      const r = registerMember(db, req.user.id, v);
      return reply.redirect(`/members/${r.memberId}?n=member_created${r.payment ? `&receipt=${r.payment.id}` : ''}`);
    } catch (e) {
      if (!moneyErrors(e)) throw e;
      Object.assign(errors, e.fields);
      return render(422);
    }
  });

  // ----- Profile ------------------------------------------------------------
  app.get('/members/:id', async (req, reply) => {
    const m = getMember(req.params.id);
    if (!m) return notFound(reply);
    const owner = req.user.role === 'owner';
    const soonDays = soonDaysOf(req.settings);
    const status = memberStatus(m, { soonDays });
    const balance = memberBalance(db, m.member_id);
    const periods = db.prepare(`SELECT ms.*, b.paid, b.balance FROM memberships ms JOIN membership_balances b ON b.membership_id = ms.id
      WHERE ms.member_id = ? ORDER BY ms.end_date DESC, ms.id DESC`).all(m.member_id);
    const payments = db.prepare(`SELECT p.*, (SELECT r.id FROM payments r WHERE r.reverses_payment_id = p.id) AS reversed_by
      FROM payments p WHERE p.member_id = ? ORDER BY p.paid_at DESC, p.id DESC`).all(m.member_id);
    const visits = db.prepare(`SELECT check_in FROM attendances WHERE member_id = ? ORDER BY check_in DESC LIMIT 10`).all(m.member_id);
    const fingers = db.prepare('SELECT provider FROM biometric_enrollments WHERE member_id = ? AND revoked_at IS NULL').all(m.member_id);
    const hasFace = Boolean(db.prepare('SELECT 1 FROM face_enrollments WHERE member_id = ? AND revoked_at IS NULL').get(m.member_id));
    const visitStats = db.prepare(`SELECT count(*) n, sum(check_in >= ?) last30 FROM attendances WHERE member_id = ?`).get(addDays(today(), -30), m.member_id);
    const issues = owner ? db.prepare(`SELECT * FROM data_issues WHERE entity = 'member' AND entity_id = ? AND status = 'open'`).all(m.member_id) : [];
    const totalPaid = payments.reduce((s, p) => s + (p.amount ?? 0), 0);
    const periodPg = paging(req.query, periods.length, { key: 'periods', per: 5, sizes: null });
    const payPg = paging(req.query, payments.length, { key: 'pays', per: 10, sizes: null });
    const receiptId = Number(req.query.receipt) || null;
    const legacyExpiryDiffers = m.legacy_expiration_date && m.legacy_expiration_date !== m.expiration_date;

    return reply.page({
      title: displayName(m.name), active: 'members', crumbs: [{ href: '/members', label: 'Members' }],
      heading: html`<span class="member-head">${avatar(m)}<span>${displayName(m.name)} ${badge(status)}${m.is_trainer ? html` <span class="badge badge-ok">${m.trainer_status === 'active' ? 'Trainer' : 'Trainer (inactive)'}</span>` : ''}</span></span>`,
      notice: req.query.n === 'member_created' || req.query.n === 'renewed'
        ? { kind: 'success', text: html`${req.query.n === 'renewed' ? 'Membership renewed.' : 'Member registered.'} ${receiptId ? html`<a href="/payments/${receiptId}/receipt">Open receipt</a>` : 'No payment was recorded.'}` }
        : undefined,
      actions: m.erased_at ? html`<span class="badge badge-muted">Personal details erased ${displayDate(m.erased_at.slice(0, 10))}</span>`
        : m.status === 'archived'
        ? html`<form class="inline-form" method="post" action="/members/${m.member_id}/restore">${csrfField(req)}<button class="btn btn-primary" type="submit">Restore member</button></form>`
        : html`<a class="btn btn-primary" href="/members/${m.member_id}/renew">Renew</a>
               <a class="btn" href="/members/${m.member_id}/edit">Edit</a>
               ${owner ? (m.is_trainer ? html`<a class="btn" href="/trainers/${m.member_id}">Trainer profile</a>` : html`<a class="btn" href="/trainers/from-member/${m.member_id}">Make trainer</a>`) : ''}`,
      body: html`
        ${issues.length ? html`<div class="notice notice-warn"><strong>Imported data to check:</strong>
          <ul>${issues.map((i) => html`<li>${i.detail} <a href="/data-issues/${i.id}">Review</a></li>`)}</ul></div>` : ''}
        <div class="cols">
          <section class="panel" aria-labelledby="h-details">
            <h2 id="h-details">Details</h2>
            <dl class="facts">
              <dt>Member ID</dt><dd class="mono">${m.member_id}</dd>
              ${m.erased_at ? '' : html`<dt>Mobile</dt><dd>${formatPhone(m.phone_number)}${isValidPhone(m.phone_number) ? '' : html` ${badge('due')} <span class="muted">Not a valid mobile number</span>`}</dd>`}
              <dt>Registered</dt><dd>${m.registration_date_approx ? html`On or before ${displayDate(m.registration_date)} <span class="muted">(joined before records began)</span>` : displayDate(m.registration_date)}</dd>
              <dt>Membership expires</dt><dd><strong>${displayDate(m.expiration_date)}</strong>${legacyExpiryDiffers ? html` <span class="muted">(imported as ${displayDate(m.legacy_expiration_date)})</span>` : ''}</dd>
              <dt>Outstanding</dt><dd>${balance > 0 ? html`<strong>${rupees(balance)}</strong>` : '₹0'}${periods.some((p) => p.source === 'legacy') ? html` <span class="muted">· dues before this system are unknown</span>` : ''}</dd>
              ${owner ? html`<dt>Total paid</dt><dd>${rupees(totalPaid)} <span class="muted">across ${payments.filter((p) => p.kind === 'payment').length} payments</span></dd>` : ''}
              ${m.erased_at ? '' : html`<dt>WhatsApp reminders</dt><dd>${m.whatsapp_opt_in === 1 ? `Agreed ${displayDate(m.whatsapp_opt_in_at?.slice(0, 10))}` : m.whatsapp_opt_in === 0 ? `Declined ${m.whatsapp_opt_in_at ? displayDate(m.whatsapp_opt_in_at.slice(0, 10)) : ''}` : m.whatsapp_opt_in_requested_at ? `Asked ${displayDate(m.whatsapp_opt_in_requested_at.slice(0, 10))}, no reply yet` : 'Not asked yet'}
                <form class="btn-row" method="post" action="/members/${m.member_id}/whatsapp">${csrfField(req)}
                  ${m.whatsapp_opt_in !== 1 ? html`<button class="btn" name="answer" value="yes" type="submit">Record: agreed</button>` : ''}
                  ${m.whatsapp_opt_in !== 0 ? html`<button class="btn" name="answer" value="no" type="submit">${m.whatsapp_opt_in === 1 ? 'Record: stop reminders' : 'Record: declined'}</button>` : ''}
                </form></dd>`}
              ${m.notes ? html`<dt>Notes</dt><dd>${m.notes}</dd>` : ''}
              ${m.status === 'archived' ? html`<dt>Archived</dt><dd>${displayDateTime(m.archived_at)}: ${m.archived_reason}</dd>` : ''}
            </dl>
          </section>
          ${m.erased_at ? html`<section class="panel" aria-labelledby="h-erased"><h2 id="h-erased">Personal details erased</h2>
            <p>Name, phone number, photo, notes, QR code, WhatsApp messages, fingerprint and face records were removed on ${displayDateTime(m.erased_at)}. The payments and check-ins below are kept so that money totals stay correct.</p></section>` : html`<section class="panel" aria-labelledby="h-access">
            <h2 id="h-access">Check-in methods</h2>
            <div class="member-head">
              <img class="qr" src="/members/${m.member_id}/qr.svg?v=${encodeURIComponent(m.qr_token)}" alt="QR code for ${displayName(m.name)}" width="180" height="180">
              <div>
                <p><strong>QR code:</strong> active. Contains a random code only, no personal details.</p>
                <p><strong>Fingerprint:</strong> ${fingers.length ? `${fingers.length} finger${fingers.length > 1 ? 's' : ''} enrolled` : 'not enrolled'}${req.settings.fingerprint_mode === 'test' && fingers.some((f) => f.provider === 'test') ? ' (test)' : ''}. <a href="/members/${m.member_id}/fingerprint">${fingers.length ? 'Manage fingerprint' : 'Enrol fingerprint'}</a></p>
                <p><strong>Face:</strong> ${hasFace ? 'enrolled' : 'not enrolled'}. ${req.settings.face_mode === 'on' || hasFace
                  ? html`<a href="/members/${m.member_id}/face">${hasFace ? 'Manage face' : 'Enrol face'}</a>`
                  : req.user.role === 'owner' ? html`Face recognition is off. <a href="/settings#face">Turn it on in Settings</a>.` : 'Face recognition is off. Ask the owner to turn it on.'}</p>
                <div class="btn-row">
                  <a class="btn" href="/members/${m.member_id}/card">Print member card</a>
                  <form class="inline-form" method="post" action="/members/${m.member_id}/qr/reissue" data-confirm="Issue a new QR code? The member’s old card will stop working.">${csrfField(req)}<button class="btn" type="submit">Issue new QR code</button></form>
                </div>
              </div>
            </div>
          </section>`}
        </div>

        <section class="panel" id="periods" aria-labelledby="h-periods">
          <div class="panel-head"><h2 id="h-periods">Membership periods</h2>
            ${m.status !== 'archived' ? html`<a href="/members/${m.member_id}/renew">Renew membership</a>` : ''}</div>
          ${periods.length === 0 ? html`<p class="muted">No membership periods recorded.</p>` : html`
          <div class="table-wrap"><table class="table-responsive">
            <thead><tr><th scope="col">Plan</th><th scope="col">Starts</th><th scope="col">Ends</th>${owner ? html`<th scope="col" class="num">Due</th><th scope="col" class="num">Paid</th>` : ''}<th scope="col" class="num">Balance</th><th scope="col"><span class="visually-hidden">Actions</span></th></tr></thead>
            <tbody>${periods.slice(periodPg.offset, periodPg.offset + periodPg.per).map((p) => html`<tr>
              <td data-label="Plan">${p.plan_label}${p.notes ? html`<br><span class="muted">${p.notes}</span>` : ''}</td>
              <td data-label="Starts" class="nowrap">${p.start_date ? displayDate(p.start_date) : html`<span class="muted">Not recorded</span>`}</td>
              <td data-label="Ends" class="nowrap">${displayDate(p.end_date)}</td>
              ${owner ? html`<td data-label="Due" class="num">${p.amount_due === null ? html`<span class="muted">Unknown</span>` : rupees(p.amount_due)}</td>
              <td data-label="Paid" class="num">${rupees(p.paid)}</td>` : ''}
              <td data-label="Balance" class="num">${p.balance === null ? html`<span class="muted">Unknown</span>` : p.balance > 0 ? html`<strong>${rupees(p.balance)}</strong>` : '₹0'}</td>
              <td>${p.balance > 0 ? html`<a href="/members/${m.member_id}/pay?membership=${p.id}">Record payment</a>` : ''}</td>
            </tr>`)}</tbody>
          </table></div>
          ${pagination({ ...periodPg, query: { pays: payPg.page > 1 ? payPg.page : '' }, path: `/members/${m.member_id}`, noun: 'periods', anchor: '#periods' })}`}
        </section>

        ${owner ? html`<section class="panel" id="payments" aria-labelledby="h-payments">
          <div class="panel-head"><h2 id="h-payments">Payments</h2>
            <a href="/members/${m.member_id}/refund">Record a refund</a></div>
          ${payments.length === 0 ? html`<p class="muted">No payments recorded.</p>` : html`
          <div class="table-wrap"><table class="table-responsive">
            <thead><tr><th scope="col">Date</th><th scope="col">Type</th><th scope="col" class="num">Amount</th><th scope="col">Method</th><th scope="col">Receipt / reference</th><th scope="col"><span class="visually-hidden">Actions</span></th></tr></thead>
            <tbody>${payments.slice(payPg.offset, payPg.offset + payPg.per).map((p) => html`<tr class="${p.reversed_by ? 'row-muted' : ''}">
              <td data-label="Date" class="nowrap">${displayDateTime(p.paid_at)}</td>
              <td data-label="Type">${p.kind === 'payment' ? (p.reversed_by ? 'Payment (reversed)' : 'Payment') : p.kind === 'refund' ? 'Refund' : 'Reversal'}${p.note ? html`<br><span class="muted">${p.note}</span>` : ''}</td>
              <td data-label="Amount" class="num ${p.reversed_by ? 'strike' : ''}">${rupees(p.amount)}</td>
              <td data-label="Method">${METHOD_LABELS[p.method]}</td>
              <td data-label="Receipt">${p.receipt_no ? html`<span class="mono">${p.receipt_no}</span>` : p.source === 'legacy' ? html`<span class="muted">Legacy #${p.legacy_transaction_id}</span>` : ''}${p.reference ? html`<br><span class="mono">${p.reference}</span>` : ''}</td>
              <td class="nowrap">${p.kind === 'payment' ? html`<a href="/payments/${p.id}/receipt">Receipt</a>` : ''}
                ${p.kind === 'payment' && !p.reversed_by && p.amount > 0 ? html` · <a href="/payments/${p.id}/reverse">Reverse</a>` : ''}</td>
            </tr>`)}</tbody>
          </table></div>
          ${pagination({ ...payPg, query: { periods: periodPg.page > 1 ? periodPg.page : '' }, path: `/members/${m.member_id}`, noun: 'payments', anchor: '#payments' })}`}
        </section>` : ''}

        <section class="panel" aria-labelledby="h-visits">
          <div class="panel-head"><h2 id="h-visits">Attendance</h2><a href="/members/${m.member_id}/attendance">Full history</a></div>
          <p>${count(visitStats.n)} visits in total · ${count(visitStats.last30 ?? 0)} in the last 30 days</p>
          ${visits.length ? html`<ul>${visits.map((a) => html`<li>${displayDateTime(a.check_in)}</li>`)}</ul>` : html`<p class="muted">No visits recorded.</p>`}
        </section>

        ${m.erased_at ? '' : html`<section class="panel" aria-labelledby="h-photo">
          <h2 id="h-photo">Photo</h2>
          <form method="post" action="/members/${m.member_id}/photo?_csrf=${encodeURIComponent(req.csrf)}" enctype="multipart/form-data" class="btn-row">
            <div class="field">
              <label for="f-photo">${m.photo_path ? 'Replace photo' : 'Add a photo'}</label>
              <p class="hint" id="f-photo-hint">JPEG, PNG or WebP, up to 3 MB. On a phone you can take one with the camera.</p>
              <input id="f-photo" name="photo" type="file" accept="image/jpeg,image/png,image/webp" capture="user" aria-describedby="f-photo-hint" required>
            </div>
            <button class="btn" type="submit">Upload photo</button>
          </form>
          ${m.photo_path ? html`<form method="post" action="/members/${m.member_id}/photo/remove" data-confirm="Remove this member’s photo?">${csrfField(req)}<button class="btn btn-quiet" type="submit">Remove photo</button></form>` : ''}
        </section>`}

        ${m.status !== 'archived' ? html`<section class="panel danger-zone" aria-labelledby="h-archive">
          <h2 id="h-archive">Archive member</h2>
          <p>Archiving hides the member from the active list. Their payments and attendance are kept, and you can restore them later.</p>
          <a class="btn" href="/members/${m.member_id}/archive">Archive member…</a>
          ${owner ? html` <a class="btn btn-quiet" href="/members/${m.member_id}/delete">Permanently delete…</a>` : ''}
        </section>` : owner && !m.erased_at ? html`<section class="panel danger-zone"><a class="btn btn-quiet" href="/members/${m.member_id}/delete">Permanently delete…</a></section>` : ''}
      `,
    });
  });

  // ----- Edit ---------------------------------------------------------------
  const editForm = (req, m, v, errors = {}) => {
    const owner = req.user.role === 'owner';
    return html`${errorSummary(errors)}
      <form method="post" action="/members/${m.member_id}/edit" novalidate class="panel">
        ${csrfField(req)}
        <div class="form-grid">
          ${field({ name: 'name', label: 'Full name', value: v.name, error: errors.name, required: true })}
          ${field({ name: 'phone_number', label: 'Mobile number', type: 'tel', value: v.phone_number, error: errors.phone_number, required: true, attrs: { inputmode: 'numeric' } })}
          ${field({ name: 'registration_date', label: 'Registration date', type: 'date', value: v.registration_date, error: errors.registration_date, required: true })}
        </div>
        ${field({ name: 'whatsapp_opt_in', label: 'Member agrees to receive membership reminders on WhatsApp', type: 'checkbox', value: v.whatsapp_opt_in })}
        ${field({ name: 'notes', label: 'Notes', type: 'textarea', value: v.notes, error: errors.notes, wide: true })}
        ${owner ? html`<fieldset>
          <legend>Correct the expiry date (owner only)</legend>
          <p class="hint">Use this only to fix a wrong date. To extend a membership, use Renew so the payment is recorded. The previous date is kept in the change history.</p>
          <div class="form-grid">
            ${field({ name: 'expiration_date', label: 'Membership expires', type: 'date', value: v.expiration_date, error: errors.expiration_date })}
            ${field({ name: 'reason', label: 'Reason for the correction', value: v.reason, error: errors.reason, hint: 'Required if you change the expiry date.' })}
          </div>
        </fieldset>` : ''}
        <div class="btn-row"><button class="btn btn-primary" type="submit">Save changes</button><a class="btn btn-quiet" href="/members/${m.member_id}">Cancel</a></div>
      </form>`;
  };

  app.get('/members/:id/edit', async (req, reply) => {
    const m = getMember(req.params.id);
    if (!m) return notFound(reply);
    return reply.page({ title: `Edit ${displayName(m.name)}`, active: 'members', crumbs: [{ href: '/members', label: 'Members' }, { href: `/members/${m.member_id}`, label: displayName(m.name) }],
      body: editForm(req, m, { ...m, whatsapp_opt_in: m.whatsapp_opt_in === 1 }) });
  });

  app.post('/members/:id/edit', async (req, reply) => {
    const m = getMember(req.params.id);
    if (!m) return notFound(reply);
    const owner = req.user.role === 'owner';
    const v = { ...req.body };
    const errors = {};
    v.name = String(v.name ?? '').trim().replace(/\s+/g, ' ');
    v.phone_number = normalisePhone(v.phone_number);
    if (v.name.length < 2 || v.name.length > 100) errors.name = 'Enter the full name (2–100 characters).';
    // Imported numbers may be invalid; allow saving other fields if the number is unchanged.
    if (v.phone_number !== m.phone_number && !isValidPhone(v.phone_number)) errors.phone_number = 'Enter a 10-digit mobile number starting with 6, 7, 8 or 9.';
    if (!isIsoDate(v.registration_date)) errors.registration_date = 'Enter a valid date.';
    if (String(v.notes ?? '').length > 1000) errors.notes = 'Use 1,000 characters or fewer.';
    const clash = db.prepare('SELECT member_id FROM members WHERE lower(trim(name)) = lower(?) AND phone_number = ? AND member_id <> ?').get(v.name, v.phone_number, m.member_id);
    if (clash) errors.phone_number = `Another member (${clash.member_id}) already has this name and number.`;
    let expiry = m.expiration_date;
    if (owner && v.expiration_date !== undefined && v.expiration_date !== (m.expiration_date ?? '')) {
      if (!isIsoDate(v.expiration_date)) errors.expiration_date = 'Enter a valid date.';
      if (!String(v.reason ?? '').trim()) errors.reason = 'Give a reason for changing the expiry date.';
      expiry = v.expiration_date;
    }
    if (Object.keys(errors).length) {
      return reply.code(422).page({ title: `Edit ${displayName(m.name)}`, active: 'members', body: editForm(req, m, v, errors) });
    }
    const optIn = v.whatsapp_opt_in ? 1 : (m.whatsapp_opt_in === 1 ? 0 : m.whatsapp_opt_in);
    const after = { name: v.name, phone_number: v.phone_number, registration_date: v.registration_date, expiration_date: expiry, notes: v.notes?.trim() || null, whatsapp_opt_in: optIn };
    const d = diff(m, after);
    if (d.changed) {
      db.transaction(() => {
        db.prepare(`UPDATE members SET name = @name, phone_number = @phone_number, registration_date = @registration_date,
          registration_date_approx = CASE WHEN registration_date = @registration_date THEN registration_date_approx ELSE 0 END,
          expiration_date = @expiration_date, notes = @notes, whatsapp_opt_in = @whatsapp_opt_in,
          whatsapp_opt_in_at = CASE WHEN @whatsapp_opt_in IS NOT whatsapp_opt_in THEN @now ELSE whatsapp_opt_in_at END,
          updated_at = @now WHERE member_id = @id`).run({ ...after, now: nowStamp(), id: m.member_id });
        audit(db, { userId: req.user.id, action: 'edit_member', entity: 'member', entityId: m.member_id, details: { ...d, reason: v.reason?.trim() || undefined } });
      })();
    }
    return reply.redirect(`/members/${m.member_id}?n=member_updated`);
  });

  // ----- Renew ----------------------------------------------------------------
  const renewForm = (req, m, v, errors = {}) => {
    const ps = plans();
    const owner = req.user.role === 'owner';
    const override = v.override_start && isIsoDate(v.override_start) ? v.override_start : null;
    const plan = ps.find((p) => String(p.id) === String(v.plan_id));
    const per = plan ? renewalPeriod({ currentExpiry: m.expiration_date, plan, overrideStart: override }) : null;
    if (per) { v._start = per.start; v._end = per.end; }
    const anyPast = ps.map((p) => renewalPeriod({ currentExpiry: m.expiration_date, plan: p, overrideStart: override })).filter((x) => x.endsInPast);
    const status = memberStatus(m, { soonDays: soonDaysOf(req.settings) });
    return html`${errorSummary(errors)}
      <div class="notice notice-info">
        <p><strong>${displayName(m.name)}</strong> · ${m.member_id} · ${badge(status)} · current membership ${m.expiration_date ? html`ends <strong>${displayDate(m.expiration_date)}</strong>` : 'none'}.</p>
        <p>Renewal rule: the new period starts the day after the current expiry${m.expiration_date ? html` (<strong>${displayDate(addDays(m.expiration_date, 1))}</strong>)` : ''}, whether the member renews early or late.${per?.lapsedDays ? ` The membership lapsed ${per.lapsedDays} days ago; those days are not added back.` : ''}</p>
      </div>
      ${anyPast.length && !override ? html`<div class="notice notice-warn" role="alert"><strong>Check before taking payment:</strong> under the renewal rule ${anyPast.length === ps.length ? 'every plan' : 'some plans'} would end before today, so the member would still be expired after paying.${owner ? ' As owner you can set a different start date below.' : ' Ask the owner, who can set a different start date.'}</div>` : ''}
      <form method="post" action="/members/${m.member_id}/renew" novalidate data-membership-form data-fixed-start="${per?.start ?? ''}" data-plans="${JSON.stringify(ps.map((p) => ({ id: p.id, fee: p.fee, months: p.months, days: p.days })))}">
        ${csrfField(req)}
        <section class="panel">
          ${planChoices({ plans: ps, value: v.plan_id, error: errors.plan_id, periodFor: (p) => renewalPeriod({ currentExpiry: m.expiration_date, plan: p, overrideStart: override }) })}
          ${paymentFields({ v, errors })}
          ${owner ? html`<details ${override || errors.override_start || errors.override_reason ? raw('open') : ''}>
            <summary>Start on a different date (owner only)</summary>
            <div class="form-grid">
              ${field({ name: 'override_start', label: 'New period starts', type: 'date', value: v.override_start, error: errors.override_start })}
              ${field({ name: 'override_reason', label: 'Reason', value: v.override_reason, error: errors.override_reason, hint: 'Recorded with the renewal.' })}
            </div>
            <p class="hint">Changing the date here updates the period shown above after you submit.</p>
          </details>` : ''}
        </section>
        <div class="btn-row"><button class="btn btn-primary" type="submit">Renew and record payment</button><a class="btn btn-quiet" href="/members/${m.member_id}">Cancel</a></div>
      </form>`;
  };

  app.get('/members/:id/renew', async (req, reply) => {
    const m = getMember(req.params.id);
    if (!m) return notFound(reply);
    if (m.status === 'archived') return reply.redirect(`/members/${m.member_id}`);
    const first = plans()[0];
    return reply.page({ title: `Renew ${displayName(m.name)}`, active: 'members', crumbs: [{ href: '/members', label: 'Members' }, { href: `/members/${m.member_id}`, label: displayName(m.name) }],
      body: renewForm(req, m, { plan_id: first?.id, fee: first?.fee, discount: '', amount_paid: first?.fee, method: 'cash' }) });
  });

  app.post('/members/:id/renew', async (req, reply) => {
    const m = getMember(req.params.id);
    if (!m) return notFound(reply);
    const v = { ...req.body };
    try {
      const r = renewMembership(db, req.user, m.member_id, v);
      return reply.redirect(`/members/${m.member_id}?n=renewed${r.payment ? `&receipt=${r.payment.id}` : ''}`);
    } catch (e) {
      if (!moneyErrors(e)) throw e;
      return reply.code(422).page({ title: `Renew ${displayName(m.name)}`, active: 'members', body: renewForm(req, m, v, e.fields) });
    }
  });

  // ----- Pay an outstanding balance ------------------------------------------------
  const payForm = (req, m, ms, v, errors = {}) => html`${errorSummary(errors)}
    <form method="post" action="/members/${m.member_id}/pay" novalidate class="panel narrow" data-membership-form>
      ${csrfField(req)}
      <input type="hidden" name="membership" value="${ms.membership_id}">
      <p><strong>${displayName(m.name)}</strong>: ${rupees(ms.balance)} due on the ${ms.plan_label} period ending ${displayDate(ms.end_date)}.</p>
      <input type="hidden" name="fee" value="${ms.balance}">
      ${field({ name: 'amount_paid', label: 'Amount received (₹)', type: 'number', value: v.amount_paid, error: errors.amount_paid, required: true, attrs: { min: 1, max: ms.balance, step: 1, inputmode: 'numeric' } })}
      <fieldset class="${errors.method ? 'has-error' : ''}" id="f-method"><legend>Payment method</legend>
        ${errors.method ? html`<p class="field-error">${errors.method}</p>` : ''}
        <div class="radio-cards">${METHOD_CHOICES.map((c) => html`<label class="radio-card"><input type="radio" name="method" value="${c.value}" ${v.method === c.value ? raw('checked') : ''}><span><strong>${c.label}</strong></span></label>`)}</div>
      </fieldset>
      <div data-ref-field ${v.method === 'cash' ? raw('hidden') : ''}>${field({ name: 'reference', label: 'Transaction ID / UTR', value: v.reference, error: errors.reference, hint: 'Required for UPI and bank transfers.' })}</div>
      ${field({ name: 'note', label: 'Note', value: v.note })}
      <div class="btn-row"><button class="btn btn-primary" type="submit">Record payment</button><a class="btn btn-quiet" href="/members/${m.member_id}">Cancel</a></div>
    </form>`;

  // Without a membership in the link (e.g. from the check-in desk), take the oldest period with money owed.
  const loadDue = (memberId, msId) => (msId
    ? db.prepare(`SELECT b.*, ms.plan_label, ms.end_date FROM membership_balances b JOIN memberships ms ON ms.id = b.membership_id
        WHERE b.membership_id = ? AND b.member_id = ?`).get(Number(msId), memberId)
    : db.prepare(`SELECT b.*, ms.plan_label, ms.end_date FROM membership_balances b JOIN memberships ms ON ms.id = b.membership_id
        WHERE b.member_id = ? AND b.balance > 0 ORDER BY ms.end_date, ms.id LIMIT 1`).get(memberId));

  app.get('/members/:id/pay', async (req, reply) => {
    const m = getMember(req.params.id);
    if (!m) return notFound(reply);
    const ms = loadDue(m.member_id, req.query.membership);
    if (!ms || !(ms.balance > 0)) return reply.redirect(`/members/${m.member_id}`);
    return reply.page({ title: 'Record payment', active: 'members', crumbs: [{ href: '/members', label: 'Members' }, { href: `/members/${m.member_id}`, label: displayName(m.name) }],
      body: payForm(req, m, ms, { amount_paid: ms.balance, method: 'cash' }) });
  });

  app.post('/members/:id/pay', async (req, reply) => {
    const m = getMember(req.params.id);
    if (!m) return notFound(reply);
    const ms = loadDue(m.member_id, req.body.membership);
    if (!ms) return notFound(reply);
    try {
      const p = recordDuePayment(db, req.user.id, ms.membership_id, req.body);
      return reply.redirect(`/payments/${p.id}/receipt?n=payment_recorded`);
    } catch (e) {
      if (!moneyErrors(e)) throw e;
      return reply.code(422).page({ title: 'Record payment', active: 'members', body: payForm(req, m, ms, req.body, e.fields) });
    }
  });

  // ----- Archive / restore / delete ------------------------------------------------
  app.get('/members/:id/archive', async (req, reply) => {
    const m = getMember(req.params.id);
    if (!m) return notFound(reply);
    return reply.page({ title: `Archive ${displayName(m.name)}?`, active: 'members',
      body: archiveForm(req, m, {}) });
  });
  const archiveForm = (req, m, errors) => html`${errorSummary(errors)}
    <form method="post" action="/members/${m.member_id}/archive" class="panel narrow" novalidate>
      ${csrfField(req)}
      <p>${displayName(m.name)} will be hidden from the active member list and can’t check in. Their ${count(db.prepare('SELECT count(*) n FROM payments WHERE member_id = ?').get(m.member_id).n)} payments and ${count(db.prepare('SELECT count(*) n FROM attendances WHERE member_id = ?').get(m.member_id).n)} visits are kept. You can restore them at any time.${db.prepare('SELECT count(*) n FROM biometric_enrollments WHERE member_id = ? AND revoked_at IS NULL').get(m.member_id).n ? ' Their enrolled fingerprint will be deleted; they can enrol again if they return.' : ''}${db.prepare('SELECT count(*) n FROM face_enrollments WHERE member_id = ? AND revoked_at IS NULL').get(m.member_id).n ? ' Their face code will be deleted; they can enrol again if they return.' : ''}</p>
      ${field({ name: 'reason', label: 'Reason', error: errors.reason, required: true, hint: 'For example: moved away, asked to stop, duplicate registration.' })}
      <div class="btn-row"><button class="btn btn-danger" type="submit">Archive member</button><a class="btn btn-quiet" href="/members/${m.member_id}">Cancel</a></div>
    </form>`;

  app.post('/members/:id/archive', async (req, reply) => {
    const m = getMember(req.params.id);
    if (!m) return notFound(reply);
    const reason = String(req.body.reason ?? '').trim();
    if (!reason) return reply.code(422).page({ title: `Archive ${displayName(m.name)}?`, active: 'members', body: archiveForm(req, m, { reason: 'Give a reason.' }) });
    db.transaction(() => {
      db.prepare(`UPDATE members SET status = 'archived', archived_at = ?, archived_reason = ?,
          trainer_status = CASE WHEN is_trainer = 1 THEN 'inactive' ELSE trainer_status END, updated_at = ? WHERE member_id = ?`)
        .run(nowStamp(), reason, nowStamp(), m.member_id);
      if (m.user_id) {
        db.prepare('UPDATE users SET active = 0, updated_at = ? WHERE id = ?').run(nowStamp(), m.user_id);
        db.prepare('DELETE FROM sessions WHERE user_id = ?').run(m.user_id);
      }
      audit(db, { userId: req.user.id, action: 'archive_member', entity: 'member', entityId: m.member_id, details: { reason } });
      revokeAll(db, { memberId: m.member_id, userId: req.user.id, reason: `Member archived: ${reason}`.slice(0, 200) });
      revokeFaces(db, { memberId: m.member_id, userId: req.user.id, reason: `Member archived: ${reason}`.slice(0, 200) });
    })();
    return reply.redirect(`/members/${m.member_id}?n=member_archived`);
  });

  app.post('/members/:id/restore', async (req, reply) => {
    const m = getMember(req.params.id);
    if (!m) return notFound(reply);
    db.transaction(() => {
      db.prepare(`UPDATE members SET status = 'active', archived_at = NULL, archived_reason = NULL, updated_at = ? WHERE member_id = ?`).run(nowStamp(), m.member_id);
      audit(db, { userId: req.user.id, action: 'restore_member', entity: 'member', entityId: m.member_id, details: { before: { archived_reason: m.archived_reason } } });
    })();
    return reply.redirect(`/members/${m.member_id}?n=member_restored`);
  });

  const historyCounts = (id) => db.prepare(`SELECT
      (SELECT count(*) FROM payments WHERE member_id = @id) payments,
      (SELECT count(*) FROM attendances WHERE member_id = @id) visits,
      (SELECT count(*) FROM memberships WHERE member_id = @id) periods,
      (SELECT count(*) FROM transactions WHERE member_id = @id) legacy,
      (SELECT count(*) FROM trainer_payments WHERE trainer_id = @id) salaries`).get({ id });

  app.get('/members/:id/delete', { preHandler: app.requireOwner }, async (req, reply) => {
    const m = getMember(req.params.id);
    if (!m) return notFound(reply);
    return reply.page({ title: `Delete ${displayName(m.name)}?`, active: 'members', body: deleteForm(req, m, {}) });
  });
  const deleteForm = (req, m, errors) => {
    const h = historyCounts(m.member_id);
    const hasHistory = h.payments + h.visits + h.periods + h.legacy + h.salaries > 0;
    return hasHistory ? html`<div class="panel narrow">
        <p>${displayName(m.name)} can’t be deleted because they have ${count(h.payments)} payments, ${count(h.visits)} visits and ${count(h.periods)} membership periods on record. Financial and attendance history must be kept.</p>
        <p>Archive the member instead: they’ll be hidden from lists and blocked from check-in.</p>
        <div class="btn-row"><a class="btn btn-primary" href="/members/${m.member_id}/archive">Archive instead</a><a class="btn btn-quiet" href="/members/${m.member_id}">Cancel</a></div>
      </div>` : html`${errorSummary(errors)}<form method="post" action="/members/${m.member_id}/delete" class="panel narrow danger-zone" novalidate>
        ${csrfField(req)}
        <p>This permanently removes ${displayName(m.name)} (${m.member_id}). It can’t be undone. They have no payments or visits on record.</p>
        ${field({ name: 'confirm_id', label: `Type the member ID (${m.member_id}) to confirm`, error: errors.confirm_id, required: true, attrs: { autocomplete: 'off', spellcheck: 'false' } })}
        ${field({ name: 'reason', label: 'Reason', error: errors.reason, required: true })}
        <div class="btn-row"><button class="btn btn-danger" type="submit">Delete permanently</button><a class="btn btn-quiet" href="/members/${m.member_id}">Cancel</a></div>
      </form>`;
  };

  app.post('/members/:id/delete', { preHandler: app.requireOwner }, async (req, reply) => {
    const m = getMember(req.params.id);
    if (!m) return notFound(reply);
    const errors = {};
    if (req.body.confirm_id !== m.member_id) errors.confirm_id = 'The member ID doesn’t match.';
    if (!String(req.body.reason ?? '').trim()) errors.reason = 'Give a reason.';
    const h = historyCounts(m.member_id);
    if (h.payments + h.visits + h.periods + h.legacy + h.salaries > 0) errors.confirm_id = 'This member has history and can only be archived.';
    if (Object.keys(errors).length) return reply.code(422).page({ title: `Delete ${displayName(m.name)}?`, active: 'members', body: deleteForm(req, m, errors) });
    db.transaction(() => {
      audit(db, { userId: req.user.id, action: 'delete_member', entity: 'member', entityId: m.member_id, details: { before: m, reason: req.body.reason.trim() } });
      db.prepare('DELETE FROM data_issues WHERE entity = ? AND entity_id = ?').run('member', m.member_id);
      db.prepare('DELETE FROM members WHERE member_id = ?').run(m.member_id);
    })();
    if (m.photo_path) try { unlinkSync(join(PHOTO_DIR, m.photo_path)); } catch {}
    return reply.redirect('/members?n=member_deleted');
  });

  // ----- QR code ------------------------------------------------------------------
  app.get('/members/:id/qr.svg', async (req, reply) => {
    const m = getMember(req.params.id);
    if (!m) return notFound(reply);
    const svg = await QRCode.toString(`SRF:${m.qr_token}`, { type: 'svg', errorCorrectionLevel: 'M', margin: 2 });
    return reply.type('image/svg+xml').header('Cache-Control', 'private, max-age=3600').send(svg);
  });

  app.post('/members/:id/qr/reissue', async (req, reply) => {
    const m = getMember(req.params.id);
    if (!m) return notFound(reply);
    db.transaction(() => {
      db.prepare('UPDATE members SET qr_token = ?, updated_at = ? WHERE member_id = ?').run(newQrToken(), nowStamp(), m.member_id);
      audit(db, { userId: req.user.id, action: 'reissue_qr', entity: 'member', entityId: m.member_id });
    })();
    return reply.redirect(`/members/${m.member_id}?n=qr_reissued`);
  });

  app.get('/members/:id/card', async (req, reply) => {
    const m = getMember(req.params.id);
    if (!m) return notFound(reply);
    return reply.page({ title: `Member card: ${displayName(m.name)}`, active: 'members', crumbs: [{ href: '/members', label: 'Members' }, { href: `/members/${m.member_id}`, label: displayName(m.name) }],
      actions: html`<button class="btn btn-primary" type="button" data-print hidden>Print card</button>`,
      body: html`<div class="receipt">
        <header><div><h2>${req.settings.gym_name}</h2><p class="muted">Member card</p></div></header>
        <div class="member-head">
          <img class="qr" src="/members/${m.member_id}/qr.svg?v=${encodeURIComponent(m.qr_token)}" alt="QR code" width="180" height="180">
          <dl class="facts"><dt>Name</dt><dd><strong>${displayName(m.name)}</strong></dd><dt>Member ID</dt><dd class="mono">${m.member_id}</dd></dl>
        </div>
        <footer>Show this code at the front desk to check in. If the card is lost, ask the desk for a new one; the old code will stop working.</footer>
      </div>` });
  });

  // ----- Photo --------------------------------------------------------------------
  app.post('/members/:id/photo', async (req, reply) => {
    const m = getMember(req.params.id);
    if (!m) return notFound(reply);
    let file;
    try { file = await req.file(); } catch { file = null; }
    const fail = (msg) => reply.code(422).page({ title: 'Photo not saved', active: 'members', body: html`<div class="notice notice-error" role="alert">${msg}</div><p><a class="btn" href="/members/${m.member_id}">Back to ${displayName(m.name)}</a></p>` });
    if (!file) return fail('Choose a photo to upload.');
    let buf;
    try { buf = await file.toBuffer(); } catch { return fail('The photo is larger than 3 MB. Choose a smaller one.'); }
    const type = sniffImage(buf);
    if (!type) return fail('That file isn’t a JPEG, PNG or WebP image.');
    const name = `${m.member_id}-${randomBytes(6).toString('hex')}.${type}`;
    writeFileSync(join(PHOTO_DIR, name), buf);
    db.transaction(() => {
      db.prepare('UPDATE members SET photo_path = ?, updated_at = ? WHERE member_id = ?').run(name, nowStamp(), m.member_id);
      audit(db, { userId: req.user.id, action: 'set_photo', entity: 'member', entityId: m.member_id });
    })();
    if (m.photo_path) try { unlinkSync(join(PHOTO_DIR, m.photo_path)); } catch {}
    return reply.redirect(`/members/${m.member_id}?n=member_updated`);
  });

  app.post('/members/:id/photo/remove', async (req, reply) => {
    const m = getMember(req.params.id);
    if (!m) return notFound(reply);
    if (m.photo_path) {
      db.prepare('UPDATE members SET photo_path = NULL, updated_at = ? WHERE member_id = ?').run(nowStamp(), m.member_id);
      audit(db, { userId: req.user.id, action: 'remove_photo', entity: 'member', entityId: m.member_id });
      try { unlinkSync(join(PHOTO_DIR, m.photo_path)); } catch {}
    }
    return reply.redirect(`/members/${m.member_id}?n=member_updated`);
  });

  app.get('/members/:id/photo', async (req, reply) => {
    const m = getMember(req.params.id);
    if (!m?.photo_path || !/^[a-z0-9-]+\.(jpg|png|webp)$/.test(m.photo_path)) return reply.code(404).send();
    const path = join(PHOTO_DIR, m.photo_path);
    if (!existsSync(path)) return reply.code(404).send();
    const ext = m.photo_path.split('.').pop();
    return reply.type(ext === 'jpg' ? 'image/jpeg' : `image/${ext}`).header('Cache-Control', 'private, max-age=86400').send(createReadStream(path));
  });

  // ----- Attendance history ------------------------------------------------------
  app.get('/members/:id/attendance', async (req, reply) => {
    const m = getMember(req.params.id);
    if (!m) return notFound(reply);
    const total = db.prepare('SELECT count(*) n FROM attendances WHERE member_id = ?').get(m.member_id).n;
    const pg = paging(req.query, total);
    const rows = db.prepare(`SELECT a.id, a.check_in, ${ATTENDANCE_STATUS_SQL} FROM attendances a JOIN members m ON m.member_id = a.member_id WHERE a.member_id = ? ORDER BY a.check_in DESC LIMIT ? OFFSET ?`).all(m.member_id, pg.per, pg.offset);
    const byMonth = db.prepare(`SELECT substr(check_in, 1, 7) month, count(*) n FROM attendances WHERE member_id = ? GROUP BY 1 ORDER BY 1 DESC LIMIT 12`).all(m.member_id);
    return reply.page({ title: `Attendance: ${displayName(m.name)}`, active: 'members', crumbs: [{ href: '/members', label: 'Members' }, { href: `/members/${m.member_id}`, label: displayName(m.name) }],
      body: html`
        <div class="cols">
          <section class="panel"><h2>Visits per month</h2>
            ${byMonth.length ? html`<table><thead><tr><th scope="col">Month</th><th scope="col" class="num">Visits</th></tr></thead><tbody>${byMonth.map((r) => html`<tr><td>${displayDate(r.month + '-01').replace(/^1 /, '')}</td><td class="num">${r.n}</td></tr>`)}</tbody></table>` : html`<p class="muted">No visits.</p>`}
          </section>
          <section class="panel"><h2>Every check-in</h2>
            ${rows.length ? html`<table><thead><tr><th scope="col">Date and time</th><th scope="col">Membership</th></tr></thead><tbody>${rows.map((r) => html`<tr><td>${displayDateTime(r.check_in)}</td><td>${badge(attendanceMembership(r).key)}</td></tr>`)}</tbody></table>
            ${pagination({ ...pg, path: `/members/${m.member_id}/attendance`, noun: 'visits' })}` : html`<p class="muted">No visits.</p>`}
          </section>
        </div>` });
  });
}

/** Detect image type from magic bytes, not the file name. */
export function sniffImage(buf) {
  if (buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') return 'webp';
  return null;
}
