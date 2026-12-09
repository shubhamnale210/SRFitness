// Fingerprint enrolment, with recorded consent, and revocation.
//
// Enrolment takes two captures of the same finger: the first is held in
// memory only (for 3 minutes), the second must match it, and only then is a
// template encrypted and saved. No fingerprint image is ever stored.

import { randomBytes } from 'node:crypto';
import { html, raw } from '../lib/html.mjs';
import { displayDateTime, nowStamp } from '../lib/dates.mjs';
import { displayName } from '../lib/format.mjs';
import { audit } from '../lib/audit.mjs';
import { sealTemplate } from '../lib/biocrypt.mjs';
import { identify, getMember } from '../lib/checkin.mjs';
import { FINGERS, FINGER_LABEL, FINGER_ERRORS, FingerprintError, exclusive, providerFor } from '../lib/fingerprint.mjs';
import { csrfField, errorSummary, field } from '../views/layout.mjs';

export const CONSENT_VERSION = 'v1-2026-12';
export const CONSENT_TEXT = [
  'I agree that SR Fitness may scan my fingerprint so I can check in at the gym.',
  'Only a coded template of my fingerprint is kept, not a picture. It is encrypted and stays on the gym’s computer.',
  'It is used only for gym check-in. It is not shared with anyone and is not linked to Aadhaar.',
  'I can use my QR card instead, and I can ask for my fingerprint to be deleted at any time.',
];

const PENDING_MS = 3 * 60_000;
const pending = new Map();
const sweep = () => { const now = Date.now(); for (const [k, v] of pending) if (v.expires < now) pending.delete(k); };

/** Revoke every live enrolment of a member (used when archiving). Returns how many. */
export function revokeAll(db, { memberId, userId, reason }) {
  const live = db.prepare('SELECT id FROM biometric_enrollments WHERE member_id = ? AND revoked_at IS NULL').all(memberId);
  const at = nowStamp();
  for (const e of live) {
    db.prepare('UPDATE biometric_enrollments SET template_enc = NULL, revoked_at = ?, revoked_by = ?, revoked_reason = ? WHERE id = ?')
      .run(at, userId, reason, e.id);
  }
  if (live.length) audit(db, { userId, action: 'revoke_fingerprint', entity: 'member', entityId: memberId, details: { enrolments: live.map((e) => e.id), reason } });
  return live.length;
}

