# Setting up SR Fitness on the gym’s Windows PC

A step-by-step guide for installation day. Allow about **3 hours**, with the
owner present. Do the parts in order. Each step ends with a **Check** so you
know it worked before moving on.

> **Keep the old system running** until Part 12 (switch-over day). Nothing in
> this guide changes or deletes the old `gym.db`.

---

## What you need

- [ ] The gym PC: **Windows 10 or 11, 64-bit**, signed in with an account
      that has a password and administrator rights.
- [ ] Internet on the PC (for installing; the app itself works offline).
- [ ] The current **`gym.db`** from the old system.
- [ ] **Two USB pen drives**: one for daily backups, one only for the
      fingerprint key.
- [ ] The **Mantra MFS100** fingerprint scanner (optional on day one).
- [ ] A **USB QR scanner** (optional; the laptop camera or name search also
      work), speakers, and the receipt printer.

---

## Part 1: Prepare Windows (15 minutes)

1. **Password:** Settings → Accounts → Sign-in options. The Windows account
   must have a password, because the app holds member phone numbers.
2. **Encryption:** Settings → Privacy & security → **Device encryption** (or
   search “BitLocker”). Turn it on if your Windows edition has it.
3. **No sleep while open:** Settings → System → Power → Screen and sleep →
   set **“When plugged in, put my device to sleep after”** to **Never**.
4. **Indian English voice** (for “Access granted” announcements): Settings →
   Time & language → Speech → **Add voices** → English (India).
5. **Date and time:** Settings → Time & language → Date & time → time zone
   **(UTC+05:30) Chennai, Kolkata, Mumbai, New Delhi**, “Set time
   automatically” on.

**Check:** the clock in the taskbar shows the right Indian time.

---

## Part 2: Install Node.js 22 (10 minutes)

The app runs on Node.js. **It must be version 22.** Version 20 crashes during
the import.

1. Open **https://nodejs.org** and download **Node.js 22 LTS**, Windows
   Installer (.msi), 64-bit.
2. Run it and accept the defaults. If it offers **“Automatically install the
   necessary tools”**, tick it.
3. Open **Command Prompt** (press the Windows key, type `cmd`, press Enter)
   and type:

   ```bat
   node -v
   ```

**Check:** it shows `v22.` followed by more numbers. If it shows `v20` or
another version, uninstall that Node.js from Settings → Apps, then install 22
again and open a **new** Command Prompt.

> Use **Command Prompt** for every command in this guide, not PowerShell.
> PowerShell can refuse to run `npm` with “running scripts is disabled”.

---

## Part 3: Download the app (10 minutes)

1. In the browser, open
   **https://github.com/sharadsonkarwork/SRFitness/tree/claude/exciting-noether-fpjjtf**
2. Click the green **Code** button → **Download ZIP**.
3. In Downloads, **right-click the ZIP → Properties**. If there is an
   **Unblock** tick box at the bottom, tick it and press OK. (This stops
   Windows warning about the start file later.)
