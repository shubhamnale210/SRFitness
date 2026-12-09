# Go-live checklist (on the gym PC)

Do this with the owner present. It takes about 2 hours. Tick each box and
write down anything that doesn’t match. Keep the old app untouched until
step 9 is done.

## 1. PC preparation

- [ ] Windows 10 or 11, signed in with an account that has a **password**.
- [ ] BitLocker turned on, if this Windows edition has it (Settings → Privacy
      & security → Device encryption).
- [ ] PC set not to sleep while the gym is open (Settings → System → Power).
- [ ] Speakers connected and volume up. In Settings → Time & language →
      Speech, add an **English (India)** voice if it isn’t there.
- [ ] Node.js 22 LTS installed.

## 2. Install and import

- [ ] App copied to `C:\SRFitness`; `npm install` finishes without errors.
- [ ] Old gym app closed. `npm run import -- "C:\path\to\gym.db"` prints
      **12 PASS** lines and “Installed”.
- [ ] `npm test` shows 0 failures on this PC.

## 3. First start

- [ ] Double-click `scripts\start-windows.bat`. A black window opens and the
      browser opens the check-in desk.
- [ ] Create the owner account (first visit). Write the password somewhere
      safe, not on the PC.
- [ ] Add a staff account for each person at the desk. Sign in as staff
      once to confirm they can’t see Settings.
- [ ] Settings → gym phone number and GSTIN (if registered). Check the
      address.
- [ ] Put a shortcut to `start-windows.bat` in the Startup folder (Win + R →
      `shell:startup`). Restart the PC and confirm the app starts by itself.

## 4. Check-in desk

- [ ] Print a member card for a test member (Members → member → Print
      member card).
- [ ] **USB QR scanner:** click in the box, scan the card. You should see
      “Access granted” and hear it.
- [ ] **Camera**: holding the same card up to the desk camera checks the member in.
- [ ] Expired member: the result says “Membership expired” out loud; “Let
      them in anyway” asks for a reason.
- [ ] Unknown card or a replaced QR code: “Access denied”.
- [ ] Search by name and by phone number works.

## 5. Fingerprint (MFS100)

- [ ] Follow **all 12 steps** in [fingerprint.md](fingerprint.md) and record
      the results there. Until they pass, leave fingerprint set to **Off**.
- [ ] Copy `data\biometric.key` to a USB drive kept **separately** from
      database backups.

## 6. Payments and receipts

- [ ] Register a test member with a part payment; open the receipt; print
      it. Check the gym name, address, phone and receipt number.
- [ ] Download the PDF receipt and open it.
- [ ] Pay the balance by UPI with a UTR number. The outstanding amount goes
      to ₹0.
- [ ] Owner: reverse that test payment. The original stays, marked reversed.

## 7. WhatsApp

- [ ] Settings → WhatsApp → **Click to send**. WhatsApp Desktop or WhatsApp Web
      is signed in with the gym’s number on this PC.
- [ ] Record the owner as agreeing; set their test membership to expire in
      2 days; WhatsApp → Prepare today’s reminders now → Open in WhatsApp →
      send → Mark as sent. The owner’s phone receives it.
- [ ] Optional, Cloud API: do “First real test” in [whatsapp.md](whatsapp.md).

## 8. Backups and restore drill

- [ ] Settings → Backups → second folder (USB drive or Google Drive/OneDrive
      folder). Backups → Back up now → “Backup saved and checked”, and the
      file appears in the second folder.
- [ ] **Restore drill:** stop the app, restore yesterday’s or today’s backup
      using the README steps, start the app, and check the latest member is
      there. Then put the real database back.
- [ ] The next morning: the dashboard shows no backup warning.

## 9. Switch-over day

- [ ] At closing time, close the old app and re-import with `--replace`
      (see README). The import refuses if anything was entered in the new
      app since; in that case stop and call the developer.
- [ ] Archive the test members.
- [ ] Expect the first start to archive every member inactive for 6 months
      (about 3,200 with today’s data). Check the **Archive** page, and the
      setting under Settings → Archiving inactive members.
- [ ] Owner works through the **Data review** list over the following weeks
      (31 high-priority items first).
- [ ] Keep the old app and the original `gym.db` (read-only, untouched) for
      at least 3 months.

## 10. Staff training (30 minutes)

- [ ] Walk each staff member through [staff-guide.md](staff-guide.md):
      check-in, override, register, renew, take payment, WhatsApp queue.

Signed off by: ____________________   Date: ____________
