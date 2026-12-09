import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const tmp = mkdtempSync(join(tmpdir(), 'srf-wa-'));
process.env.SRF_WA_TOKEN_FILE = join(tmp, 'whatsapp.token');
delete process.env.SRF_WA_TOKEN;

const { freshDb, addUser, appFor, Client, SETTINGS_FORM } = await import('./helpers.mjs');
const wa = await import('../src/lib/whatsapp.mjs');
const jobs = await import('../src/lib/jobs.mjs');
const { getSettings, setSetting } = await import('../src/lib/settings.mjs');
const { addDays, today } = await import('../src/lib/dates.mjs');

const A = 'mem00000001';   // phone 9876543210 (valid)
const B = 'mem00000003';   // phone 9876543211 (valid)
const BAD = 'mem00000005'; // phone "98765" (invalid)
const T = today();

function prep(db, mode = 'click') {
  setSetting(db, 'whatsapp_mode', mode);
  db.prepare('UPDATE members SET expiration_date = ?, whatsapp_opt_in = 1 WHERE member_id = ?').run(addDays(T, 2), A);
  db.prepare('UPDATE members SET expiration_date = ?, whatsapp_opt_in = 1 WHERE member_id = ?').run(addDays(T, -5), B);
  db.prepare('UPDATE members SET expiration_date = ?, whatsapp_opt_in = 1 WHERE member_id = ?').run(addDays(T, 1), BAD);
  return getSettings(db);
}
const msgs = (db) => db.prepare('SELECT * FROM messages ORDER BY id').all();

test('reminders: only members who agreed, valid mobiles, each reminder once', () => {
  const t = freshDb();
  try {
    const s = prep(t.db);
    const c = wa.buildReminders(t.db, s);
    assert.equal(c.expiring, 1);
    assert.equal(c.expired, 1);
    const rows = msgs(t.db);
    assert.ok(rows.every((m) => m.member_id !== BAD), 'invalid mobile skipped');
    assert.match(rows.find((m) => m.kind === 'expiring').body, /^Hello Asha, your SR Fitness membership ends on /);
    assert.deepEqual(wa.buildReminders(t.db, s), { expiring: 0, expired: 0, due: 0 }, 'not made twice');

    t.db.prepare('UPDATE members SET whatsapp_opt_in = 0 WHERE member_id = ?').run(A);
    t.db.prepare('DELETE FROM messages').run();
    assert.equal(wa.buildReminders(t.db, s).expiring, 0, 'declined members get nothing');
    assert.deepEqual(wa.buildReminders(t.db, { ...s, whatsapp_mode: 'off' }), { expiring: 0, expired: 0, due: 0 });
  } finally { t.cleanup(); }
});

test('payment-due reminder is made once per amount owed', async () => {
  const t = freshDb();
  try {
    const s = prep(t.db);
    const owner = await addUser(t.db, { username: 'o', role: 'owner' });
    const { renewMembership } = await import('../src/lib/memberships.mjs');
    const plan = t.db.prepare('SELECT id, fee FROM plans WHERE months = 1').get();
    renewMembership(t.db, owner, A, { plan_id: plan.id, fee: plan.fee, discount: 0, amount_paid: 200, method: 'cash' });
    assert.equal(wa.buildReminders(t.db, s).due, 1);
    assert.match(msgs(t.db).find((m) => m.kind === 'due').body, /₹300/);
    assert.equal(wa.buildReminders(t.db, s).due, 0);
  } finally { t.cleanup(); }
});

test('permission request: one-time, always from the gym’s own WhatsApp, reply recorded', async () => {
  const t = freshDb();
  try {
    prep(t.db, 'cloud_api');
    t.db.prepare('UPDATE members SET whatsapp_opt_in = NULL').run();
    const s = getSettings(t.db);
    const ids = wa.optInCandidates(t.db).map((m) => m.member_id);
    assert.ok(ids.includes(A) && ids.includes(B) && !ids.includes(BAD));
    const owner = await addUser(t.db, { username: 'o', role: 'owner' });
    assert.equal(wa.buildOptInRequests(t.db, s, { userId: owner.id }), 2);
    assert.ok(msgs(t.db).every((m) => m.channel === 'click'), 'never through the Cloud API');
    assert.equal(wa.buildOptInRequests(t.db, s, { userId: owner.id }), 0, 'asked only once');
    assert.equal(wa.optInCandidates(t.db).length, 0);
  } finally { t.cleanup(); }
});

