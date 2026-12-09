#!/usr/bin/env node
// Bring an existing app database up to the current schema.
//
//   npm run upgrade [-- path/to/srfitness.db]
//
// The server also does this on start. A full copy is written to
// data/backups first and checked before any change is made; each migration
// runs in its own transaction, so a failure leaves the database as it was.

import Database from 'better-sqlite3';
import { existsSync, mkdirSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LATEST_VERSION, migrate } from './migrations.mjs';
import { nowStamp } from '../lib/dates.mjs';
import { isMain } from '../lib/main.mjs';

export function upgradeDatabase(path, { log = console.log } = {}) {
  path = resolve(path);
  if (!existsSync(path)) throw new Error(`Database not found at ${path}.`);
  const db = new Database(path);
  try {
    const version = db.pragma('user_version', { simple: true });
    if (version === LATEST_VERSION) return { upgraded: false, version };
    if (version > LATEST_VERSION) throw new Error(`Database schema ${version} is newer than this app (${LATEST_VERSION}). Install the newer app version.`);
    if (version < 3) throw new Error(`Database schema ${version} was not made by the import. Run "npm run import" instead.`);

    const stamp = nowStamp();
    const backupDir = join(dirname(path), 'backups');
    mkdirSync(backupDir, { recursive: true });
    const backup = join(backupDir, `${basename(path, '.db')}.before-v${LATEST_VERSION}.${stamp.replace(/[ :.]/g, '-')}.db`);
    db.prepare('VACUUM INTO ?').run(backup);
    const copy = new Database(backup, { readonly: true });
    const ok = copy.pragma('integrity_check', { simple: true }) === 'ok';
    const same = ['members', 'attendances', 'payments'].every((t) =>
      copy.prepare(`SELECT count(*) n FROM ${t}`).get().n === db.prepare(`SELECT count(*) n FROM ${t}`).get().n);
    copy.close();
    if (!ok || !same) throw new Error(`Backup ${backup} failed its check. Nothing was changed.`);
    log(`Backed up to ${backup}`);

    db.pragma('foreign_keys = ON');
    const applied = migrate(db, { stamp, log });
    return { upgraded: true, from: version, to: LATEST_VERSION, applied, backup };
  } finally {
    db.close();
  }
}

if (isMain(import.meta.url)) {
  const target = process.argv[2] ?? resolve(fileURLToPath(new URL('../../data/srfitness.db', import.meta.url)));
  try {
    const r = upgradeDatabase(target);
    console.log(r.upgraded ? `Upgraded from schema ${r.from} to ${r.to}.` : `Already up to date (schema ${r.version}).`);
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}
