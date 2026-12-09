# Face recognition check-in

Members can check in by looking at a webcam on the desk PC. If a face isn’t
recognised, staff check the member in by name, phone or QR, as before.

## How it works

1. **Enrolment (once per member, with consent).** Open the member →
   **Enrol face**. Read the consent statement on screen, tick the box only if
   the member agrees, then press **Start camera and enrol**. The member looks at
   the camera for a few seconds.
2. **At the desk.** Open **Check-in desk**. The camera on the left starts by
   itself and keeps scanning (QR cards too). Members step up and look at it. In about a second the screen shows
   **Access granted**, **Membership expired** or **Access denied**, with the
   same sounds and rules as QR check-in.
3. **Not recognised.** The screen says **Face not recognised** with a
   **Search by name instead** button. It moves the cursor to the search box, so
   staff type the name or phone and press **Check in**. That is the manual
   backup; nothing else is needed.

After each result the camera waits until the member steps away before
reading the next face, so one person isn’t checked in repeatedly.

## Privacy

- **No photos.** The browser works out a *face code* (1,024 numbers) from the
  camera picture. Only those numbers are sent to the app. Camera pictures are
  never uploaded or saved.
- **Encrypted.** Face codes are encrypted with the same key as fingerprint
  templates (`data/biometric.key`). A copy of the database without the key
  can’t reveal them.
- **Consent recorded.** The consent wording, version and time are stored. When
  a face code is deleted, the code is wiped and the consent record stays,
  showing when it was withdrawn.
- **Deleted automatically** when a member is archived or erased.
- Nothing is sent over the internet: the face models are part of the app.
- A missed match is logged without naming anyone.

## Settings (owner)

**Settings → Face recognition**

| Setting | Start with | What it does |
|---|---|---|
| Use face recognition | Off until tested | Shows the face panel at the desk and the **Enrol face** link. |
| Match needed | 0.62 | Higher is stricter: fewer wrong members, more “not recognised”. |
| Lead over the next closest member | 0.06 | Refuses to guess between two look-alike members. |
| Reject photos and phone screens | On | Uses the model’s photo/screen check. It helps, but is **not foolproof**; staff should still watch the desk. |

## What you need

- A USB webcam (720p is enough) at face height, facing the member, with light
  on their face rather than behind them.
- Chrome or Edge with **hardware acceleration on** (Settings → System). Face
  recognition uses the graphics chip; without it the desk says so and staff
  use QR and search.
- Open the app on the desk PC as `http://localhost:3000` or
  `http://127.0.0.1:3000`. Browsers only allow the camera on those addresses
  (or HTTPS), not on another PC’s network address.
- The first start downloads nothing, but loading the models takes a few
  seconds.

## Not yet tested on the gym’s camera

This was tested in a browser with a simulated camera only: enrolment, a
recognised check-in, an unknown face and photo rejection all behaved as
expected. **It has not been tested with the gym’s webcam, lighting or
members.** Before switching it on for everyone:

1. Turn it on, and enrol 3 staff members.
2. Each checks in 5 times at different times of day. Write down how many were
   recognised.
3. Each staff member tries to check in as one of the others (stand close, same
   angle). None should be accepted.
4. Hold up a phone showing an enrolled staff member’s photo. It should not be
   accepted. If it is, keep **Reject photos** on and ask staff to watch the
   desk, or raise **Match needed**.
5. If staff are often “not recognised” in good light, lower **Match needed**
   by 0.02 at a time (not below 0.55). If anyone is ever recognised as
   someone else, raise it.

## Technical notes

- Library: `@vladmandic/human` 3.3.6 (MIT, `public/vendor/human/LICENSE.txt`),
  WebGL backend, models: blazeface, facemesh, faceres (descriptor),
  antispoof, liveness.
- Matching is on the server (`src/lib/face.mjs`): 3 consecutive frames must
  agree, the median similarity must reach the threshold, and it must lead the
  next member by the margin. Enrolment stores 5 samples taken a moment apart,
  checks they agree, and refuses a face already enrolled for someone else.
- Tables: `face_enrollments`; check-ins use method `face` in `attendances`
  and `access_events` (migration 8).