4. Right-click the ZIP → **Extract All…** → extract to `C:\`.
5. Rename the extracted folder (it has a long name like
   `SRFitness-claude-exciting-noether-fpjjtf`) to **`SRFitness`**.

**Check:** the file `C:\SRFitness\package.json` exists. If it is one folder
deeper (`C:\SRFitness\SRFitness\package.json`), move the inner folder’s
contents up one level.

---

## Part 4: Install the app’s libraries (5 minutes)

In Command Prompt, run these one at a time:

```bat
cd /d C:\SRFitness
```

```bat
npm install
```

**Check:** it ends without the word `ERR!`. Warnings (`WARN`) are fine.

If you see an error mentioning **better-sqlite3** or **node-gyp**, Node.js
isn’t version 22: go back to Part 2, then delete the folder
`C:\SRFitness\node_modules` and run `npm install` again.

---

## Part 5: Import the gym’s data (10 minutes)

1. **Close the old gym software completely**, so it isn’t using `gym.db`.
2. Make a folder **`C:\GymArchive`** and copy `gym.db` into it. (Copy it,
   don’t move it: the old software still needs its own.)
3. In Command Prompt:

   ```bat
   cd /d C:\SRFitness
   ```

   ```bat
   npm run import -- "C:\GymArchive\gym.db"
   ```

**Check:** it prints **12 lines starting with PASS** and ends with
“Installed”. The app’s own database is now `C:\SRFitness\data\srfitness.db`.
Your `gym.db` was only read.

| If it says | Do this |
|---|---|
| `gym.db-wal exists: close the old app` | The old software is still open. Close it (check the system tray too) and run the import again. |
| Any line starting with `FAIL` | Nothing was installed. Take a photo of the screen and send it to the developer. |

---

## Part 6: First start and owner account (10 minutes)

1. In Command Prompt:

   ```bat
   npm start
   ```

   It says **“SR Fitness is running at http://127.0.0.1:3000”**. Leave this
   window open.
2. If **Windows Firewall** asks about Node.js, click **Cancel** (or untick
   both boxes). The app only works on this PC and doesn’t need the network.
3. Open the browser and go to **http://localhost:3000**.
4. Create the **owner account**: your name, a username, and a long password
   (three or four words is good). Write the password down and keep it **away
   from the PC**.

**Check:** you see the dashboard with your members.

> **Expect fewer members on the dashboard.** On first start, the app
> archives everyone with no check-in, payment or valid membership for 6
> months (about 3,200 members with the current data). Nothing is lost: they
> are listed under **Archive**, and anyone can be restored from their
> profile.

---

## Part 7: Gym settings and accounts (20 minutes)

All under **Settings** (left menu, owner only):

1. **Gym details:** check the name and address, and add the **gym phone
   number** and **GSTIN** (if registered). These print on receipts.
2. **Membership plans:** check the fees: Monthly ₹500, Quarterly ₹1,500,
   Half-yearly ₹2,500, Yearly ₹5,000.
3. **Archiving inactive members:** 6 months is set. Change it, or enter 0
   to turn it off.
4. **WhatsApp:** choose **Click to send** for now. Sign in to **WhatsApp
   Desktop** or **web.whatsapp.com** on this PC with the gym’s number.
5. Press **Save settings**.
6. **Staff accounts** (left menu) → add one account for each person at the
   desk. Never share the owner account.

**Check:** sign out, sign in as a staff member, and confirm **Settings** isn’t
in their menu. Sign back in as owner.

---

## Part 8: Backups (15 minutes)

1. Plug in the **backup USB drive**. Note its letter in File Explorer (for
   example `E:`), and create a folder on it: `E:\SRFitness-backups`.
   A Google Drive or OneDrive folder on the PC also works.
2. **Settings → Backups → “Also copy each backup to this folder”** → type
   `E:\SRFitness-backups` → **Save settings**.
3. **Backups** (left menu) → **Back up now**.

**Check:** it says the backup was saved and checked, and a file
`srfitness-….db` appears in `E:\SRFitness-backups`.

From now on a backup is made **every night after 10 pm** while the app is
running, and kept for 30 days. Leave the USB drive plugged in.

---

## Part 9: Run in the background & start automatically (5 minutes)

1. Double-click `C:\SRFitness\scripts\install-startup-windows.bat`.
2. It registers a Windows Task Scheduler job (`SRFitnessServer`) that runs the
   server silently in the background at every sign-in (with no black window
   to close by accident; logs go to `data\logs\server.log`), creates an
   **SR Fitness** shortcut on the Desktop, and opens the **Check-in desk**.
3. Restart the PC and sign in once to confirm the **SR Fitness** Desktop
   shortcut opens the Check-in desk straight away.

---

## Part 10: Check-in desk, QR scanner and receipts (20 minutes)

1. **Sound:** on the Check-in desk, press **Turn on sound** once. Turn the
   speakers up.
2. **Member card:** Members → open any member → **Print member card**. Print
   it, or keep it on a phone screen.
3. **USB QR scanner:** plug it in. Most work straight away (they act like a
   keyboard). Click in the **QR code, name, member ID or phone** box and scan
   the card.
   - If nothing happens, the scanner may need to be set to “USB keyboard” mode
     with **Enter after each scan**: see its manual (usually a set-up barcode
     to scan).
4. **Desk camera:** plug in a USB webcam facing the member. The Check-in desk
   starts it by itself; allow the camera when Chrome or Edge asks. Hold a
   member card up to it.
5. **Receipt:** register a test member (Members → Register member) with a
   part payment. Open the receipt → **Print**, and also try **Download PDF**.

**Check:**
- [ ] Scanning an active member’s card shows green and says **“Access
      granted”**.
- [ ] An expired member shows amber and says **“Membership expired”**. “Let
      them in anyway” asks for a reason.
- [ ] A made-up code says **“Access denied”**.
- [ ] The receipt shows the gym name, address, phone and receipt number.

---

## Part 11: Fingerprint scanner, Mantra MFS100 (45 minutes)

Skip this part on day one if you like. QR and name search work without it.

1. Plug the MFS100 **directly** into a USB port on the PC (not a hub).
2. From Mantra’s official download page
   (**servico.mantratecapp.com → Drivers**), install:
   - the **MFS100 driver** for Windows 10/11;
   - the **MFS100 Client Service**.

   **Do not install RD Service.** That is for Aadhaar, which the gym doesn’t
   use.
3. Restart the PC. In **Device Manager**, the scanner should appear with no
   yellow warning sign.
4. In SR Fitness: **Settings → Fingerprint scanner → Mantra MFS100**. Leave
   the address as `http://127.0.0.1:8004/mfs100/`. Save.
