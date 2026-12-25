// Automatic archiving of inactive members, and erasing personal details.
//
// Inactive for N months means ALL of these are older than the cut-off date:
// membership end, last check-in, last payment, and registration. Members who
// still owe money are never archived automatically: the owner decides.
//
// Erasing keeps the member row (as "(deleted member)") so that payments,
// receipts, check-ins and every money total stay correct. Only personal
// details go: name, phone, photo, notes, QR code, WhatsApp messages and
// fingerprint and face records, plus the copies of them in the change history.

import { randomBytes } from 'node:crypto';
import { unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { audit } from './audit.mjs';
import { clearFaceCache } from './face.mjs';
import { addMonths, nowStamp, today as todayIST } from './dates.mjs';

export const ERASED_NAME = '(deleted member)';
export const ERASED_PHONE_PREFIX = 'erased:';

export const archiveMonthsOf = (settings) => {
  const n = Number(settings?.auto_archive_months);
  return Number.isInteger(n) && n >= 0 ? n : 6;
};

/** Members who would be archived today. */
export function findInactive(db, { months, today = todayIST() }) {
  if (!months) return { cutoff: null, ids: [] };
  const cutoff = addMonths(today, -months);
  const ids = db.prepare(`
    SELECT m.member_id FROM members m
    WHERE m.status = 'active' AND m.erased_at IS NULL
      AND NOT (m.is_trainer = 1 AND m.trainer_status = 'active')
      AND (m.expiration_date IS NULL OR m.expiration_date < @cutoff)
      AND (m.registration_date IS NULL OR m.registration_date < @cutoff)
      AND coalesce(substr(m.created_at, 1, 10), '0000') < @cutoff
      AND NOT EXISTS (SELECT 1 FROM attendances a WHERE a.member_id = m.member_id AND a.check_in >= @cutoff)
      AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.member_id = m.member_id AND p.paid_at >= @cutoff)
      AND NOT EXISTS (SELECT 1 FROM memberships s WHERE s.member_id = m.member_id AND s.status = 'current' AND s.end_date >= @cutoff)
      AND coalesce((SELECT sum(b.balance) FROM membership_balances b WHERE b.member_id = m.member_id AND b.balance > 0), 0) = 0
    ORDER BY m.member_id`).all({ cutoff }).map((r) => r.member_id);
  return { cutoff, ids };
}

/** Archive every inactive member. Returns { count, cutoff }. */
export function archiveInactive(db, { months, userId = null, today = todayIST() }) {
  const { cutoff, ids } = findInactive(db, { months, today });
  if (!ids.length) return { count: 0, cutoff };
  const at = nowStamp();
  const reason = `Automatic: no check-in, payment or valid membership since ${cutoff} (${months} months)`;
  const upd = db.prepare(`UPDATE members SET status = 'archived', archived_at = ?, archived_reason = ?, updated_at = ? WHERE member_id = ? AND status = 'active'`);
  const revoke = db.prepare(`UPDATE biometric_enrollments SET template_enc = NULL, revoked_at = ?, revoked_by = ?, revoked_reason = ?
    WHERE member_id = ? AND revoked_at IS NULL`);
  const revokeFace = db.prepare(`UPDATE face_enrollments SET descriptor_enc = NULL, revoked_at = ?, revoked_by = ?, revoked_reason = ?
    WHERE member_id = ? AND revoked_at IS NULL`);
  db.transaction(() => {
    for (const id of ids) {
      upd.run(at, reason, at, id);
      revoke.run(at, userId, 'Member archived as inactive', id);
      revokeFace.run(at, userId, 'Member archived as inactive', id);
    }
    audit(db, { userId, action: 'auto_archive', entity: 'member', details: { count: ids.length, cutoff, months, first: ids.slice(0, 20) } });
  })();
  clearFaceCache();
  return { count: ids.length, cutoff };
}

/**
 * Erase personal details of archived members. Only archived, not yet erased
 * members are touched; others in `ids` are ignored. Returns the number erased.
 */
export function eraseMembers(db, { ids, userId, reason, photoDir }) {
  const at = nowStamp();
  const photos = [];
  let n = 0;
  const get = db.prepare(`SELECT member_id, photo_path, user_id FROM members WHERE member_id = ? AND status = 'archived' AND erased_at IS NULL`);
  const upd = db.prepare(`UPDATE members SET name = ?, phone_number = ?, photo_path = NULL, notes = NULL, qr_token = ?,
      whatsapp_opt_in = NULL, whatsapp_opt_in_at = NULL, whatsapp_opt_in_requested_at = NULL,
      is_trainer = 0, trainer_email = NULL, trainer_joining_date = NULL, trainer_salary = NULL, trainer_status = NULL, user_id = NULL,
      archived_reason = 'Personal details erased', erased_at = ?, updated_at = ? WHERE member_id = ?`);
  db.transaction(() => {
    for (const id of new Set(ids)) {
      const m = get.get(id);
      if (!m) continue;
      upd.run(ERASED_NAME, ERASED_PHONE_PREFIX + id, randomBytes(16).toString('base64url'), at, at, id);
      if (m.user_id) {
        db.prepare('UPDATE users SET active = 0, updated_at = ? WHERE id = ?').run(at, m.user_id);
        db.prepare('DELETE FROM sessions WHERE user_id = ?').run(m.user_id);
      }
      db.prepare('DELETE FROM messages WHERE member_id = ?').run(id);
      db.prepare('DELETE FROM biometric_enrollments WHERE member_id = ?').run(id);
      db.prepare('DELETE FROM face_enrollments WHERE member_id = ?').run(id);
      db.prepare('UPDATE memberships SET notes = NULL WHERE member_id = ?').run(id);
      db.prepare('UPDATE access_events SET detail = NULL WHERE member_id = ?').run(id);
      db.prepare(`UPDATE audit_log SET details = '{"erased":true}' WHERE entity = 'member' AND entity_id = ? AND details IS NOT NULL`).run(id);
      db.prepare(`UPDATE data_issues SET detail = 'Details removed when the member''s personal details were erased.' WHERE entity = 'member' AND entity_id = ?`).run(id);
      if (m.photo_path) photos.push(m.photo_path);
      n++;
    }
    if (n) audit(db, { userId, action: 'erase_members', entity: 'member', details: { count: n, reason } });
  })();
  clearFaceCache();
  for (const p of photos) try { unlinkSync(join(photoDir, p)); } catch {}
  return n;
}
