// WhatsApp messages: the queue, permission requests and recorded replies.

import { html, raw } from '../lib/html.mjs';
import { displayDate, displayDateTime, nowStamp } from '../lib/dates.mjs';
import { count, displayName, formatPhone } from '../lib/format.mjs';
import { audit } from '../lib/audit.mjs';
import { csrfField, emptyState, pagination, paging } from '../views/layout.mjs';
import { KIND_LABEL, STATUS_LABEL, buildOptInRequests, clickLink, optInCandidates, sendPendingCloud, getToken } from '../lib/whatsapp.mjs';
import { runReminders, lastRun } from '../lib/jobs.mjs';

const VIEWS = {
  pending: ['To send', `g.status = 'pending'`],
  done: ['Sent', `g.status IN ('sent_by_staff','accepted')`],
  failed: ['Failed', `g.status = 'failed'`],
  other: ['Skipped and test', `g.status IN ('skipped','test')`],
};
const MODE_TEXT = {
  off: 'WhatsApp messages are off.',
  click: 'Click to send: each message opens in the gym’s own WhatsApp for staff to send.',
  cloud_api: 'WhatsApp Business Cloud API: reminders are sent automatically.',
  test: 'Test mode: messages are prepared but never sent.',
};

export const MESSAGE_NOTICES = {
  reminders_built: 'Reminders prepared.',
  optin_built: 'Permission requests prepared. Send them below.',
  message_sent: 'Marked as sent.',
  message_skipped: 'Message skipped.',
  reply_recorded: 'Reply recorded.',
  message_retried: 'Sent again.',
};

