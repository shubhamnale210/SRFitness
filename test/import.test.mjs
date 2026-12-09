import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { freshDb, makeLegacyDb, LEGACY, addUser } from './helpers.mjs';
import { importDatabase } from '../src/db/import.mjs';
import { registerMember } from '../src/lib/memberships.mjs';
import { today } from '../src/lib/dates.mjs';

const sha = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');

test('import keeps every legacy row, ID and value, and never touches the source file', () => {
  const t = freshDb();
  try {
    const before = sha(t.src);
    const { db } = t;
    assert.equal(db.prepare('SELECT count(*) n FROM members').get().n, LEGACY.members);
    assert.equal(db.prepare('SELECT count(*) n FROM attendances').get().n, LEGACY.attendances);
    assert.equal(db.prepare('SELECT count(*) n FROM transactions').get().n, LEGACY.transactions);
    assert.deepEqual(db.prepare('SELECT id FROM attendances ORDER BY id').all().map((r) => r.id), [2, 5, 6, 7]);
    assert.equal(db.prepare('SELECT amount FROM transactions WHERE id = 10').get().amount, '', 'blank legacy amount kept as-is');
    assert.equal(db.prepare('SELECT membership_plan FROM transactions WHERE id = 12').get().membership_plan, '7day');
    assert.equal(db.prepare(`SELECT sum(amount) s FROM payments WHERE source = 'legacy'`).get().s, LEGACY.total);
    assert.equal(db.prepare(`SELECT amount FROM payments WHERE legacy_transaction_id = 10`).get().amount, null, 'blank amount becomes unknown, not 0');
    assert.equal(db.prepare(`SELECT method FROM payments WHERE legacy_transaction_id = 9`).get().method, 'online_legacy');
    assert.equal(db.prepare(`SELECT count(*) n FROM memberships WHERE source = 'legacy' AND start_date IS NULL AND amount_due IS NULL`).get().n, LEGACY.transactions);
    assert.equal(sha(t.src), before);
  } finally { t.cleanup(); }
});

test('history tables no longer cascade: deleting a member with history is refused', () => {
  const t = freshDb();
  try {
    assert.throws(() => t.db.prepare(`DELETE FROM members WHERE member_id = 'mem00000001'`).run(), /FOREIGN KEY/);
    assert.equal(t.db.prepare('SELECT count(*) n FROM attendances').get().n, LEGACY.attendances);
    const ddl = t.db.prepare(`SELECT group_concat(sql) s FROM sqlite_master WHERE name IN ('attendances', 'transactions')`).get().s;
    assert.doesNotMatch(ddl, /ON DELETE CASCADE/);
    assert.match(ddl, /member_id\s+TEXT/);
  } finally { t.cleanup(); }
});

test('data issues are recorded for review, nothing is changed', () => {
  const t = freshDb();
  try {
    const kinds = Object.fromEntries(t.db.prepare('SELECT kind, count(*) n FROM data_issues GROUP BY 1').all().map((r) => [r.kind, r.n]));
    assert.equal(kinds.shared_phone, 2);
    assert.equal(kinds.tx_blank_amount, 1);
    assert.equal(kinds.duplicate_attendance, 1);
    assert.equal(kinds.expiry_before_registration, 1);
    assert.ok(kinds.invalid_phone >= 2);
    assert.equal(kinds.expiry_mismatch, 1, 'member 3 expiry differs from their latest payment');
    assert.equal(t.db.prepare(`SELECT name FROM members WHERE member_id = 'mem00000004'`).get().name, '');
  } finally { t.cleanup(); }
});

test('every member gets a unique, opaque QR token', () => {
  const t = freshDb();
  try {
    const tokens = t.db.prepare('SELECT qr_token FROM members').all().map((r) => r.qr_token);
    assert.equal(new Set(tokens).size, LEGACY.members);
    for (const tok of tokens) assert.match(tok, /^[A-Za-z0-9_-]{22}$/);
  } finally { t.cleanup(); }
});

test('re-import refuses to overwrite a database that has app data', async () => {
  const t = freshDb();
  try {
    const owner = await addUser(t.db, { username: 'owner', role: 'owner' });
    registerMember(t.db, owner.id, { name: 'New Person', phone_number: '9123456789', registration_date: today(), start_date: today(), plan_id: 1, fee: '500', discount: '0', amount_paid: '500', method: 'cash' });
    t.db.pragma('wal_checkpoint(TRUNCATE)');
    assert.throws(() => importDatabase({ source: t.src, out: t.out, replace: true, log: () => {} }), /entered in the app/);
    assert.throws(() => importDatabase({ source: t.src, out: t.out, log: () => {} }), /already exists/);
  } finally { t.cleanup(); }
});

test('import stops and installs nothing if the source is a different schema', () => {
  const t = freshDb();
  try {
    const bad = t.dir + '/bad.db';
    const db = new Database(bad);
    db.exec('CREATE TABLE something (x)');
    db.close();
    assert.throws(() => importDatabase({ source: bad, out: t.dir + '/new.db', log: () => {} }));
    assert.throws(() => new Database(t.dir + '/new.db', { fileMustExist: true }));
  } finally { t.cleanup(); }
});
