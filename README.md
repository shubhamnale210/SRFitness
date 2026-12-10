# SR Fitness: gym management

Runs on the gym's Windows PC. Members, trainers, memberships, renewals,
payments, receipts, a check-in desk (QR and fingerprint) and attendance, built on the gym's existing
`gym.db` (3,946 members, 172,261 check-ins, 12,583 payments).

| Phase | Status |
|---|---|
| 1. Database audit and migration | Done: see [docs/phase-1-findings.md](docs/phase-1-findings.md) |
| 2. Core: sign-in and roles, dashboard, members, trainers, renewals, payments, receipts | Done |
| 3. Check-in desk: QR, search, Mantra MFS100 fingerprint, spoken results, attendance reports | Built and tested in software. **Fingerprint not yet tested on the gym’s scanner**: see [docs/fingerprint.md](docs/fingerprint.md) |
| 3b. Face recognition check-in (webcam), with consent, encrypted face codes and search as the backup | Built and tested with a simulated camera. **Not yet tested on the gym’s webcam**: see [docs/face.md](docs/face.md) |
| 4. WhatsApp reminders and opt-in, daily backups | Built and tested in software. Click-to-send works now; **the Cloud API hasn’t sent a real message yet**: see [docs/whatsapp.md](docs/whatsapp.md) |
| 5. QA and documentation | Done in software: see [docs/qa-report.md](docs/qa-report.md). **On-site checks still to do on the gym PC:** [docs/go-live-checklist.md](docs/go-live-checklist.md) |

> **Privacy.** This repository is public. Never commit `gym.db`, anything in
> `data/`, or exports. `.gitignore` blocks them; don't override it.

## Guides

- [Windows PC setup, step by step](docs/windows-setup.md): installing on the gym PC, from Node.js to switch-over day.
- [Front desk guide](docs/staff-guide.md): for staff, in plain language.
- [Go-live checklist](docs/go-live-checklist.md): for installation day on the gym PC.
- [Face recognition](docs/face.md), [Fingerprint](docs/fingerprint.md), [WhatsApp](docs/whatsapp.md), [QA report](docs/qa-report.md), [Phase 1 data findings](docs/phase-1-findings.md).

## Install on the gym PC (Windows 10/11)

1. Install **Node.js 22 LTS** from nodejs.org (tick “Automatically install the necessary tools” if asked).
2. Download this repository and unzip it, e.g. to `C:\SRFitness`.
3. Open **PowerShell** in that folder and run:

   ```powershell
   npm install
   ```

4. Close the old gym app, then import the current database (the original file is only read, never changed):

   ```powershell
   npm run import -- "C:\path\to\gym.db"
   ```

   The import backs up the source (checking its SHA-256), migrates a copy,
   checks every row against the source, and installs it as
   `data\srfitness.db` only if every check passes. It prints each check.

5. Start the app:

   ```powershell
   npm start
   ```

6. Open **http://localhost:3000** on the same PC. The first visit asks you to
   create the owner account; this only works on the PC itself.

7. **Run silently in the background & auto-start** (recommended, so backups and reminders run without keeping a black window open):
   double-click `scripts\install-startup-windows.bat` once. It imports `gym.db`
   (if needed), registers a Windows Task Scheduler job (`SRFitnessServer`) so
   the server runs silently in the background at every sign-in (logging to
   `data\logs\server.log`), creates an **SR Fitness** shortcut on the Desktop,
   and opens the check-in desk.
   - Daily desk use: open the **SR Fitness** Desktop shortcut (`scripts\start-windows.bat`).
   - One-click update after new features are pushed: double-click `scripts\update-windows.bat`
     (backs up `data\srfitness.db`, pulls from GitHub, migrates the DB, and restarts the background server).
   - Database import, restore, or password reset: double-click `scripts\manage-windows.bat`.

### Switch-over day

If the old app was used after you first imported, run `scripts\manage-windows.bat`
and choose **6. Re-import gym.db**, or run `npm run import -- "C:\path\to\gym.db" --replace`.
The existing `data\srfitness.db` is backed up first. Re-importing is refused once anyone
has registered members or recorded payments in the new app, because those
would be lost.

## Daily use

- **Register member:** name, mobile, plan, payment: one form. Part payments
  leave a balance that shows under **Payment due**.
