// Owner → Archive: members archived as inactive, and erasing their personal details in bulk.

import { html, raw } from '../lib/html.mjs';
import { displayDate, displayDateTime } from '../lib/dates.mjs';
import { count, displayName } from '../lib/format.mjs';
import { archiveMonthsOf, eraseMembers, findInactive } from '../lib/archive.mjs';
import { runArchive, runBackup, lastRun } from '../lib/jobs.mjs';
import { csrfField, emptyState, errorSummary, field, pagination, paging, person } from '../views/layout.mjs';
import { PHOTO_DIR } from './members.mjs';

const VIEWS = { archived: 'Archived', erased: 'Details erased' };

export const ARCHIVE_NOTICES = {
  archived_now: 'Inactive members archived.',
  none_inactive: 'No inactive members to archive.',
  none_selected: 'Select at least one member first.',
  erased: 'Personal details erased. Payments and check-ins are kept as “deleted member”.',
};

const asList = (v) => (Array.isArray(v) ? v : v == null || v === '' ? [] : [v]).map(String).filter((x) => /^[\w-]{1,40}$/.test(x));

export default async function archiveRoutes(app) {
  const { db } = app;
  const owner = { preHandler: app.requireOwner };
  const archivedIds = () => db.prepare(`SELECT member_id FROM members WHERE status = 'archived' AND erased_at IS NULL`).all().map((r) => r.member_id);

  app.get('/archive', owner, async (req, reply) => {
    const view = VIEWS[req.query.view] ? req.query.view : 'archived';
    const months = archiveMonthsOf(req.settings);
    const pending = findInactive(db, { months }).ids.length;
    const counts = db.prepare(`SELECT sum(erased_at IS NULL) archived, sum(erased_at IS NOT NULL) erased FROM members WHERE status = 'archived'`).get();
    const total = (view === 'erased' ? counts.erased : counts.archived) ?? 0;
    const pg = paging(req.query, total);
    const { page, pages } = pg;
    const rows = db.prepare(`SELECT m.member_id, m.name, m.archived_at, m.archived_reason, m.erased_at, m.expiration_date,
        (SELECT max(check_in) FROM attendances a WHERE a.member_id = m.member_id) last_visit
      FROM members m WHERE m.status = 'archived' AND m.erased_at IS ${view === 'erased' ? 'NOT ' : ''}NULL
      ORDER BY m.archived_at DESC, m.member_id LIMIT ? OFFSET ?`).all(pg.per, pg.offset);
    const last = lastRun(db, 'archive');

    return reply.page({
      title: 'Archive', active: 'archive',
      body: html`
        <section class="panel" aria-labelledby="h-auto">
          <div class="panel-head"><h2 id="h-auto">Automatic archiving</h2><a href="/settings#archive">Change in Settings</a></div>
          ${months ? html`<p>Once a day, members with <strong>no check-in, no payment and no valid membership for ${months} months</strong> are archived, unless they owe money. Archived members can’t check in and are hidden from the member list and dashboard. Their history is kept, and you can restore anyone from their profile.</p>`
            : html`<p><strong>Automatic archiving is off.</strong> Turn it on in Settings.</p>`}
          <p class="hint">${last ? html`Last run ${displayDateTime(last.finished_at)}: ${last.detail}` : 'Not run yet.'}</p>
          ${months ? html`<form method="post" action="/archive/run" class="btn-row">${csrfField(req)}
            <button class="btn ${pending ? 'btn-primary' : ''}" type="submit">Archive inactive members now</button>
            <span class="hint">${pending ? `${count(pending)} member${pending === 1 ? '' : 's'} would be archived today.` : 'Nobody is due to be archived today.'}</span>
          </form>` : ''}
        </section>

        <nav aria-label="Archive lists"><ul class="chips">${Object.entries(VIEWS).map(([k, l]) => html`<li><a href="/archive?view=${k}" ${k === view ? raw('aria-current="page"') : ''}>${l} (${count((k === 'erased' ? counts.erased : counts.archived) ?? 0)})</a></li>`)}</ul></nav>

        ${!rows.length ? emptyState(view === 'erased' ? 'No erased members' : 'No archived members', view === 'erased' ? 'Members whose personal details you erase are listed here.' : 'Members archived by hand or automatically are listed here.')
        : view === 'erased' ? html`
          <div class="table-wrap"><table class="table-responsive">
            <caption class="visually-hidden">Members whose personal details were erased</caption>
            <thead><tr><th scope="col">Member ID</th><th scope="col">Erased</th><th scope="col">Last visit</th></tr></thead>
            <tbody>${rows.map((m) => html`<tr><td data-label="Member ID"><a class="mono" href="/members/${m.member_id}">${m.member_id}</a></td><td data-label="Erased">${displayDateTime(m.erased_at)}</td><td data-label="Last visit">${m.last_visit ? displayDate(m.last_visit) : '—'}</td></tr>`)}</tbody>
          </table></div>
          ${pagination({ ...pg, query: { view }, path: '/archive', noun: 'members' })}`
        : html`
          <form method="post" action="/archive/erase">${csrfField(req)}
            <div class="panel-head">
              <p class="hint">Erasing removes names, phone numbers, photos, fingerprints and face codes. Payments and check-ins stay, so money totals don’t change.</p>
              <div class="btn-row">
                <button class="btn" type="submit" name="scope" value="selected">Erase selected…</button>
                <button class="btn btn-danger" type="submit" name="scope" value="all">Erase all ${count(counts.archived)} archived…</button>
              </div>
            </div>
            <div class="table-wrap"><table class="table-responsive">
              <caption class="visually-hidden">Archived members, page ${page} of ${pages}</caption>
              <thead><tr>
                <th scope="col" class="check-col"><input type="checkbox" data-select-all="ids" aria-label="Select all on this page" hidden></th>
                <th scope="col">Member</th><th scope="col">Archived</th><th scope="col">Reason</th><th scope="col">Membership ended</th><th scope="col">Last visit</th>
              </tr></thead>
              <tbody>${rows.map((m) => html`<tr>
                <td class="check-col"><input type="checkbox" name="ids" value="${m.member_id}" id="sel-${m.member_id}" aria-label="Select ${displayName(m.name)}"></td>
                <td data-label="Member">${person({ name: displayName(m.name), href: `/members/${m.member_id}`, sub: m.member_id })}</td>
                <td data-label="Archived" class="nowrap">${displayDate(m.archived_at?.slice(0, 10))}</td>
                <td data-label="Reason">${m.archived_reason}</td>
                <td data-label="Membership ended" class="nowrap">${m.expiration_date ? displayDate(m.expiration_date) : '—'}</td>
                <td data-label="Last visit" class="nowrap">${m.last_visit ? displayDate(m.last_visit) : '—'}</td>
              </tr>`)}</tbody>
            </table></div>
          </form>
          ${pagination({ ...pg, query: { view }, path: '/archive', noun: 'archived members' })}`}`,
    });
  });

  app.post('/archive/run', owner, async (req, reply) => {
    const r = runArchive(db, req.settings, { userId: req.user.id });
    if (!r.ok) return reply.code(500).page({ title: 'Archive', active: 'archive', notice: { kind: 'error', text: `Archiving failed: ${r.error}` }, body: html`<p><a class="btn" href="/archive">Back to Archive</a></p>` });
    return reply.redirect(`/archive?n=${r.count ? 'archived_now' : 'none_inactive'}`);
  });

  const confirmPage = (req, { scope, ids, n }, v = {}, errors = {}) => html`${errorSummary(errors)}
    <form method="post" action="/archive/erase/confirm" class="panel narrow danger-zone" novalidate>${csrfField(req)}
      <input type="hidden" name="scope" value="${scope}">
      <input type="hidden" name="expected" value="${n}">
      ${scope === 'selected' ? ids.map((id) => html`<input type="hidden" name="ids" value="${id}">`) : ''}
      <h2>Erase personal details of ${count(n)} member${n === 1 ? '' : 's'}?</h2>
      <p>This can’t be undone in the app. For each member:</p>
      <ul>
        <li><strong>Removed:</strong> name, phone number, photo, notes, QR code, WhatsApp messages, fingerprint and face records, and their details in the change history.</li>
        <li><strong>Kept:</strong> payments, receipt numbers, UPI references and check-ins, shown as “(deleted member)”. Money totals and charts don’t change.</li>
      </ul>
      <p>A backup is made first. Backups keep the old details until they’re deleted after ${Number(req.settings.backup_keep_days) || 30} days.</p>
      ${field({ name: 'reason', label: 'Reason', value: v.reason, error: errors.reason, required: true, hint: 'For example “Yearly clean-up of members inactive for over 6 months”.' })}
      ${field({ name: 'confirm', label: 'Type ERASE to confirm', value: v.confirm, error: errors.confirm, required: true, attrs: { autocomplete: 'off', spellcheck: 'false' } })}
      <div class="btn-row"><button class="btn btn-danger" type="submit">Erase ${count(n)} member${n === 1 ? '' : 's'}</button><a class="btn btn-quiet" href="/archive">Cancel</a></div>
    </form>`;

  const targets = (body) => {
    const scope = body.scope === 'all' ? 'all' : 'selected';
    const live = new Set(archivedIds());
    const ids = scope === 'all' ? [...live] : asList(body.ids).filter((id) => live.has(id));
    return { scope, ids, n: ids.length };
  };

  app.post('/archive/erase', owner, async (req, reply) => {
    const t = targets(req.body);
    if (!t.n) return reply.redirect('/archive?n=none_selected');
    return reply.page({ title: 'Erase personal details', active: 'archive', crumbs: [{ href: '/archive', label: 'Archive' }], body: confirmPage(req, t) });
  });

  app.post('/archive/erase/confirm', owner, async (req, reply) => {
    const t = targets(req.body);
    const v = { reason: String(req.body.reason ?? '').trim(), confirm: String(req.body.confirm ?? '').trim() };
    const errors = {};
    if (!v.reason) errors.reason = 'Give a reason.';
    else if (v.reason.length > 200) errors.reason = 'Keep the reason to 200 characters.';
    if (v.confirm !== 'ERASE') errors.confirm = 'Type ERASE in capital letters.';
    if (!t.n) return reply.redirect('/archive?n=none_selected');
    if (t.scope === 'all' && Number(req.body.expected) !== t.n) errors.confirm = `The number of archived members changed to ${count(t.n)}. Check and confirm again.`;
    if (Object.keys(errors).length) return reply.code(422).page({ title: 'Erase personal details', active: 'archive', crumbs: [{ href: '/archive', label: 'Archive' }], body: confirmPage(req, t, v, errors) });

    const b = runBackup(db, req.settings);
    if (!b.file) return reply.code(500).page({ title: 'Erase personal details', active: 'archive', notice: { kind: 'error', text: `Nothing was erased: the backup failed (${b.error}).` }, body: html`<p><a class="btn" href="/backups">Open Backups</a></p>` });
    eraseMembers(db, { ids: t.ids, userId: req.user.id, reason: v.reason, photoDir: PHOTO_DIR });
    return reply.redirect('/archive?view=erased&n=erased');
  });
}