5. Press **Check the scanner connection**. It should say the scanner was found.
6. Work through the **12-step on-device test** in
   [fingerprint.md](fingerprint.md) with two staff volunteers.
7. **Fingerprint key:** copy `C:\SRFitness\data\biometric.key` to the
   **second** USB drive and keep it somewhere safe, away from the backup
   drive. Without it, members would have to enrol again after a restore.

**Check:** all 12 steps pass. **If any step fails, set the fingerprint
scanner back to Off**, write down the exact message on screen, and send it to
the developer. Members keep using QR meanwhile.

> Fingerprints from the old machine can’t be moved over. Each member enrols
> once on the MFS100 (about 30 seconds) after agreeing to the consent
> statement on screen. Members who don’t want to keep using their QR card.

---

## Part 11b: Face recognition with a webcam (30 minutes, optional)

Skip this on day one if you like.

1. Plug a USB webcam into the desk PC. Put it at face height, with light on
   members’ faces (not a window behind them).
2. In Chrome or Edge, check **Settings → System → Use graphics acceleration
   when available** is on.
3. Open the app as **http://localhost:3000** (the camera only works on this
   address on the desk PC).
4. **Settings → Face recognition →** tick **Use face recognition**. Save.
5. Enrol yourself: Members → your test member → **Enrol face**. Allow the
   camera when the browser asks.
6. Open the Check-in desk and look at the camera.
7. Work through the test in [face.md](face.md) with 3 staff members.

**Check:**
- [ ] An enrolled staff member is recognised and the desk says “Access granted”.
- [ ] Someone not enrolled gets **Face not recognised** and **Search by name
      instead** puts the cursor in the search box.
- [ ] A photo on a phone screen is not accepted.

If anything fails, untick **Use face recognition**; QR and search keep working.

---

## Part 12: Switch-over day

Pick a quiet day. At closing time:

1. Close the old gym software.
2. Copy the **latest** `gym.db` to `C:\GymArchive` again (replace the old
   copy).
3. Close the SR Fitness black window. In Command Prompt:

   ```bat
   cd /d C:\SRFitness
   ```

   ```bat
   npm run import -- "C:\GymArchive\gym.db" --replace
   ```

   This brings in everything recorded in the old system since Part 5. The app
   backs up its current database first.
   - It **refuses** if anyone has registered members or taken payments in
     the new app, because that work would be lost. If that happens, stop
     and contact the developer.
