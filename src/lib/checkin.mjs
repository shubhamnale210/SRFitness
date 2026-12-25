// Entry rules for the check-in desk.
//
// outcome   spoken         attendance recorded?
// granted   Access granted yes
// already_in Access granted no (already checked in within the duplicate window)
// override  Access granted yes, with the staff member's reason
// expired   Membership expired  no; staff can override with a reason
// denied    Access denied  no (unknown code, archived, no membership, no finger match)
// error     (nothing)      no (scanner or service problem; use QR or search)

import { addDays, daysBetween, nowStamp, today as todayIST } from './dates.mjs';
import { memberStatus, soonDaysOf } from './memberships.mjs';
import { memberBalance } from './queries.mjs';
import { audit } from './audit.mjs';
import { openTemplate } from './biocrypt.mjs';

export const ANNOUNCE = {
  granted: 'Access granted',
  already_in: 'Access granted',
  override: 'Access granted',
  expired: 'Membership expired',
  denied: 'Access denied',
};

const MEMBER_COLS = 'member_id, name, phone_number, expiration_date, status, photo_path, updated_at, qr_token, is_trainer, trainer_status';

/** Accepts what a QR scanner types: "SRF:<token>", or the bare token. */
export function parseQr(text) {
  const t = String(text ?? '').trim();
  const m = /^(?:SRF:)?([A-Za-z0-9_-]{22})$/.exec(t);
  return m ? m[1] : null;
}

export function findByQr(db, text) {
  const token = parseQr(text);
  return token ? db.prepare(`SELECT ${MEMBER_COLS} FROM members WHERE qr_token = ?`).get(token) ?? null : null;
}

export function getMember(db, id) {
  return db.prepare(`SELECT ${MEMBER_COLS} FROM members WHERE member_id = ?`).get(String(id ?? '')) ?? null;
}

/** Manual lookup by exact member ID, phone (last digits), or name. Active members first. */
export function searchMembers(db, q, limit = 8) {
  const term = String(q ?? '').trim();
  if (term.length < 2) return [];
  const digits = term.replace(/\D/g, '');
  const like = `%${term.replace(/[\\%_]/g, (c) => '\\' + c)}%`;
  return db.prepare(`SELECT ${MEMBER_COLS} FROM members
    WHERE member_id = @term OR name LIKE @like ESCAPE '\\' ${digits.length >= 4 ? `OR phone_number LIKE @phone` : ''}
    ORDER BY member_id = @term DESC, status = 'active' DESC, expiration_date DESC LIMIT ${limit}`)
    .all({ term, like, ...(digits.length >= 4 ? { phone: `%${digits}` } : {}) });
}

/** Decide whether a known member (or trainer) may enter. Pure apart from reading attendance and dues. */
export function evaluateEntry(db, member, { settings, now = new Date() } = {}) {
  const today = todayIST(now);
  if (!member) return { outcome: 'denied', reason: 'not_found' };
  const activeTrainer = member.is_trainer === 1 && member.trainer_status === 'active';
  const status = memberStatus(member, { today, soonDays: soonDaysOf(settings) });
  const base = { member, status, balance: memberBalance(db, member.member_id), isTrainer: activeTrainer };
  if (member.status === 'archived') return { ...base, outcome: 'denied', reason: 'archived' };
  if (!activeTrainer && status === 'none') {
    return { ...base, outcome: 'denied', reason: 'no_membership', canOverride: true };
  }
  const windowMin = Number(settings?.duplicate_checkin_minutes ?? 10) || 10;
  const since = nowStamp(new Date(now.getTime() - windowMin * 60_000));
  const recent = db.prepare('SELECT id, check_in FROM attendances WHERE member_id = ? AND check_in >= ? ORDER BY check_in DESC LIMIT 1')
    .get(member.member_id, since);
  if (!activeTrainer && status === 'expired') {
    return {
      ...base, outcome: 'expired', reason: 'expired', daysAgo: daysBetween(member.expiration_date, today),
      canOverride: true, alreadyIn: Boolean(recent), lastCheckIn: recent?.check_in ?? null, lastAttendanceId: recent?.id ?? null,
    };
  }
  const daysLeft = activeTrainer ? null : daysBetween(today, member.expiration_date);
  if (recent) return { ...base, outcome: 'already_in', reason: 'duplicate', lastCheckIn: recent.check_in, daysLeft };
  return { ...base, outcome: 'granted', reason: !activeTrainer && status === 'expiring' ? 'expiring' : null, daysLeft };
}

/**
 * Log the attempt and record attendance (including expired check-ins).
 * Test-mode attempts are logged with test = 1 and never create attendance.
 */
