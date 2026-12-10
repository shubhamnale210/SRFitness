import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { backupPreUpdate, fileHash, isServerRunning, listAllBackups, restoreBackup, rotateLog, waitForHealth } from '../scripts/windows-ops.mjs';

test('backupPreUpdate creates a verified VACUUM INTO copy and prunes older copies', () => {
  const dir = mkdtempSync(join(tmpdir(), 'srf-win-'));
  try {
    const dbPath = join(dir, 'srfitness.db');
    assert.deepEqual(backupPreUpdate(dbPath), { skipped: true });

    const db = new Database(dbPath);
    db.pragma('journal_mode = WAL');
    db.exec(`CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO items (name) VALUES ('ok');`);
    db.close();

    const r1 = backupPreUpdate(dbPath, { keep: 2, now: new Date('2026-12-10T01:00:00Z') });
    const r2 = backupPreUpdate(dbPath, { keep: 2, now: new Date('2026-12-10T02:00:00Z') });
    const r3 = backupPreUpdate(dbPath, { keep: 2, now: new Date('2026-12-10T03:00:00Z') });
    assert.equal(r1.skipped, false);
    assert.ok(existsSync(r3.file));

    const preDir = join(dir, 'backups', 'pre-update');
    const kept = readdirSync(preDir).filter((f) => f.endsWith('.db'));
    assert.equal(kept.length, 2, 'only newest 2 pre-update copies kept');
    assert.ok(!existsSync(r1.file), 'oldest copy was pruned');
    assert.ok(existsSync(r2.file));

    const check = new Database(r3.file, { readonly: true });
    assert.equal(check.pragma('integrity_check', { simple: true }), 'ok');
    assert.equal(check.prepare('SELECT name FROM items').get().name, 'ok');
    check.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('restoreBackup verifies integrity, clears WAL/SHM, and moves old db aside', () => {
  const dir = mkdtempSync(join(tmpdir(), 'srf-res-'));
  try {
    const dbPath = join(dir, 'srfitness.db');
    const db = new Database(dbPath);
    db.exec(`CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('v1');`);
    db.close();

    const snap = backupPreUpdate(dbPath, { now: new Date('2026-12-10T04:00:00Z') }).file;

    // Simulate a broken live DB plus stale WAL/SHM files.
    const live = new Database(dbPath);
    live.exec(`DELETE FROM t; INSERT INTO t VALUES ('bad');`);
    live.close();
    writeFileSync(dbPath + '-wal', 'stale');
    writeFileSync(dbPath + '-shm', 'stale');

    const badFile = join(dir, 'corrupt.db');
    writeFileSync(badFile, 'not a sqlite db');
    assert.throws(() => restoreBackup(badFile, dbPath));

    const listed = listAllBackups(dbPath);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].kind, 'pre-update');

    const res = restoreBackup(listed[0].path, dbPath, { now: new Date('2026-12-10T05:00:00Z') });
    assert.ok(existsSync(res.previous), 'previous db preserved');
    assert.equal(existsSync(dbPath + '-wal'), false);
    assert.equal(existsSync(dbPath + '-shm'), false);

    const restored = new Database(dbPath, { readonly: true });
    assert.equal(restored.prepare('SELECT v FROM t').get().v, 'v1');
    restored.close();
    assert.ok(snap);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('fileHash and waitForHealth behave predictably', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'srf-h-'));
  try {
    const missing = join(dir, 'none.json');
    assert.equal(fileHash(missing), 'missing');
    const lock = join(dir, 'package-lock.json');
    writeFileSync(lock, '{"v":1}');
    const h1 = fileHash(lock);
    writeFileSync(lock, '{"v":2}');
    assert.notEqual(fileHash(lock), h1);

    let tries = 0;
    const ok = await waitForHealth('http://127.0.0.1:3000/healthz', {
      timeoutMs: 500, intervalMs: 10,
      fetchImpl: async () => (++tries >= 2 ? { ok: true } : { ok: false }),
    });
    assert.equal(ok, true);

    const fail = await waitForHealth('http://127.0.0.1:3000/healthz', {
      timeoutMs: 60, intervalMs: 15,
      fetchImpl: async () => { throw new Error('ECONNREFUSED'); },
    });
    assert.equal(fail, false);

    assert.equal(await isServerRunning('http://127.0.0.1:3000/healthz', async () => ({ ok: true })), true);
    assert.equal(await isServerRunning('http://127.0.0.1:3000/healthz', async () => { throw new Error('down'); }), false);

    const logFile = join(dir, 'logs', 'server.log');
    mkdirSync(join(dir, 'logs'), { recursive: true });
    writeFileSync(logFile, 'x'.repeat(200));
    rotateLog(logFile, 100);
    assert.equal(existsSync(logFile + '.1'), true);
    assert.equal(existsSync(logFile), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
