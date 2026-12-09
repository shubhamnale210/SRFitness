import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, addUser, appFor, Client } from './helpers.mjs';
import { archiveInactive, findInactive, ERASED_NAME } from '../src/lib/archive.mjs';
import { nowStamp } from '../src/lib/dates.mjs';

const FUTURE = '2040-01-01'; // every imported member is long inactive by then
const RECENT = 'mem00000001';

test('auto-archive: only members inactive for N months who owe nothing', () => {
  const t = freshDb();
  try {
    const db = t.db;
    db.prepare('UPDATE members SET expiration_date = ? WHERE member_id = ?').run('2039-12-01', RECENT);
    const all = db.prepare(`SELECT member_id FROM members WHERE status = 'active'`).all().map((r) => r.member_id);
    const owing = new Set(db.prepare('SELECT DISTINCT member_id FROM membership_balances WHERE balance > 0').all().map((r) => r.member_id));
    const { cutoff, ids } = findInactive(db, { months: 6, today: FUTURE });
    assert.equal(cutoff, '2039-07-01');
    assert.ok(!ids.includes(RECENT), 'valid membership within 6 months keeps them');
    assert.deepEqual(ids, all.filter((id) => id !== RECENT && !owing.has(id)).sort());
    assert.deepEqual(findInactive(db, { months: 0, today: FUTURE }).ids, [], '0 turns it off');

    const r = archiveInactive(db, { months: 6, today: FUTURE });
    assert.equal(r.count, ids.length);
    for (const id of ids) {
      const m = db.prepare('SELECT status, archived_reason FROM members WHERE member_id = ?').get(id);
      assert.equal(m.status, 'archived');
      assert.match(m.archived_reason, /^Automatic: no check-in, payment or valid membership since 2039-07-01/);
    }
    assert.equal(archiveInactive(db, { months: 6, today: FUTURE }).count, 0, 'running again changes nothing');
    assert.equal(db.prepare(`SELECT count(*) n FROM audit_log WHERE action = 'auto_archive'`).get().n, 1);
  } finally { t.cleanup(); }
});

test('erase: personal details go, payments and check-ins stay; owner only; needs ERASE', async () => {
  const t = freshDb();
  const db = t.db;
  const app = appFor(db);
  try {
    await addUser(db, { username: 'boss', role: 'owner' });
    const victim = db.prepare(`SELECT m.member_id FROM members m WHERE EXISTS (SELECT 1 FROM payments p WHERE p.member_id = m.member_id) ORDER BY m.member_id LIMIT 1`).get().member_id;
    db.prepare(`UPDATE members SET status = 'archived', archived_at = ?, archived_reason = 'test', notes = 'private note' WHERE member_id = ?`).run(nowStamp(), victim);
    db.prepare(`INSERT INTO messages (member_id, kind, dedupe_key, phone, body, channel, status, created_at, updated_at) VALUES (?, 'expired', 'k1', '919876543210', 'Hello', 'click', 'pending', ?, ?)`).run(victim, nowStamp(), nowStamp());
    const money = () => db.prepare('SELECT count(*) n, coalesce(sum(amount), 0) s FROM payments').get();
    const visits = () => db.prepare('SELECT count(*) n FROM attendances').get().n;
    const before = { money: money(), visits: visits() };

    const c = new Client(app);
    await c.login('boss');
    const page = await c.get('/archive');
    assert.equal(page.statusCode, 200);
    assert.match(page.body, new RegExp(victim));

    const confirm = await c.post('/archive/erase', { scope: 'selected', ids: victim });
    assert.equal(confirm.statusCode, 200);
    assert.match(confirm.body, /Erase personal details of 1 member\?/);

    const wrong = await c.post('/archive/erase/confirm', { scope: 'selected', ids: victim, expected: '1', reason: 'Clean-up', confirm: 'erase' });
    assert.equal(wrong.statusCode, 422);
    assert.equal(db.prepare('SELECT erased_at FROM members WHERE member_id = ?').get(victim).erased_at, null, 'nothing erased yet');

    const ok = await c.post('/archive/erase/confirm', { scope: 'selected', ids: victim, expected: '1', reason: 'Clean-up', confirm: 'ERASE' });
    assert.equal(ok.statusCode, 302);
    const m = db.prepare('SELECT * FROM members WHERE member_id = ?').get(victim);
    assert.equal(m.name, ERASED_NAME);
    assert.equal(m.phone_number, `erased:${victim}`);
    assert.equal(m.notes, null);
    assert.ok(m.erased_at);
    assert.equal(db.prepare('SELECT count(*) n FROM messages WHERE member_id = ?').get(victim).n, 0);
    assert.deepEqual(money(), before.money, 'payments untouched');
    assert.equal(visits(), before.visits, 'check-ins untouched');
    assert.equal(db.prepare(`SELECT count(*) n FROM job_runs WHERE job = 'backup' AND ok = 1`).get().n, 1, 'backup made first');

    assert.equal((await c.get(`/members/${victim}/edit`)).statusCode, 409, 'erased record cannot be edited');
    assert.equal((await c.post(`/members/${victim}/restore`)).statusCode, 409, 'or restored');
    assert.equal((await c.get(`/members/${victim}`)).statusCode, 200, 'history still viewable');
  } finally { await app.close(); t.cleanup(); }
});
