import { html } from '../lib/html.mjs';
import { addDays, addMonths, daysBetween, displayDate, displayDateTime, today } from '../lib/dates.mjs';
import { count, displayName, rupees, METHOD_LABELS } from '../lib/format.mjs';
import { soonDaysOf } from '../lib/memberships.mjs';
import { memberCounts } from '../lib/queries.mjs';
import { barChart } from '../views/charts.mjs';
import { badge, person } from '../views/layout.mjs';
import { ATTENDANCE_STATUS_SQL, attendanceMembership } from '../lib/checkin.mjs';

/** Stacked bar drawn in SVG (sizes are attributes, so the strict CSP holds). Decorative: the list below has the numbers. */
function shareBar(values) {
  const total = values.reduce((a, b) => a + b, 0) || 1;
  const gap = 0.8, usable = 100 - gap * (values.length - 1);
  let x = 0;
  return html`<svg class="share-bar" viewBox="0 0 100 4" preserveAspectRatio="none" aria-hidden="true" focusable="false">${values.map((v, i) => {
    const w = Math.max(0.6, (v / total) * usable);
    const r = html`<rect class="share-${i % 6}" x="${x.toFixed(2)}" y="0" width="${w.toFixed(2)}" height="4"/>`;
    x += w + gap;
    return r;
  })}</svg>`;
}