- **Renew:** the new period starts the day after the current expiry, whether
  early or late (owner's rule). If that would end before today, the screen
  warns you; the owner can set another start date with a reason.
- **UPI:** record only after seeing the money arrive, and enter the UTR.
- **Mistakes:** the owner reverses a wrong payment (the original stays on
  record); money given back is a separate **refund**. Nothing financial is
  ever edited or deleted.
- **Archive** hides a member and keeps their history. Members with no
  check-in, payment or valid membership for 6 months (setting) are archived
  automatically once a day, unless they owe money. The owner can **erase**
  archived members' personal details in bulk (Archive page): payments and
  check-ins stay as "Deleted member", so totals don't change. Members with
  any payments or visits can't be deleted outright.
- **Data review** (owner) lists problems found in the imported data, for you
  to check one by one. Nothing was changed automatically.
- Press **/** anywhere to search members.
- **Check-in desk:** leave it open on the front-desk PC. A USB QR scanner types
  into the box by itself; the camera button scans QR codes too; you can also
  type a name, phone or member ID. The result is shown in large colour with
  an icon and spoken aloud: **“Access granted”**, **“Membership expired”** or
  **“Access denied”**. Press **Turn on sound** once when you open the desk.
- **Expired members** are stopped. Staff can let them in with a reason (for
  example “paying today”); the reason and their name are recorded.
- A second scan within 10 minutes still says “Access granted” but isn’t counted
  as another visit.
- **Fingerprint:** see [docs/fingerprint.md](docs/fingerprint.md). Enrolment
  needs the member’s consent; QR stays available to everyone.
- **Attendance → Access log** lists every attempt, including people turned
  away and scanner problems.
- **WhatsApp** (menu): reminders before and after expiry and for money owed,
  only to members who agreed. With click-to-send, press **Open in WhatsApp**,
  send, then **Mark as sent**. To collect agreement, use **Ask members for
  permission** (each member is asked once) and record their YES/NO reply. If
  a member replies STOP, press **Record: stop reminders** on their profile.
  Details: [docs/whatsapp.md](docs/whatsapp.md).

## Roles

| | Owner | Staff |
|---|---|---|
| Register, edit, renew members; take payments; print receipts | ✓ | ✓ |
| Archive members, reissue QR codes | ✓ | ✓ |
| Check-in desk, expired-member override with reason, fingerprint enrolment and deletion | ✓ | ✓ |
| WhatsApp messages: prepare, send, record replies | ✓ | ✓ |
| Correct expiry dates, renewal start date override | ✓ | |
| Reverse payments, refunds, permanent delete | ✓ | |
| Trainers, staff accounts, backups, settings (fingerprint, announcements, WhatsApp) and plans, data review, CSV exports, change history | ✓ | |

Every change is recorded in **Settings → Change history**.

## Backups

- **Automatic:** every day after 22:00 (setting), while the app is running,
  a full copy of the database is saved in `data\backups\daily`, checked, and
  kept for 30 days. If the PC was off, a copy is made soon after the app
  starts. The dashboard warns the owner if there’s been no backup for two
  days, or if one failed.
- **Off the PC:** in **Settings → Backups**, give a second folder: a USB
  drive or a Google Drive or OneDrive folder. Each copy goes there too. A
  backup that only lives on the same PC doesn’t protect against a dead disk
  or theft.
- **Now:** **Backups → Back up now** (owner).
- `data\biometric.key` unlocks the stored fingerprints, and
  `data\whatsapp.token` holds the WhatsApp Cloud API key. Keep a copy of
  `biometric.key` **separately** from database backups (for example on a
  different USB drive). If it is lost, nothing else is affected: members just
  enrol their finger again.
- When a new version of the app changes the database, it saves a full copy in
  `data\backups` before changing anything.

### Restoring a backup

1. Close the app (close its black window).
2. Rename `data\srfitness.db` to `srfitness.db.broken`, and delete
   `srfitness.db-wal` and `srfitness.db-shm` if present.
3. Copy the backup you want, for example
   `data\backups\daily\srfitness-2026-12-05-22-05.db`, to `data\srfitness.db`.
4. Start the app. Anything entered after that backup was made is not in it.

## Troubleshooting

| Problem | Fix |
|---|---|
| “Database not found” | Run the import (step 4). |
| “gym.db-wal exists: close the old app” | The old app still has the database open. Close it and retry. |
| Forgot the owner password | Stop the app, run `npm run create-owner -- owner "Owner Name"`, enter a new password. |
| Staff account locked | Wait 15 minutes, or the owner sets a new password in Staff accounts. |
| Port 3000 in use | `$env:PORT=3001; npm start` |
| No sound at the desk | Press **Turn on sound**, check the PC volume, and in Windows Settings → Time & language → Speech, add an English (India) voice. |
| “Can’t reach the Mantra MFS100 Client Service” | Run `npm run check-scanner` and follow its advice. See [docs/fingerprint.md](docs/fingerprint.md#if-something-goes-wrong). Use QR or search meanwhile. |

## For developers

```bash
npm test                         # 61 tests: rules, import, HTTP, check-in, fingerprint, WhatsApp, backups, security
npm run upgrade                  # back up, then apply new migrations (also done on start)
npm run audit-db -- path/to/gym.db   # read-only audit report into data/reports/
npm run dev                      # restart on file changes
```

Node 22, Fastify, better-sqlite3, server-rendered HTML with a small
progressive-enhancement script; every form works without JavaScript.
Times are IST (Asia/Kolkata), stored in the old system's format.
Money is whole rupees. Accessibility target: WCAG 2.2 AA (axe-core checked on
39 pages, zero violations; no sideways scrolling at 320 px).
