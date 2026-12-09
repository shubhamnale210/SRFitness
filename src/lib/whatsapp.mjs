// WhatsApp reminders.
//
// Modes (Settings → WhatsApp):
//   off        nothing is prepared.
//   click      the app prepares each message; staff press "Open in WhatsApp",
//              which opens the gym's own WhatsApp with the text filled in, send
//              it there, then press "Mark as sent". The app never claims a
//              message was delivered.
//   cloud_api  reminders are sent by the WhatsApp Business Cloud API (Meta)
//              using templates the gym has had approved. A success means only
//              that WhatsApp accepted the message; delivery reports need a
//              public webhook, which a gym PC doesn't have.
//   test       messages are prepared and marked "Test: not sent".
//
// Opt-in: reminders go only to members recorded as agreeing. The one-time
// request asking for that agreement is always a click-to-send message from
// the gym's own WhatsApp, never the Cloud API: WhatsApp's business rules
// require opt-in before a business sends proactive messages.

import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { addDays, displayDate, nowStamp, today as todayIST } from './dates.mjs';
import { displayName, rupees } from './format.mjs';
import { isValidPhone } from './memberships.mjs';

export const KIND_LABEL = { opt_in: 'Permission request', expiring: 'Expiring soon', expired: 'Expired', due: 'Payment due' };
export const STATUS_LABEL = {
  pending: ['To send', 'warn'], sent_by_staff: ['Sent by staff', 'ok'], accepted: ['Accepted by WhatsApp', 'ok'],
  failed: ['Failed', 'bad'], skipped: ['Skipped', 'muted'], test: ['Test: not sent', 'muted'],
};
const STALE_DAYS = 7;
const OPT_IN_WINDOW_DAYS = 90;

// ----- Access token: kept in a file outside the database --------------------------
const DEFAULT_TOKEN_FILE = resolve(fileURLToPath(new URL('../../data/whatsapp.token', import.meta.url)));
const tokenFile = () => process.env.SRF_WA_TOKEN_FILE ?? DEFAULT_TOKEN_FILE;
export function getToken() {
  if (process.env.SRF_WA_TOKEN) return process.env.SRF_WA_TOKEN;
  return existsSync(tokenFile()) ? readFileSync(tokenFile(), 'utf8').trim() || null : null;
}
export function saveToken(token) {
  const f = tokenFile();
  if (!token) { rmSync(f, { force: true }); return; }
  mkdirSync(dirname(f), { recursive: true });
  writeFileSync(f, token.trim() + '\n', { mode: 0o600 });
}

// ----- Text ---------------------------------------------------------------------------
export const waNumber = (phone) => (isValidPhone(phone) ? `91${phone}` : null);
export const clickLink = (phone, body) => `https://wa.me/${waNumber(phone)}?text=${encodeURIComponent(body)}`;

export function fillText(template, vars) {
  return String(template ?? '').replace(/\{(name|gym|expiry|amount)\}/g, (_, k) => vars[k] ?? '');
}

function varsFor(member, settings, extra = {}) {
  return {
    name: displayName(member.name).split(' ')[0] || 'there',
    gym: settings.gym_name || 'SR Fitness',
    expiry: member.expiration_date ? displayDate(member.expiration_date) : '',
    ...extra,
  };
}

// ----- Building the queue ---------------------------------------------------------------
function insertMessage(db, { member, kind, key, body, channel, userId = null, now }) {
  const r = db.prepare(`INSERT OR IGNORE INTO messages (member_id, kind, dedupe_key, phone, body, channel, status, created_at, updated_at, user_id)
    VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`).run(member.member_id, kind, key, member.phone_number, body, channel, now, now, userId);
  return r.changes;
}

const channelFor = (mode) => ({ click: 'click', cloud_api: 'cloud_api', test: 'test' })[mode] ?? null;

/**
 * Prepare today's reminders for members who agreed. Each reminder is made once:
 * once per expiry date for "expiring" and "expired", once per outstanding
 * amount per membership for "due". Returns counts by kind.
 */
