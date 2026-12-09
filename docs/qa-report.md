# QA report: Phase 5

Date: 5 December 2026. Version 0.5.0.
Tested in a Linux cloud environment with Chromium, against a fresh import of
the gym’s real `gym.db`. **Not yet tested on the gym’s Windows PC, the
MFS100 scanner, a USB QR scanner, a receipt printer, or the real WhatsApp
Cloud API.** Those checks are in [go-live-checklist.md](go-live-checklist.md).

## Summary

| Area | Result |
|---|---|
| Data import from `gym.db` | **Pass.** All 12 checks: every member, check-in and payment row identical; ₹64,08,754 reconciled; 0 foreign-key problems; integrity ok. 1,222 items listed for owner review, none changed. |
| Automated tests | **61 pass, 0 fail**: business rules, import, HTTP flows, check-in, fingerprint (test mode and simulated Mantra service), WhatsApp, backups, scheduler, access control, CSRF, escaping. |
| End-to-end in a browser | **Pass.** First-run owner setup, staff account, register with part payment, receipt (HTML, print view, PDF), pay the balance by UPI, check-in with spoken result, WhatsApp reminders, backup, data review. |
| Without JavaScript | **Pass.** Register, check-in by search, and renew all work. |
| Accessibility (WCAG 2.2 AA) | **Pass.** axe-core found 0 violations on 39 pages. Keyboard focus visible on every control. No sideways scrolling at 320 px wide (WCAG 1.4.10) on 21 pages checked. Forced-colours mode checked on the check-in desk. |
| Security | **Pass.** See below. |
| Performance (real data, 3,946 members, 172,000+ check-ins) | Pages load in 12–70 ms. 40 check-in searches at once: all done in 0.13 s. 20 dashboards at once: all done in 0.55 s. |
| Dependencies | `npm audit`: 0 known vulnerabilities. An unused library (zod) was removed. |

## Bugs found and fixed in this phase

1. **“Take payment” from the check-in desk went nowhere.** The link didn’t
   say which membership period, so the page sent staff back to the profile.
   It now opens the oldest period with money owed. A regression test was added.
2. **Pages were wider than small phone screens** (dashboard, member profile,
   payment, member attendance, backups) at 320 px. Grids now shrink to fit,
   long file paths wrap, and the payment-method table scrolls inside its box.
3. **Windows: the database audit script built a wrong path** (`/C:/…`).
   Fixed.
4. **Windows: the command-line tools might not start** if the drive letter’s
   case differed (`c:\` and `C:\`). All entry points now share one check
   that compares real paths and ignores case on Windows.
5. **Photos were saved relative to the folder the app was started from.** A
   shortcut with a different “Start in” folder would have put them
   somewhere else. They now always go in the app’s `data\photos`.

## Security checks

- Every page (49 GET routes) sends a signed-out visitor to sign in. Staff
  get “not allowed” on all owner pages: trainers, staff, settings, data
  review, change history, backups, exports, deletes, refunds, reversals.
- Every form (38 POST routes) is refused without the security token, and
  when sent from another website. Nothing changes when refused.
- A member name containing HTML is shown as plain text on every screen,
  including the check-in result, WhatsApp queue, member card and receipts.
- Content Security Policy allows scripts and styles only from the app itself
  (no inline code). Pages can’t be framed. Cookies are HttpOnly and
  SameSite=Strict. Pages aren’t cached.
- SQL: every value is passed as a parameter. The only text built into
  queries comes from fixed lists in the code (sort columns, filters).
- Passwords are hashed with scrypt; 5 wrong attempts lock the account for 15
  minutes. The first owner can only be created from the gym PC itself.
- Fingerprint templates are encrypted (AES-256-GCM) with a key kept outside
  the database. The WhatsApp access token is kept in a file and never shown.
  Neither appears in logs, exports, the change history or backups.
- The database can’t be downloaded through the browser.

## Known limits (by design or not yet verifiable)

- **Hardware:** the MFS100 fingerprint path follows Mantra’s published
  helper script, but Mantra’s Client Service manual link is broken. It must
  pass the on-device checklist in [fingerprint.md](fingerprint.md) before
  members rely on it.
- **Windows:** file permissions set by the app (owner-only key files) don’t
  apply on Windows. Protect the PC with a Windows password, and BitLocker if
  available.
- **WhatsApp Cloud API:** tested against a simulated server only. Delivery
  reports aren’t collected (they need a public web address).
- **Scheduled jobs** run only while the app is running. Start it
  automatically (see the README).
- **One PC.** The app listens only on the gym PC itself. Using it from a
  phone or tablet over Wi-Fi would need `HOST=0.0.0.0` plus HTTPS, which is
  not set up. Ask before doing this.
- **Data issues:** 1,222 imported records are flagged for review (31 high).
  They are shown as found; nothing was guessed.
- In automated keyboard checks, date fields were flagged as having no focus
  ring. Visual inspection shows a 3 px blue ring: Chrome moves focus into
  the day/month/year parts, which the checker can’t see.

## How to repeat these checks

```bash
npm test
npm audit --omit=dev
npm run import -- path/to/gym.db --out /tmp/check.db
```

The browser sweep scripts used here (Playwright with axe-core) are not part
of the app. The go-live checklist repeats the important checks by hand on
the gym PC.