4. Start the app again (double-click the **SR Fitness** shortcut).
5. Archive the test members from Part 10.
6. From tomorrow, use only SR Fitness at the desk.
7. **Keep the old software and the original `gym.db`** untouched for at least
   3 months.

**Check:** the latest member and payment from the old system appear in SR
Fitness.

---

## Part 13: Restore drill (15 minutes, do once)

Practise restoring before you ever need to:

1. Close the SR Fitness black window.
2. In `C:\SRFitness\data`, rename `srfitness.db` to `srfitness.db.keep`.
   Delete `srfitness.db-wal` and `srfitness.db-shm` if they exist.
3. Copy the newest file from `C:\SRFitness\data\backups\daily` into
   `C:\SRFitness\data` and rename it to `srfitness.db`.
4. Start the app and check that the latest member is there.
5. Put the real database back: close the app, delete the restored
   `srfitness.db` (and its `-wal`/`-shm` files), rename `srfitness.db.keep`
   back to `srfitness.db`, and start the app.

---

## Updating the app later

If the app was cloned with Git:

1. Simply double-click **`scripts\update-windows.bat`** (or choose option **1** in **`scripts\manage-windows.bat`**).
2. It automatically stops the background server, saves a pre-update backup in `data\backups\pre-update\`, pulls the latest code without touching `data\`, installs dependencies if `package-lock.json` changed, runs any database migrations, and restarts the background server silently.

If the app was installed from a ZIP without Git, update by replacing code folders while keeping `data\`:

1. Close the SR Fitness black window.
2. Rename `C:\SRFitness` to `C:\SRFitness-old`.
3. Download and extract the new ZIP to `C:\SRFitness` (Part 3).
4. **Move the `data` folder** from `C:\SRFitness-old` into `C:\SRFitness`.
   This folder is the gym’s data: never delete it.
5. In Command Prompt: `cd /d C:\SRFitness`, then `npm install`.
6. Start the app. If the database needs updating, the app backs it up first
   and updates it by itself.
7. When everything works for a week, delete `C:\SRFitness-old`.

---

## Daily routine

| When | What |
|---|---|
| Morning | Turn on the PC and sign in. The app and the Check-in desk open by themselves. Press **Turn on sound**. |
| All day | Keep the Check-in desk open. Minimise the black window; don’t close it. |
| Owner, weekly | Dashboard: no backup warning? **WhatsApp**: anything to send? **Data review**: work through a few items. |
| Night | Leave the PC on until after 10 pm so the backup runs, or it runs next morning. |

---

## If something goes wrong

| Problem | Fix |
|---|---|
| The browser says “can’t reach this page” | The black window was closed. Double-click the **SR Fitness** shortcut. |
| `node` is not recognised | Node.js isn’t installed, or Command Prompt was open during install. Install it (Part 2) and open a new Command Prompt. |
| Running scripts is disabled | You’re in PowerShell. Use Command Prompt instead. |
| “Database not found” | The import didn’t finish. Do Part 5. |
| Port 3000 is already in use | The app is already running in another window. Close the extra one. |
| Forgot the owner password | Close the app. Run `npm run create-owner -- owner "Owner Name"` in `C:\SRFitness` and set a new password. |
| A staff account is locked | Wait 15 minutes, or the owner sets a new password in **Staff accounts**. |
| No sound at the desk | Press **Turn on sound**, check the volume, and add the English (India) voice (Part 1). |
| Dashboard warns “No backup” | Check the USB drive is plugged in, then **Backups → Back up now**. |
| A member says “Access denied, archived” | Open the member → **Restore member** → **Renew**. |
| Can’t reach the Mantra MFS100 Client Service | In Command Prompt in `C:\SRFitness`, run `npm run check-scanner` and follow what it says. The driver alone isn’t enough: the **MFS100 Client Service** must be installed and running. Use QR meanwhile. |

More help: [staff-guide.md](staff-guide.md) (front desk),
[fingerprint.md](fingerprint.md), [whatsapp.md](whatsapp.md),
[go-live-checklist.md](go-live-checklist.md).
