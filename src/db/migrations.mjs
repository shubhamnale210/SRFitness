// Numbered schema migrations, tracked by PRAGMA user_version.
// Each migration runs inside one transaction. A migration that is already
// applied is skipped, so running the list again is safe.
//
// Rules for this file (see docs/phase-1-findings.md):
//  - Never change or delete a legacy value. Interpretations go in new columns.
//  - Keep every original primary key.
//  - History tables use ON DELETE RESTRICT, never CASCADE.

import { randomBytes } from 'node:crypto';
import { interpretLegacyPlan, DEFAULT_PLANS } from '../lib/plans.mjs';

export const migrations = [
  {
    version: 1,
    name: 'Rebuild legacy history tables without cascade deletes; type member_id as TEXT',
    foreignKeysOff: true,
    up(db) {
      db.exec(`
        CREATE TABLE attendances_new (
          id        INTEGER PRIMARY KEY,
          member_id TEXT NOT NULL REFERENCES members(member_id) ON DELETE RESTRICT ON UPDATE CASCADE,
          check_in  DATETIME
        );
        INSERT INTO attendances_new (id, member_id, check_in)
          SELECT id, member_id, check_in FROM attendances;
        DROP TABLE attendances;
        ALTER TABLE attendances_new RENAME TO attendances;

        CREATE TABLE transactions_new (
          id              INTEGER PRIMARY KEY,
          member_id       TEXT NOT NULL REFERENCES members(member_id) ON DELETE RESTRICT ON UPDATE CASCADE,
          amount          INTEGER NOT NULL,
          membership_plan INTEGER,
          payment_method  VARCHAR(6),
          expiration_date DATE,
          timestamp       DATETIME
        );
        INSERT INTO transactions_new (id, member_id, amount, membership_plan, payment_method, expiration_date, timestamp)
          SELECT id, member_id, amount, membership_plan, payment_method, expiration_date, timestamp FROM transactions;
        DROP TABLE transactions;
        ALTER TABLE transactions_new RENAME TO transactions;

        CREATE INDEX idx_att_member_time ON attendances(member_id, check_in);
        CREATE INDEX idx_att_time        ON attendances(check_in);
        CREATE INDEX idx_tx_member_time  ON transactions(member_id, timestamp);
        CREATE INDEX idx_tx_time         ON transactions(timestamp);
      `);
    },
  },
  {
    version: 2,
    name: 'Add member fields, application tables and views',
    up(db) {
      db.exec(`
        -- Members: new columns only. Legacy columns are untouched.
        ALTER TABLE members ADD COLUMN status TEXT NOT NULL DEFAULT 'active'
          CHECK (status IN ('active', 'archived'));
        ALTER TABLE members ADD COLUMN archived_at TEXT;
        ALTER TABLE members ADD COLUMN archived_reason TEXT;
        ALTER TABLE members ADD COLUMN photo_path TEXT;
        ALTER TABLE members ADD COLUMN notes TEXT;
        ALTER TABLE members ADD COLUMN qr_token TEXT;
        ALTER TABLE members ADD COLUMN whatsapp_opt_in INTEGER;        -- NULL = not asked yet
        ALTER TABLE members ADD COLUMN whatsapp_opt_in_at TEXT;
        ALTER TABLE members ADD COLUMN legacy_expiration_date DATE;    -- value as imported, never updated
        ALTER TABLE members ADD COLUMN registration_date_approx INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE members ADD COLUMN source TEXT NOT NULL DEFAULT 'legacy' CHECK (source IN ('legacy', 'app'));
        ALTER TABLE members ADD COLUMN created_at TEXT;
        ALTER TABLE members ADD COLUMN updated_at TEXT;

        CREATE UNIQUE INDEX idx_members_qr ON members(qr_token);
        CREATE INDEX idx_members_phone   ON members(phone_number);
        CREATE INDEX idx_members_expiry  ON members(expiration_date);
        CREATE INDEX idx_members_name    ON members(name COLLATE NOCASE);

        -- Legacy transaction interpretation (raw columns stay as they are).
        ALTER TABLE transactions ADD COLUMN plan_months INTEGER;
        ALTER TABLE transactions ADD COLUMN plan_days INTEGER;
        ALTER TABLE transactions ADD COLUMN plan_known INTEGER;

        CREATE TABLE users (
          id            INTEGER PRIMARY KEY,
          username      TEXT NOT NULL UNIQUE COLLATE NOCASE,
          display_name  TEXT NOT NULL,
          role          TEXT NOT NULL CHECK (role IN ('owner', 'staff')),
          password_hash TEXT NOT NULL,
          active        INTEGER NOT NULL DEFAULT 1,
          failed_logins INTEGER NOT NULL DEFAULT 0,
          locked_until  TEXT,
          created_at    TEXT NOT NULL,
          updated_at    TEXT NOT NULL
        );

        CREATE TABLE sessions (
          id_hash    TEXT PRIMARY KEY,          -- SHA-256 of the cookie value
          user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          csrf_token TEXT NOT NULL,
          created_at TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          last_seen  TEXT NOT NULL
        );
        CREATE INDEX idx_sessions_user ON sessions(user_id);

        CREATE TABLE audit_log (
          id        INTEGER PRIMARY KEY,
          at        TEXT NOT NULL,
          user_id   INTEGER REFERENCES users(id) ON DELETE SET NULL,
          action    TEXT NOT NULL,
          entity    TEXT NOT NULL,
          entity_id TEXT,
          details   TEXT                        -- JSON: before/after values, reason
        );
        CREATE INDEX idx_audit_entity ON audit_log(entity, entity_id);
        CREATE INDEX idx_audit_at     ON audit_log(at);

        CREATE TABLE settings (
          key   TEXT PRIMARY KEY,
          value TEXT
        );

        CREATE TABLE plans (
          id     INTEGER PRIMARY KEY,
          name   TEXT NOT NULL UNIQUE,
          months INTEGER,
          days   INTEGER,
          fee    INTEGER NOT NULL CHECK (fee >= 0),
          active INTEGER NOT NULL DEFAULT 1,
          sort   INTEGER NOT NULL DEFAULT 0,
          CHECK ((months IS NULL) <> (days IS NULL))
        );

        -- One row per membership period.
        CREATE TABLE memberships (
          id                    INTEGER PRIMARY KEY,
          member_id             TEXT NOT NULL REFERENCES members(member_id) ON DELETE RESTRICT ON UPDATE CASCADE,
          plan_id               INTEGER REFERENCES plans(id) ON DELETE RESTRICT,
          plan_label            TEXT NOT NULL,
          start_date            DATE,            -- NULL for legacy: not recorded
          end_date              DATE NOT NULL,   -- last day entry is allowed
          fee                   INTEGER,         -- NULL for legacy: not recorded
          discount              INTEGER,
          amount_due            INTEGER,
          status                TEXT NOT NULL DEFAULT 'current' CHECK (status IN ('current', 'cancelled')),
          kind                  TEXT NOT NULL DEFAULT 'new' CHECK (kind IN ('new', 'renewal', 'legacy')),
          source                TEXT NOT NULL CHECK (source IN ('legacy', 'app')),
          legacy_transaction_id INTEGER UNIQUE REFERENCES transactions(id) ON DELETE RESTRICT,
          notes                 TEXT,
          created_by            INTEGER REFERENCES users(id),
          created_at            TEXT NOT NULL,
          CHECK (source = 'legacy' OR (start_date IS NOT NULL AND fee IS NOT NULL AND amount_due IS NOT NULL)),
          CHECK (discount IS NULL OR discount >= 0),
          CHECK (amount_due IS NULL OR amount_due >= 0)
        );
        CREATE INDEX idx_ms_member ON memberships(member_id, end_date);

        -- Money movements. Amounts are whole rupees and signed:
        -- payment > 0, refund < 0, reversal < 0 (cancels a payment entered in error).
        CREATE TABLE payments (
          id                    INTEGER PRIMARY KEY,
          member_id             TEXT NOT NULL REFERENCES members(member_id) ON DELETE RESTRICT ON UPDATE CASCADE,
          membership_id         INTEGER REFERENCES memberships(id) ON DELETE RESTRICT,
          kind                  TEXT NOT NULL CHECK (kind IN ('payment', 'refund', 'reversal')),
          amount                INTEGER,         -- NULL only for 9 legacy rows with a blank amount
          method                TEXT NOT NULL CHECK (method IN ('cash', 'upi', 'card', 'bank', 'other', 'online_legacy')),
          reference             TEXT,            -- UPI UTR / bank reference
          receipt_no            TEXT UNIQUE,
          paid_at               TEXT NOT NULL,
          reverses_payment_id   INTEGER REFERENCES payments(id) ON DELETE RESTRICT,
          source                TEXT NOT NULL CHECK (source IN ('legacy', 'app')),
          legacy_transaction_id INTEGER UNIQUE REFERENCES transactions(id) ON DELETE RESTRICT,
          note                  TEXT,
          created_by            INTEGER REFERENCES users(id),
          created_at            TEXT NOT NULL,
          CHECK (source = 'legacy' OR amount IS NOT NULL),
          CHECK (kind <> 'payment' OR amount IS NULL OR amount >= 0),
          CHECK (kind = 'payment' OR amount < 0),
          CHECK (kind <> 'reversal' OR reverses_payment_id IS NOT NULL),
          CHECK (method <> 'upi' OR kind <> 'payment' OR reference IS NOT NULL)
        );
        CREATE INDEX idx_pay_member  ON payments(member_id, paid_at);
        CREATE INDEX idx_pay_time    ON payments(paid_at);
        CREATE INDEX idx_pay_ms      ON payments(membership_id);
        CREATE UNIQUE INDEX idx_pay_one_reversal ON payments(reverses_payment_id) WHERE reverses_payment_id IS NOT NULL;

        CREATE TABLE trainers (
          trainer_id   TEXT PRIMARY KEY,         -- 'TR-0001'
          name         TEXT NOT NULL,
          phone_number TEXT NOT NULL,
          email        TEXT,
          photo_path   TEXT,
          joining_date DATE,
          salary       INTEGER CHECK (salary IS NULL OR salary >= 0),  -- monthly, rupees
          status       TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive')),
          notes        TEXT,
          created_at   TEXT NOT NULL,
          updated_at   TEXT NOT NULL
        );

        CREATE TABLE trainer_payments (
          id         INTEGER PRIMARY KEY,
          trainer_id TEXT NOT NULL REFERENCES trainers(trainer_id) ON DELETE RESTRICT,
          period     TEXT NOT NULL,              -- 'YYYY-MM'
          amount     INTEGER NOT NULL CHECK (amount > 0),
          method     TEXT NOT NULL CHECK (method IN ('cash', 'upi', 'card', 'bank', 'other')),
          reference  TEXT,
          paid_at    TEXT NOT NULL,
          note       TEXT,
          created_by INTEGER REFERENCES users(id),
          created_at TEXT NOT NULL
        );
        CREATE INDEX idx_tp_trainer ON trainer_payments(trainer_id, period);

        -- Problems found in imported data, for the owner to review. Nothing is
        -- changed automatically; resolving an issue records who decided what.
        CREATE TABLE data_issues (
          id              INTEGER PRIMARY KEY,
          kind            TEXT NOT NULL,
          severity        TEXT NOT NULL CHECK (severity IN ('high', 'medium', 'low')),
          entity          TEXT NOT NULL,
          entity_id       TEXT NOT NULL,
          detail          TEXT NOT NULL,
          status          TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'dismissed')),
          resolution_note TEXT,
          resolved_by     INTEGER REFERENCES users(id),
          resolved_at     TEXT,
          created_at      TEXT NOT NULL,
          UNIQUE (kind, entity, entity_id)
        );

        -- Balance per membership. Legacy periods have no recorded fee, so their
        -- balance is NULL (unknown), never 0. Refunds do not reopen a due;
        -- reversals (payments entered in error) do.
        CREATE VIEW membership_balances AS
        SELECT ms.id AS membership_id, ms.member_id, ms.source, ms.status, ms.amount_due,
               COALESCE((SELECT SUM(p.amount) FROM payments p
                          WHERE p.membership_id = ms.id AND p.kind IN ('payment', 'reversal')), 0) AS paid,
               CASE WHEN ms.source = 'legacy' OR ms.status = 'cancelled' THEN NULL
                    ELSE ms.amount_due - COALESCE((SELECT SUM(p.amount) FROM payments p
                          WHERE p.membership_id = ms.id AND p.kind IN ('payment', 'reversal')), 0)
               END AS balance
        FROM memberships ms;
      `);
    },
  },
  {
    version: 3,
    name: 'Backfill memberships and payments from legacy transactions; seed plans, settings, QR tokens',
    up(db, { stamp }) {
      // Interpret legacy plan codes into new columns.
      const setPlan = db.prepare('UPDATE transactions SET plan_months = ?, plan_days = ?, plan_known = ? WHERE id = ?');
      const txs = db.prepare('SELECT * FROM transactions ORDER BY id').all();
      for (const t of txs) {
        const p = interpretLegacyPlan(t.membership_plan);
        setPlan.run(p.months, p.days, p.known ? 1 : 0, t.id);
      }

      // One membership period and one payment per legacy transaction, linked by ID.
      const insMs = db.prepare(`INSERT INTO memberships
        (member_id, plan_label, start_date, end_date, kind, source, legacy_transaction_id, created_at)
        VALUES (?, ?, NULL, ?, 'legacy', 'legacy', ?, ?)`);
      const insPay = db.prepare(`INSERT INTO payments
        (member_id, membership_id, kind, amount, method, paid_at, source, legacy_transaction_id, created_at)
        VALUES (?, ?, 'payment', ?, ?, ?, 'legacy', ?, ?)`);
      for (const t of txs) {
        const p = interpretLegacyPlan(t.membership_plan);
        const ms = insMs.run(t.member_id, `${p.label} (legacy)`, t.expiration_date, t.id, stamp);
        const amount = typeof t.amount === 'number' ? t.amount : null;
        const method = t.payment_method === 'Cash' ? 'cash' : 'online_legacy';
        insPay.run(t.member_id, ms.lastInsertRowid, amount, method, t.timestamp, t.id, stamp);
      }

      db.exec(`
        UPDATE members SET legacy_expiration_date = expiration_date,
                           registration_date_approx = (registration_date = '2023-11-01'),
                           created_at = registration_date
      `);

      const setQr = db.prepare('UPDATE members SET qr_token = ? WHERE member_id = ?');
      for (const { member_id } of db.prepare('SELECT member_id FROM members').all()) {
        setQr.run(randomBytes(16).toString('base64url'), member_id);
      }

      const insPlan = db.prepare('INSERT INTO plans (name, months, days, fee, sort) VALUES (?, ?, NULL, ?, ?)');
      for (const p of DEFAULT_PLANS) insPlan.run(p.name, p.months, p.fee, p.sort);

      const setting = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)');
      for (const [k, v] of Object.entries({
        gym_name: 'SR Fitness',
        gym_address: '',
        gym_phone: '',
        gym_gstin: '',
        renewal_policy: 'after_expiry',   // owner decision 2026-12-05
        expiring_soon_days: '7',
        expired_entry_policy: 'block_with_override', // owner decision 2026-12-05
        duplicate_checkin_minutes: '10',
        salary_module: 'off',
        imported_at: stamp,
      })) setting.run(k, v);
    },
  },
  {
    version: 4,
    name: 'Record data-quality findings for owner review',
    up(db, { stamp }) {
      const ins = db.prepare(`INSERT OR IGNORE INTO data_issues (kind, severity, entity, entity_id, detail, created_at)
        VALUES (?, ?, ?, ?, ?, ?)`);
      const add = (kind, severity, entity, id, detail) => ins.run(kind, severity, entity, String(id), detail, stamp);

      // Members sharing the last 10 digits of a phone number.
      const norm = `substr(replace(replace(replace(replace(phone_number,' ',''),'-',''),'+',''),'.',''), -10)`;
      for (const g of db.prepare(`SELECT ${norm} phone, group_concat(member_id, ', ') ids FROM members
          WHERE trim(phone_number) <> '' GROUP BY 1 HAVING count(*) > 1`).all()) {
        for (const id of g.ids.split(', ')) {
          add('shared_phone', 'medium', 'member', id, `Phone number shared with: ${g.ids.split(', ').filter((x) => x !== id).join(', ')}. Possible duplicate registration.`);
        }
      }
      for (const m of db.prepare(`SELECT member_id, phone_number FROM members WHERE NOT
          (length(phone_number) = 10 AND phone_number NOT GLOB '*[^0-9]*' AND substr(phone_number, 1, 1) IN ('6','7','8','9'))`).all()) {
        add('invalid_phone', 'low', 'member', m.member_id, `Phone number "${m.phone_number}" is not a valid 10-digit Indian mobile number.`);
      }
      for (const m of db.prepare(`SELECT member_id, name FROM members WHERE trim(name) = '' OR name GLOB '*[0-9]*' OR name <> trim(name)`).all()) {
        add('name_format', 'low', 'member', m.member_id, m.name.trim() === '' ? 'Name is blank.' : `Name "${m.name}" contains digits or extra spaces.`);
      }
      for (const m of db.prepare(`SELECT member_id, registration_date, expiration_date FROM members WHERE expiration_date < registration_date`).all()) {
        add('expiry_before_registration', 'medium', 'member', m.member_id, `Expiry ${m.expiration_date} is before registration ${m.registration_date}.`);
      }
      for (const m of db.prepare(`SELECT m.member_id, m.expiration_date, max(t.expiration_date) tx_exp FROM members m
          JOIN transactions t USING (member_id) GROUP BY m.member_id HAVING m.expiration_date <> max(t.expiration_date)`).all()) {
        add('expiry_mismatch', 'high', 'member', m.member_id, `Member expiry is ${m.expiration_date} but the latest payment set expiry ${m.tx_exp}. Confirm which is correct.`);
      }
      for (const m of db.prepare(`SELECT member_id FROM members m WHERE NOT EXISTS (SELECT 1 FROM transactions t WHERE t.member_id = m.member_id)`).all()) {
        add('no_payments', 'low', 'member', m.member_id, 'Member has no recorded payments.');
      }
      for (const t of db.prepare(`SELECT id, expiration_date, timestamp FROM transactions WHERE expiration_date < date(timestamp)`).all()) {
        add('tx_expiry_before_payment', 'low', 'transaction', t.id, `Payment on ${t.timestamp.slice(0, 10)} set expiry ${t.expiration_date}, which is earlier.`);
      }
      for (const t of db.prepare(`SELECT id FROM transactions WHERE typeof(amount) <> 'integer'`).all()) {
        add('tx_blank_amount', 'medium', 'transaction', t.id, 'Amount is blank. Counted as ₹0 in totals.');
      }
      for (const t of db.prepare(`SELECT id FROM transactions WHERE amount = 0`).all()) {
        add('tx_zero_amount', 'low', 'transaction', t.id, 'Amount is ₹0. Complimentary, or missing?');
      }
      for (const t of db.prepare(`SELECT id, membership_plan FROM transactions WHERE plan_known = 0`).all()) {
        add('tx_unknown_plan', 'low', 'transaction', t.id, `Plan code "${t.membership_plan ?? ''}" has no clear meaning.`);
      }
      for (const a of db.prepare(`SELECT a.id, a.member_id, a.check_in FROM attendances a
          WHERE EXISTS (SELECT 1 FROM attendances b WHERE b.member_id = a.member_id AND b.check_in = a.check_in AND b.id < a.id)`).all()) {
        add('duplicate_attendance', 'low', 'attendance', a.id, `Same member and timestamp as an earlier check-in (${a.check_in}).`);
      }
    },
  },
  {
    version: 5,
    name: 'Check-in desk: access log, attendance method, fingerprint enrolments',
    up(db) {
      db.exec(`
        -- Legacy rows keep NULL here: how they were recorded is unknown.
        ALTER TABLE attendances ADD COLUMN method TEXT CHECK (method IN ('qr','fingerprint','manual'));
        ALTER TABLE attendances ADD COLUMN recorded_by INTEGER REFERENCES users(id);
        ALTER TABLE attendances ADD COLUMN override_reason TEXT;

        -- Every attempt at the desk, allowed or not. Never holds biometric data.
        CREATE TABLE access_events (
          id            INTEGER PRIMARY KEY,
          at            TEXT NOT NULL,
          method        TEXT NOT NULL CHECK (method IN ('qr','fingerprint','manual')),
          member_id     TEXT REFERENCES members(member_id) ON DELETE SET NULL ON UPDATE CASCADE,
          outcome       TEXT NOT NULL CHECK (outcome IN ('granted','already_in','override','expired','denied','error')),
          reason        TEXT,
          detail        TEXT,
          attendance_id INTEGER REFERENCES attendances(id) ON DELETE SET NULL,
          user_id       INTEGER REFERENCES users(id),
          test          INTEGER NOT NULL DEFAULT 0 CHECK (test IN (0,1))
        );
        CREATE INDEX idx_access_at ON access_events(at);
        CREATE INDEX idx_access_member ON access_events(member_id, at);

        -- Encrypted fingerprint templates (never images). Revoking deletes the template
        -- and keeps the consent record.
        CREATE TABLE biometric_enrollments (
          id                   INTEGER PRIMARY KEY,
          member_id            TEXT NOT NULL REFERENCES members(member_id) ON DELETE CASCADE ON UPDATE CASCADE,
          finger               TEXT NOT NULL,
          provider             TEXT NOT NULL CHECK (provider IN ('mantra_mfs100','test')),
          template_enc         BLOB,
          template_format      TEXT NOT NULL,
          quality              INTEGER,
          consent_version      TEXT NOT NULL,
          consent_at           TEXT NOT NULL,
          enrolled_at          TEXT NOT NULL,
          enrolled_by          INTEGER NOT NULL REFERENCES users(id),
          revoked_at           TEXT,
          revoked_by           INTEGER REFERENCES users(id),
          revoked_reason       TEXT,
          CHECK ((revoked_at IS NULL) = (template_enc IS NOT NULL))
        );
        CREATE UNIQUE INDEX ux_bio_live ON biometric_enrollments(member_id, finger, provider) WHERE revoked_at IS NULL;
      `);
      const set = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
      for (const [k, v] of Object.entries({
        fingerprint_mode: 'off',            // off | mantra | test
        mfs100_url: 'http://127.0.0.1:8004/mfs100/',
        fingerprint_quality: '60',
        fingerprint_timeout_ms: '10000',
        announce: 'on',
        announce_name: 'off',
      })) set.run(k, v);
      // Address supplied by the owner (Dec 2026); only filled if still blank.
      db.prepare(`UPDATE settings SET value = ? WHERE key = 'gym_address' AND value = ''`)
        .run('12/2C, HIG Main Rd, Jagjiwan Ram Nagar, LIG Colony, Indore, Madhya Pradesh 452011');
    },
  },
  {
    version: 6,
    name: 'WhatsApp messages, opt-in requests and scheduled jobs',
    up(db) {
      db.exec(`
        ALTER TABLE members ADD COLUMN whatsapp_opt_in_requested_at TEXT;

        -- Every message the app prepared. Status says only what is actually known:
        -- 'accepted' means WhatsApp took it, not that the member received it.
        CREATE TABLE messages (
          id           INTEGER PRIMARY KEY,
          member_id    TEXT NOT NULL REFERENCES members(member_id) ON DELETE CASCADE ON UPDATE CASCADE,
          kind         TEXT NOT NULL CHECK (kind IN ('opt_in','expiring','expired','due')),
          dedupe_key   TEXT NOT NULL UNIQUE,
          phone        TEXT NOT NULL,
          body         TEXT NOT NULL,
          channel      TEXT NOT NULL CHECK (channel IN ('click','cloud_api','test')),
          status       TEXT NOT NULL CHECK (status IN ('pending','sent_by_staff','accepted','failed','skipped','test')),
          provider_id  TEXT,
          error        TEXT,
          created_at   TEXT NOT NULL,
          updated_at   TEXT NOT NULL,
          sent_at      TEXT,
          user_id      INTEGER REFERENCES users(id)
        );
        CREATE INDEX idx_messages_status ON messages(status, created_at);
        CREATE INDEX idx_messages_member ON messages(member_id, created_at);

        CREATE TABLE job_runs (
          id          INTEGER PRIMARY KEY,
          job         TEXT NOT NULL,
          started_at  TEXT NOT NULL,
          finished_at TEXT,
          ok          INTEGER,
          detail      TEXT
        );
        CREATE INDEX idx_job_runs ON job_runs(job, started_at);
      `);
      const set = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
      for (const [k, v] of Object.entries({
        whatsapp_mode: 'off',               // off | click | cloud_api | test
        reminder_days_before: '3',
        reminder_days_after: '2',
        reminder_due: 'on',
        reminder_hour: '9',
        wa_phone_number_id: '',
        wa_api_version: 'v21.0',
        wa_template_lang: 'en',
        wa_template_expiring: 'membership_expiring',
        wa_template_expired: 'membership_expired',
        wa_template_due: 'payment_due',
        msg_opt_in: 'Hello {name}, this is {gym}. Can we send you WhatsApp reminders before your membership ends and when a payment is due? Reply YES to agree or NO if you’d rather not. We won’t ask again.',
        msg_expiring: 'Hello {name}, your {gym} membership ends on {expiry}. Renew at the front desk to keep training without a break. Reply STOP to stop these reminders.',
        msg_expired: 'Hello {name}, your {gym} membership ended on {expiry}. We’d love to see you back: renew at the front desk. Reply STOP to stop these reminders.',
        msg_due: 'Hello {name}, {amount} is still due on your {gym} membership. Please pay at the front desk. Reply STOP to stop these reminders.',
        backup_hour: '22',
        backup_keep_days: '30',
        backup_extra_dir: '',
      })) set.run(k, v);
    },
  },
  {
    version: 7,
    name: 'Automatic archiving of inactive members, and erasing personal details',
    up(db) {
      // erased_at: personal details removed. The row stays so payments and
      // check-ins (money totals, receipts, charts) remain correct.
      db.exec(`
        ALTER TABLE members ADD COLUMN erased_at TEXT;
        CREATE INDEX idx_members_status ON members(status, archived_at);
      `);
      db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)').run('auto_archive_months', '6');
    },
  },
  {
    version: 8,
    name: 'Face recognition check-in: encrypted face codes with consent; "face" as a check-in method',
    // The two history tables are rebuilt to widen their method rule. Foreign keys
    // are off so dropping the old attendances table can't clear access_events links.
    foreignKeysOff: true,
    up(db) {
      const before = {
        att: db.prepare('SELECT count(*) n, coalesce(sum(id), 0) s FROM attendances').get(),
        acc: db.prepare('SELECT count(*) n, coalesce(sum(coalesce(attendance_id, 0)), 0) s FROM access_events').get(),
      };
      db.exec(`
        CREATE TABLE attendances_new (
          id              INTEGER PRIMARY KEY,
          member_id       TEXT NOT NULL REFERENCES members(member_id) ON DELETE RESTRICT ON UPDATE CASCADE,
          check_in        DATETIME,
          method          TEXT CHECK (method IN ('qr','fingerprint','face','manual')),
          recorded_by     INTEGER REFERENCES users(id),
          override_reason TEXT
        );
        INSERT INTO attendances_new (id, member_id, check_in, method, recorded_by, override_reason)
          SELECT id, member_id, check_in, method, recorded_by, override_reason FROM attendances;
        DROP TABLE attendances;
        ALTER TABLE attendances_new RENAME TO attendances;
        CREATE INDEX idx_att_member_time ON attendances(member_id, check_in);
        CREATE INDEX idx_att_time        ON attendances(check_in);

        CREATE TABLE access_events_new (
          id            INTEGER PRIMARY KEY,
          at            TEXT NOT NULL,
          method        TEXT NOT NULL CHECK (method IN ('qr','fingerprint','face','manual')),
          member_id     TEXT REFERENCES members(member_id) ON DELETE SET NULL ON UPDATE CASCADE,
          outcome       TEXT NOT NULL CHECK (outcome IN ('granted','already_in','override','expired','denied','error')),
          reason        TEXT,
          detail        TEXT,
          attendance_id INTEGER REFERENCES attendances(id) ON DELETE SET NULL,
          user_id       INTEGER REFERENCES users(id),
          test          INTEGER NOT NULL DEFAULT 0 CHECK (test IN (0,1))
        );
        INSERT INTO access_events_new (id, at, method, member_id, outcome, reason, detail, attendance_id, user_id, test)
          SELECT id, at, method, member_id, outcome, reason, detail, attendance_id, user_id, test FROM access_events;
        DROP TABLE access_events;
        ALTER TABLE access_events_new RENAME TO access_events;
        CREATE INDEX idx_access_at ON access_events(at);
        CREATE INDEX idx_access_member ON access_events(member_id, at);

        -- A face code is a list of numbers worked out in the browser from the camera
        -- picture; the picture itself is never sent or kept. Encrypted like fingerprints.
        CREATE TABLE face_enrollments (
          id              INTEGER PRIMARY KEY,
          member_id       TEXT NOT NULL REFERENCES members(member_id) ON DELETE CASCADE ON UPDATE CASCADE,
          descriptor_enc  BLOB,
          model           TEXT NOT NULL,
          samples         INTEGER NOT NULL,
          consent_version TEXT NOT NULL,
          consent_at      TEXT NOT NULL,
          enrolled_at     TEXT NOT NULL,
          enrolled_by     INTEGER NOT NULL REFERENCES users(id),
          revoked_at      TEXT,
          revoked_by      INTEGER REFERENCES users(id),
          revoked_reason  TEXT,
          CHECK ((revoked_at IS NULL) = (descriptor_enc IS NOT NULL))
        );
        CREATE UNIQUE INDEX ux_face_live ON face_enrollments(member_id) WHERE revoked_at IS NULL;
      `);
      const after = {
        att: db.prepare('SELECT count(*) n, coalesce(sum(id), 0) s FROM attendances').get(),
        acc: db.prepare('SELECT count(*) n, coalesce(sum(coalesce(attendance_id, 0)), 0) s FROM access_events').get(),
      };
      if (JSON.stringify(before) !== JSON.stringify(after)) throw new Error('Check-in history changed while rebuilding; nothing was changed.');
      const set = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
      for (const [k, v] of Object.entries({
        face_mode: 'off',          // off | on
        face_threshold: '0.62',    // similarity needed to count as the same person (0–1)
        face_margin: '0.06',       // how far ahead of the next-closest member the best match must be
        face_live_check: 'on',     // on | off: the browser's photo/screen check
      })) set.run(k, v);
    },
  },
  {
    version: 9,
    name: 'Unify trainers with members, adding trainer fields and linked user login',
    foreignKeysOff: true,
    up(db) {
      db.exec(`
        ALTER TABLE members ADD COLUMN is_trainer INTEGER NOT NULL DEFAULT 0 CHECK (is_trainer IN (0, 1));
        ALTER TABLE members ADD COLUMN trainer_email TEXT;
        ALTER TABLE members ADD COLUMN trainer_joining_date DATE;
        ALTER TABLE members ADD COLUMN trainer_salary INTEGER CHECK (trainer_salary IS NULL OR trainer_salary >= 0);
        ALTER TABLE members ADD COLUMN trainer_status TEXT CHECK (trainer_status IS NULL OR trainer_status IN ('active', 'inactive'));
        ALTER TABLE members ADD COLUMN user_id INTEGER REFERENCES users(id) ON DELETE SET NULL;
        CREATE UNIQUE INDEX idx_members_user ON members(user_id) WHERE user_id IS NOT NULL;
        CREATE INDEX idx_members_trainer ON members(is_trainer, trainer_status);
      `);

      const existingTrainers = db.prepare('SELECT * FROM trainers').all();
      for (const t of existingTrainers) {
        const match = db.prepare(`SELECT member_id FROM members WHERE lower(trim(name)) = lower(trim(?)) AND phone_number = ? LIMIT 1`).get(t.name, t.phone_number);
        if (match) {
          db.prepare(`UPDATE members SET is_trainer = 1, trainer_email = ?, trainer_joining_date = ?, trainer_salary = ?, trainer_status = ?,
              photo_path = coalesce(photo_path, ?), notes = coalesce(notes, ?), updated_at = coalesce(updated_at, ?)
            WHERE member_id = ?`).run(t.email, t.joining_date, t.salary, t.status, t.photo_path, t.notes, t.updated_at, match.member_id);
          db.prepare('UPDATE trainer_payments SET trainer_id = ? WHERE trainer_id = ?').run(match.member_id, t.trainer_id);
        } else {
          db.prepare(`INSERT INTO members (member_id, name, phone_number, registration_date, expiration_date, status, photo_path, notes, qr_token,
              source, is_trainer, trainer_email, trainer_joining_date, trainer_salary, trainer_status, created_at, updated_at)
            VALUES (?, ?, ?, ?, NULL, 'active', ?, ?, ?, 'app', 1, ?, ?, ?, ?, ?, ?)`)
            .run(t.trainer_id, t.name, t.phone_number, t.joining_date || t.created_at.slice(0, 10), t.photo_path, t.notes,
              randomBytes(16).toString('base64url'), t.email, t.joining_date, t.salary, t.status, t.created_at, t.updated_at);
        }
      }

      db.exec(`
        CREATE TABLE trainer_payments_new (
          id         INTEGER PRIMARY KEY,
          trainer_id TEXT NOT NULL REFERENCES members(member_id) ON DELETE RESTRICT ON UPDATE CASCADE,
          period     TEXT NOT NULL,
          amount     INTEGER NOT NULL CHECK (amount > 0),
          method     TEXT NOT NULL CHECK (method IN ('cash', 'upi', 'card', 'bank', 'other')),
          reference  TEXT,
          paid_at    TEXT NOT NULL,
          note       TEXT,
          created_by INTEGER REFERENCES users(id),
          created_at TEXT NOT NULL
        );
        INSERT INTO trainer_payments_new (id, trainer_id, period, amount, method, reference, paid_at, note, created_by, created_at)
          SELECT id, trainer_id, period, amount, method, reference, paid_at, note, created_by, created_at FROM trainer_payments;
        DROP TABLE trainer_payments;
        ALTER TABLE trainer_payments_new RENAME TO trainer_payments;
        CREATE INDEX idx_tp_trainer ON trainer_payments(trainer_id, period);
        DROP TABLE trainers;
      `);
    },
  },
];

export const LATEST_VERSION = migrations.at(-1).version;

/** Apply every pending migration. Returns the list of versions applied. */
export function migrate(db, { stamp, log = () => {} } = {}) {
  const applied = [];
  let current = db.pragma('user_version', { simple: true });
  for (const m of migrations) {
    if (m.version <= current) continue;
    if (m.foreignKeysOff) db.pragma('foreign_keys = OFF');
    const run = db.transaction(() => {
      m.up(db, { stamp });
      const violations = db.pragma('foreign_key_check');
      if (violations.length) throw new Error(`Migration ${m.version} left ${violations.length} foreign-key violations`);
      db.pragma(`user_version = ${m.version}`);
    });
    try {
      run();
    } finally {
      if (m.foreignKeysOff) db.pragma('foreign_keys = ON');
    }
    log(`Applied migration ${m.version}: ${m.name}`);
    applied.push(m.version);
    current = m.version;
  }
  return applied;
}
