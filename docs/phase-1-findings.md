# Phase 1: database audit, migration plan and architecture

Audited 2026-12-05 against the supplied `gym.db`
(SHA-256 `acff49ab0cbe3e114b106286010f57d18e6e72d1e3f324147122792a9519e529`).
The original file was not modified. A checksum-verified copy is in `data/backups/`.

This document uses aggregate counts only. The full report with member IDs is
produced by `node scripts/audit-db.mjs <path-to-gym.db>` into `data/reports/`,
which git ignores because it contains personal data. **Never commit `gym.db`
or anything in `data/`: this repository is public.**

---

## 1. Existing schema

```sql
CREATE TABLE members (
  member_id VARCHAR(20) NOT NULL,       -- 'mem' + 8 hex chars, e.g. mem0014951a
  name VARCHAR(100) NOT NULL,
  phone_number VARCHAR(10) NOT NULL,
  registration_date DATE,               -- 'YYYY-MM-DD'
  expiration_date DATE,                 -- 'YYYY-MM-DD'
  PRIMARY KEY (member_id),
  CONSTRAINT _name_phone_uc UNIQUE (name, phone_number)
);
CREATE TABLE attendances (
  id INTEGER NOT NULL,
  member_id INTEGER NOT NULL,           -- declared INTEGER, stores TEXT
  check_in DATETIME,                    -- 'YYYY-MM-DD HH:MM:SS.ffffff', IST
  PRIMARY KEY (id),
  FOREIGN KEY(member_id) REFERENCES members (member_id) ON DELETE CASCADE
);
CREATE TABLE transactions (
  id INTEGER NOT NULL,
  member_id INTEGER NOT NULL,           -- declared INTEGER, stores TEXT
  amount INTEGER NOT NULL,              -- whole rupees; 9 rows hold ''
  membership_plan INTEGER,              -- mostly months; 29 rows hold text
  payment_method VARCHAR(6),            -- 'Online' or 'Cash'
  expiration_date DATE,                 -- expiry this payment set
  timestamp DATETIME,                   -- IST
  PRIMARY KEY (id),
  FOREIGN KEY(member_id) REFERENCES members (member_id) ON DELETE CASCADE
);
```

| Table | Rows | Range |
|---|---|---|
| members | 3,946 | registered 2023-11-01 → 2026-08-26 |
| attendances | 172,261 | 2023-08-12 → 2026-08-29 |
| transactions | 12,583 | 2023-11-01 → 2026-08-27, total ₹64,08,754 |

`PRAGMA integrity_check`: ok. `PRAGMA foreign_key_check`: 0 violations.

## 2. Findings

Severity: **High** = affects money, entry decisions or data safety. **Medium** =
needs review before go-live. **Low** = cleanup.

### High

1. **The data stops on 29 Aug 2026, about 14 weeks ago.** By that date 300
   members were active; by today's date only 3 are. If the gym kept
   recording entries and payments elsewhere since then, the new system would
   wrongly block almost everyone at the door. *Needs a decision (Q1).*
2. **`ON DELETE CASCADE` on both history tables.** Deleting one member
   silently deletes all their payments and check-ins. SQLite cannot change a
   foreign key in place, so both tables must be rebuilt (IDs kept) with
   `ON DELETE RESTRICT`.
3. **Rows are missing from the ID sequences:** 12,297 attendance IDs and 1,203
   transaction IDs. This fits rows being deleted in the past, possibly by the
   cascade above. They can't be recovered from this file. Reported, not
   guessed at.
4. **Member ID type mismatch.** `members.member_id` is text; the two
   `member_id` references are declared `INTEGER` but every row stores text.
   Joins work today (0 orphans either way), but the declaration is wrong and
   unindexed: one membership check took over 2 minutes without an index.
5. **No record of fee, discount or balance.** Each transaction holds only the
   amount paid. Historic outstanding dues can't be calculated, so they will
   show as "unknown (legacy)" rather than ₹0. New payments will record dues
   properly.
6. **No WhatsApp consent on record** for any existing member. Reminders can go
   only to members who opt in. *Needs a decision (Q5).*

### Medium

7. **The plan code is mostly months but not always.**

   | Code | Rows | Usual amount | Likely meaning |
   |---|---|---|---|
   | 1 | 12,356 | ₹500 | 1 month |
   | 2 | 24 | ₹1,000 | 2 months |
   | 3 | 124 | ₹1,000–1,500 | 3 months |
   | 6 | 15 | ₹2,500 | 6 months |
   | 12 | 3 | ₹5,000 | 12 months |
   | 15, 7, `7day`, `10 day`, `1 week` | 12 | ₹250 | days, not months |
   | `1month` | 2 | ₹500 | 1 month |
   | 0, blank, 11, 19, 500 | 47 | various | unclear |

   The raw value will be kept; a normalised plan is stored alongside.
   *Needs confirmation (Q2).*
