import PDFDocument from 'pdfkit';
import { html, raw } from '../lib/html.mjs';
import { addDays, displayDate, displayDateTime, today } from '../lib/dates.mjs';
import { rupees, count, displayName, formatPhone, METHOD_LABELS } from '../lib/format.mjs';
import { RuleError, reversePayment, recordRefund, PAYMENT_METHODS } from '../lib/memberships.mjs';
import { audit } from '../lib/audit.mjs';
import { csrfField, errorSummary, field, pagination, paging, emptyState } from '../views/layout.mjs';
import { csvResponse, dateParam } from './util.mjs';

const KIND_LABEL = { payment: 'Payment', refund: 'Refund', reversal: 'Reversal' };

/** Shared filter for the transaction list, the totals and the CSV export. */
function paymentQuery({ q, from, to, method, kind, source }) {
  const where = ['date(p.paid_at) BETWEEN @from AND @to'];
  const params = { from, to };
  if (method && METHOD_LABELS[method]) { where.push('p.method = @method'); params.method = method; }
  if (kind && KIND_LABEL[kind]) { where.push('p.kind = @kind'); params.kind = kind; }
  if (source === 'legacy' || source === 'app') { where.push('p.source = @source'); params.source = source; }
  const term = String(q ?? '').trim();
  if (term) {
    where.push(`(m.name LIKE @like ESCAPE '\\' OR p.member_id LIKE @like ESCAPE '\\' OR p.receipt_no LIKE @like ESCAPE '\\' OR p.reference LIKE @like ESCAPE '\\' OR m.phone_number LIKE @like ESCAPE '\\' OR CAST(p.legacy_transaction_id AS TEXT) = @exact)`);
    params.like = `%${term.replace(/[\\%_]/g, (c) => '\\' + c)}%`;
    params.exact = term;
  }
  return { sql: `FROM payments p JOIN members m ON m.member_id = p.member_id WHERE ${where.join(' AND ')}`, params };
}

/** Balance left on the period right after this payment (for the receipt). */
function balanceAfter(db, p) {
  if (!p.membership_id) return null;
  const ms = db.prepare('SELECT * FROM memberships WHERE id = ?').get(p.membership_id);
  if (!ms || ms.amount_due === null) return null;
  const paid = db.prepare(`SELECT coalesce(sum(amount), 0) s FROM payments WHERE membership_id = ? AND kind IN ('payment', 'reversal') AND id <= ?`).get(ms.id, p.id).s;
  return Math.max(ms.amount_due - paid, 0);
}