export function recordAttempt(db, { userId, method, decision, test = false, detail = null, overrideReason = null, now = new Date() }) {
  const at = nowStamp(now);
  let outcome = decision.outcome;
  if (overrideReason) outcome = 'override';
  const writesAttendance = !test && (
    outcome === 'granted' ||
    outcome === 'override' ||
    (outcome === 'expired' && !decision.alreadyIn)
  );
  return db.transaction(() => {
    let attendanceId = null;
    if (writesAttendance) {
      if (outcome === 'override' && decision.alreadyIn && decision.lastAttendanceId) {
        attendanceId = decision.lastAttendanceId;
        db.prepare('UPDATE attendances SET override_reason = ?, recorded_by = ? WHERE id = ?')
          .run(overrideReason, userId, attendanceId);
      } else {
        attendanceId = Number(db.prepare('INSERT INTO attendances (member_id, check_in, method, recorded_by, override_reason) VALUES (?, ?, ?, ?, ?)')
          .run(decision.member.member_id, at, method, userId, overrideReason).lastInsertRowid);
      }
    }
    const eventId = Number(db.prepare(`INSERT INTO access_events (at, method, member_id, outcome, reason, detail, attendance_id, user_id, test)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(at, method, decision.member?.member_id ?? null, outcome,
      overrideReason ? decision.reason : decision.reason ?? null, overrideReason ?? detail, attendanceId, userId, test ? 1 : 0).lastInsertRowid);
    if (overrideReason) {
      audit(db, { userId, action: 'checkin_override', entity: 'member', entityId: decision.member.member_id,
        details: { reason: overrideReason, rule: decision.reason, expiry: decision.member.expiration_date, attendance_id: attendanceId, test } });
    }
    return { ...decision, outcome, at, eventId, attendanceId, test };
  })();
}

/** Log a scanner or service failure (no member, no attendance). */
export function recordError(db, { userId, code, test = false, now = new Date() }) {
  db.prepare(`INSERT INTO access_events (at, method, outcome, reason, user_id, test) VALUES (?, 'fingerprint', 'error', ?, ?, ?)`)
    .run(nowStamp(now), code, userId, test ? 1 : 0);
}

/**
 * 1:N identification: compare one captured template with every live enrolment
 * for this provider, most recent visitors first, stopping at the first match.
 */
export async function identify(db, provider, probe) {
  const rows = db.prepare(`SELECT e.member_id, e.template_enc FROM biometric_enrollments e
    JOIN members m ON m.member_id = e.member_id
    LEFT JOIN (SELECT member_id, max(check_in) last FROM attendances GROUP BY member_id) a ON a.member_id = e.member_id
    WHERE e.revoked_at IS NULL AND e.provider = ?
    ORDER BY m.status = 'active' DESC, a.last DESC NULLS LAST`).all(provider.name);
  let unreadable = 0;
  for (const r of rows) {
    const gallery = openTemplate(r.template_enc, r.member_id);
    if (!gallery) { unreadable++; continue; }
    if (await provider.verify(probe, gallery)) return { memberId: r.member_id, compared: rows.length, unreadable };
  }
  return { memberId: null, compared: rows.length, unreadable };
}

/** Headline and supporting lines for a decision, shared by the page and the JSON response. */
export function describe(decision, { announceName = false } = {}) {
  const m = decision.member;
  const first = m?.name ? m.name.trim().split(/\s+/)[0] : '';
  const nice = first ? first[0].toUpperCase() + first.slice(1).toLowerCase() : '';
  let say = ANNOUNCE[decision.outcome] ?? '';
  const lastDay = ['granted', 'already_in', 'override'].includes(decision.outcome) && decision.daysLeft === 0;
  if (say && lastDay) {
    say = announceName && nice
      ? `Access granted, ${nice}. Today is your last day`
      : 'Access granted, today is your last day';
  } else if (say && announceName && nice && decision.outcome !== 'denied') {
    say += `. ${nice}`;
  }
  const titles = {
    granted: 'Access granted', already_in: 'Access granted', override: 'Access granted (override)',
    expired: 'Membership expired', denied: 'Access denied', error: 'Scanner problem',
  };
  const reasons = {
    not_found: 'This code or finger doesn’t match any member.',
    archived: 'This member is archived.',
    no_membership: 'This member has no membership on record.',
    no_match: 'Fingerprint not recognised. Try again, or use QR or search.',
    face_no_match: 'Face not recognised. Search for the member by name, phone or ID to check them in.',
    qr_unknown: 'This QR code isn’t valid. It may be an old card that was replaced.',
  };
  return { say, title: titles[decision.outcome] ?? '', reasonText: reasons[decision.reason] ?? null };
}

/** SQL select snippet for membership status at check-in (correlated subquery avoids row multiplication). */
export const ATTENDANCE_STATUS_SQL = `
  (SELECT ae.outcome FROM access_events ae WHERE ae.attendance_id = a.id ORDER BY ae.id DESC LIMIT 1) AS access_outcome,
  (SELECT ae.reason FROM access_events ae WHERE ae.attendance_id = a.id ORDER BY ae.id DESC LIMIT 1) AS access_reason,
  m.expiration_date, m.is_trainer, m.trainer_status`;

/** Membership status badge key & label for an attendance row at the time of check-in. */
export function attendanceMembership(row) {
  const out = row.access_outcome;
  const reason = row.access_reason;
  if (out === 'expired' || (out === 'override' && reason === 'expired')) return { key: 'expired', label: 'Expired' };
  if (out === 'override' && reason === 'no_membership') return { key: 'none', label: 'No membership' };
  if (out === 'granted' || out === 'already_in') {
    if (row.is_trainer === 1 && row.trainer_status === 'active' && !row.expiration_date) return { key: 'trainer', label: 'Trainer' };
    return { key: 'has_membership', label: 'Has membership' };
  }
  if (row.is_trainer === 1 && row.trainer_status === 'active' && !row.expiration_date) return { key: 'trainer', label: 'Trainer' };
  const day = String(row.check_in ?? '').slice(0, 10);
  if (row.expiration_date && day) {
    return row.expiration_date >= day
      ? { key: 'has_membership', label: 'Has membership' }
      : { key: 'expired', label: 'Expired' };
  }
  return { key: 'unknown', label: 'Not recorded' };
}