8. **Renewal history is mixed.** Of 8,554 monthly renewals, 4,480 continued
   from the old expiry (your stated policy), 1,779 started from the payment
   date, and 2,295 match neither. The new rule applies only to new renewals.
   History is not rewritten.
9. **739 transactions set an expiry date earlier than the date they were
   paid.** Kept as recorded; flagged for review.
10. **31 members' current expiry is earlier than their latest payment's
    expiry.** Neither value will be overwritten; both are shown and the owner
    picks one.
11. **The old system went live on 2023-11-01.** 1,065 transactions were
    bulk-entered in four minutes that evening, and 553 members carry that date
    as their registration date. Their real joining dates are unknown and will
    be labelled "on or before 1 Nov 2023".
12. **Attendance predates payments.** 10,321 check-ins happened before the
    member's first recorded payment, and 50 members have check-ins but no
    payments at all. Probably attendance from before the cutover.
13. **17,824 check-ins fall on a day no recorded payment covered.** Either
    entry wasn't enforced or payments are missing. Kept as history; useful
    context for the new entry policy.
14. **Possible duplicate members:** 116 groups sharing a phone number, 2 pairs
    with the same name and phone differing only in letter case, and many
    shared common names (not necessarily duplicates). Listed for review,
    nothing merged.
15. **9 transactions have a blank amount** and 21 are ₹0 (18 of them with plan
    `0`). Kept and flagged. Totals count them as ₹0 and say so.

### Low

16. **52 invalid phone numbers:** 1 empty, 3 a single digit, 27 with 9
    digits, 18 with 11 digits, 3 with a stray character such as a trailing
    dot. All valid 10-digit numbers start with 6–9. Flagged for correction;
    not invented. These members can't get WhatsApp reminders until fixed.
17. **Names:** 1 blank, 6 with stray digits or notes ("10 to 12"), 2 with
    trailing spaces. Case varies: 3,401 lowercase, 502 uppercase, 43 mixed. Display
    will use title case; stored values are unchanged.
18. **Exact duplicate attendance rows:** 6 pairs (same member, same
    microsecond). Plus 1 repeat entry within 10 minutes. Kept, flagged.
19. **Timestamps** are naive local time (IST, peaks 06–09 and 17–21). This
    will be documented as `Asia/Kolkata` and kept in the same format.
20. `payment_method` `Online` doesn't say UPI versus card or bank. It is kept
    as "Online (legacy)". New entries use UPI, Cash, Card or Bank transfer.

## 3. Migration plan

**Principle: the original file is never edited.** The app runs on a new file,
`data/srfitness.db`, built from a verified copy of `gym.db`. Rolling back means
pointing the app at the backup again.

| Step | What | Reversible |
|---|---|---|
| 0 | Copy `gym.db` → backup, verify SHA-256, `integrity_check` | — |
| 1 | Rebuild `attendances` and `transactions` with `member_id TEXT`, `ON DELETE RESTRICT`, same IDs and values; add indexes on `(member_id, check_in)` and `(member_id, timestamp)` | Down: copy back from backup |
| 2 | Add to `members`: `status`, `archived_at`, `photo_path`, `notes`, `qr_token`, `whatsapp_opt_in` (NULL = unknown), `created_at`, `updated_at`. Existing columns untouched | Down: drop added columns |
| 3 | Add `legacy_*` columns to `transactions` with the raw text of amount and plan; add `plan_months`, `plan_days`, `plan_unknown` derived from them | Down: drop |
| 4 | New tables: `users`, `sessions`, `audit_log`, `settings`, `plans`, `memberships`, `payments`, `receipts`, `trainers`, `trainer_payments`, `biometric_enrollments`, `consents`, `notification_templates`, `notification_log`, `attendance_overrides`, `data_issues` | Down: drop |
| 5 | Backfill `memberships` and `payments` from each legacy transaction, linked by its original ID. Legacy rows get `balance = NULL` (unknown) and `source = 'legacy'` | Down: delete `source='legacy'` rows |
| 6 | Generate a random QR token for every member | Down: null the column |
| 7 | Load every finding above into `data_issues` for the owner to resolve in the app | Down: delete |
| 8 | Verify: row counts equal (3,946 / 172,261 / 12,583); every original ID present; sum of amounts = ₹64,08,754; `foreign_key_check` = 0; every legacy transaction has exactly one payment | Fails → stop, no switch-over |

Migrations are numbered SQL files tracked by `PRAGMA user_version`, each run
in one transaction. They can be run again safely: a migration already applied
is skipped.