test('Cloud API: accepted is not "delivered", failures kept, consent re-checked at send time', async () => {
  const t = freshDb();
  try {
    const s = prep(t.db, 'cloud_api');
    wa.buildReminders(t.db, s);
    const sent = [];
    const fake = async (url, opts) => {
      sent.push({ url, auth: opts.headers.authorization, body: JSON.parse(opts.body) });
      if (sent.length === 1) return { ok: true, status: 200, json: async () => ({ messages: [{ id: 'wamid.ABC' }] }) };
      return { ok: false, status: 400, json: async () => ({ error: { message: 'Template name does not exist', code: 132001 } }) };
    };
    const sender = wa.cloudApiSender({ phoneNumberId: '1234567', token: 'tok', fetchImpl: fake });
    const r = await wa.sendPendingCloud(t.db, s, { sender });
    assert.deepEqual(r, { accepted: 1, failed: 1 });
    assert.equal(sent[0].url, 'https://graph.facebook.com/v21.0/1234567/messages');
    assert.equal(sent[0].auth, 'Bearer tok');
    assert.equal(sent[0].body.to, '919876543210');
    assert.equal(sent[0].body.template.name, 'membership_expiring');
    assert.deepEqual(sent[0].body.template.components[0].parameters.map((p) => p.text).slice(0, 2), ['Asha', 'SR Fitness']);
    const rows = msgs(t.db);
    assert.equal(rows[0].status, 'accepted');
    assert.equal(rows[0].provider_id, 'wamid.ABC');
    assert.equal(rows[1].status, 'failed');
    assert.match(rows[1].error, /Template name does not exist/);

    // A member who says STOP after a reminder is queued is not messaged.
    t.db.prepare(`UPDATE messages SET status = 'pending' WHERE id = ?`).run(rows[1].id);
    t.db.prepare('UPDATE members SET whatsapp_opt_in = 0 WHERE member_id = ?').run(rows[1].member_id);
    await wa.sendPendingCloud(t.db, s, { sender });
    assert.equal(t.db.prepare('SELECT status FROM messages WHERE id = ?').get(rows[1].id).status, 'skipped');
    assert.throws(() => t.db.prepare(`UPDATE messages SET status = 'delivered'`).run(), /CHECK/);
  } finally { t.cleanup(); }
});

test('test mode marks messages "Test: not sent"', async () => {
  const t = freshDb();
  try {
    prep(t.db, 'test');
    await jobs.runReminders(t.db);
    const rows = msgs(t.db);
    assert.ok(rows.length > 0 && rows.every((m) => m.status === 'test'));
  } finally { t.cleanup(); }
});

