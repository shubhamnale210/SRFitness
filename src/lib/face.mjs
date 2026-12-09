// Face recognition check-in: matching on the server.
//
// The browser turns the camera picture into a "face code" (descriptor): 1,024
// numbers from the faceres model of @vladmandic/human. Only these numbers are
// sent. No picture is uploaded or stored.
//
// Enrolment keeps several codes taken a moment apart, encrypted with the same
// key as fingerprint templates (src/lib/biocrypt.mjs). Matching is 1:N against
// every live enrolment, and a member is accepted only when
//   - most of the codes sent agree on the same member,
//   - their similarity reaches the threshold, and
//   - they are clearly closer to that member than to anyone else (margin).
// Otherwise the desk says "not recognised" and staff check in by search.

import { nowStamp } from './dates.mjs';
import { audit } from './audit.mjs';
import { openTemplate, sealTemplate } from './biocrypt.mjs';

export const FACE_MODEL = 'human-3.3.6-faceres';
export const DESCRIPTOR_LENGTH = 1024;
export const ENROL_SAMPLES = { min: 3, max: 8 };
export const PROBE_SAMPLES = { min: 1, max: 5 };

export const FACE_CONSENT_VERSION = 'face-v1-2026-12';
export const FACE_CONSENT_TEXT = [
  'I agree that SR Fitness may use the desk camera to recognise my face when I check in.',
  'No photo is kept for this. The computer stores only a coded list of numbers worked out from my face. It is encrypted and stays on the gym’s computer.',
  'It is used only for gym check-in. It is not shared with anyone and is not linked to Aadhaar.',
  'I can check in with my QR card or by name instead, and I can ask for my face code to be deleted at any time.',
];

/** Settings with safe bounds. */
export function faceSettings(settings = {}) {
  const num = (v, d, lo, hi) => { const n = Number(v); return Number.isFinite(n) && n >= lo && n <= hi ? n : d; };
  return {
    on: settings.face_mode === 'on',
    threshold: num(settings.face_threshold, 0.62, 0.4, 0.95),
    margin: num(settings.face_margin, 0.06, 0, 0.5),
    liveCheck: settings.face_live_check !== 'off',
  };
}

/** Same measure as human.match.similarity (Euclidean, multiplier 25, normalised to 0.2–0.8), without rounding. */
export function similarity(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let sum = 0;
  for (let i = 0; i < a.length; i++) { const d = a[i] - b[i]; sum += d * d; }
  if (sum === 0) return 1;
  const root = Math.sqrt(25 * sum);
  const norm = (1 - root / 100 - 0.2) / 0.6;
  return Math.max(0, Math.min(1, norm));
}

/** Check what the browser sent. Returns Float32Arrays, or null if anything is off. */
export function parseDescriptors(value, { min, max }) {
  if (!Array.isArray(value) || value.length < min || value.length > max) return null;
  const out = [];
  for (const d of value) {
    if (!Array.isArray(d) || d.length !== DESCRIPTOR_LENGTH) return null;
    const f = new Float32Array(DESCRIPTOR_LENGTH);
    for (let i = 0; i < DESCRIPTOR_LENGTH; i++) {
      const x = d[i];
      if (typeof x !== 'number' || !Number.isFinite(x) || Math.abs(x) > 10) return null;
      f[i] = x;
    }
    out.push(f);
  }
  return out;
}

const pack = (samples) => Buffer.concat(samples.map((s) => Buffer.from(s.buffer, s.byteOffset, s.byteLength))).toString('base64');
function unpack(b64) {
  const buf = Buffer.from(b64, 'base64');
  if (buf.length % (DESCRIPTOR_LENGTH * 4)) return null;
  const all = new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length));
  const out = [];
  for (let i = 0; i < all.length; i += DESCRIPTOR_LENGTH) out.push(all.subarray(i, i + DESCRIPTOR_LENGTH));
  return out;
}

/** Enrolment samples must look like one person: each close to the others. */
export function consistent(samples, threshold) {
  for (let i = 0; i < samples.length; i++) {
    for (let j = i + 1; j < samples.length; j++) if (similarity(samples[i], samples[j]) < threshold) return false;
  }
  return true;
}

// Decrypted codes are kept in memory only, so each check-in doesn't decrypt
// every enrolment again. Cleared whenever an enrolment is added or deleted.
let gallery = null;
export function clearFaceCache() { gallery = null; }