**Outstanding dues** = sum of (amount due − amount paid − refunds) over
non-legacy memberships only. Legacy dues show as "unknown". Refunds and
reversals are separate rows with negative amounts, never edits.

**Renewal rule (from your answers):** the new period always starts the day
after the current expiry, whether renewing early or late. Late renewals
therefore don't recover the missed days. The renewal screen will show the
resulting dates before saving, so staff can tell the member.

## 4. Architecture (runs on the gym's Windows PC)

```
 Reception PC (Windows 10/11)
 ┌──────────────────────────────────────────────────────┐
 │  Browser  ──https://localhost:8443──▶  SRFitness server │
 │  (React UI, camera QR scan)          Node 22 + Fastify │
 │                                      better-sqlite3    │
 │                                      data/srfitness.db │
 │                                      scheduler (jobs)  │
 │                                           │            │
 │              localhost only ◀─────────────┘            │
 │  Fingerprint bridge (Mantra MFS100 SDK / client service)│
 │  ── USB ── MFS100 V54 scanner                          │
 └──────────────────────────────────────────────────────┘
        │ outbound HTTPS only
        ▼
   WhatsApp Business API provider
```

- **Server:** Node.js 22 LTS, Fastify, `better-sqlite3` (WAL mode,
  transactions, parameterised queries only), Zod validation. Binds to
  `localhost` by default. Phones and tablets on the gym Wi-Fi need it opened
  to the LAN with a local certificate; that's optional.
- **UI:** server-rendered HTML with a small script for shortcuts and live
  totals. *(Changed from the React + Vite plan during Phase 2: every form
  works without JavaScript, and there's no build step on the gym PC.)* Sidebar on
  desktop, bottom navigation on mobile. Keyboard-first reception flows. WCAG
  2.2 AA: 4.5:1 text contrast, visible focus, 44 px touch targets, labelled
  fields with errors beside them, reduced motion respected.
- **Auth:** Owner and Staff roles. scrypt passwords (no native build needed on Windows), server-side sessions,
  httpOnly SameSite cookies, CSRF tokens, lock-out after repeated failures.
  Every API route checks the role.
- **QR:** each member gets a random 128-bit token, encoded alone in the QR
  code. Tokens can be revoked and reissued. Scanning uses the browser camera
  (`BarcodeDetector` with a JS fallback) or a USB QR scanner, which types
  like a keyboard.
- **Fingerprint:** browsers can't reach USB scanners. A small local bridge
  will use Mantra's official MFS100 SDK or client service for capture,
  quality checks and template matching. Templates are encrypted at rest
  (AES-256-GCM, key held outside the database), no raw images are kept, and
  consent is recorded. The exact SDK calls will be checked against Mantra's
  official documentation in Phase 3. **It can only be confirmed working on
  your PC with the scanner;** I'll ship a clearly labelled test mode until
  then.
- **WhatsApp:** a provider adapter (e.g. Meta Cloud API directly, or an Indian
  BSP such as Gupshup or Interakt). It needs approved templates. Until
  credentials are entered it runs in test mode, logs "NOT SENT" and says so
  on screen.
- **Backups:** nightly SQLite online backup to a second folder or USB drive,
  keeping 30 copies, plus restore instructions.
- **Install:** one PowerShell script that installs Node, the app and a
  Windows service so it starts at boot.

## 5. Decisions needed before Phase 2

| # | Question | Why it matters |
|---|---|---|
| Q1 | Has the gym recorded entries or payments since 29 Aug 2026? If the old app is still in use, send a fresh `gym.db` export on switch-over day. | Otherwise almost every member shows as expired. |
| Q2 | Confirm the plan codes in finding 7 and send the **current** price list (duration → fee). | Plans and renewal amounts. |
| Q3 | Which entry policy for expired members: block with owner/staff override and reason (recommended), or a grace period of N days? | Door check behaviour. |
| Q4 | What does `Online` mean in old records: UPI, or any non-cash method? | Labels in reports. |
| Q5 | How will you collect WhatsApp opt-in from existing members: a tick box at the desk, or a one-time opt-in message? | Legal and template rules. |
| Q6 | Gym details for receipts: name, address, phone, GSTIN if registered. | Receipts. |

## 6. Decisions recorded (2026-12-05)

- Runs on the gym's Windows PC.
- Renewal: the new period starts the day after the current expiry, early or late.
- Expired members: blocked at entry, with an owner or staff override and a recorded reason.
- Legacy `Online` = any non-cash method.
- WhatsApp: one-time opt-in message (to confirm against WhatsApp policy in Phase 4).
- Plans: Monthly ₹500, Quarterly ₹1,500, Half-yearly ₹2,500, Yearly ₹5,000.
- Still open: Q1 (activity since 29 Aug 2026) and Q6 (receipt details).