export function buildReminders(db, settings, { today = todayIST(), userId = null } = {}) {
  const channel = channelFor(settings.whatsapp_mode);
  const counts = { expiring: 0, expired: 0, due: 0 };
  if (!channel) return counts;
  const now = nowStamp();
  const before = Math.max(0, Number(settings.reminder_days_before) || 0);
  const after = Math.max(0, Number(settings.reminder_days_after) || 0);
  const base = `FROM members m WHERE m.status = 'active' AND m.whatsapp_opt_in = 1
    AND length(m.phone_number) = 10 AND m.phone_number NOT GLOB '*[^0-9]*' AND substr(m.phone_number, 1, 1) IN ('6','7','8','9')`;
  db.transaction(() => {
    if (before > 0) {
      // Due within the window and not yet reminded for this expiry date.
      for (const m of db.prepare(`SELECT m.* ${base} AND m.expiration_date BETWEEN ? AND ?`).all(today, addDays(today, before))) {
        counts.expiring += insertMessage(db, { member: m, kind: 'expiring', key: `expiring:${m.member_id}:${m.expiration_date}`,
          body: fillText(settings.msg_expiring, varsFor(m, settings)), channel, userId, now });
      }
    }
    if (after > 0) {
      // Expired `after` days ago or more, but within 30 days (no reminders for long-gone members).
      for (const m of db.prepare(`SELECT m.* ${base} AND m.expiration_date BETWEEN ? AND ?`).all(addDays(today, -30), addDays(today, -after))) {
        counts.expired += insertMessage(db, { member: m, kind: 'expired', key: `expired:${m.member_id}:${m.expiration_date}`,
          body: fillText(settings.msg_expired, varsFor(m, settings)), channel, userId, now });
      }
    }
    if (settings.reminder_due === 'on') {
      for (const m of db.prepare(`SELECT m.*, b.membership_id, b.balance ${base.replace('FROM members m', 'FROM members m JOIN membership_balances b ON b.member_id = m.member_id')} AND b.balance > 0`).all()) {
        counts.due += insertMessage(db, { member: m, kind: 'due', key: `due:${m.member_id}:${m.membership_id}:${m.balance}`,
          body: fillText(settings.msg_due, varsFor(m, settings, { amount: rupees(m.balance) })), channel, userId, now });
      }
    }
    // Reminders nobody sent within a week are out of date: skip them.
    db.prepare(`UPDATE messages SET status = 'skipped', error = 'Not sent within ${STALE_DAYS} days', updated_at = ?
      WHERE status = 'pending' AND kind <> 'opt_in' AND created_at < ?`).run(now, addDays(today, -STALE_DAYS));
  })();
  return counts;
}

/** Members who could be asked for permission: never asked, valid mobile, active or recently expired. */
export function optInCandidates(db, { today = todayIST(), limit = 1e9 } = {}) {
  return db.prepare(`SELECT * FROM members WHERE status = 'active' AND whatsapp_opt_in IS NULL AND whatsapp_opt_in_requested_at IS NULL
      AND length(phone_number) = 10 AND phone_number NOT GLOB '*[^0-9]*' AND substr(phone_number, 1, 1) IN ('6','7','8','9')
      AND expiration_date >= ? AND NOT EXISTS (SELECT 1 FROM messages g WHERE g.member_id = members.member_id AND g.kind = 'opt_in')
      ORDER BY expiration_date DESC LIMIT ?`).all(addDays(today, -OPT_IN_WINDOW_DAYS), limit);
}

/** Prepare one-time permission requests (always click-to-send). */
export function buildOptInRequests(db, settings, { userId, limit = 25, today = todayIST() } = {}) {
  const now = nowStamp();
  let n = 0;
  db.transaction(() => {
    for (const m of optInCandidates(db, { today, limit })) {
      n += insertMessage(db, { member: m, kind: 'opt_in', key: `opt_in:${m.member_id}`, body: fillText(settings.msg_opt_in, varsFor(m, settings)),
        channel: settings.whatsapp_mode === 'test' ? 'test' : 'click', userId, now });
    }
  })();
  return n;
}

// ----- Sending ---------------------------------------------------------------------------
export class WhatsAppError extends Error {}

