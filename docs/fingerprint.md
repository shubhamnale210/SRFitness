# Fingerprint check-in: Mantra MFS100 V54

**Status: built and tested in software only.** It has not yet been tested with
the gym’s own scanner. Until the on-device checklist below has passed, treat
fingerprint check-in as unproven and keep QR available. QR and name search
work without it.

## How it works

```
MFS100 (USB) ── Mantra MFS100 Client Service (Windows service, 127.0.0.1:8004)
                        ▲
                        │ capture / verify (this PC only)
SR Fitness server (Node, 127.0.0.1:3000) ── check-in desk in the browser
```

- The SR Fitness server talks to Mantra’s **MFS100 Client Service**. The
  browser never sees fingerprint data.
- It does **not** use the Mantra **RD Service**. RD Service is for Aadhaar
  authentication, and Aadhaar is not used for gym attendance.
- Enrolment takes two scans of the same finger. Only Mantra’s **ISO template**
  (a coded description of the ridges) is kept. Images that the service
  returns are thrown away at once and are never stored.
- Templates are encrypted with AES-256-GCM. The key is in
  `data\biometric.key`, outside the database, and each template is bound to
  its member.
- At the desk, the server takes one scan and compares it against each
  enrolled finger in turn (1:N), starting with the members who visited most
  recently, until it finds a match.
- Fingerprints, templates and the scanner serial number never appear in
  QR codes, the access log, the change history or server logs.

## Consent and deletion

- Before enrolling, staff read the consent statement to the member (it is on
  the enrolment screen). The member must agree, and staff tick the box. The
  date and the version of the wording are recorded.
- Members who say no keep using their QR card. Nothing else changes for them.
- **Delete fingerprint** (member profile → Fingerprint) erases the template
  for good. The record that consent was given and later withdrawn is kept.
- Archiving a member deletes their fingerprint automatically.

## Setting up on the gym PC (Windows 10/11)

1. Plug the MFS100 into a USB port, directly, not through a hub.
2. From Mantra’s official download page
   (servico.mantratecapp.com → Drivers), install:
   - the **MFS100 driver** (`MFS100Driver_9.2.0.0.exe` or the Windows 10
     driver);
   - the **MFS100 Client Service** (`MFS100ClientService.exe`).

   Do not install RD Service.
3. Restart the PC. In Device Manager, the scanner should appear without a
   warning sign.
4. In SR Fitness: **Settings → Fingerprint scanner → Mantra MFS100**. Leave
   the address as `http://127.0.0.1:8004/mfs100/` and save.
5. Click **Check the scanner connection**. It should say “Scanner found”.

> Mantra’s link to the Client Service manual
> (`MFS100ClientService_Manual_Windows.pdf`) returned “404 not found” when
> checked on 5 Dec 2026. The method names and fields used here (`info`,
> `capture`, `verify`; `IsoTemplate`, `Quality`, `ErrorCode`; `BioType: "FMR"`)
> follow the `mfs100` JavaScript helper that Mantra ships with the service.
> The on-device test below confirms them.

## On-device test (do this once, with the owner present)

Use two staff volunteers. Tick each item.

1. [ ] **Connection:** Settings → Check the scanner connection says the
   scanner was found.
2. [ ] **Unplugged:** unplug the scanner and check again. It should say the
   scanner isn’t connected. Plug it back in.
3. [ ] **Enrol** volunteer A, right index finger: two scans, then “Fingerprint
   enrolled”.
4. [ ] **Mismatch on enrol:** start enrolling volunteer B. Use one finger for
   the first scan and a different finger for the second. It should say “The
   two scans didn’t match” and save nothing.
5. [ ] **Check-in:** at the desk, press **Scan finger**. Volunteer A’s finger
   should give “Access granted” with A’s name.
6. [ ] **Unknown finger:** volunteer B (not enrolled) should give “Access
   denied”.
7. [ ] **Timeout:** press Scan finger and don’t touch the scanner. After about
   10 seconds it should say no finger was placed.
8. [ ] **Same finger twice:** try enrolling A’s enrolled finger for B. It
   should refuse and name A.
9. [ ] **Always listening:** tick “Keep the scanner listening” and check in A
   three times in a row with no clicks.
10. [ ] **Speed:** note how long a check-in takes from finger to voice. With
    a few hundred members enrolled, it should stay under about 3 seconds. If
    it doesn’t, tell the developer: 1:N matching can be made faster.
11. [ ] **Delete:** delete A’s fingerprint. A’s finger should now give “Access
    denied”.
12. [ ] **Service stopped:** stop the “MFS100 Client Service” in Windows
    Services and press Scan finger. It should say it can’t reach the Client
    Service. Start the service again.

Record the date, the result of each step, and the Client Service version
(Windows → Apps) in this file, then commit it.

## If something goes wrong

| Message | What to do |
|---|---|
| Can’t reach the Mantra MFS100 Client Service | Settings → **Check the scanner connection** shows what was found. For a fuller report, run `npm run check-scanner` in Command Prompt in `C:\SRFitness`. Usually: the **MFS100 Client Service** isn’t installed (the driver alone isn’t enough), it isn’t started (Windows Services), or only **RD Service** is installed. The app tries both of Mantra’s usual addresses (http port 8004 and https port 8003) by itself. |
| The fingerprint scanner isn’t connected | Re-plug the USB cable, or try another port. Check Device Manager. |
| The fingerprint wasn’t clear enough | Wipe the glass and the finger, and press flat. If it happens often, lower **Minimum scan quality** in Settings a little (60 is the default). |
| The scanner reported a problem (code …) | Note the code, restart the PC, and try again. Use QR meanwhile. |
| Fingerprints stopped matching after restoring a backup | `data\biometric.key` is missing or different. Put the original key back, or ask members to enrol again. |

## Test mode

**Settings → Fingerprint scanner → Test mode** lets staff try the screens
without a scanner. It is labelled on every screen. Test check-ins never count
as attendance, test enrolments only work in test mode, and test attempts are
hidden from the access log unless you choose to show them.
