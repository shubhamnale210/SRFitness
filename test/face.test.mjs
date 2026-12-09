import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.SRF_BIOMETRIC_KEY_FILE = join(mkdtempSync(join(tmpdir(), 'srf-key-')), 'biometric.key');

const { freshDb, addUser, appFor, Client, SETTINGS_FORM } = await import('./helpers.mjs');
const { similarity, identifyFace, clearFaceCache } = await import('../src/lib/face.mjs');
const { archiveInactive } = await import('../src/lib/archive.mjs');
const { addDays, today } = await import('../src/lib/dates.mjs');

const A = 'mem00000001', B = 'mem00000002', C = 'mem00000003';

// Synthetic face codes shaped like the real model's: 1,024 non-negative numbers, length about 14.
function rng(seed) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32); }
function person(seed) { const r = rng(seed); return Array.from({ length: 1024 }, () => -Math.log(1 - r()) * 0.3); }
function shot(base, seed, noise = 0.25) { const r = rng(seed); return base.map((x) => Math.max(0, x + (r() - 0.5) * 2 * noise)); }

test('similarity: same person high, different people low', () => {
  const a = person(1), b = person(2);
  assert.equal(similarity(a, a), 1);
  assert.ok(similarity(a, shot(a, 9)) > 0.8, `same ${similarity(a, shot(a, 9))}`);
  assert.ok(similarity(a, b) < 0.4, `different ${similarity(a, b)}`);
});

async function setup({ faceMode = 'on' } = {}) {
  const t = freshDb();
  for (const id of [A, B, C]) t.db.prepare('UPDATE members SET expiration_date = ? WHERE member_id = ?').run(addDays(today(), 60), id);
  t.db.prepare(`UPDATE settings SET value = ? WHERE key = 'face_mode'`).run(faceMode);
  await addUser(t.db, { username: 'boss', role: 'owner' });
  await addUser(t.db, { username: 'desk', role: 'staff' });
  clearFaceCache();
  const app = appFor(t.db);
  const c = new Client(app);
  await c.login('desk');
  await c.get('/checkin');
  return { ...t, app, c, done: async () => { await app.close(); t.cleanup(); clearFaceCache(); } };
}

const enrol = (c, id, base, seed, extra = {}) => c.json(`/members/${id}/face/enrol`, { consent: true, descriptors: [1, 2, 3, 4, 5].map((i) => shot(base, seed + i)), ...extra });

test('enrol needs consent and steady readings; stored encrypted; one face per member', async () => {
  const s = await setup();
  try {
    const a = person(11), b = person(22);
    assert.equal((await enrol(s.c, A, a, 100, { consent: false })).statusCode, 422, 'no consent');
    assert.equal((await s.c.json(`/members/${A}/face/enrol`, { consent: true, descriptors: [a, a, [1, 2, 3]] })).statusCode, 422, 'bad shape');
    assert.equal((await s.c.json(`/members/${A}/face/enrol`, { consent: true, descriptors: [a, a, b, a] })).statusCode, 422, 'two people');
    assert.equal((await s.c.json(`/members/${A}/face/enrol`, { consent: true, descriptors: [a, a, a] }, { 'x-csrf-token': 'nope' })).statusCode, 403, 'CSRF');

    const ok = await enrol(s.c, A, a, 100);
    assert.equal(ok.statusCode, 200, ok.body);
    assert.deepEqual(JSON.parse(ok.body), { ok: true, redirect: `/members/${A}/face?n=face_enrolled` });
    const row = s.db.prepare('SELECT * FROM face_enrollments WHERE member_id = ?').get(A);
    assert.ok(Buffer.isBuffer(row.descriptor_enc) && row.descriptor_enc.length > 4096);
    assert.equal(row.consent_version, 'face-v1-2026-12');
    assert.equal(s.db.prepare(`SELECT count(*) n FROM audit_log WHERE action = 'enrol_face'`).get().n, 1);

    assert.equal((await enrol(s.c, A, a, 200)).statusCode, 409, 'already enrolled');
    const dup = await enrol(s.c, B, a, 300);
    assert.equal(dup.statusCode, 409, 'same face on another member');
    assert.match(JSON.parse(dup.body).message, /already enrolled for Asha/);
    assert.equal((await enrol(s.c, B, b, 400)).statusCode, 200);

    const page = await s.c.get(`/members/${A}/face`);
    assert.equal(page.statusCode, 200);
    assert.match(page.body, /In use/);
  } finally { await s.done(); }
});