test('Messages page: click-to-send links, mark as sent, replies, staff access', async () => {
  const t = freshDb();
  const app = appFor(t.db);
  try {
    prep(t.db);
    t.db.prepare('UPDATE members SET whatsapp_opt_in = NULL WHERE member_id = ?').run(B);
    await addUser(t.db, { username: 'desk' });
    await app.ready();
    const c = new Client(app);
    await c.login('desk');
    await c.get('/messages');
    assert.equal((await c.post('/messages/build')).headers.location, '/messages?n=reminders_built');
    assert.equal((await c.post('/messages/opt-in')).statusCode, 302);
    const page = await c.get('/messages');
    assert.equal(page.statusCode, 200);
    assert.match(page.body, /href="https:\/\/wa\.me\/919876543210\?text=Hello%20Asha/);
    const optin = t.db.prepare(`SELECT id FROM messages WHERE kind = 'opt_in' AND member_id = ?`).get(B);
    assert.equal((await c.post(`/messages/${optin.id}/sent`)).statusCode, 302);
    assert.ok(t.db.prepare('SELECT whatsapp_opt_in_requested_at r FROM members WHERE member_id = ?').get(B).r);
    assert.match((await c.get('/messages')).body, /Waiting for a reply/);
    await c.post(`/members/${B}/whatsapp`, { answer: 'yes', back: '/messages' });
    assert.equal(t.db.prepare('SELECT whatsapp_opt_in v FROM members WHERE member_id = ?').get(B).v, 1);
    // STOP: pending reminders for that member are skipped.
    await c.post(`/members/${A}/whatsapp`, { answer: 'no' });
    assert.equal(t.db.prepare(`SELECT count(*) n FROM messages WHERE member_id = ? AND status = 'pending'`).get(A).n, 0);
    assert.equal(t.db.prepare(`SELECT count(*) n FROM audit_log WHERE action = 'whatsapp_consent'`).get().n, 2);
    assert.equal((await c.get('/backups')).statusCode, 403, 'backups are owner-only');
  } finally { await app.close(); t.cleanup(); }
});

test('settings: placeholders checked; the access token goes to a file, never the database', async () => {
  const t = freshDb();
  const app = appFor(t.db);
  try {
    await addUser(t.db, { username: 'owner', role: 'owner' });
    await app.ready();
    const c = new Client(app);
    await c.login('owner');
    await c.get('/settings');
    const bad = await c.post('/settings', { ...SETTINGS_FORM, msg_due: 'Pay {amout} now' });
    assert.equal(bad.statusCode, 422);
    assert.match(bad.body, /Unknown placeholder \{amout\}/);
    assert.equal((await c.post('/settings', { ...SETTINGS_FORM, whatsapp_mode: 'cloud_api' })).statusCode, 422, 'cloud needs ID and token');
    const token = 'EAAG' + 'x'.repeat(60);
    const ok = await c.post('/settings', { ...SETTINGS_FORM, whatsapp_mode: 'cloud_api', wa_phone_number_id: '1098765432', wa_token: token });
    assert.equal(ok.statusCode, 302);
    assert.equal(readFileSync(process.env.SRF_WA_TOKEN_FILE, 'utf8').trim(), token);
    const everything = JSON.stringify(t.db.prepare('SELECT * FROM settings').all()) + JSON.stringify(t.db.prepare('SELECT * FROM audit_log').all());
    assert.ok(!everything.includes(token));
    assert.ok(!(await c.get('/settings')).body.includes(token), 'never shown again');
    assert.equal((await c.post('/settings', { ...SETTINGS_FORM, backup_extra_dir: join(tmp, 'nope') })).statusCode, 422);
  } finally { await app.close(); t.cleanup(); }
});

test('backups: checked copy, pruning, second folder, and a clear failure when the drive is missing', () => {
  const t = freshDb();
  try {
    const dir = jobs.backupDirFor(t.db);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'srfitness-2020-01-01-22-00.db'), 'old');
    const extra = join(tmp, 'usb');
    mkdirSync(extra);
    const r = jobs.runBackup(t.db, { ...getSettings(t.db), backup_extra_dir: extra });
    assert.equal(r.ok, true);
    assert.ok(existsSync(r.file));
    assert.ok(!existsSync(join(dir, 'srfitness-2020-01-01-22-00.db')), 'old copies pruned');
    assert.equal(readdirSync(extra).length, 1);
    const fail = jobs.runBackup(t.db, { ...getSettings(t.db), backup_extra_dir: join(tmp, 'unplugged') });
    assert.equal(fail.ok, false);
    assert.match(jobs.lastRun(t.db, 'backup').detail, /NOT copied/);
  } finally { t.cleanup(); }
});

test('scheduler: daily backup after the set hour (or at once if overdue), reminders once a day', async () => {
  const t = freshDb();
  try {
    prep(t.db, 'test');
    const at = (iso) => new Date(iso);
    // 08:00 IST, never backed up: overdue, so it backs up now; reminders wait until 09:00.
    assert.deepEqual(await jobs.runDueJobs(t.db, { now: at(`${T}T02:30:00Z`) }), ['backup', 'archive']);
    // 10:00 IST: reminders run; backup already done today.
    assert.deepEqual(await jobs.runDueJobs(t.db, { now: at(`${T}T04:30:00Z`) }), ['reminders']);
    assert.deepEqual(await jobs.runDueJobs(t.db, { now: at(`${T}T05:30:00Z`) }), []);
    // Next day 23:00 IST: backup again (after 22:00) and reminders.
    assert.deepEqual(await jobs.runDueJobs(t.db, { now: at(`${addDays(T, 1)}T17:30:00Z`) }), ['backup', 'archive', 'reminders']);
  } finally { t.cleanup(); }
});

test.after(() => rmSync(tmp, { recursive: true, force: true }));
