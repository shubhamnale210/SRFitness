import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { importDatabase } from '../src/db/import.mjs';
import { openDb } from '../src/db/connection.mjs';
import { buildApp } from '../src/server.mjs';
import { hashPassword } from '../src/lib/auth.mjs';
import { nowStamp } from '../src/lib/dates.mjs';

/** A small legacy database with the same schema and quirks as the real gym.db. */
export function makeLegacyDb(path) {
  const db = new Database(path);
  db.exec(`
    CREATE TABLE members (member_id VARCHAR(20) NOT NULL, name VARCHAR(100) NOT NULL, phone_number VARCHAR(10) NOT NULL,
      registration_date DATE, expiration_date DATE, PRIMARY KEY (member_id), CONSTRAINT _name_phone_uc UNIQUE (name, phone_number));
    CREATE TABLE attendances (id INTEGER NOT NULL, member_id INTEGER NOT NULL, check_in DATETIME, PRIMARY KEY (id),
      FOREIGN KEY(member_id) REFERENCES members (member_id) ON DELETE CASCADE);
    CREATE TABLE transactions (id INTEGER NOT NULL, member_id INTEGER NOT NULL, amount INTEGER NOT NULL, membership_plan INTEGER,
      payment_method VARCHAR(6), expiration_date DATE, timestamp DATETIME, PRIMARY KEY (id),
      FOREIGN KEY(member_id) REFERENCES members (member_id) ON DELETE CASCADE);
    INSERT INTO members VALUES
      ('mem00000001', 'asha verma', '9876543210', '2023-11-01', '2026-08-31'),
      ('mem00000002', 'RAVI KUMAR', '9876543211', '2024-02-10', '2024-03-09'),
      ('mem00000003', 'ravi kumar', '9876543211', '2025-01-05', '2025-02-04'),
      ('mem00000004', '', '', '2023-11-01', '2023-11-01'),
      ('mem00000005', 'old timer', '98765', '2023-11-01', '2023-10-28');
    INSERT INTO attendances VALUES (2, 'mem00000001', '2026-08-01 06:10:00.000000'), (5, 'mem00000001', '2026-08-02 18:30:00.000000'),
      (6, 'mem00000002', '2024-02-11 07:00:00.000000'), (7, 'mem00000002', '2024-02-11 07:00:00.000000');
    INSERT INTO transactions VALUES
      (5, 'mem00000001', 500, 1, 'Cash', '2026-07-31', '2026-07-01 19:00:00.000000'),
      (9, 'mem00000001', 500, 1, 'Online', '2026-08-31', '2026-08-01 19:00:00.000000'),
      (10, 'mem00000002', '', '', 'Cash', '2024-03-09', '2024-02-10 10:00:00.000000'),
      (11, 'mem00000003', 1500, 3, 'Online', '2025-04-04', '2025-01-05 10:00:00.000000'),
      (12, 'mem00000003', 250, '7day', 'Cash', '2025-04-11', '2025-04-05 10:00:00.000000'),
      (13, 'mem00000005', 0, 0, 'Cash', '2023-10-28', '2023-11-01 19:55:00.000000');
  `);
  db.close();
}

export const LEGACY = { members: 5, attendances: 4, transactions: 6, total: 2750 };

/** Fresh imported database in a temp folder. */
export function freshDb() {
  const dir = mkdtempSync(join(tmpdir(), 'srf-test-'));
  const src = join(dir, 'gym.db');
  makeLegacyDb(src);
  const out = join(dir, 'srfitness.db');
  importDatabase({ source: src, out, log: () => {} });
  const db = openDb(out);
  return { db, dir, src, out, cleanup: () => { db.close(); rmSync(dir, { recursive: true, force: true }); } };
}

export async function addUser(db, { username, role = 'staff', password = 'correct horse battery' }) {
  const now = nowStamp();
  const id = db.prepare(`INSERT INTO users (username, display_name, role, password_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`)
    .run(username, username, role, await hashPassword(password), now, now).lastInsertRowid;
  return { id: Number(id), username, role, display_name: username };
}

/** Minimal browser: keeps cookies and the CSRF token across requests. */
export class Client {
  constructor(app) { this.app = app; this.cookies = {}; }
  cookieHeader() { return Object.entries(this.cookies).map(([k, v]) => `${k}=${v}`).join('; '); }
  async req(method, url, body) {
    const res = await this.app.inject({
      method, url, remoteAddress: '127.0.0.1',
      headers: { cookie: this.cookieHeader(), host: 'localhost', ...(body ? { 'content-type': 'application/x-www-form-urlencoded' } : {}) },
      payload: body ? new URLSearchParams(body).toString() : undefined,
    });
    for (const c of [res.headers['set-cookie']].flat().filter(Boolean)) {
      const [pair, ...attrs] = c.split(';');
      const [k, v] = pair.split('=');
      if (attrs.some((a) => /expires=thu, 01 jan 1970/i.test(a.trim())) || v === '') delete this.cookies[k];
      else this.cookies[k] = v;
    }
    const m = /name="_csrf" value="([^"]+)"/.exec(res.body);
    if (m) this.csrf = m[1];
    return res;
  }
  get(url) { return this.req('GET', url); }
  /** JSON post the way public/face.js sends it (token in a header). */
  json(url, body, headers = {}) {
    return this.app.inject({ method: 'POST', url, remoteAddress: '127.0.0.1',
      headers: { cookie: this.cookieHeader(), host: 'localhost', 'content-type': 'application/json', 'x-csrf-token': this.csrf ?? '', 'x-requested-with': 'fetch', ...headers },
      payload: JSON.stringify(body) });
  }
  post(url, body = {}) { return this.req('POST', url, { _csrf: this.csrf ?? '', ...body }); }
  async login(username, password = 'correct horse battery') {
    await this.get('/login');
    const r = await this.post('/login', { username, password });
    if (r.statusCode !== 302) throw new Error(`login failed: ${r.statusCode}`);
    await this.get('/');
    return r;
  }
}

export function appFor(db) { return buildApp({ db }); }


/** Every field the settings form sends. */
export const SETTINGS_FORM = {
  gym_name: 'SR Fitness', gym_phone: '', gym_gstin: '', gym_address: '', expiring_soon_days: '7',
  duplicate_checkin_minutes: '10', announce: '1', fingerprint_mode: 'off', mfs100_url: 'http://127.0.0.1:8004/mfs100/',
  fingerprint_quality: '60', fingerprint_timeout_s: '10',
  whatsapp_mode: 'off', reminder_days_before: '3', reminder_days_after: '2', reminder_hour: '9', reminder_due: '1',
  msg_opt_in: 'Hello {name}, this is {gym}. Reply YES or NO.', msg_expiring: 'Hello {name}, ends {expiry}. Reply STOP to stop.',
  msg_expired: 'Hello {name}, ended {expiry}. Reply STOP to stop.', msg_due: 'Hello {name}, {amount} due at {gym}. Reply STOP to stop.',
  wa_phone_number_id: '', wa_api_version: 'v21.0', wa_template_lang: 'en',
  wa_template_expiring: 'membership_expiring', wa_template_expired: 'membership_expired', wa_template_due: 'payment_due',
  backup_hour: '22', backup_keep_days: '30', backup_extra_dir: '', auto_archive_months: '6', face_threshold: '0.62', face_margin: '0.06', face_live_check: 'on',
};
