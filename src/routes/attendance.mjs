import { html, raw } from '../lib/html.mjs';
import { addDays, displayDate, displayDateTime, today } from '../lib/dates.mjs';
import { count, displayName } from '../lib/format.mjs';
import { audit } from '../lib/audit.mjs';
import { pagination, paging, emptyState, badge } from '../views/layout.mjs';
import { ATTENDANCE_STATUS_SQL, attendanceMembership } from '../lib/checkin.mjs';
import { barChart } from '../views/charts.mjs';
import { csvResponse, dateParam } from './util.mjs';

const METHOD = { qr: 'QR', fingerprint: 'Fingerprint', face: 'Face', manual: 'Search', unknown: 'Not recorded' };
const OUTCOMES = {
  granted: ['Granted', 'ok'], already_in: ['Already in', 'ok'], override: ['Override', 'warn'],
  expired: ['Expired', 'warn'], denied: ['Denied', 'bad'], error: ['Scanner problem', 'bad'],
};
const REASONS = {
  expired: 'Membership expired', archived: 'Archived member', no_membership: 'No membership', not_found: 'Not found',
  qr_unknown: 'Unknown or replaced QR code', no_match: 'Fingerprint not recognised', duplicate: 'Repeat within window', expiring: 'Expiring soon',
  service_unreachable: 'Client Service not running', device_not_found: 'Scanner not connected', poor_quality: 'Poor scan', device_error: 'Scanner error',
};

function attendanceQuery({ from, to, q }) {
  const where = ['a.check_in >= @fromTs AND a.check_in < @toTs'];
  const params = { fromTs: from, toTs: addDays(to, 1) };
  const term = String(q ?? '').trim();
  if (term) {
    where.push(`(m.name LIKE @like ESCAPE '\\' OR a.member_id LIKE @like ESCAPE '\\' OR m.phone_number LIKE @like ESCAPE '\\')`);
    params.like = `%${term.replace(/[\\%_]/g, (c) => '\\' + c)}%`;
  }
  return { sql: `FROM attendances a JOIN members m ON m.member_id = a.member_id WHERE ${where.join(' AND ')}`, params };
}

