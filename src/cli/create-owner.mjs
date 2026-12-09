#!/usr/bin/env node
// Reset access if every owner password is lost:
//   npm run create-owner -- <username> "<Display name>"
// Prompts for the password. Creates a new owner or resets an existing user to owner.
import { createInterface } from 'node:readline/promises';
import { resolve } from 'node:path';
import { openDb } from '../db/connection.mjs';
import { hashPassword, passwordProblem } from '../lib/auth.mjs';
import { nowStamp } from '../lib/dates.mjs';
import { audit } from '../lib/audit.mjs';

const [username, displayName = username] = process.argv.slice(2);
if (!username) { console.error('Usage: npm run create-owner -- <username> "<Display name>"'); process.exit(2); }
const rl = createInterface({ input: process.stdin, output: process.stdout });
const pw = await rl.question('New password (at least 10 characters): ');
rl.close();
const problem = passwordProblem(pw, username);
if (problem) { console.error(problem); process.exit(1); }
const db = openDb(process.env.SRF_DB ?? resolve('data/srfitness.db'));
const now = nowStamp();
const hash = await hashPassword(pw);
const existing = db.prepare('SELECT id FROM users WHERE username = ?').get(username);
if (existing) {
  db.prepare(`UPDATE users SET password_hash = ?, role = 'owner', active = 1, failed_logins = 0, locked_until = NULL, updated_at = ? WHERE id = ?`).run(hash, now, existing.id);
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(existing.id);
  audit(db, { action: 'cli_reset_owner', entity: 'user', entityId: existing.id });
  console.log(`Reset ${username} as owner.`);
} else {
  const id = db.prepare(`INSERT INTO users (username, display_name, role, password_hash, created_at, updated_at) VALUES (?, ?, 'owner', ?, ?, ?)`).run(username, displayName, hash, now, now).lastInsertRowid;
  audit(db, { action: 'cli_create_owner', entity: 'user', entityId: id });
  console.log(`Created owner ${username}.`);
}
db.close();
