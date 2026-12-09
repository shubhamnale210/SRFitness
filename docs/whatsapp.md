# WhatsApp reminders

**Status:** built and tested in software. Click-to-send needs nothing extra
and can be used straight away. The Cloud API has only been tested against a
simulated WhatsApp server: no real message has been sent yet. Do that first
with the owner’s own number (see “First real test” below).

## What gets sent

| Reminder | When | How often |
|---|---|---|
| Expiring soon | from 3 days before expiry (setting) | once per expiry date |
| Expired | from 2 days after expiry, up to 30 days (setting) | once per expiry date |
| Payment due | while a balance is outstanding (can be turned off) | once per amount owed |
| Permission request | when staff choose to ask | **once per member, ever** |

Reminders are prepared each day after 9:00 (setting) while the app is
running, and only for active members who have agreed and have a valid
10-digit mobile number. A reminder nobody sent within 7 days is skipped as
out of date.

## Consent (opt-in)

Reminders go **only** to members recorded as agreeing. There are three ways
to record it:

1. **At the desk:** tick “Member agrees to receive membership reminders on
   WhatsApp” when registering or editing a member, or use **Record: agreed**
   on their profile.
2. **Permission request (one-time message):** on **WhatsApp → Ask members for
   permission**, prepare requests in batches of 25. Each is sent from the
   gym’s own WhatsApp (click-to-send), asking the member to reply YES or NO.
   When they reply, press **Yes** or **No** under “Waiting for a reply”. A
   member who doesn’t reply is never asked again.
3. **STOP:** every reminder says “Reply STOP to stop these reminders”. When
   someone replies STOP, press **Record: stop reminders** on their profile.
   Their queued reminders are cancelled at once.

Every change is recorded in the change history with who made it and when.

**Why permission requests never use the Cloud API:** WhatsApp’s business
rules require a person to opt in *before* a business sends them proactive
messages through the Business Platform. A one-off personal message from the
gym’s own phone asking existing members is the safe way to collect that
agreement. Permission requests are limited to members who are current or
whose membership ended in the last 90 days.

## Ways of sending

### Click to send (free; recommended to start)

Staff open **WhatsApp** in the menu. For each message, **Open in WhatsApp**
opens WhatsApp (WhatsApp Desktop or WhatsApp Web, signed in with the gym’s
number) with the text filled in. Send it there, then press **Mark as sent**.
The app records “Sent by staff”. It can’t see whether the message arrived,
and it never says it did.

### WhatsApp Business Cloud API (automatic; Meta charges per message)

Needs:

1. A Meta Business account, a WhatsApp Business Account, and a phone number
   registered with the Cloud API. That number can no longer be used in the
   ordinary WhatsApp app.
2. A **permanent access token** (system user) and the **phone number ID**,
   both from Meta’s WhatsApp Manager. Enter them in **Settings → WhatsApp
   reminders**. The token is saved in `data\whatsapp.token` on this PC. It
   is never stored in the database and never shown again.
3. Three **Utility** templates approved by Meta, with these names (or change
   the names in Settings) and parameters **in this order**:

   | Template | {{1}} | {{2}} | {{3}} | Suggested text |
   |---|---|---|---|---|
   | `membership_expiring` | first name | gym name | expiry date | Hello {{1}}, your {{2}} membership ends on {{3}}. Renew at the front desk to keep training without a break. Reply STOP to stop these reminders. |
   | `membership_expired` | first name | gym name | expiry date | Hello {{1}}, your {{2}} membership ended on {{3}}. Renew at the front desk to continue. Reply STOP to stop these reminders. |
   | `payment_due` | first name | gym name | amount (e.g. ₹500) | Hello {{1}}, {{3}} is still due on your {{2}} membership. Please pay at the front desk. Reply STOP to stop these reminders. |

What the statuses mean:

- **Accepted by WhatsApp:** WhatsApp took the message and gave it an ID.
  This is **not** confirmation of delivery. Delivery and read reports are
  sent to a public web address (a webhook), which the gym PC doesn’t have,
  so they are not collected.
- **Failed:** WhatsApp refused it. The reason is shown, for example a
  template name that doesn’t exist. Fix it and press **Try again**.
- Before each send, the app checks again that the member still agrees, is
  not archived, and (for payment reminders) still owes money. If not, the
  message is skipped.

Messages are sent only while the app is running and the PC is online.

### Test mode

Messages are prepared and immediately marked **Test: not sent**. Nothing
leaves the PC.

## First real test (Cloud API)

1. Register a test member with the owner’s own mobile number. Record that
   they agreed, and set the expiry to 2 days from today (Edit → correct
   expiry).
2. On **WhatsApp**, press **Prepare today’s reminders now**.
3. Check that the owner’s phone receives the “expiring” template, and that
   the message shows **Accepted by WhatsApp** in the Sent list.
4. Archive the test member afterwards.

Write down the date and the result here.

## Privacy

- Messages contain only the first name, gym name, dates and amounts: no
  payment details, QR codes or fingerprint information.
- Message texts can be changed in Settings. They are checked for unknown
  placeholders.
- The message log is kept with the member. Deleting a member (only possible
  when they have no history) deletes their messages too.