export default async function paymentRoutes(app) {
  const { db } = app;

  const loadPayment = (id) => db.prepare(`SELECT p.*, m.name, m.phone_number, ms.plan_label, ms.start_date, ms.end_date, ms.fee, ms.discount, ms.amount_due,
      u.display_name AS recorded_by, (SELECT r.id FROM payments r WHERE r.reverses_payment_id = p.id) AS reversed_by
    FROM payments p JOIN members m ON m.member_id = p.member_id
    LEFT JOIN memberships ms ON ms.id = p.membership_id
    LEFT JOIN users u ON u.id = p.created_by WHERE p.id = ?`).get(Number(id));

  const notFound = (reply) => reply.code(404).page({ title: 'Payment not found', body: html`<p>No payment has that number.</p><p><a class="btn" href="/payments">Back to payments</a></p>` });

  // ----- Transaction list -------------------------------------------------------
  app.get('/payments', { preHandler: app.requireOwner }, async (req, reply) => {
    const t = today();
    const from = dateParam(req.query.from, t.slice(0, 8) + '01');
    const to = dateParam(req.query.to, t);
    const f = { q: req.query.q ?? '', from, to, method: req.query.method ?? '', kind: req.query.kind ?? '', source: req.query.source ?? '' };
    const { sql, params } = paymentQuery(f);
    const totals = db.prepare(`SELECT count(*) n,
        coalesce(sum(CASE WHEN p.kind = 'payment' THEN p.amount END), 0) received,
        coalesce(sum(CASE WHEN p.kind = 'refund' THEN p.amount END), 0) refunded,
        coalesce(sum(CASE WHEN p.kind = 'reversal' THEN p.amount END), 0) reversed,
        coalesce(sum(p.amount), 0) net,
        sum(p.amount IS NULL) blank ${sql}`).get(params);
    const byMethod = db.prepare(`SELECT p.method, coalesce(sum(p.amount), 0) s ${sql} GROUP BY 1 ORDER BY 2 DESC`).all(params);
    const pg = paging(req.query, totals.n);
    const rows = db.prepare(`SELECT p.*, m.name, (SELECT r.id FROM payments r WHERE r.reverses_payment_id = p.id) AS reversed_by ${sql}
      ORDER BY p.paid_at DESC, p.id DESC LIMIT ${pg.per} OFFSET ${pg.offset}`).all(params);
    const owner = req.user.role === 'owner';
    const query = Object.fromEntries(Object.entries(f).filter(([, v]) => v));
    const presets = [
      ['Today', t, t], ['Yesterday', addDays(t, -1), addDays(t, -1)], ['This month', t.slice(0, 8) + '01', t],
      ['Last 30 days', addDays(t, -29), t], ['All time', '2000-01-01', t],
    ];
    return reply.page({
      title: 'Payments', active: 'payments',
      actions: owner ? html`<a class="btn" href="/payments/export.csv?${new URLSearchParams(query)}">Export CSV</a>` : '',
      body: html`
        <form class="toolbar" method="get" action="/payments" role="search" aria-label="Filter this list">
          <div class="field grow"><label for="f-q">Member, receipt no., UTR or phone</label><input id="f-q" name="q" type="search" value="${f.q}"></div>
          <div class="field"><label for="f-from">From</label><input id="f-from" name="from" type="date" value="${from}"></div>
          <div class="field"><label for="f-to">To</label><input id="f-to" name="to" type="date" value="${to}"></div>
          <div class="field"><label for="f-method">Method</label><select id="f-method" name="method">
            <option value="">All methods</option>${Object.entries(METHOD_LABELS).map(([k, v]) => html`<option value="${k}" ${f.method === k ? raw('selected') : ''}>${v}</option>`)}</select></div>
          <div class="field"><label for="f-kind">Type</label><select id="f-kind" name="kind">
            <option value="">All types</option>${Object.entries(KIND_LABEL).map(([k, v]) => html`<option value="${k}" ${f.kind === k ? raw('selected') : ''}>${v}</option>`)}</select></div>
          <button class="btn btn-primary" type="submit">Show</button>
        </form>
        <ul class="chips" aria-label="Date range">${presets.map(([label, a, b]) => html`<li><a href="/payments?${new URLSearchParams({ ...query, from: a, to: b })}" ${from === a && to === b ? raw('aria-current="true"') : ''}>${label}</a></li>`)}</ul>
        <div class="stats">
          <div class="stat"><span class="stat-label">Received</span><span class="stat-value">${rupees(totals.received)}</span><span class="stat-note">${displayDate(from)} – ${displayDate(to)}</span></div>
          <div class="stat"><span class="stat-label">Refunds and reversals</span><span class="stat-value">${rupees(totals.refunded + totals.reversed)}</span></div>
          <div class="stat"><span class="stat-label">Net collected</span><span class="stat-value">${rupees(totals.net)}</span><span class="stat-note">${count(totals.n)} entries${totals.blank ? ` · ${totals.blank} legacy with blank amount counted as ₹0` : ''}</span></div>
          ${byMethod.map((b) => html`<div class="stat"><span class="stat-label">${METHOD_LABELS[b.method]}</span><span class="stat-value">${rupees(b.s)}</span></div>`)}
        </div>
        ${rows.length === 0 ? emptyState('No payments in this range', 'Try a wider date range or clear the search.') : html`
        <div class="table-wrap"><table class="table-responsive">
          <caption class="visually-hidden">Payments ${displayDate(from)} to ${displayDate(to)}</caption>
          <thead><tr><th scope="col">Date</th><th scope="col">Member</th><th scope="col">Type</th><th scope="col" class="num">Amount</th><th scope="col">Method</th><th scope="col">Receipt / reference</th></tr></thead>
          <tbody>${rows.map((p) => html`<tr class="${p.reversed_by ? 'row-muted' : ''}">
            <td data-label="Date" class="nowrap">${displayDateTime(p.paid_at)}</td>
            <td data-label="Member"><a href="/members/${p.member_id}">${displayName(p.name)}</a></td>
            <td data-label="Type">${KIND_LABEL[p.kind]}${p.reversed_by ? ' (reversed)' : ''}</td>
            <td data-label="Amount" class="num ${p.reversed_by ? 'strike' : ''}">${rupees(p.amount)}</td>
            <td data-label="Method">${METHOD_LABELS[p.method]}</td>
            <td data-label="Receipt"><a href="/payments/${p.id}/receipt">${p.receipt_no ?? (p.source === 'legacy' ? `Legacy #${p.legacy_transaction_id}` : `#${p.id}`)}</a>${p.reference ? html`<br><span class="mono">${p.reference}</span>` : ''}</td>
          </tr>`)}</tbody>
        </table></div>
        ${pagination({ ...pg, query, path: '/payments', noun: 'entries' })}`}`,
    });
  });

  app.get('/payments/export.csv', { preHandler: app.requireOwner }, async (req, reply) => {
    const t = today();
    const f = { q: req.query.q, from: dateParam(req.query.from, t.slice(0, 8) + '01'), to: dateParam(req.query.to, t), method: req.query.method, kind: req.query.kind, source: req.query.source };
    const { sql, params } = paymentQuery(f);
    const rows = db.prepare(`SELECT p.*, m.name ${sql} ORDER BY p.paid_at, p.id`).all(params);
    audit(db, { userId: req.user.id, action: 'export_payments', entity: 'payment', details: { ...f, rows: rows.length } });
    return csvResponse(reply, `payments-${f.from}-to-${f.to}.csv`,
      ['Entry ID', 'Date and time (IST)', 'Member ID', 'Member name', 'Type', 'Amount (Rs)', 'Method', 'Reference', 'Receipt no.', 'Source', 'Legacy transaction ID', 'Reverses entry', 'Note'],
      rows.map((p) => [p.id, p.paid_at, p.member_id, p.name, p.kind, p.amount ?? '', METHOD_LABELS[p.method], p.reference, p.receipt_no, p.source, p.legacy_transaction_id, p.reverses_payment_id, p.note]));
  });

  // ----- Receipt ------------------------------------------------------------------
  app.get('/payments/:id/receipt', async (req, reply) => {
    const p = loadPayment(req.params.id);
    if (!p) return notFound(reply);
    const s = req.settings;
    const left = balanceAfter(db, p);
    const isLegacy = p.source === 'legacy';
    return reply.page({
      title: p.receipt_no ? `Receipt ${p.receipt_no}` : `Payment #${p.id}`, active: 'payments',
      crumbs: [...(req.user.role === 'owner' ? [{ href: '/payments', label: 'Payments' }] : [{ href: '/members', label: 'Members' }]), { href: `/members/${p.member_id}`, label: displayName(p.name) }],
      actions: html`<button class="btn btn-primary" type="button" data-print hidden>Print</button>
        ${p.kind === 'payment' ? html`<a class="btn" href="/payments/${p.id}/receipt.pdf">Download PDF</a>` : ''}
        ${req.user.role === 'owner' && p.kind === 'payment' && !p.reversed_by && p.amount > 0 ? html`<a class="btn" href="/payments/${p.id}/reverse">Reverse payment</a>` : ''}`,
      body: html`
        ${p.reversed_by ? html`<div class="notice notice-warn" role="status">This payment was reversed (entry #${p.reversed_by}). The receipt is kept for the record.</div>` : ''}
        ${isLegacy ? html`<div class="notice notice-info">Imported from the old system. No receipt number was issued at the time.</div>` : ''}
        <article class="receipt" aria-label="Receipt">
          <header>
            <div><h2>${s.gym_name}</h2>
              ${s.gym_address ? html`<p>${s.gym_address}</p>` : ''}
              ${s.gym_phone ? html`<p>Phone ${s.gym_phone}</p>` : ''}
              ${s.gym_gstin ? html`<p>GSTIN ${s.gym_gstin}</p>` : ''}</div>
            <div class="num"><p><strong>${p.kind === 'payment' ? 'Payment receipt' : KIND_LABEL[p.kind]}</strong></p>
              <p class="mono">${p.receipt_no ?? (isLegacy ? `Legacy #${p.legacy_transaction_id}` : `Entry #${p.id}`)}</p>
              <p>${displayDateTime(p.paid_at)}</p></div>
          </header>
          <dl class="facts">
            <dt>Member</dt><dd><strong>${displayName(p.name)}</strong> (${p.member_id})</dd>
            <dt>Mobile</dt><dd>${formatPhone(p.phone_number)}</dd>
            ${p.plan_label ? html`<dt>Membership</dt><dd>${p.plan_label}${p.end_date ? html`, ${p.start_date ? `${displayDate(p.start_date)} – ` : 'valid until '}${displayDate(p.end_date)}` : ''}</dd>` : ''}
            ${p.fee !== null && p.fee !== undefined ? html`<dt>Fee</dt><dd>${rupees(p.fee)}</dd>
              ${p.discount ? html`<dt>Discount</dt><dd>− ${rupees(p.discount)}</dd>` : ''}
              <dt>Amount due</dt><dd>${rupees(p.amount_due)}</dd>` : ''}
            <dt>Method</dt><dd>${METHOD_LABELS[p.method]}${p.reference ? html` · Ref <span class="mono">${p.reference}</span>` : ''}</dd>
            <dt>${p.kind === 'payment' ? 'Amount received' : 'Amount'}</dt><dd class="amount">${rupees(p.amount)}</dd>
            ${left !== null && p.kind === 'payment' ? html`<dt>Balance remaining</dt><dd>${rupees(left)}</dd>` : ''}
            ${p.note ? html`<dt>Note</dt><dd>${p.note}</dd>` : ''}
          </dl>
          <footer>${p.recorded_by ? `Recorded by ${p.recorded_by}. ` : ''}This is a computer-generated receipt.</footer>
        </article>`,
    });
  });

  app.get('/payments/:id/receipt.pdf', async (req, reply) => {
    const p = loadPayment(req.params.id);
    if (!p || p.kind !== 'payment') return notFound(reply);
    const s = req.settings;
    const left = balanceAfter(db, p);
    // PDF base fonts can't draw ₹, so amounts use "Rs."
    const rs = (n) => (n === null || n === undefined ? 'Unknown' : `Rs. ${new Intl.NumberFormat('en-IN').format(n)}`);
    const doc = new PDFDocument({ size: 'A5', margin: 40, info: { Title: `Receipt ${p.receipt_no ?? p.id}`, Author: s.gym_name } });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    const done = new Promise((r) => doc.on('end', r));
    doc.font('Helvetica-Bold').fontSize(16).text(s.gym_name);
    doc.font('Helvetica').fontSize(9);
    for (const line of [s.gym_address, s.gym_phone && `Phone ${s.gym_phone}`, s.gym_gstin && `GSTIN ${s.gym_gstin}`].filter(Boolean)) doc.text(line);
    doc.moveDown().font('Helvetica-Bold').fontSize(12).text(p.reversed_by ? 'PAYMENT RECEIPT (REVERSED)' : 'PAYMENT RECEIPT');
    doc.font('Helvetica').fontSize(10)
      .text(`Receipt no.: ${p.receipt_no ?? (p.source === 'legacy' ? `Legacy #${p.legacy_transaction_id} (no receipt issued)` : `Entry #${p.id}`)}`)
      .text(`Date: ${displayDateTime(p.paid_at)} IST`);
    doc.moveDown(0.5).moveTo(40, doc.y).lineTo(380, doc.y).stroke().moveDown(0.5);
    const row = (k, v) => { doc.font('Helvetica').text(k, { continued: true, width: 140 }).font('Helvetica-Bold').text(`  ${v}`); };
    row('Member:', `${displayName(p.name)} (${p.member_id})`);
    row('Mobile:', formatPhone(p.phone_number));
    if (p.plan_label) row('Membership:', `${p.plan_label}${p.end_date ? `, ${p.start_date ? `${displayDate(p.start_date)} to ` : 'until '}${displayDate(p.end_date)}` : ''}`);
    if (p.fee !== null && p.fee !== undefined) {
      row('Fee:', rs(p.fee));
      if (p.discount) row('Discount:', `- ${rs(p.discount)}`);
      row('Amount due:', rs(p.amount_due));
    }
    row('Method:', `${METHOD_LABELS[p.method]}${p.reference ? ` (Ref ${p.reference})` : ''}`);
    row('Amount received:', rs(p.amount));
    if (left !== null) row('Balance remaining:', rs(left));
    doc.moveDown().font('Helvetica').fontSize(8).fillColor('#444')
      .text(`${p.recorded_by ? `Recorded by ${p.recorded_by}. ` : ''}This is a computer-generated receipt.`);
    doc.end();
    await done;
    return reply.type('application/pdf')
      .header('Content-Disposition', `attachment; filename="receipt-${(p.receipt_no ?? `entry-${p.id}`).replace(/[^\w-]/g, '-')}.pdf"`)
      .send(Buffer.concat(chunks));
  });

  // ----- Reverse a payment (owner) --------------------------------------------------
  const reverseForm = (req, p, v = {}, errors = {}) => html`${errorSummary(errors)}
    <form method="post" action="/payments/${p.id}/reverse" class="panel narrow danger-zone" novalidate>
      ${csrfField(req)}
      <p>Use this when a payment was entered by mistake: wrong member, wrong amount, or money that never arrived. The original entry stays on record and a reversal of <strong>${rupees(-p.amount)}</strong> is added. Any amount it paid toward a membership becomes due again.</p>
      <p>If money was actually returned to the member, record a <a href="/members/${p.member_id}/refund">refund</a> instead.</p>
      <dl class="facts"><dt>Payment</dt><dd>${rupees(p.amount)} by ${displayName(p.name)} on ${displayDateTime(p.paid_at)} (${METHOD_LABELS[p.method]})</dd></dl>
      ${field({ name: 'reason', label: 'Reason', value: v.reason, error: errors.reason, required: true })}
      <div class="btn-row"><button class="btn btn-danger" type="submit">Reverse payment</button><a class="btn btn-quiet" href="/payments/${p.id}/receipt">Cancel</a></div>
    </form>`;

  app.get('/payments/:id/reverse', { preHandler: app.requireOwner }, async (req, reply) => {
    const p = loadPayment(req.params.id);
    if (!p || p.kind !== 'payment' || p.reversed_by || !(p.amount > 0)) return notFound(reply);
    return reply.page({ title: 'Reverse payment', active: 'payments', body: reverseForm(req, p) });
  });

  app.post('/payments/:id/reverse', { preHandler: app.requireOwner }, async (req, reply) => {
    const p = loadPayment(req.params.id);
    if (!p) return notFound(reply);
    try {
      reversePayment(db, req.user, p.id, req.body.reason);
      return reply.redirect(`/members/${p.member_id}?n=payment_reversed`);
    } catch (e) {
      if (!(e instanceof RuleError)) throw e;
      return reply.code(422).page({ title: 'Reverse payment', active: 'payments', body: reverseForm(req, p, req.body, e.fields) });
    }
  });

  // ----- Refund (owner) ------------------------------------------------------------
  const refundForm = (req, m, v = {}, errors = {}) => {
    const periods = db.prepare('SELECT id, plan_label, end_date FROM memberships WHERE member_id = ? ORDER BY end_date DESC LIMIT 20').all(m.member_id);
    return html`${errorSummary(errors)}
    <form method="post" action="/members/${m.member_id}/refund" class="panel narrow" novalidate>
      ${csrfField(req)}
      <p>Record money returned to <strong>${displayName(m.name)}</strong>. It’s saved as a separate entry and reduces collections for the day it’s recorded. Past payments aren’t changed.</p>
      ${field({ name: 'amount', label: 'Amount refunded (₹)', type: 'number', value: v.amount, error: errors.amount, required: true, attrs: { min: 1, step: 1, inputmode: 'numeric' } })}
      ${field({ name: 'method', label: 'Returned by', type: 'select', value: v.method, error: errors.method, required: true, options: [{ value: '', label: 'Choose…' }, ...PAYMENT_METHODS.map((k) => ({ value: k, label: METHOD_LABELS[k] }))] })}
      ${field({ name: 'reference', label: 'Reference', value: v.reference, error: errors.reference })}
      ${field({ name: 'membership_id', label: 'For membership period', type: 'select', value: v.membership_id, error: errors.membership_id, options: [{ value: '', label: 'Not linked to a period' }, ...periods.map((p) => ({ value: p.id, label: `${p.plan_label}, ends ${displayDate(p.end_date)}` }))] })}
      ${field({ name: 'reason', label: 'Reason', value: v.reason, error: errors.reason, required: true })}
      <div class="btn-row"><button class="btn btn-primary" type="submit">Record refund</button><a class="btn btn-quiet" href="/members/${m.member_id}">Cancel</a></div>
    </form>`;
  };

  app.get('/members/:id/refund', { preHandler: app.requireOwner }, async (req, reply) => {
    const m = db.prepare('SELECT * FROM members WHERE member_id = ?').get(req.params.id);
    if (!m) return notFound(reply);
    return reply.page({ title: 'Record a refund', active: 'members', crumbs: [{ href: '/members', label: 'Members' }, { href: `/members/${m.member_id}`, label: displayName(m.name) }], body: refundForm(req, m) });
  });

  app.post('/members/:id/refund', { preHandler: app.requireOwner }, async (req, reply) => {
    const m = db.prepare('SELECT * FROM members WHERE member_id = ?').get(req.params.id);
    if (!m) return notFound(reply);
    try {
      recordRefund(db, req.user, m.member_id, req.body);
      return reply.redirect(`/members/${m.member_id}?n=refund_recorded`);
    } catch (e) {
      if (!(e instanceof RuleError)) throw e;
      return reply.code(422).page({ title: 'Record a refund', active: 'members', body: refundForm(req, m, req.body, e.fields) });
    }
  });
}
