#!/usr/bin/env node
// Build the application database from the gym's original gym.db.
//
//   npm run import -- path/to/gym.db [--out data/srfitness.db] [--replace]
//
// The source file is only read. Steps: back up the source and verify the
// copy's checksum; copy it to a temporary file; migrate the copy; verify it
// against the source row by row; only then move it into place. If anything
// fails, the temporary file is deleted and nothing else changes.

import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { migrate } from './migrations.mjs';
import { verifyAgainstSource } from './verify.mjs';
import { nowStamp } from '../lib/dates.mjs';
import { isMain } from '../lib/main.mjs';

export function importDatabase({ source, out, replace = false, discardAppData = false, log = console.log }) {
  source = resolve(source);
  out = resolve(out);
  if (!existsSync(source)) throw new Error(`Source database not found: ${source}`);

  const sha = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');
  const stamp = nowStamp();
  const safeStamp = stamp.replace(/[ :.]/g, '-');
  const backupDir = join(dirname(out), 'backups');
  mkdirSync(backupDir, { recursive: true });

  // Refuse to read a database that is mid-write (open journal or WAL).
  for (const ext of ['-wal', '-journal']) {
    if (existsSync(source + ext)) throw new Error(`${basename(source)}${ext} exists: close the old app before importing.`);
  }

  if (existsSync(out)) {
    if (!replace) throw new Error(`${out} already exists. Use --replace to rebuild it (the existing file is backed up first).`);
    // Re-importing is for switch-over day only. Once the app has been used,
    // rebuilding from gym.db would drop everything entered since.
    const live = new Database(out, { readonly: true });
    const hasTable = (t) => live.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(t);
    const appRows = hasTable('payments')
      ? live.prepare(`SELECT (SELECT count(*) FROM payments WHERE source = 'app') + (SELECT count(*) FROM members WHERE source = 'app') n`).get().n
      : 0;
    live.close();
    if (appRows > 0 && !discardAppData) {
      throw new Error(`${out} holds ${appRows} members or payments entered in the app. Re-importing would discard them. Stopped.`);
    }
  }

  const srcHash = sha(source);
  const backup = join(backupDir, `${basename(source, '.db')}.source.${safeStamp}.db`);
  copyFileSync(source, backup);
  if (sha(backup) !== srcHash) throw new Error('Backup checksum does not match the source. Stopped.');
  log(`Source backed up: ${backup}\n  SHA-256 ${srcHash}`);

  if (existsSync(out)) {
    const prev = join(backupDir, `${basename(out, '.db')}.before-reimport.${safeStamp}.db`);
    // Fold the WAL into the main file, then copy it. The app must be stopped.
    const live = new Database(out);
    live.pragma('wal_checkpoint(TRUNCATE)');
    live.close();
    copyFileSync(out, prev);
    if (sha(prev) !== sha(out)) throw new Error('Backup of the existing app database failed its checksum. Stopped.');
    log(`Existing app database backed up: ${prev}`);
  }

  const tmp = `${out}.importing`;
  rmSync(tmp, { force: true });
  copyFileSync(source, tmp);
  const db = new Database(tmp);
  try {
    const integrity = db.pragma('integrity_check', { simple: true });
    if (integrity !== 'ok') throw new Error(`Source integrity_check failed: ${integrity}`);
    db.pragma('foreign_keys = ON');
    migrate(db, { stamp, log: (m) => log(`  ${m}`) });

    const result = verifyAgainstSource(db, source);
    for (const c of result.checks) log(`  ${c.ok ? 'PASS' : 'FAIL'}  ${c.name} (${c.detail})`);
    if (!result.ok) throw new Error('Verification failed. The new database was not installed.');

    const issues = db.prepare(`SELECT kind, severity, count(*) n FROM data_issues GROUP BY 1, 2 ORDER BY 2, 3 DESC`).all();
    log('Data issues recorded for review:');
    for (const i of issues) log(`  ${i.severity.padEnd(6)} ${i.kind.padEnd(28)} ${i.n}`);

    db.pragma('journal_mode = WAL');
    db.close();
    if (existsSync(out)) {
      for (const ext of ['-wal', '-shm']) rmSync(out + ext, { force: true });
    }
    renameSync(tmp, out);
    for (const ext of ['-wal', '-shm']) if (existsSync(tmp + ext)) renameSync(tmp + ext, out + ext);
    writeFileSync(join(backupDir, 'last-import.json'), JSON.stringify({ source, sourceSha256: srcHash, backup, out, at: stamp, checks: result.checks }, null, 2));
    log(`Installed: ${out}`);
    return result;
  } catch (err) {
    try { db.close(); } catch {}
    for (const ext of ['', '-wal', '-shm']) rmSync(tmp + ext, { force: true });
    throw err;
  }
}

if (isMain(import.meta.url)) {
  const args = process.argv.slice(2);
  const source = args.find((a) => !a.startsWith('--'));
  const outIdx = args.indexOf('--out');
  const out = outIdx >= 0 ? args[outIdx + 1] : 'data/srfitness.db';
  if (!source) {
    console.error('Usage: npm run import -- path/to/gym.db [--out data/srfitness.db] [--replace]');
    process.exit(2);
  }
  try {
    importDatabase({ source, out, replace: args.includes('--replace'), discardAppData: args.includes('--discard-app-data') });
  } catch (err) {
    console.error(`\nImport stopped: ${err.message}`);
    process.exit(1);
  }
}