export default async function messageRoutes(app) {
  const { db } = app;

  app.get('/messages', async (req, reply) => {
    const s = req.settings;
    const mode = s.whatsapp_mode || 'off';
    const view = VIEWS[req.query.view] ? req.query.view : 'pending';
    const counts = Object.fromEntries(Object.entries(VIEWS).map(([k, [, w]]) => [k, db.prepare(`SELECT count(*) n FROM messages g WHERE ${w}`).get().n]));
    const pg = paging(req.query, counts[view]);
    const rows = db.prepare(`SELECT g.*, m.name FROM messages g JOIN members m USING (member_id) WHERE ${VIEWS[view][1]}
      ORDER BY g.kind = 'opt_in', g.id ${view === 'pending' ? 'ASC' : 'DESC'} LIMIT ${pg.per} OFFSET ${pg.offset}`).all();
    const candidates = optInCandidates(db).length;
    const awaiting = db.prepare(`SELECT member_id, name, phone_number, whatsapp_opt_in_requested_at FROM members
      WHERE whatsapp_opt_in IS NULL AND whatsapp_opt_in_requested_at IS NOT NULL ORDER BY whatsapp_opt_in_requested_at DESC LIMIT 50`).all();
    const agreed = db.prepare(`SELECT count(*) n FROM members WHERE whatsapp_opt_in = 1 AND status = 'active'`).get().n;
    const last = lastRun(db, 'reminders');
    const cloudReady = mode !== 'cloud_api' || (getToken() && s.wa_phone_number_id);

    return reply.page({
      title: 'WhatsApp messages', active: 'messages',
      body: html`
        <div class="notice ${mode === 'test' ? 'notice-warn' : 'notice-info'}" role="note"><strong>${MODE_TEXT[mode] ?? MODE_TEXT.off}</strong>
          ${req.user.role === 'owner' ? html` <a href="/settings#whatsapp">Change in Settings</a>.` : ''}</div>
        ${!cloudReady ? html`<div class="notice notice-error" role="alert">The Cloud API needs an access token and phone number ID in Settings. Nothing will be sent until then.</div>` : ''}
        <div class="stats">
          <div class="stat"><span class="stat-label">Members who agreed</span><span class="stat-value">${count(agreed)}</span><span class="stat-note">active members</span></div>
          <div class="stat"><span class="stat-label">To send</span><span class="stat-value">${count(counts.pending)}</span></div>
          <div class="stat"><span class="stat-label">Last reminder run</span><span class="stat-note">${last ? html`${displayDateTime(last.finished_at)}${last.ok ? '' : html` <span class="badge badge-bad">Failed</span>`}<br>${last.detail}` : 'Not run yet'}</span></div>
        </div>

        ${mode !== 'off' ? html`<section class="panel" aria-labelledby="h-prepare">
          <h2 id="h-prepare">Prepare reminders</h2>
          <p>Reminders are prepared automatically each day after ${Number(s.reminder_hour) || 9}:00 while the app is running, only for members who agreed. Each reminder is made once.</p>
          <form method="post" action="/messages/build">${csrfField(req)}<button class="btn" type="submit">Prepare today’s reminders now</button></form>
        </section>
        <section class="panel" aria-labelledby="h-optin">
          <h2 id="h-optin">Ask members for permission</h2>
          <p>Reminders go only to members who agreed. ${count(candidates)} active members${candidates ? ' (current, or ended in the last 90 days)' : ''} haven’t been asked yet. Each member is asked <strong>once</strong>, from the gym’s own WhatsApp.</p>
          ${candidates ? html`<form method="post" action="/messages/opt-in">${csrfField(req)}<button class="btn" type="submit">Prepare ${Math.min(25, candidates)} permission requests</button></form>` : ''}
        </section>` : ''}

        ${awaiting.length ? html`<section class="panel" aria-labelledby="h-awaiting">
          <h2 id="h-awaiting">Waiting for a reply</h2>
          <p class="hint">When a member replies, record their answer. Until then they get no reminders.</p>
          <div class="table-wrap"><table class="table-responsive">
            <thead><tr><th scope="col">Member</th><th scope="col">Mobile</th><th scope="col">Asked</th><th scope="col">Their reply</th></tr></thead>
            <tbody>${awaiting.map((m) => html`<tr>
              <td data-label="Member"><a href="/members/${m.member_id}">${displayName(m.name)}</a></td>
              <td data-label="Mobile">${formatPhone(m.phone_number)}</td>
              <td data-label="Asked">${displayDate(m.whatsapp_opt_in_requested_at.slice(0, 10))}</td>
              <td data-label="Their reply"><form class="btn-row" method="post" action="/members/${m.member_id}/whatsapp">${csrfField(req)}<input type="hidden" name="back" value="/messages">
                <button class="btn" name="answer" value="yes" type="submit">Yes<span class="visually-hidden">, ${displayName(m.name)} agreed</span></button>
                <button class="btn" name="answer" value="no" type="submit">No<span class="visually-hidden">, ${displayName(m.name)} declined</span></button></form></td>
            </tr>`)}</tbody>
          </table></div>
        </section>` : ''}

        <nav aria-label="Message lists"><ul class="chips">${Object.entries(VIEWS).map(([k, [l]]) => html`<li><a href="/messages?view=${k}" ${k === view ? raw('aria-current="page"') : ''}>${l} (${counts[k]})</a></li>`)}</ul></nav>
        ${mode === 'click' && view === 'pending' && rows.length ? html`<p class="hint">“Open in WhatsApp” opens the gym’s WhatsApp with the message ready. Send it there, then come back and press “Mark as sent”. The app can’t see whether it arrived.</p>` : ''}
        ${rows.length === 0 ? emptyState(view === 'pending' ? 'Nothing to send' : 'No messages here', view === 'pending' ? 'New reminders appear here each day.' : 'Messages move here once they are sent, skipped or fail.') : html`
        <div class="table-wrap"><table class="table-responsive">
          <thead><tr><th scope="col">Member</th><th scope="col">Type</th><th scope="col">Message</th><th scope="col">Status</th><th scope="col"><span class="visually-hidden">Actions</span></th></tr></thead>
          <tbody>${rows.map((g) => html`<tr>
            <td data-label="Member"><a href="/members/${g.member_id}">${displayName(g.name)}</a><br><span class="muted">${formatPhone(g.phone)}</span></td>
            <td data-label="Type">${KIND_LABEL[g.kind]}</td>
            <td data-label="Message" class="msg-body">${g.body}</td>
            <td data-label="Status"><span class="badge badge-${STATUS_LABEL[g.status][1]}">${STATUS_LABEL[g.status][0]}</span>
              ${g.sent_at ? html`<br><span class="muted">${displayDateTime(g.sent_at)}</span>` : ''}${g.error ? html`<br><span class="muted">${g.error}</span>` : ''}</td>
            <td class="msg-actions">${g.status === 'pending' && g.channel === 'click' ? html`
              <a class="btn btn-primary" href="${clickLink(g.phone, g.body)}" target="_blank" rel="noopener noreferrer">Open in WhatsApp<span class="visually-hidden"> for ${displayName(g.name)} (opens WhatsApp)</span></a>
              <form method="post" action="/messages/${g.id}/sent">${csrfField(req)}<button class="btn" type="submit">Mark as sent<span class="visually-hidden">: ${displayName(g.name)}</span></button></form>` : ''}
              ${g.status === 'pending' ? html`<form method="post" action="/messages/${g.id}/skip">${csrfField(req)}<button class="btn btn-quiet" type="submit">Skip<span class="visually-hidden">: ${displayName(g.name)}</span></button></form>` : ''}
              ${g.status === 'failed' ? html`<form method="post" action="/messages/${g.id}/retry">${csrfField(req)}<button class="btn" type="submit">Try again<span class="visually-hidden">: ${displayName(g.name)}</span></button></form>` : ''}
            </td>
          </tr>`)}</tbody>
        </table></div>
        ${pagination({ ...pg, query: { view }, path: '/messages', noun: 'messages' })}`}`,
    });
  });

  app.post('/messages/build', async (req, reply) => {
    if ((req.settings.whatsapp_mode || 'off') === 'off') return reply.redirect('/messages');
    await runReminders(db, req.settings, { userId: req.user.id });
    return reply.redirect('/messages?n=reminders_built');
  });

  app.post('/messages/opt-in', async (req, reply) => {
    if ((req.settings.whatsapp_mode || 'off') === 'off') return reply.redirect('/messages');
    const n = buildOptInRequests(db, req.settings, { userId: req.user.id });
    if (req.settings.whatsapp_mode === 'test') db.prepare(`UPDATE messages SET status = 'test', updated_at = ? WHERE status = 'pending' AND channel = 'test'`).run(nowStamp());
    audit(db, { userId: req.user.id, action: 'prepare_optin_requests', entity: 'messages', details: { count: n } });
    return reply.redirect('/messages?n=optin_built');
  });

  const pendingMessage = (id) => db.prepare(`SELECT * FROM messages WHERE id = ? AND status = 'pending'`).get(Number(id));

  app.post('/messages/:id/sent', async (req, reply) => {
    const g = pendingMessage(req.params.id);
    if (!g || g.channel !== 'click') return reply.redirect('/messages');
    const now = nowStamp();
    db.transaction(() => {
      db.prepare(`UPDATE messages SET status = 'sent_by_staff', sent_at = ?, updated_at = ?, user_id = ? WHERE id = ?`).run(now, now, req.user.id, g.id);
      if (g.kind === 'opt_in') db.prepare('UPDATE members SET whatsapp_opt_in_requested_at = ? WHERE member_id = ? AND whatsapp_opt_in_requested_at IS NULL').run(now, g.member_id);
    })();
    return reply.redirect('/messages?n=message_sent');
  });

  app.post('/messages/:id/skip', async (req, reply) => {
    const g = pendingMessage(req.params.id);
    if (g) db.prepare(`UPDATE messages SET status = 'skipped', error = ?, updated_at = ? WHERE id = ?`).run(`Skipped by ${req.user.display_name}`, nowStamp(), g.id);
    return reply.redirect('/messages?n=message_skipped');
  });

  app.post('/messages/:id/retry', async (req, reply) => {
    const g = db.prepare(`SELECT * FROM messages WHERE id = ? AND status = 'failed' AND channel = 'cloud_api'`).get(Number(req.params.id));
    if (g) {
      db.prepare(`UPDATE messages SET status = 'pending', error = NULL, updated_at = ? WHERE id = ?`).run(nowStamp(), g.id);
      await sendPendingCloud(db, req.settings);
    }
    return reply.redirect('/messages?view=failed&n=message_retried');
  });

  // Record the member's answer (from the desk, a reply on WhatsApp, or STOP).
  app.post('/members/:id/whatsapp', async (req, reply) => {
    const m = db.prepare('SELECT member_id, whatsapp_opt_in FROM members WHERE member_id = ?').get(req.params.id);
    const back = req.body.back === '/messages' ? '/messages' : `/members/${req.params.id}`;
    if (!m || !['yes', 'no'].includes(req.body.answer)) return reply.redirect(back);
    const value = req.body.answer === 'yes' ? 1 : 0;
    const now = nowStamp();
    db.transaction(() => {
      db.prepare('UPDATE members SET whatsapp_opt_in = ?, whatsapp_opt_in_at = ?, updated_at = ? WHERE member_id = ?').run(value, now, now, m.member_id);
      if (!value) db.prepare(`UPDATE messages SET status = 'skipped', error = 'Member declined', updated_at = ? WHERE member_id = ? AND status = 'pending' AND kind <> 'opt_in'`).run(now, m.member_id);
      audit(db, { userId: req.user.id, action: 'whatsapp_consent', entity: 'member', entityId: m.member_id, details: { before: m.whatsapp_opt_in, after: value } });
    })();
    return reply.redirect(`${back}?n=reply_recorded`);
  });
}