export default async function attendanceRoutes(app) {
  const { db } = app;

  app.get('/attendance', async (req, reply) => {
    const t = today();
    const from = dateParam(req.query.from, t);
    const to = dateParam(req.query.to, t);
    const q = req.query.q ?? '';
    const { sql, params } = attendanceQuery({ from, to, q });
    const totals = db.prepare(`SELECT count(*) n, count(DISTINCT a.member_id) members ${sql}`).get(params);
    const pg = paging(req.query, totals.n);
    const rows = db.prepare(`SELECT a.id, a.check_in, a.member_id, a.method, a.override_reason, u.display_name recorded_by_name, m.name, ${ATTENDANCE_STATUS_SQL} ${sql.replace('WHERE', 'LEFT JOIN users u ON u.id = a.recorded_by WHERE')} ORDER BY a.check_in DESC LIMIT ${pg.per} OFFSET ${pg.offset}`).all(params);
    const dayCount = from !== to ? db.prepare(`SELECT count(DISTINCT date(a.check_in)) n ${sql}`).get(params).n : 0;
    const dpg = paging(req.query, dayCount, { key: 'dpage', per: 14, sizes: null });
    const daily = dayCount ? db.prepare(`SELECT date(a.check_in) d, count(*) n, count(DISTINCT a.member_id) u ${sql} GROUP BY 1 ORDER BY 1 DESC LIMIT ${dpg.per} OFFSET ${dpg.offset}`).all(params) : [];
    const last = db.prepare('SELECT max(check_in) t FROM attendances').get().t;
    const hourRows = db.prepare(`SELECT CAST(substr(a.check_in, 12, 2) AS INTEGER) h, count(*) n ${sql} GROUP BY 1`).all(params);
    const byHour = new Map(hourRows.map((r) => [r.h, r.n]));
    const methods = db.prepare(`SELECT coalesce(a.method, 'unknown') k, count(*) n, sum(a.override_reason IS NOT NULL) o ${sql} GROUP BY 1`).all(params);
    const hourLabel = (h) => `${((h + 11) % 12) + 1} ${h < 12 ? 'am' : 'pm'}`;
    const query = Object.fromEntries(Object.entries({ from, to, q }).filter(([, v]) => v));
    const presets = [['Today', t, t], ['Yesterday', addDays(t, -1), addDays(t, -1)], ['Last 7 days', addDays(t, -6), t], ['This month', t.slice(0, 8) + '01', t]];
    return reply.page({
      title: 'Attendance', active: 'attendance',
      actions: html`<a class="btn btn-primary" href="/checkin">Open check-in desk</a> <a class="btn" href="/attendance/access-log">Access log</a>${req.user.role === 'owner' ? html` <a class="btn" href="/attendance/export.csv?${new URLSearchParams(query)}">Export CSV</a>` : ''}`,
      body: html`
        <p class="hint">Visits are recorded at the <a href="/checkin">check-in desk</a>${last ? html`. The latest check-in on record is <strong>${displayDateTime(last)}</strong>` : ''}. Visits imported from the old system show the method as “Not recorded”.</p>
        <form class="toolbar" method="get" action="/attendance" role="search" aria-label="Filter this list">
          <div class="field grow"><label for="f-q">Member name, ID or phone</label><input id="f-q" name="q" type="search" value="${q}"></div>
          <div class="field"><label for="f-from">From</label><input id="f-from" name="from" type="date" value="${from}"></div>
          <div class="field"><label for="f-to">To</label><input id="f-to" name="to" type="date" value="${to}"></div>
          <button class="btn btn-primary" type="submit">Show</button>
        </form>
        <ul class="chips" aria-label="Date range">${presets.map(([l, a, b]) => html`<li><a href="/attendance?${new URLSearchParams({ ...query, from: a, to: b })}" ${from === a && to === b ? raw('aria-current="true"') : ''}>${l}</a></li>`)}</ul>
        <div class="stats">
          <div class="stat"><span class="stat-label">Check-ins</span><span class="stat-value">${count(totals.n)}</span><span class="stat-note">${displayDate(from)}${from !== to ? ` – ${displayDate(to)}` : ''}</span></div>
          <div class="stat"><span class="stat-label">Different members</span><span class="stat-value">${count(totals.members)}</span></div>
          ${methods.length ? html`<div class="stat"><span class="stat-label">How they checked in</span><span class="stat-note">${methods.map((x, i) => html`${i ? ' · ' : ''}${METHOD[x.k]} ${count(x.n)}`)}${methods.some((x) => x.o) ? html` · overrides ${count(methods.reduce((s, x) => s + (x.o ?? 0), 0))}` : ''}</span></div>` : ''}
        </div>
        ${totals.n ? html`<section class="panel"><h2>Busiest hours</h2>
          ${barChart({ id: 'hours', title: 'Check-ins by hour of day', data: Array.from({ length: 19 }, (_, i) => i + 5).map((h) => ({ label: `${hourLabel(h)} to ${hourLabel((h + 1) % 24)}`, short: hourLabel(h).replace(' ', ''), value: byHour.get(h) ?? 0 })) })}
          ${[0, 1, 2, 3, 4].some((h) => byHour.get(h)) ? html`<p class="hint">Also ${count([0, 1, 2, 3, 4].reduce((s, h) => s + (byHour.get(h) ?? 0), 0))} check-ins between midnight and 5 am.</p>` : ''}
        </section>` : ''}
        ${daily.length ? html`<section class="panel" id="by-day" aria-labelledby="h-by-day"><h2 id="h-by-day">By day</h2><div class="table-wrap"><table>
          <thead><tr><th scope="col">Date</th><th scope="col" class="num">Check-ins</th><th scope="col" class="num">Members</th></tr></thead>
          <tbody>${daily.map((d) => html`<tr><td><a href="/attendance?${new URLSearchParams({ ...query, from: d.d, to: d.d })}">${displayDate(d.d)}</a></td><td class="num">${d.n}</td><td class="num">${d.u}</td></tr>`)}</tbody></table></div>
          ${pagination({ ...dpg, query: { ...query, page: pg.page, per: pg.per !== pg.defaultPer ? pg.per : '' }, path: '/attendance', noun: 'days', anchor: '#by-day' })}</section>` : ''}
        ${rows.length === 0 ? emptyState('No check-ins in this range', last ? `The most recent check-in on record is ${displayDateTime(last)}.` : 'No attendance has been recorded yet.') : html`
        <div class="table-wrap" id="visits"><table class="table-responsive">
          <caption class="visually-hidden">Check-ins, page ${pg.page} of ${pg.pages}</caption>
          <thead><tr><th scope="col">Time</th><th scope="col">Member</th><th scope="col">Member ID</th><th scope="col">Membership</th><th scope="col">Method</th></tr></thead>
          <tbody>${rows.map((r) => html`<tr><td data-label="Time" class="nowrap">${displayDateTime(r.check_in)}</td><td data-label="Member"><a href="/members/${r.member_id}">${displayName(r.name)}</a></td><td data-label="Member ID" class="mono">${r.member_id}</td>
            <td data-label="Membership">${badge(attendanceMembership(r).key)}</td>
            <td data-label="Method">${METHOD[r.method ?? 'unknown']}${r.override_reason ? html` <span class="badge badge-warn">Override</span> <span class="muted">${r.override_reason} (${r.recorded_by_name})</span>` : ''}</td></tr>`)}</tbody>
        </table></div>
        ${pagination({ ...pg, query: { ...query, dpage: dpg.page > 1 ? dpg.page : '' }, path: '/attendance', noun: 'check-ins' })}`}`,
    });
  });

  app.get('/attendance/access-log', async (req, reply) => {
    const t = today();
    const from = dateParam(req.query.from, t), to = dateParam(req.query.to, t);
    const outcome = OUTCOMES[req.query.outcome] ? req.query.outcome : '';
    const showTests = req.query.tests === '1';
    const where = ['e.at >= @from AND e.at < @to'];
    if (outcome) where.push('e.outcome = @outcome');
    if (!showTests) where.push('e.test = 0');
    const params = { from, to: addDays(to, 1), outcome };
    const counts = Object.fromEntries(db.prepare(`SELECT outcome, count(*) n FROM access_events e WHERE e.at >= @from AND e.at < @to ${showTests ? '' : 'AND e.test = 0'} GROUP BY 1`).all(params).map((r) => [r.outcome, r.n]));
    const total = db.prepare(`SELECT count(*) n FROM access_events e WHERE ${where.join(' AND ')}`).get(params).n;
    const pg = paging(req.query, total);
    const rows = db.prepare(`SELECT e.*, m.name, u.display_name staff FROM access_events e LEFT JOIN members m ON m.member_id = e.member_id
      LEFT JOIN users u ON u.id = e.user_id WHERE ${where.join(' AND ')} ORDER BY e.id DESC LIMIT ${pg.per} OFFSET ${pg.offset}`).all(params);
    const query = Object.fromEntries(Object.entries({ from, to, outcome, tests: showTests ? '1' : '' }).filter(([, v]) => v));
    return reply.page({
      title: 'Access log', active: 'attendance', crumbs: [{ href: '/attendance', label: 'Attendance' }],
      body: html`
        <p class="hint">Every attempt at the check-in desk, including people turned away and scanner problems. No fingerprint data is ever shown or kept here.</p>
        <form class="toolbar" method="get" action="/attendance/access-log" aria-label="Filter the access log">
          <div class="field"><label for="f-from">From</label><input id="f-from" name="from" type="date" value="${from}"></div>
          <div class="field"><label for="f-to">To</label><input id="f-to" name="to" type="date" value="${to}"></div>
          <div class="field"><label for="f-outcome">Result</label><select id="f-outcome" name="outcome">
            <option value="">All results</option>
            ${Object.entries(OUTCOMES).map(([k, [l]]) => html`<option value="${k}" ${k === outcome ? raw('selected') : ''}>${l}${counts[k] ? ` (${counts[k]})` : ''}</option>`)}
          </select></div>
          <div class="field field-check"><input type="checkbox" id="f-tests" name="tests" value="1" ${showTests ? raw('checked') : ''}><label for="f-tests">Include test-mode attempts</label></div>
          <button class="btn btn-primary" type="submit">Show</button>
        </form>
        ${rows.length === 0 ? emptyState('Nothing in this range', 'Attempts at the check-in desk appear here.') : html`
        <div class="table-wrap" id="visits"><table class="table-responsive">
          <caption class="visually-hidden">Check-ins, page ${pg.page} of ${pg.pages}</caption>
          <thead><tr><th scope="col">Time</th><th scope="col">Result</th><th scope="col">Member</th><th scope="col">Method</th><th scope="col">Detail</th><th scope="col">Staff</th></tr></thead>
          <tbody>${rows.map((e) => html`<tr>
            <td data-label="Time" class="nowrap">${displayDateTime(e.at)}</td>
            <td data-label="Result"><span class="badge badge-${OUTCOMES[e.outcome][1]}">${OUTCOMES[e.outcome][0]}</span>${e.test ? html` <span class="badge badge-muted">Test</span>` : ''}</td>
            <td data-label="Member">${e.member_id ? html`<a href="/members/${e.member_id}">${displayName(e.name) || e.member_id}</a>` : html`<span class="muted">Unknown</span>`}</td>
            <td data-label="Method">${METHOD[e.method]}</td>
            <td data-label="Detail">${[REASONS[e.reason], e.detail].filter(Boolean).join(': ')}</td>
            <td data-label="Staff">${e.staff ?? ''}</td>
          </tr>`)}</tbody>
        </table></div>
        ${pagination({ ...pg, query, path: '/attendance/access-log', noun: 'attempts' })}`}`,
    });
  });

  app.get('/attendance/export.csv', { preHandler: app.requireOwner }, async (req, reply) => {
    const t = today();
    const from = dateParam(req.query.from, t), to = dateParam(req.query.to, t);
    const { sql, params } = attendanceQuery({ from, to, q: req.query.q });
    const rows = db.prepare(`SELECT a.id, a.check_in, a.member_id, a.method, a.override_reason, m.name, ${ATTENDANCE_STATUS_SQL} ${sql} ORDER BY a.check_in`).all(params);
    audit(db, { userId: req.user.id, action: 'export_attendance', entity: 'attendance', details: { from, to, rows: rows.length } });
    return csvResponse(reply, `attendance-${from}-to-${to}.csv`, ['Check-in ID', 'Date and time (IST)', 'Member ID', 'Member name', 'Membership', 'Method', 'Override reason'],
      rows.map((r) => [r.id, r.check_in, r.member_id, r.name, attendanceMembership(r).label, r.method ?? 'not recorded', r.override_reason ?? '']));
  });
}
