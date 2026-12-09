import Database from 'better-sqlite3';
import { existsSync } from 'node:fs';
import { LATEST_VERSION } from './migrations.mjs';

/** Open the application database with the settings every connection needs. */
export function openDb(path, { allowOutdated = false } = {}) {
  if (path !== ':memory:' && !existsSync(path)) {
    throw new Error(`Database not found at ${path}. Run "npm run import -- path/to/gym.db" first.`);
  }
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  db.pragma('synchronous = NORMAL');
  const version = db.pragma('user_version', { simple: true });
  if (!allowOutdated && version !== LATEST_VERSION) {
    db.close();
    throw new Error(`Database schema is version ${version}; this app needs ${LATEST_VERSION}. Run the import or migration first.`);
  }
  return db;
}
