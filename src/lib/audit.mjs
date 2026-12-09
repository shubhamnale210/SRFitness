import { nowStamp } from './dates.mjs';

/** Record an important change. details: { before?, after?, reason? } */
export function audit(db, { userId, action, entity, entityId, details }) {
  db.prepare(`INSERT INTO audit_log (at, user_id, action, entity, entity_id, details) VALUES (?, ?, ?, ?, ?, ?)`)
    .run(nowStamp(), userId ?? null, action, entity, entityId === undefined ? null : String(entityId),
      details ? JSON.stringify(details) : null);
}

/** Only the fields that changed, for compact audit entries. */
export function diff(before, after) {
  const b = {}, a = {};
  for (const k of Object.keys(after)) {
    if ((before[k] ?? null) !== (after[k] ?? null)) { b[k] = before[k] ?? null; a[k] = after[k] ?? null; }
  }
  return { before: b, after: a, changed: Object.keys(a).length > 0 };
}
