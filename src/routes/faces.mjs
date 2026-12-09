// Face enrolment, with recorded consent, and deletion.
//
// The page needs the camera and JavaScript: public/face.js takes several face
// codes a moment apart and posts them as JSON. No picture leaves the browser.

import { html, raw } from '../lib/html.mjs';
import { displayDateTime } from '../lib/dates.mjs';
import { displayName } from '../lib/format.mjs';
import { getMember } from '../lib/checkin.mjs';
import {
  ENROL_SAMPLES, FACE_CONSENT_TEXT, consistent, faceSettings, identifyFace, parseDescriptors, revokeFaces, saveFace,
} from '../lib/face.mjs';
import { csrfField, field } from '../views/layout.mjs';

export const FACE_NOTICES = {
  face_enrolled: 'Face enrolled. The member can now check in by looking at the desk camera.',
  face_deleted: 'Face code deleted. The consent record is kept.',
};

export default async function faceRoutes(app) {
  const { db } = app;
  const notFound = (reply) => reply.code(404).page({ title: 'Member not found', body: html`<p><a href="/members">Back to members</a></p>` });

  const enrolmentsOf = (memberId) => db.prepare(`SELECT e.id, e.samples, e.consent_version, e.consent_at, e.enrolled_at, e.revoked_at, e.revoked_reason,
      u.display_name enrolled_by_name, r.display_name revoked_by_name
    FROM face_enrollments e JOIN users u ON u.id = e.enrolled_by LEFT JOIN users r ON r.id = e.revoked_by
    WHERE e.member_id = ? ORDER BY e.revoked_at IS NOT NULL, e.enrolled_at DESC`).all(memberId);

  function facePage(req, reply, m, { errors = {}, v = {}, code = 200, notice } = {}) {
    const fs = faceSettings(req.settings);
    const rows = enrolmentsOf(m.member_id);
    const live = rows.find((r) => !r.revoked_at);
    return reply.code(code).page({
      title: 'Face', active: 'members', notice,
      crumbs: [{ href: '/members', label: 'Members' }, { href: `/members/${m.member_id}`, label: displayName(m.name) || m.member_id }],
      heading: html`Face: ${displayName(m.name)}`,
      body: html`
        <section class="panel" aria-labelledby="h-face-enrolled">
          <h2 id="h-face-enrolled">Face code</h2>
          ${rows.length === 0 ? html`<p>No face enrolled. This member checks in with their QR card or by name search.</p>` : html`
          <div class="table-wrap"><table class="table-responsive">
            <thead><tr><th scope="col">Enrolled</th><th scope="col">Consent</th><th scope="col">Status</th><th scope="col"><span class="visually-hidden">Actions</span></th></tr></thead>
            <tbody>${rows.map((r) => html`<tr>
              <td data-label="Enrolled">${displayDateTime(r.enrolled_at)} by ${r.enrolled_by_name}</td>
              <td data-label="Consent">Given ${displayDateTime(r.consent_at)} <span class="muted">(${r.consent_version})</span></td>
              <td data-label="Status">${r.revoked_at ? html`<span class="badge badge-muted">Deleted</span> <span class="muted">${displayDateTime(r.revoked_at)}${r.revoked_by_name ? ` by ${r.revoked_by_name}` : ''}: ${r.revoked_reason}</span>` : html`<span class="badge badge-ok">In use</span>`}</td>
              <td>${r.revoked_at ? '' : html`<details class="inline-details" ${errors[`reason_${r.id}`] ? raw('open') : ''}><summary>Delete…</summary>
                <form method="post" action="/members/${m.member_id}/face/${r.id}/revoke" novalidate>${csrfField(req)}
                  ${field({ name: `reason_${r.id}`, label: 'Reason', value: v[`reason_${r.id}`], error: errors[`reason_${r.id}`], required: true, hint: 'For example: member asked, not recognised well.' })}
                  <button class="btn btn-danger" type="submit">Delete face code</button>
                </form></details>`}</td>
            </tr>`)}</tbody>
          </table></div>
          <p class="hint">Deleting removes the face code permanently. The record that consent was given, and when it was withdrawn, is kept.</p>`}
        </section>
        ${m.status === 'archived' ? html`<p class="notice notice-info">Archived members can’t be enrolled. Restore the member first.</p>`
          : !fs.on ? html`<section class="panel"><h2>Enrol face</h2><p>Face recognition is turned off.${req.user.role === 'owner' ? html` <a href="/settings#face">Turn it on in Settings</a>.` : ' Ask the owner to turn it on.'}</p></section>`
          : live ? html`<section class="panel"><h2>Enrol face</h2><p>A face code is already in use. To take a new one, delete it first.</p></section>`
          : html`
        <section class="panel" aria-labelledby="h-face-enrol" data-face-enrol data-member="${m.member_id}" data-csrf="${req.csrf}"
          data-live-check="${fs.liveCheck ? 'on' : 'off'}" data-samples="5">
          <h2 id="h-face-enrol">Enrol face</h2>
          <div class="consent" id="face-consent-text">
            <h3>Read this to the member, or let them read it</h3>
            ${FACE_CONSENT_TEXT.map((t) => html`<p>${t}</p>`)}
          </div>
          <div class="field-check">
            <input type="checkbox" id="f-face-consent" data-face-consent aria-describedby="face-consent-text">
            <label for="f-face-consent">The member has heard or read this and agrees</label>
          </div>
          <p class="field-error" data-face-consent-error hidden><span aria-hidden="true">!</span> Confirm the member agrees. Without consent, they use their QR card or name instead.</p>
          <noscript><p class="notice notice-warn">Face enrolment needs JavaScript and the camera. Use a browser with JavaScript turned on.</p></noscript>
          <div class="face-stage" data-face-stage hidden>
            <video data-face-video playsinline muted aria-label="Camera preview"></video>
          </div>
          <p class="hint" data-face-status role="status" aria-live="polite">Ask the member to stand about an arm’s length from the camera, face it straight on, and remove sunglasses or a cap.</p>
          <div class="btn-row">
            <button class="btn btn-primary" type="button" data-face-start>Start camera and enrol</button>
            <button class="btn" type="button" data-face-stop hidden>Stop camera</button>
            <a class="btn btn-quiet" href="/members/${m.member_id}">Cancel</a>
          </div>
        </section>
        <script type="module" src="/static/face.js"></script>`}`,
    });
  }

  app.get('/members/:id/face', async (req, reply) => {
    const m = getMember(db, req.params.id);
    if (!m) return notFound(reply);
    return facePage(req, reply, m);
  });

  // JSON in, JSON out (posted by public/face.js).
  app.post('/members/:id/face/enrol', async (req, reply) => {
    const m = getMember(db, req.params.id);
    if (!m) return reply.code(404).send({ ok: false, message: 'Member not found.' });
    const fs = faceSettings(req.settings);
    if (!fs.on) return reply.code(409).send({ ok: false, message: 'Face recognition is turned off in Settings.' });
    if (m.status === 'archived') return reply.code(409).send({ ok: false, message: 'Archived members can’t be enrolled. Restore the member first.' });
    if (req.body?.consent !== true) return reply.code(422).send({ ok: false, message: 'Confirm the member agrees first.' });
    const samples = parseDescriptors(req.body?.descriptors, ENROL_SAMPLES);
    if (!samples) return reply.code(422).send({ ok: false, message: 'The camera reading was incomplete. Start again.' });
    if (db.prepare('SELECT 1 FROM face_enrollments WHERE member_id = ? AND revoked_at IS NULL').get(m.member_id)) {
      return reply.code(409).send({ ok: false, message: 'A face code is already in use. Delete it first.' });
    }
    if (!consistent(samples, fs.threshold)) {
      return reply.code(422).send({ ok: false, message: 'The readings didn’t agree with each other (the member moved, or more than one person was in view). Nothing was saved. Try again with the member keeping still.' });
    }
    // Stop one face being enrolled for two members.
    const other = identifyFace(db, samples, { threshold: fs.threshold, margin: 0, exclude: m.member_id });
    if (other.memberId) {
      const o = getMember(db, other.memberId);
      return reply.code(409).send({ ok: false, message: `This face is already enrolled for ${displayName(o?.name) || other.memberId} (${other.memberId}). If that’s a mistake, delete it on their profile first.` });
    }
    saveFace(db, { memberId: m.member_id, samples, userId: req.user.id });
    return { ok: true, redirect: `/members/${m.member_id}/face?n=face_enrolled` };
  });

  app.post('/members/:id/face/:eid/revoke', async (req, reply) => {
    const m = getMember(db, req.params.id);
    if (!m) return notFound(reply);
    const e = db.prepare('SELECT * FROM face_enrollments WHERE id = ? AND member_id = ?').get(Number(req.params.eid), m.member_id);
    if (!e) return notFound(reply);
    if (e.revoked_at) return reply.redirect(`/members/${m.member_id}/face`);
    const key = `reason_${e.id}`;
    const reason = String(req.body[key] ?? '').trim().slice(0, 200);
    if (!reason) return facePage(req, reply, m, { code: 422, errors: { [key]: 'Give a reason.' }, v: req.body });
    revokeFaces(db, { memberId: m.member_id, userId: req.user.id, reason, id: e.id });
    return reply.redirect(`/members/${m.member_id}/face?n=face_deleted`);
  });
}