export default async function biometricRoutes(app) {
  const { db } = app;
  const notFound = (reply) => reply.code(404).page({ title: 'Member not found', body: html`<p><a href="/members">Back to members</a></p>` });

  function enrolmentsOf(memberId) {
    return db.prepare(`SELECT e.id, e.finger, e.provider, e.quality, e.consent_version, e.consent_at, e.enrolled_at, e.revoked_at, e.revoked_reason,
        u.display_name enrolled_by_name, r.display_name revoked_by_name
      FROM biometric_enrollments e JOIN users u ON u.id = e.enrolled_by LEFT JOIN users r ON r.id = e.revoked_by
      WHERE e.member_id = ? ORDER BY e.revoked_at IS NOT NULL, e.enrolled_at DESC`).all(memberId);
  }

  function fingerprintPage(req, reply, m, { errors = {}, v = {}, step, code = 200, notice } = {}) {
    const mode = req.settings.fingerprint_mode;
    const rows = enrolmentsOf(m.member_id);
    const live = rows.filter((r) => !r.revoked_at);
    const provider = mode === 'test' ? 'test' : 'mantra_mfs100';
    const takenFingers = new Set(live.filter((r) => r.provider === provider).map((r) => r.finger));
    return reply.code(code).page({
      title: 'Fingerprint', active: 'members', notice,
      crumbs: [{ href: '/members', label: 'Members' }, { href: `/members/${m.member_id}`, label: displayName(m.name) || m.member_id }],
      heading: html`Fingerprint: ${displayName(m.name)}`,
      body: html`
        ${mode === 'test' ? html`<div class="notice notice-warn" role="note"><strong>Fingerprint test mode.</strong> Nothing is scanned; a test enrolment works only in test mode and can’t open the door for real.</div>` : ''}
        ${step ? step : ''}
        <section class="panel" aria-labelledby="h-enrolled">
          <h2 id="h-enrolled">Enrolled fingers</h2>
          ${rows.length === 0 ? html`<p>No fingerprint enrolled. This member checks in with their QR card or by name search.</p>` : html`
          <div class="table-wrap"><table class="table-responsive">
            <thead><tr><th scope="col">Finger</th><th scope="col">Enrolled</th><th scope="col">Consent</th><th scope="col">Status</th><th scope="col"><span class="visually-hidden">Actions</span></th></tr></thead>
            <tbody>${rows.map((r) => html`<tr>
              <td data-label="Finger">${FINGER_LABEL[r.finger] ?? r.finger}${r.provider === 'test' ? html` <span class="badge badge-muted">Test</span>` : ''}</td>
              <td data-label="Enrolled">${displayDateTime(r.enrolled_at)} by ${r.enrolled_by_name}</td>
              <td data-label="Consent">Given ${displayDateTime(r.consent_at)} <span class="muted">(${r.consent_version})</span></td>
              <td data-label="Status">${r.revoked_at ? html`<span class="badge badge-muted">Deleted</span> <span class="muted">${displayDateTime(r.revoked_at)} by ${r.revoked_by_name}: ${r.revoked_reason}</span>` : html`<span class="badge badge-ok">In use</span>`}</td>
              <td>${r.revoked_at ? '' : html`<details class="inline-details" ${errors[`reason_${r.id}`] ? raw('open') : ''}><summary>Delete<span class="visually-hidden"> ${FINGER_LABEL[r.finger]}</span>…</summary>
                <form method="post" action="/members/${m.member_id}/fingerprint/${r.id}/revoke" novalidate>${csrfField(req)}
                  ${field({ name: `reason_${r.id}`, label: 'Reason', value: v[`reason_${r.id}`], error: errors[`reason_${r.id}`], required: true, hint: 'For example: member asked, finger not reading well.' })}
                  <button class="btn btn-danger" type="submit">Delete fingerprint</button>
                </form></details>`}</td>
            </tr>`)}</tbody>
          </table></div>
          <p class="hint">Deleting removes the template permanently. The record that consent was given, and when it was withdrawn, is kept.</p>`}
        </section>
        ${m.status === 'archived' ? html`<p class="notice notice-info">Archived members can’t be enrolled. Restore the member first.</p>`
          : !mode || mode === 'off' ? html`<section class="panel"><h2>Enrol a finger</h2><p>Fingerprint check-in is turned off.${req.user.role === 'owner' ? html` <a href="/settings#fingerprint">Set it up in Settings</a>.` : ' Ask the owner to set it up.'}</p></section>`
          : step ? '' : html`
        <section class="panel" aria-labelledby="h-enrol">
          <h2 id="h-enrol">Enrol a finger</h2>
          ${errorSummary({ consent: errors.consent, finger: errors.finger })}
          <form method="post" action="/members/${m.member_id}/fingerprint/enrol" novalidate>${csrfField(req)}
            <div class="consent" id="consent-text">
              <h3>Read this to the member, or let them read it</h3>
              ${CONSENT_TEXT.map((t) => html`<p>${t}</p>`)}
            </div>
            ${field({ name: 'consent', label: 'The member has heard or read this and agrees', type: 'checkbox', value: v.consent, error: errors.consent })}
            ${field({ name: 'finger', label: 'Finger', type: 'select', value: v.finger ?? FINGERS.find(([k]) => !takenFingers.has(k))?.[0], error: errors.finger, required: true,
              options: FINGERS.map(([value, label]) => ({ value, label: takenFingers.has(value) ? `${label} (already enrolled)` : label })) })}
            <p class="hint">When you press the button, ask the member to place that finger flat on the scanner within ${Math.round((Number(req.settings.fingerprint_timeout_ms) || 10000) / 1000)} seconds. You’ll then be asked for the same finger again.</p>
            <div class="btn-row"><button class="btn btn-primary" type="submit">Scan finger (1 of 2)</button>
              <a class="btn btn-quiet" href="/members/${m.member_id}">Cancel</a></div>
          </form>
        </section>`}`,
    });
  }

  app.get('/members/:id/fingerprint', async (req, reply) => {
    const m = getMember(db, req.params.id);
    if (!m) return notFound(reply);
    return fingerprintPage(req, reply, m);
  });

  const captureError = (req, reply, m, e) => {
    if (!(e instanceof FingerprintError)) throw e;
    return fingerprintPage(req, reply, m, { code: e.code === 'capture_timeout' || e.code === 'poor_quality' ? 422 : 503,
      notice: { kind: 'error', text: e.message } });
  };

  app.post('/members/:id/fingerprint/enrol', async (req, reply) => {
    const m = getMember(db, req.params.id);
    if (!m) return notFound(reply);
    if (m.status === 'archived') return reply.redirect(`/members/${m.member_id}/fingerprint`);
    const provider = providerFor(req.settings);
    if (!provider) return fingerprintPage(req, reply, m, { code: 409, notice: { kind: 'error', text: FINGER_ERRORS.not_configured } });
    const errors = {};
    if (!req.body.consent) errors.consent = 'Confirm the member agrees. Without consent, they use their QR card instead.';
    if (!FINGER_LABEL[req.body.finger]) errors.finger = 'Choose a finger.';
    else if (db.prepare('SELECT 1 FROM biometric_enrollments WHERE member_id = ? AND finger = ? AND provider = ? AND revoked_at IS NULL').get(m.member_id, req.body.finger, provider.name)) {
      errors.finger = 'This finger is already enrolled. Choose another, or delete the old one first.';
    }
    if (Object.keys(errors).length) return fingerprintPage(req, reply, m, { code: 422, errors, v: req.body });
    try {
      return await exclusive(async () => {
        const first = await provider.capture({ simulate: m.member_id });
        // Stop one finger being enrolled for two members.
        const { memberId: other } = await identify(db, provider, first.template);
        if (other && other !== m.member_id) {
          const o = getMember(db, other);
          return fingerprintPage(req, reply, m, { code: 409, notice: { kind: 'error',
            text: html`This finger is already enrolled for <a href="/members/${other}">${displayName(o?.name) || other}</a>. If that’s a mistake, delete it there first.` } });
        }
        sweep();
        const token = randomBytes(18).toString('base64url');
        pending.set(token, { memberId: m.member_id, userId: req.user.id, finger: req.body.finger, first, expires: Date.now() + PENDING_MS });
        return fingerprintPage(req, reply, m, {
          step: html`<section class="panel" aria-labelledby="h-step2">
            <h2 id="h-step2">Now the same finger again (2 of 2)</h2>
            <p role="status">First scan done${first.quality != null ? ` (quality ${first.quality})` : ''}. Ask the member to lift their ${FINGER_LABEL[req.body.finger].toLowerCase()} and place it again, then press the button.</p>
            <form method="post" action="/members/${m.member_id}/fingerprint/confirm">${csrfField(req)}
              <input type="hidden" name="token" value="${token}">
              <div class="btn-row"><button class="btn btn-primary" type="submit" autofocus>Scan again and save</button>
                <a class="btn btn-quiet" href="/members/${m.member_id}/fingerprint">Start over</a></div>
            </form>
          </section>`,
        });
      });
    } catch (e) {
      return captureError(req, reply, m, e);
    }
  });

  app.post('/members/:id/fingerprint/confirm', async (req, reply) => {
    const m = getMember(db, req.params.id);
    if (!m) return notFound(reply);
    sweep();
    const p = pending.get(String(req.body.token ?? ''));
    if (!p || p.memberId !== m.member_id || p.userId !== req.user.id) {
      return fingerprintPage(req, reply, m, { code: 410, notice: { kind: 'error', text: 'That enrolment took longer than 3 minutes, so the first scan was discarded. Please start again.' } });
    }
    const provider = providerFor(req.settings);
    if (!provider) return fingerprintPage(req, reply, m, { code: 409, notice: { kind: 'error', text: FINGER_ERRORS.not_configured } });
    try {
      return await exclusive(async () => {
        const second = await provider.capture({ simulate: m.member_id });
        if (!(await provider.verify(second.template, p.first.template))) {
          pending.delete(req.body.token);
          return fingerprintPage(req, reply, m, { code: 422, notice: { kind: 'error', text: 'The two scans didn’t match, so nothing was saved. Use the same finger both times, pressed flat, and start again.' } });
        }
        pending.delete(req.body.token);
        const best = (second.quality ?? 0) > (p.first.quality ?? 0) ? second : p.first;
        const at = nowStamp();
        db.transaction(() => {
          const id = db.prepare(`INSERT INTO biometric_enrollments (member_id, finger, provider, template_enc, template_format, quality, consent_version, consent_at, enrolled_at, enrolled_by)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(m.member_id, p.finger, provider.name, sealTemplate(best.template, m.member_id),
            provider.test ? 'test' : 'ISO19794-2', best.quality, CONSENT_VERSION, at, at, req.user.id).lastInsertRowid;
          audit(db, { userId: req.user.id, action: 'enrol_fingerprint', entity: 'member', entityId: m.member_id,
            details: { enrolment: Number(id), finger: p.finger, provider: provider.name, consent_version: CONSENT_VERSION } });
        })();
        return reply.redirect(`/members/${m.member_id}/fingerprint?n=fingerprint_enrolled`);
      });
    } catch (e) {
      return captureError(req, reply, m, e);
    }
  });

  app.post('/members/:id/fingerprint/:eid/revoke', async (req, reply) => {
    const m = getMember(db, req.params.id);
    if (!m) return notFound(reply);
    const e = db.prepare('SELECT * FROM biometric_enrollments WHERE id = ? AND member_id = ?').get(Number(req.params.eid), m.member_id);
    if (!e) return notFound(reply);
    if (e.revoked_at) return reply.redirect(`/members/${m.member_id}/fingerprint`);
    const key = `reason_${e.id}`;
    const reason = String(req.body[key] ?? '').trim().slice(0, 200);
    if (!reason) return fingerprintPage(req, reply, m, { code: 422, errors: { [key]: 'Give a reason.' }, v: req.body });
    db.transaction(() => {
      db.prepare('UPDATE biometric_enrollments SET template_enc = NULL, revoked_at = ?, revoked_by = ?, revoked_reason = ? WHERE id = ?')
        .run(nowStamp(), req.user.id, reason, e.id);
      audit(db, { userId: req.user.id, action: 'revoke_fingerprint', entity: 'member', entityId: m.member_id, details: { enrolment: e.id, finger: e.finger, reason } });
    })();
    return reply.redirect(`/members/${m.member_id}/fingerprint?n=fingerprint_deleted`);
  });
}

