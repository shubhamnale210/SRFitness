import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { copyFileSync, existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Keep the test key away from the real data folder.
const keyDir = mkdtempSync(join(tmpdir(), 'srf-key-'));
process.env.SRF_BIOMETRIC_KEY_FILE = join(keyDir, 'biometric.key');

const { freshDb, addUser, appFor, Client, SETTINGS_FORM, makeLegacyDb } = await import('./helpers.mjs');
const { evaluateEntry, recordAttempt, parseQr, getMember } = await import('../src/lib/checkin.mjs');
const { mantraProvider, FingerprintError } = await import('../src/lib/fingerprint.mjs');
const { sealTemplate, openTemplate } = await import('../src/lib/biocrypt.mjs');
const { migrations, LATEST_VERSION } = await import('../src/db/migrations.mjs');
const { upgradeDatabase } = await import('../src/db/upgrade.mjs');
const { addDays, today, nowStamp } = await import('../src/lib/dates.mjs');

const ACTIVE = 'mem00000001';
const EXPIRED = 'mem00000003';

async function setup() {
  const t = freshDb();
  t.db.prepare('UPDATE members SET expiration_date = ? WHERE member_id = ?').run(addDays(today(), 60), ACTIVE);
  t.db.prepare('UPDATE members SET expiration_date = ? WHERE member_id = ?').run(addDays(today(), -3), EXPIRED);
  const owner = await addUser(t.db, { username: 'owner', role: 'owner' });
  const staff = await addUser(t.db, { username: 'desk', role: 'staff' });
  const app = appFor(t.db);
  await app.ready();
  return { ...t, owner, staff, app, done: async () => { await app.close(); t.cleanup(); } };
}
const json = async (c, url, body) => {
  const res = await c.app.inject({
    method: 'POST', url, remoteAddress: '127.0.0.1',
    headers: { cookie: c.cookieHeader(), host: 'localhost', 'content-type': 'application/x-www-form-urlencoded', 'x-requested-with': 'fetch' },
    payload: new URLSearchParams({ _csrf: c.csrf, ...body }).toString(),
  });
  return { status: res.statusCode, ...JSON.parse(res.body) };
};
const qrOf = (db, id) => 'SRF:' + db.prepare('SELECT qr_token FROM members WHERE member_id = ?').get(id).qr_token;
const attendanceCount = (db, id) => db.prepare('SELECT count(*) n FROM attendances WHERE member_id = ?').get(id).n;

test('migration 5 adds the desk tables, keeps legacy attendance as "method unknown", and fills the address', () => {
  const t = freshDb();
  try {
    assert.equal(t.db.pragma('user_version', { simple: true }), LATEST_VERSION);
    assert.equal(t.db.prepare('SELECT count(*) n FROM attendances WHERE method IS NOT NULL').get().n, 0);
    assert.match(t.db.prepare(`SELECT value FROM settings WHERE key = 'gym_address'`).get().value, /Indore/);
    assert.equal(t.db.prepare(`SELECT value FROM settings WHERE key = 'fingerprint_mode'`).get().value, 'off');
  } finally { t.cleanup(); }
});

test('upgrading a version-4 database backs it up first and keeps every row', () => {
  const dir = mkdtempSync(join(tmpdir(), 'srf-up-'));
  try {
    const path = join(dir, 'srfitness.db');
    makeLegacyDb(path);
    const db = new Database(path);
    db.pragma('foreign_keys = ON');
    for (const m of migrations.filter((x) => x.version <= 4)) {
      if (m.foreignKeysOff) db.pragma('foreign_keys = OFF');
      db.transaction(() => { m.up(db, { stamp: nowStamp() }); db.pragma(`user_version = ${m.version}`); })();
      db.pragma('foreign_keys = ON');
    }
    db.close();
    const r = upgradeDatabase(path, { log: () => {} });
    assert.equal(r.upgraded, true);
    assert.deepEqual(r.applied, [5, 6, 7, 8, 9]);
    assert.ok(existsSync(r.backup));
    const b = new Database(r.backup, { readonly: true });
    assert.equal(b.pragma('user_version', { simple: true }), 4);
    b.close();
    const after = new Database(path, { readonly: true });
    assert.equal(after.prepare('SELECT count(*) n FROM attendances').get().n, 4);
    after.close();
    assert.equal(upgradeDatabase(path, { log: () => {} }).upgraded, false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('entry rules: granted, repeat not double-counted, expired blocked, override recorded with reason', async () => {
  const s = await setup();
  try {
    const { db } = s;
    const settings = { duplicate_checkin_minutes: '10', expiring_soon_days: '7' };
    const enter = (id, extra = {}) => recordAttempt(db, { userId: s.staff.id, method: 'qr', decision: evaluateEntry(db, getMember(db, id), { settings }), ...extra });

    const before = attendanceCount(db, ACTIVE);
    assert.equal(enter(ACTIVE).outcome, 'granted');
    assert.equal(attendanceCount(db, ACTIVE), before + 1);
    const again = enter(ACTIVE);
    assert.equal(again.outcome, 'already_in');
    assert.equal(attendanceCount(db, ACTIVE), before + 1, 'a repeat scan is not a second visit');

    const exp = enter(EXPIRED);
    assert.equal(exp.outcome, 'expired');
    assert.equal(exp.daysAgo, 3);
    assert.equal(attendanceCount(db, EXPIRED), 1, 'expired check-in still logs attendance');

    const expAgain = enter(EXPIRED);
    assert.equal(expAgain.outcome, 'expired');
    assert.equal(attendanceCount(db, EXPIRED), 1, 'repeat expired scan within window is not double-counted');

    const o = recordAttempt(db, { userId: s.staff.id, method: 'manual', decision: evaluateEntry(db, getMember(db, EXPIRED), { settings }), overrideReason: 'Paying today' });
    assert.equal(o.outcome, 'override');
    assert.equal(attendanceCount(db, EXPIRED), 1, 'override updates the logged attendance rather than duplicating');
    const row = db.prepare('SELECT * FROM attendances WHERE id = ?').get(o.attendanceId);
    assert.equal(row.override_reason, 'Paying today');
    assert.equal(row.recorded_by, s.staff.id);
    assert.equal(db.prepare(`SELECT count(*) n FROM audit_log WHERE action = 'checkin_override'`).get().n, 1);

    db.prepare(`UPDATE members SET status = 'archived' WHERE member_id = ?`).run(ACTIVE);
    const arch = evaluateEntry(db, getMember(db, ACTIVE), { settings });
    assert.equal(arch.outcome, 'denied');
    assert.ok(!arch.canOverride, 'archived members cannot be overridden in');
    assert.equal(db.prepare('SELECT count(*) n FROM access_events').get().n, 5);
  } finally { await s.done(); }
});

test('QR payload is a random token only and is parsed strictly', () => {
  assert.equal(parseQr('SRF:AAAAAAAAAAAAAAAAAAAAAA'), 'AAAAAAAAAAAAAAAAAAAAAA');
  assert.equal(parseQr(' SRF:AAAAAAAAAAAAAAAAAAAAAA\r\n'), 'AAAAAAAAAAAAAAAAAAAAAA');
  assert.equal(parseQr('SRF:short'), null);
  assert.equal(parseQr("SRF:AAAAAAAAAAAAAAAAAAAA'--"), null);
});

test('desk: spoken results for QR scans, search, and staff override', async () => {
  const s = await setup();
  try {
    const c = new Client(s.app);
    await c.login('desk');
    const page = await c.get('/checkin');
    assert.equal(page.statusCode, 200);
    assert.match(page.body, /Name, phone, member ID or QR code/);
    assert.doesNotMatch(page.body, /data-sound-on/, 'sound toggle button removed; sound is always on');

    const ok = await json(c, '/checkin', { code: qrOf(s.db, ACTIVE) });
    assert.equal(ok.outcome, 'granted');
    assert.equal(ok.say, 'Access granted');
    assert.match(ok.html, /Asha Verma/);

    const exp = await json(c, '/checkin', { code: qrOf(s.db, EXPIRED) });
    assert.equal(exp.outcome, 'expired');
    assert.equal(exp.say, 'Membership expired');
    assert.match(exp.html, /Let them in anyway/);
    assert.equal(attendanceCount(s.db, EXPIRED), 1, 'expired scan at desk logs attendance');

    const bad = await json(c, '/checkin', { code: 'SRF:ZZZZZZZZZZZZZZZZZZZZZZ' });
    assert.equal(bad.outcome, 'denied');
    assert.equal(bad.say, 'Access denied');
    assert.match(bad.html, /replaced/);

    const search = await json(c, '/checkin', { code: 'ravi' });
    assert.equal(search.outcome, 'search');
    assert.equal((search.html.match(/name="member_id"/g) ?? []).length, 2);
    assert.equal(s.db.prepare('SELECT count(*) n FROM access_events').get().n, 3, 'searching is not an attempt');

    // Last-day member gets spoken last-day announcement on every check-in that day.
    s.db.prepare('UPDATE members SET expiration_date = ? WHERE member_id = ?').run(today(), 'mem00000002');
    const lastDay1 = await json(c, '/checkin', { code: qrOf(s.db, 'mem00000002') });
    assert.equal(lastDay1.outcome, 'granted');
    assert.equal(lastDay1.say, 'Access granted, today is your last day');
    assert.match(lastDay1.html, /Today is your last day/);
    const lastDay2 = await json(c, '/checkin', { code: qrOf(s.db, 'mem00000002') });
    assert.equal(lastDay2.outcome, 'already_in');
    assert.equal(lastDay2.say, 'Access granted, today is your last day');

    const noReason = await json(c, '/checkin/override', { member_id: EXPIRED, method: 'qr', reason: '' });
    assert.equal(noReason.status, 422);
    assert.equal(attendanceCount(s.db, EXPIRED), 1);
    const over = await json(c, '/checkin/override', { member_id: EXPIRED, method: 'qr', reason: 'Renewing on Friday' });
    assert.equal(over.outcome, 'override');
    assert.equal(over.say, 'Access granted');
    assert.equal(attendanceCount(s.db, EXPIRED), 1);

    // Attendance table and member attendance page show whether each visit had membership or was expired.
    const attPage = (await c.get('/attendance')).body;
    assert.match(attPage, />Membership<\/th>/);
    assert.match(attPage, /Has membership/);
    assert.match(attPage, /Expired/);
    const memAtt = (await c.get(`/members/${EXPIRED}/attendance`)).body;
    assert.match(memAtt, />Membership<\/th>/);
    assert.match(memAtt, /Expired/);

    // Without JavaScript the same post renders the whole page.
    const plain = await c.post('/checkin', { code: qrOf(s.db, ACTIVE) });
    assert.equal(plain.statusCode, 200);
    assert.match(plain.body, /Already checked in/);

    s.db.prepare(`UPDATE settings SET value = 'off' WHERE key = 'announce'`).run();
    assert.equal((await json(c, '/checkin', { code: qrOf(s.db, ACTIVE) })).say, '');
  } finally { await s.done(); }
});

test('fingerprint (test mode): consent required, two matching scans, encrypted template, test check-ins never count, revocation', async () => {
  const s = await setup();
  try {
    const { db } = s;
    const c = new Client(s.app);
    await c.login('owner');
    await c.get('/settings');
    assert.equal((await c.post('/settings', { ...SETTINGS_FORM, fingerprint_mode: 'test' })).statusCode, 302);

    await c.get(`/members/${ACTIVE}/fingerprint`);
    const noConsent = await c.post(`/members/${ACTIVE}/fingerprint/enrol`, { finger: 'right_index' });
    assert.equal(noConsent.statusCode, 422);
    assert.match(noConsent.body, /Confirm the member agrees/);

    const step1 = await c.post(`/members/${ACTIVE}/fingerprint/enrol`, { finger: 'right_index', consent: '1' });
    assert.equal(step1.statusCode, 200);
    const token = /name="token" value="([^"]+)"/.exec(step1.body)[1];
    const done = await c.post(`/members/${ACTIVE}/fingerprint/confirm`, { token });
    assert.equal(done.statusCode, 302);
    assert.equal((await c.post(`/members/${ACTIVE}/fingerprint/confirm`, { token })).statusCode, 410, 'a token works once');

    const e = db.prepare('SELECT * FROM biometric_enrollments').get();
    assert.equal(e.consent_version.startsWith('v1'), true);
    assert.ok(!e.template_enc.toString('latin1').includes('TEST:'), 'template is not stored in clear');
    assert.equal(openTemplate(e.template_enc, ACTIVE), `TEST:${ACTIVE}`);
    assert.equal(openTemplate(e.template_enc, EXPIRED), null, 'bound to its member');

    const before = attendanceCount(db, ACTIVE);
    const hit = await json(c, '/checkin/fingerprint', { simulate: ACTIVE });
    assert.equal(hit.outcome, 'granted');
    assert.match(hit.html, /Test mode/);
    assert.equal(attendanceCount(db, ACTIVE), before, 'test mode never records attendance');
    assert.equal(db.prepare('SELECT test FROM access_events ORDER BY id DESC').get().test, 1);

    const miss = await json(c, '/checkin/fingerprint', { simulate: 'unknown' });
    assert.equal(miss.outcome, 'denied');
    assert.equal(miss.say, 'Access denied');
    const idle = await json(c, '/checkin/fingerprint', { simulate: 'timeout' });
    assert.equal(idle.outcome, 'idle');
    const unplugged = await json(c, '/checkin/fingerprint', { simulate: 'no_device' });
    assert.equal(unplugged.status, 503);
    assert.match(unplugged.message, /isn’t connected/);

    // Nothing biometric reaches the access log.
    const logged = JSON.stringify(db.prepare('SELECT * FROM access_events').all()) + JSON.stringify(db.prepare('SELECT * FROM audit_log').all());
    assert.ok(!logged.includes('TEST:'));

    await c.get(`/members/${ACTIVE}/fingerprint`);
    assert.equal((await c.post(`/members/${ACTIVE}/fingerprint/${e.id}/revoke`, {})).statusCode, 422);
    assert.equal((await c.post(`/members/${ACTIVE}/fingerprint/${e.id}/revoke`, { [`reason_${e.id}`]: 'Member asked' })).statusCode, 302);
    const r = db.prepare('SELECT * FROM biometric_enrollments').get();
    assert.equal(r.template_enc, null);
    assert.equal(r.revoked_reason, 'Member asked');
    assert.equal((await json(c, '/checkin/fingerprint', { simulate: ACTIVE })).outcome, 'denied', 'revoked finger no longer opens');
  } finally { await s.done(); }
});

test('archiving a member deletes their fingerprint template', async () => {
  const s = await setup();
  try {
    const at = nowStamp();
    s.db.prepare(`INSERT INTO biometric_enrollments (member_id, finger, provider, template_enc, template_format, consent_version, consent_at, enrolled_at, enrolled_by)
      VALUES (?, 'left_index', 'test', ?, 'test', 'v1', ?, ?, ?)`).run(ACTIVE, sealTemplate('TEST:x', ACTIVE), at, at, s.owner.id);
    const c = new Client(s.app);
    await c.login('owner');
    await c.get(`/members/${ACTIVE}/archive`);
    assert.equal((await c.post(`/members/${ACTIVE}/archive`, { reason: 'Moved away' })).statusCode, 302);
    const e = s.db.prepare('SELECT * FROM biometric_enrollments').get();
    assert.equal(e.template_enc, null);
    assert.match(e.revoked_reason, /Member archived/);
  } finally { await s.done(); }
});

test('scanner address must stay on this PC', async () => {
  const s = await setup();
  try {
    const c = new Client(s.app);
    await c.login('owner');
    await c.get('/settings');
    for (const url of ['http://192.168.1.5:8004/mfs100/', 'http://evil.example:8004/', 'file:///etc/passwd', 'http://127.0.0.1.evil.example:80/']) {
      assert.equal((await c.post('/settings', { ...SETTINGS_FORM, mfs100_url: url })).statusCode, 422, url);
    }
    // Staff can't reach settings at all.
    const d = new Client(s.app);
    await d.login('desk');
    assert.equal((await d.get('/settings/fingerprint-test')).statusCode, 403);
  } finally { await s.done(); }
});

test('Mantra adapter: calls the Client Service, drops images, and maps failures', async () => {
  const calls = [];
  const fake = (responses) => async (url, opts) => {
    calls.push({ url, body: opts.body && JSON.parse(opts.body) });
    const r = responses[url.split('/').pop()];
    if (r instanceof Error) throw r;
    return { ok: true, status: 200, json: async () => r };
  };
  const p = mantraProvider({ url: 'http://127.0.0.1:8004/mfs100/', quality: 60, timeoutMs: 8000, fetchImpl: fake({
    info: { ErrorCode: '0', DeviceInfo: { Make: 'MANTRA', Model: 'MFS100', SerialNo: 'SECRET' } },
    capture: { ErrorCode: '0', Quality: 72, IsoTemplate: 'Rk1SACAy', BitmapData: 'IMAGE', WsqImage: 'IMAGE' },
    verify: { ErrorCode: '0', Status: true },
  }) });
  assert.deepEqual(await p.info(), { make: 'MANTRA', model: 'MFS100', connected: true }, 'serial number is not passed on');
  assert.deepEqual(await p.capture(), { template: 'Rk1SACAy', quality: 72 });
  assert.deepEqual(calls[1].body, { Quality: 60, TimeOut: 8000 });
  assert.equal(await p.verify('a', 'b'), true);
  assert.deepEqual(calls[2].body, { ProbTemplate: 'a', GalleryTemplate: 'b', BioType: 'FMR' });
  assert.equal(calls[2].url, 'http://127.0.0.1:8004/mfs100/verify');

  const code = async (responses, fn = 'capture') => {
    try { await mantraProvider({ url: 'http://127.0.0.1:8004/mfs100', fetchImpl: fake(responses) })[fn](); return 'no error'; }
    catch (e) { assert.ok(e instanceof FingerprintError); return e.code; }
  };
  assert.equal(await code({ capture: new TypeError('fetch failed') }), 'service_unreachable');
  assert.equal(await code({ info: { ErrorCode: '-1307', ErrorDescription: 'MFS100 not Found' } }, 'info'), 'device_not_found');
  assert.equal(await code({ capture: { ErrorCode: '-1140', ErrorDescription: 'Capture timeout' } }), 'capture_timeout');
  assert.equal(await code({ capture: { ErrorCode: '0', Quality: 30, IsoTemplate: 'x' } }), 'poor_quality');
  assert.equal(await code({ capture: { ErrorCode: '-9', ErrorDescription: 'Something odd' } }), 'device_error');
});

test('template encryption detects tampering', () => {
  const blob = sealTemplate('Rk1SACAyMAAA', 'mem1');
  assert.equal(openTemplate(blob, 'mem1'), 'Rk1SACAyMAAA');
  const bad = Buffer.from(blob);
  bad[bad.length - 1] ^= 1;
  assert.equal(openTemplate(bad, 'mem1'), null);
  assert.ok(readdirSync(keyDir).includes('biometric.key'));
});

test.after(() => rmSync(keyDir, { recursive: true, force: true }));

test('Mantra adapter: tries the other known addresses and remembers the one that answers', async () => {
  const seen = [];
  const fetchImpl = async (url) => {
    seen.push(url);
    if (url.startsWith('https://localhost:8003/')) return { ok: true, status: 200, json: async () => ({ ErrorCode: '0', DeviceInfo: { Make: 'MANTRA', Model: 'MFS100' } }) };
    if (url.startsWith('http://localhost:8004/')) return { ok: false, status: 404, json: async () => ({}) };
    throw new TypeError('fetch failed');
  };
  const p = mantraProvider({ url: 'http://127.0.0.1:8004/mfs100/', fetchImpl });
  assert.equal((await p.info()).model, 'MFS100');
  assert.deepEqual(seen, ['http://127.0.0.1:8004/mfs100/info', 'http://localhost:8004/mfs100/info', 'https://localhost:8003/mfs100/info']);
  seen.length = 0;
  await mantraProvider({ url: 'http://127.0.0.1:8004/mfs100/', fetchImpl }).info();
  assert.deepEqual(seen, ['https://localhost:8003/mfs100/info'], 'the working address is used first next time');
});

test('scanner check: tells RD Service apart from the Client Service', async () => {
  const { diagnose } = await import('../src/lib/scannercheck.mjs');
  const rdOnly = async (url, opts) => {
    if (opts.method === 'RDSERVICE' && url === 'http://127.0.0.1:11100/') return { ok: true, status: 200, text: async () => '<RDService status="READY" info="Mantra Authentication Vendor Device Manager">' };
    throw new TypeError('fetch failed');
  };
  const r = await diagnose({ configured: 'http://127.0.0.1:8004/mfs100/', fetchImpl: rdOnly });
  assert.equal(r.verdict, 'rd_only');
  assert.equal(r.rd[0].port, 11100);
  const ready = async (url) => {
    if (url === 'http://localhost:8004/mfs100/info') return { ok: true, status: 200, text: async () => JSON.stringify({ ErrorCode: '0', DeviceInfo: { Make: 'MANTRA', Model: 'MFS100', SerialNo: 'SECRET' } }) };
    throw new TypeError('fetch failed');
  };
  const r2 = await diagnose({ configured: 'http://127.0.0.1:8004/mfs100/', fetchImpl: ready });
  assert.equal(r2.verdict, 'ready');
  assert.ok(!JSON.stringify(r2).includes('SECRET'), 'serial number never reported');
  assert.match(r2.advice, /localhost:8004/);
});