/** Meta WhatsApp Business Cloud API: one template message. */
export function cloudApiSender({ phoneNumberId, token, version = 'v21.0', fetchImpl = fetch }) {
  return async function send({ to, template, lang, params }) {
    let res;
    try {
      res = await fetchImpl(`https://graph.facebook.com/${version}/${encodeURIComponent(phoneNumberId)}/messages`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          messaging_product: 'whatsapp', to, type: 'template',
          template: { name: template, language: { code: lang }, components: [{ type: 'body', parameters: params.map((text) => ({ type: 'text', text: String(text) })) }] },
        }),
        signal: AbortSignal.timeout(15000),
      });
    } catch {
      throw new WhatsAppError('Couldn’t reach WhatsApp. Check the internet connection.');
    }
    let data = {};
    try { data = await res.json(); } catch { /* keep empty */ }
    if (!res.ok || !data.messages?.[0]?.id) {
      throw new WhatsAppError(`WhatsApp refused the message${data.error ? `: ${String(data.error.message ?? '').slice(0, 200)} (code ${data.error.code})` : ` (HTTP ${res.status})`}`);
    }
    return data.messages[0].id;
  };
}

/** Template parameters, in order, for each kind. Documented in docs/whatsapp.md. */
export function templateParams(msg, member, settings, balance) {
  const v = varsFor(member, settings);
  if (msg.kind === 'due') return [v.name, v.gym, rupees(balance ?? 0)];
  return [v.name, v.gym, v.expiry];
}

/** Send pending Cloud API messages. Returns { accepted, failed }. */
export async function sendPendingCloud(db, settings, { sender, limit = 50 } = {}) {
  const out = { accepted: 0, failed: 0 };
  if (settings.whatsapp_mode !== 'cloud_api') return out;
  const token = getToken();
  if (!sender) {
    if (!token || !settings.wa_phone_number_id) return out;
    sender = cloudApiSender({ phoneNumberId: settings.wa_phone_number_id, token, version: settings.wa_api_version || 'v21.0' });
  }
  const rows = db.prepare(`SELECT g.*, m.name, m.expiration_date, m.whatsapp_opt_in, m.status member_status FROM messages g JOIN members m USING (member_id)
    WHERE g.status = 'pending' AND g.channel = 'cloud_api' ORDER BY g.id LIMIT ?`).all(limit);
  for (const g of rows) {
    const now = nowStamp();
    // Re-check consent at the moment of sending.
    if (g.whatsapp_opt_in !== 1 || g.member_status !== 'active') {
      db.prepare(`UPDATE messages SET status = 'skipped', error = 'Member no longer agrees or is archived', updated_at = ? WHERE id = ?`).run(now, g.id);
      continue;
    }
    const balance = g.kind === 'due' ? db.prepare('SELECT coalesce(sum(balance), 0) s FROM membership_balances WHERE member_id = ? AND balance > 0').get(g.member_id).s : 0;
    if (g.kind === 'due' && balance <= 0) {
      db.prepare(`UPDATE messages SET status = 'skipped', error = 'Paid before sending', updated_at = ? WHERE id = ?`).run(now, g.id);
      continue;
    }
    try {
      const id = await sender({ to: waNumber(g.phone), template: settings[`wa_template_${g.kind}`], lang: settings.wa_template_lang || 'en',
        params: templateParams(g, g, settings, balance) });
      db.prepare(`UPDATE messages SET status = 'accepted', provider_id = ?, sent_at = ?, updated_at = ?, error = NULL WHERE id = ?`).run(id, now, now, g.id);
      out.accepted++;
    } catch (e) {
      if (!(e instanceof WhatsAppError)) throw e;
      db.prepare(`UPDATE messages SET status = 'failed', error = ?, updated_at = ? WHERE id = ?`).run(e.message, now, g.id);
      out.failed++;
    }
  }
  return out;
}

/** In test mode, mark prepared messages as "Test: not sent" so nothing looks delivered. */
export function settleTestMessages(db) {
  const now = nowStamp();
  return db.prepare(`UPDATE messages SET status = 'test', updated_at = ? WHERE status = 'pending' AND channel = 'test'`).run(now).changes;
}