test('desk: recognised face checks in; unknown face is refused and offers search', async () => {
  const s = await setup();
  try {
    const a = person(11), b = person(22);
    await enrol(s.c, A, a, 100);
    await enrol(s.c, B, b, 200);
    const before = s.db.prepare('SELECT count(*) n FROM attendances').get().n;

    const hit = await s.c.json('/checkin/face', { descriptors: [shot(a, 7), shot(a, 8), shot(a, 9)] });
    assert.equal(hit.statusCode, 200);
    const h = JSON.parse(hit.body);
    assert.equal(h.outcome, 'granted');
    assert.match(h.html, /Asha/);
    const att = s.db.prepare('SELECT * FROM attendances ORDER BY id DESC LIMIT 1').get();
    assert.equal(att.member_id, A);
    assert.equal(att.method, 'face');
    assert.equal(s.db.prepare('SELECT count(*) n FROM attendances').get().n, before + 1);

    const again = JSON.parse((await s.c.json('/checkin/face', { descriptors: [shot(a, 17), shot(a, 18), shot(a, 19)] })).body);
    assert.equal(again.outcome, 'already_in');

    const miss = JSON.parse((await s.c.json('/checkin/face', { descriptors: [person(99), person(98), person(97)] })).body);
    assert.equal(miss.outcome, 'denied');
    assert.match(miss.html, /Face not recognised/);
    assert.match(miss.html, /data-focus-search/);
    const ev = s.db.prepare(`SELECT * FROM access_events WHERE method = 'face' ORDER BY id DESC LIMIT 1`).get();
    assert.equal(ev.member_id, null, 'a miss names nobody');
    assert.equal(s.db.prepare('SELECT count(*) n FROM attendances').get().n, before + 1, 'no attendance for a miss');

    assert.equal((await s.c.json('/checkin/face', { descriptors: [] })).statusCode, 422);
  } finally { await s.done(); }
});

test('look-alikes are refused rather than guessed', async () => {
  const s = await setup();
  try {
    const a = person(11);
    const twin = shot(a, 555, 0.03);
    // Enrol directly: the HTTP route would (correctly) refuse a near-identical second face.
    const { saveFace } = await import('../src/lib/face.mjs');
    saveFace(s.db, { memberId: A, samples: [1, 2, 3].map((i) => Float32Array.from(shot(a, i, 0.02))), userId: 1 });
    saveFace(s.db, { memberId: C, samples: [4, 5, 6].map((i) => Float32Array.from(shot(twin, i, 0.02))), userId: 1 });
    const r = identifyFace(s.db, [Float32Array.from(shot(a, 77, 0.02))], { threshold: 0.62, margin: 0.06 });
    assert.equal(r.memberId, null);
    assert.equal(r.reason, 'ambiguous');
  } finally { await s.done(); }
});

test('deleting, archiving and turning off', async () => {
  const s = await setup();
  try {
    const a = person(11);
    await enrol(s.c, A, a, 100);
    const id = s.db.prepare('SELECT id FROM face_enrollments WHERE member_id = ?').get(A).id;
    assert.equal((await s.c.post(`/members/${A}/face/${id}/revoke`, {})).statusCode, 422, 'reason needed');
    assert.equal((await s.c.post(`/members/${A}/face/${id}/revoke`, { [`reason_${id}`]: 'Member asked' })).statusCode, 302);
    const row = s.db.prepare('SELECT * FROM face_enrollments WHERE id = ?').get(id);
    assert.equal(row.descriptor_enc, null);
    assert.ok(row.revoked_at && row.consent_at, 'consent record kept');
    assert.equal(JSON.parse((await s.c.json('/checkin/face', { descriptors: [shot(a, 7)] })).body).outcome, 'denied', 'no longer recognised');

    await enrol(s.c, A, a, 300);
    archiveInactive(s.db, { months: 6, today: '2045-01-01' });
    assert.equal(s.db.prepare('SELECT count(*) n FROM face_enrollments WHERE revoked_at IS NULL').get().n, 0, 'archiving deletes face codes');

    s.db.prepare(`UPDATE settings SET value = 'off' WHERE key = 'face_mode'`).run();
    assert.equal((await s.c.json('/checkin/face', { descriptors: [shot(a, 7)] })).statusCode, 409);
    assert.doesNotMatch((await s.c.get('/checkin')).body, /data-face-desk/);
  } finally { await s.done(); }
});

test('profile always shows the face option; points to Settings when off', async () => {
  const s = await setup({ faceMode: 'off' });
  try {
    const c = new Client(s.app);
    await c.login('boss');
    const off = await c.get(`/members/${A}`);
    assert.match(off.body, /<strong>Face:<\/strong> not enrolled\. Face recognition is off\. <a href="\/settings#face">/);
    s.db.prepare(`UPDATE settings SET value = 'on' WHERE key = 'face_mode'`).run();
    assert.match((await c.get(`/members/${A}`)).body, new RegExp(`href="/members/${A}/face">Enrol face`));
  } finally { await s.done(); }
});

test('desk: checked-in list for today, the last hour and this sign-in', async () => {
  const s = await setup({ faceMode: 'off' });
  try {
    const page = await s.c.get('/checkin');
    assert.match(page.body, /data-cam /);
    assert.match(page.body, /No one has checked in yet today/);
    const r = await s.c.post('/checkin', { member_id: A });
    assert.equal(r.statusCode, 200);
    for (const range of ['today', 'hour', 'session']) {
      const res = await s.c.get(`/checkin/list?range=${range}`);
      const j = JSON.parse(res.body);
      assert.equal(j.range, range);
      assert.equal(j.count, 1, range);
      assert.match(j.html, /Asha Verma/);
    }
    assert.equal(JSON.parse((await s.c.get('/checkin/list?range=bogus')).body).range, 'today');
    assert.match((await s.c.get('/checkin?range=hour')).body, /data-ci-range="hour" aria-current="true"/);
  } finally { await s.done(); }
});