const METHOD_IN = { qr: 'QR card', fingerprint: 'Fingerprint', face: 'Face', manual: 'Desk search' };
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export default async function dashboardRoutes(app) {
  const { db } = app;

  app.get('/', async (req, reply) => {
    const owner = req.user.role === 'owner';
    const t = today();
    const soonDays = soonDaysOf(req.settings);
    const monthStart = t.slice(0, 8) + '01';
    const c = memberCounts(db, { soonDays });
    const money = owner ? db.prepare(`SELECT
        coalesce(sum(CASE WHEN date(paid_at) = @t THEN amount END), 0) today,
        coalesce(sum(CASE WHEN date(paid_at) >= @m THEN amount END), 0) month,
        coalesce(sum(amount), 0) alltime
      FROM payments`).get({ t, m: monthStart }) : null;
    const outstanding = db.prepare(`SELECT coalesce(sum(b.balance), 0) s, count(DISTINCT b.member_id) n FROM membership_balances b
      JOIN members m ON m.member_id = b.member_id WHERE b.balance > 0 AND m.status = 'active'`).get();
    const att = db.prepare(`SELECT count(*) n, count(DISTINCT member_id) u FROM attendances WHERE check_in >= ? AND check_in < ?`).get(t, addDays(t, 1));
    const lastActivity = db.prepare(`SELECT max(x) t FROM (SELECT max(check_in) x FROM attendances UNION ALL SELECT max(paid_at) FROM payments)`).get().t;
    const lastBackup = db.prepare(`SELECT finished_at FROM job_runs WHERE job = 'backup' AND ok = 1 ORDER BY id DESC LIMIT 1`).get()?.finished_at ?? null;
    const lastBackupRun = db.prepare(`SELECT ok, detail FROM job_runs WHERE job = 'backup' AND finished_at IS NOT NULL ORDER BY id DESC LIMIT 1`).get();
    const backupDays = lastBackup ? daysBetween(lastBackup.slice(0, 10), t) : null;
    const toSend = db.prepare(`SELECT count(*) n FROM messages WHERE status = 'pending' AND channel = 'click'`).get().n;
    const failedMsgs = db.prepare(`SELECT count(*) n FROM messages WHERE status = 'failed'`).get().n;
    const staleDays = lastActivity ? daysBetween(lastActivity.slice(0, 10), t) : null;

    const recentPayments = owner ? db.prepare(`SELECT p.*, m.name FROM payments p JOIN members m USING (member_id) ORDER BY p.paid_at DESC, p.id DESC LIMIT 8`).all() : [];
    const recentVisits = db.prepare(`SELECT a.id, a.check_in, a.member_id, a.method, m.name, ${ATTENDANCE_STATUS_SQL} FROM attendances a JOIN members m USING (member_id) ORDER BY a.check_in DESC LIMIT 8`).all();
    const upcoming = db.prepare(`SELECT member_id, name, phone_number, expiration_date FROM members WHERE status = 'active' AND expiration_date BETWEEN ? AND ? ORDER BY expiration_date, name LIMIT 8`).all(t, addDays(t, soonDays));
    const latest = db.prepare(`SELECT member_id, name, registration_date, registration_date_approx FROM members ORDER BY registration_date DESC, created_at DESC LIMIT 8`).all();

    // Charts: last 30 days of attendance, last 12 months of attendance and revenue.
    const days = Array.from({ length: 30 }, (_, i) => addDays(t, i - 29));
    const dayCounts = new Map(db.prepare(`SELECT date(check_in) d, count(*) n FROM attendances WHERE check_in >= ? GROUP BY 1`).all(days[0]).map((r) => [r.d, r.n]));
    const months = Array.from({ length: 12 }, (_, i) => addMonths(monthStart, i - 11).slice(0, 7));
    const monthAtt = new Map(db.prepare(`SELECT substr(check_in, 1, 7) m, count(*) n FROM attendances WHERE check_in >= ? GROUP BY 1`).all(months[0] + '-01').map((r) => [r.m, r.n]));
    const monthRev = owner ? new Map(db.prepare(`SELECT substr(paid_at, 1, 7) m, coalesce(sum(amount), 0) s FROM payments WHERE paid_at >= ? GROUP BY 1`).all(months[0] + '-01').map((r) => [r.m, r.s])) : new Map();
    const methods = owner ? db.prepare(`SELECT method, coalesce(sum(amount), 0) s, count(*) n FROM payments WHERE paid_at >= ? AND kind = 'payment' GROUP BY 1 ORDER BY 2 DESC`).all(months[0] + '-01') : [];
    const methodTotal = methods.reduce((s, m) => s + m.s, 0);
    const monthLabel = (ym) => `${MONTHS[Number(ym.slice(5, 7)) - 1]} ${ym.slice(0, 4)}`;

    const stat = (href, label, value, note, tone = '') => html`<a class="stat ${tone}" href="${href}"><span class="stat-label">${label}</span><span class="stat-value">${value}</span>${note ? html`<span class="stat-note">${note}</span>` : ''}</a>`;

    return reply.page({
      title: 'Dashboard', active: 'dashboard',
      actions: html`<a class="btn btn-primary" href="/members/new">Register member</a>`,
      body: html`
        ${req.user.role === 'owner' && (lastBackupRun && !lastBackupRun.ok) ? html`<div class="notice notice-error" role="alert"><strong>The last backup failed:</strong> ${lastBackupRun.detail} <a href="/backups">Backups</a></div>`
          : req.user.role === 'owner' && (backupDays === null || backupDays > 2) ? html`<div class="notice notice-warn" role="status"><strong>${backupDays === null ? 'No backup has been made yet.' : `No backup for ${backupDays} days.`}</strong> <a href="/backups">Back up now</a></div>` : ''}
        ${toSend || failedMsgs ? html`<div class="notice notice-info" role="status">${toSend ? html`<strong>${toSend} WhatsApp message${toSend === 1 ? '' : 's'} to send.</strong> ` : ''}${failedMsgs ? html`${failedMsgs} failed. ` : ''}<a href="/messages">Open WhatsApp messages</a></div>` : ''}
        ${staleDays !== null && staleDays > 3 ? html`<div class="notice notice-warn" role="status">
          <strong>No check-ins or payments recorded for ${staleDays} days</strong> (last activity ${displayDateTime(lastActivity)}).
          If the gym has been recording visits or payments somewhere else, import the latest data before relying on “today” and “active” figures.</div>` : ''}
        <h2 class="visually-hidden">Summary</h2>
        <div class="stats">
          ${stat('/members?filter=active', 'Active memberships', count(c.active), `${count(c.all)} registered`, 'stat-ok')}
          ${stat(`/attendance?from=${t}&to=${t}`, 'Check-ins today', count(att.n), `${count(att.u)} different member${att.u === 1 ? '' : 's'}`, 'stat-brand')}
          ${owner ? stat(`/payments?from=${t}&to=${t}`, 'Collected today', rupees(money.today), `${rupees(money.month)} this month`, 'stat-brand') : ''}
          ${stat('/members?filter=expiring&sort=expiry', `Expiring in ${soonDays} days`, count(c.expiring), `${count(c.expired)} already expired`, 'stat-warn')}
          ${owner
            ? stat('/members?filter=unpaid&sort=balance&dir=desc', 'Outstanding dues', rupees(outstanding.s), `${count(outstanding.n)} member${outstanding.n === 1 ? '' : 's'} owe money`, outstanding.s ? 'stat-warn' : '')
            : stat('/members?filter=unpaid&sort=balance&dir=desc', 'Payments due', `${count(outstanding.n)} member${outstanding.n === 1 ? '' : 's'}`, 'Members who owe a balance', outstanding.n ? 'stat-warn' : '')}
        </div>

        <div class="dash">
          <div>
            <section class="panel" aria-labelledby="h-c1">
              <div class="panel-head"><h2 id="h-c1">Check-ins, last 30 days</h2><a href="/attendance?from=${days[0]}&to=${t}">Attendance</a></div>
              ${barChart({ id: 'c1', title: 'Check-ins per day, last 30 days', width: 760, height: 200, labels: 10, data: days.map((d) => ({ label: displayDate(d), short: `${Number(d.slice(8))} ${MONTHS[Number(d.slice(5, 7)) - 1]}`, value: dayCounts.get(d) ?? 0 })) })}
            </section>
            <section class="panel" aria-labelledby="h-l3">
              <div class="panel-head"><h2 id="h-l3">Recent check-ins</h2><a href="/attendance?from=${addDays(t, -6)}&to=${t}">See all</a></div>
              ${recentVisits.length ? html`<div class="table-wrap"><table class="table-responsive">
                <caption class="visually-hidden">The last ${recentVisits.length} check-ins</caption>
                <thead><tr><th scope="col">Member</th><th scope="col">Checked in</th><th scope="col">Membership</th><th scope="col">How</th><th scope="col">Membership ends</th></tr></thead>
                <tbody>${recentVisits.map((a) => html`<tr>
                  <td data-label="Member">${person({ name: displayName(a.name), href: `/members/${a.member_id}` })}</td>
                  <td data-label="Checked in" class="nowrap">${displayDateTime(a.check_in)}</td>
                  <td data-label="Membership">${badge(attendanceMembership(a).key)}</td>
                  <td data-label="How">${METHOD_IN[a.method] ?? 'Imported'}</td>
                  <td data-label="Membership ends" class="nowrap">${a.expiration_date ? displayDate(a.expiration_date) : '—'}</td>
                </tr>`)}</tbody></table></div>` : html`<p class="muted">No check-ins yet.</p>`}
            </section>
            <div class="cols">
              <section class="panel" aria-labelledby="h-c2"><h2 id="h-c2">Check-ins per month</h2>
                ${barChart({ id: 'c2', title: 'Check-ins per month, last 12 months', width: 420, height: 190, labels: 6, data: months.map((m) => ({ label: monthLabel(m), short: MONTHS[Number(m.slice(5)) - 1], value: monthAtt.get(m) ?? 0 })) })}
              </section>
              <section class="panel" aria-labelledby="h-l4"><div class="panel-head"><h2 id="h-l4">Latest registrations</h2><a href="/members?sort=registered&dir=desc">See all</a></div>
                <ul class="row-list">${latest.slice(0, 6).map((m) => html`<li>${person({ name: displayName(m.name), href: `/members/${m.member_id}`, sub: m.member_id })}<span class="meta">${m.registration_date_approx ? '≤ ' : ''}${displayDate(m.registration_date)}</span></li>`)}</ul>
              </section>
            </div>
          </div>

          <div>
            <section class="panel panel-dark" aria-labelledby="h-l1">
              <div class="panel-head"><h2 id="h-l1">Expiring soon</h2><a href="/members?filter=expiring&sort=expiry">See all</a></div>
              <p class="muted">Memberships ending in the next ${soonDays} days. Remind them before they lapse.</p>
              ${upcoming.length ? html`<ul class="row-list">${upcoming.map((m) => {
                const left = daysBetween(t, m.expiration_date);
                return html`<li>${person({ name: displayName(m.name), href: `/members/${m.member_id}`, sub: m.member_id })}<span class="meta"><strong>${left === 0 ? 'Today' : left === 1 ? 'Tomorrow' : `In ${left} days`}</strong>${displayDate(m.expiration_date)}</span></li>`;
              })}</ul>
              <p><a class="btn btn-block" href="/messages">Send WhatsApp reminders</a></p>` : html`<p><strong>No memberships end in the next ${soonDays} days.</strong></p>
              <p><a class="btn btn-block" href="/members?filter=expired&sort=expiry&dir=desc">See ${count(c.expired)} expired members</a></p>`}
            </section>

            ${owner ? html`<section class="panel" aria-labelledby="h-c3">
              <div class="panel-head"><h2 id="h-c3">Collections</h2><a href="/payments?from=${monthStart}&to=${t}">Payments</a></div>
              <p class="big-figure">${rupees(money.month)}</p>
              <p class="hint">This month · ${rupees(money.alltime)} all time, including imported history</p>
              ${barChart({ id: 'c3', title: 'Net collections per month, last 12 months', alt: true, width: 360, height: 170, labels: 6, format: (v) => rupees(v), data: months.map((m) => ({ label: monthLabel(m), short: MONTHS[Number(m.slice(5)) - 1], value: monthRev.get(m) ?? 0 })) })}
            </section>

            <section class="panel" aria-labelledby="h-c4">
              <h2 id="h-c4">How members paid</h2>
              <p class="hint">Last 12 months. “Online (legacy)” is any non-cash payment from the old system.</p>
              ${methods.length ? html`${shareBar(methods.map((m) => m.s))}
                <ul class="share-list">${methods.map((m, i) => html`<li><span class="dot share-${i % 6}" aria-hidden="true"></span><span>${METHOD_LABELS[m.method]} <span class="muted">· ${count(m.n)}</span></span><span class="amt">${rupees(m.s)}</span><span class="pct">${methodTotal ? Math.round((m.s / methodTotal) * 100) : 0}%</span></li>`)}</ul>`
                : html`<p class="muted">No payments in the last 12 months.</p>`}
            </section>

            <section class="panel" aria-labelledby="h-l2"><div class="panel-head"><h2 id="h-l2">Recent payments</h2><a href="/payments?from=2000-01-01&to=${t}">See all</a></div>
              ${recentPayments.length ? html`<ul class="row-list">${recentPayments.slice(0, 6).map((p) => html`<li>${person({ name: displayName(p.name), href: `/members/${p.member_id}`, sub: `${METHOD_LABELS[p.method]} · ${displayDateTime(p.paid_at)}` })}<span class="meta"><a href="/payments/${p.id}/receipt"><span class="visually-hidden">Receipt for </span>${rupees(p.amount)}</a></span></li>`)}</ul>` : html`<p class="muted">No payments yet.</p>`}
            </section>` : ''}
          </div>
        </div>`,
    });
  });
}