function loadGallery(db) {
  if (gallery) return gallery;
  const rows = db.prepare(`SELECT e.id, e.member_id, e.descriptor_enc FROM face_enrollments e WHERE e.revoked_at IS NULL`).all();
  const list = [];
  let unreadable = 0;
  for (const r of rows) {
    const plain = openTemplate(r.descriptor_enc, r.member_id);
    const samples = plain ? unpack(plain) : null;
    if (!samples?.length) { unreadable++; continue; }
    list.push({ memberId: r.member_id, samples });
  }
  gallery = { list, unreadable };
  return gallery;
}

/** Best similarity of one probe to each member. */
function scoreAll(list, probe) {
  return list.map((g) => ({ memberId: g.memberId, score: Math.max(...g.samples.map((s) => similarity(probe, s))) }))
    .sort((a, b) => b.score - a.score);
}

/**
 * 1:N identification. `probes` are codes from consecutive camera frames.
 * Returns { memberId | null, score, second, reason } where reason explains a miss
 * (no_enrolments, low_score, ambiguous, disagree).
 */
export function identifyFace(db, probes, { threshold, margin, exclude = null } = {}) {
  const { list, unreadable } = loadGallery(db);
  const pool = exclude ? list.filter((g) => g.memberId !== exclude) : list;
  if (!pool.length) return { memberId: null, score: 0, second: 0, reason: 'no_enrolments', compared: 0, unreadable };
  const votes = new Map();
  for (const p of probes) {
    const [best, next] = scoreAll(pool, p);
    const v = votes.get(best.memberId) ?? { n: 0, scores: [], seconds: [] };
    v.n++; v.scores.push(best.score); v.seconds.push(next?.score ?? 0);
    votes.set(best.memberId, v);
  }
  const [memberId, v] = [...votes].sort((a, b) => b[1].n - a[1].n || Math.max(...b[1].scores) - Math.max(...a[1].scores))[0];
  const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor((s.length - 1) / 2)]; };
  const score = median(v.scores);
  const second = median(v.seconds);
  const base = { score: round(score), second: round(second), compared: pool.length, unreadable };
  if (v.n * 2 <= probes.length && probes.length > 1) return { ...base, memberId: null, reason: 'disagree' };
  if (score < threshold) return { ...base, memberId: null, reason: 'low_score', nearest: memberId };
  if (score - second < margin) return { ...base, memberId: null, reason: 'ambiguous', nearest: memberId };
  return { ...base, memberId, reason: null };
}

const round = (x) => Math.round(x * 1000) / 1000;

/** Save an enrolment (replacing nothing: delete the old one first). */
export function saveFace(db, { memberId, samples, userId, consentAt }) {
  const at = nowStamp();
  const id = db.transaction(() => {
    const r = db.prepare(`INSERT INTO face_enrollments (member_id, descriptor_enc, model, samples, consent_version, consent_at, enrolled_at, enrolled_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(memberId, sealTemplate(pack(samples), memberId), FACE_MODEL, samples.length,
      FACE_CONSENT_VERSION, consentAt ?? at, at, userId);
    audit(db, { userId, action: 'enrol_face', entity: 'member', entityId: memberId, details: { enrolment: Number(r.lastInsertRowid), samples: samples.length, consent: FACE_CONSENT_VERSION } });
    return Number(r.lastInsertRowid);
  })();
  clearFaceCache();
  return id;
}

/** Delete the face code(s) of a member, keeping the consent record. Returns how many. */
export function revokeFaces(db, { memberId, userId, reason, id = null }) {
  const live = db.prepare(`SELECT id FROM face_enrollments WHERE member_id = ? AND revoked_at IS NULL ${id ? 'AND id = ?' : ''}`)
    .all(...(id ? [memberId, id] : [memberId]));
  const at = nowStamp();
  for (const e of live) {
    db.prepare('UPDATE face_enrollments SET descriptor_enc = NULL, revoked_at = ?, revoked_by = ?, revoked_reason = ? WHERE id = ?')
      .run(at, userId, reason, e.id);
  }
  if (live.length) {
    audit(db, { userId, action: 'revoke_face', entity: 'member', entityId: memberId, details: { enrolments: live.map((e) => e.id), reason } });
    clearFaceCache();
  }
  return live.length;
}
