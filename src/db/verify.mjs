// Post-migration checks. Compares the migrated database with the untouched
// source row by row. Any failure stops the import before the new file is used.

/** @returns {{ok: boolean, checks: {name: string, ok: boolean, detail: string}[]}} */
export function verifyAgainstSource(db, sourcePath) {
  const checks = [];
  const check = (name, ok, detail) => checks.push({ name, ok: Boolean(ok), detail });
  db.prepare('ATTACH DATABASE ? AS src').run(sourcePath);
  try {
    for (const t of ['members', 'attendances', 'transactions']) {
      const a = db.prepare(`SELECT count(*) n FROM src.${t}`).get().n;
      const b = db.prepare(`SELECT count(*) n FROM main.${t}`).get().n;
      check(`${t}: row count`, a === b, `source ${a}, migrated ${b}`);
    }

    const memberDiff = db.prepare(`SELECT count(*) n FROM src.members s LEFT JOIN main.members m USING (member_id)
      WHERE m.member_id IS NULL OR m.name IS NOT s.name OR m.phone_number IS NOT s.phone_number
         OR m.registration_date IS NOT s.registration_date OR m.expiration_date IS NOT s.expiration_date`).get().n;
    check('members: every row and value identical', memberDiff === 0, `${memberDiff} differing rows`);

    const attDiff = db.prepare(`SELECT count(*) n FROM src.attendances s LEFT JOIN main.attendances m USING (id)
      WHERE m.id IS NULL OR m.member_id IS NOT s.member_id OR m.check_in IS NOT s.check_in`).get().n;
    check('attendances: every ID and value identical', attDiff === 0, `${attDiff} differing rows`);

    const txDiff = db.prepare(`SELECT count(*) n FROM src.transactions s LEFT JOIN main.transactions m USING (id)
      WHERE m.id IS NULL OR m.member_id IS NOT s.member_id OR m.amount IS NOT s.amount
         OR m.membership_plan IS NOT s.membership_plan OR m.payment_method IS NOT s.payment_method
         OR m.expiration_date IS NOT s.expiration_date OR m.timestamp IS NOT s.timestamp`).get().n;
    check('transactions: every ID and value identical', txDiff === 0, `${txDiff} differing rows`);

    const srcSum = db.prepare(`SELECT coalesce(sum(CASE WHEN typeof(amount) = 'integer' THEN amount END), 0) s FROM src.transactions`).get().s;
    const paySum = db.prepare(`SELECT coalesce(sum(amount), 0) s FROM main.payments WHERE source = 'legacy'`).get().s;
    check('legacy payments total equals source transactions total', srcSum === paySum, `source ₹${srcSum}, payments ₹${paySum}`);

    const unlinked = db.prepare(`SELECT count(*) n FROM main.transactions t
      WHERE (SELECT count(*) FROM payments p WHERE p.legacy_transaction_id = t.id) <> 1
         OR (SELECT count(*) FROM memberships m WHERE m.legacy_transaction_id = t.id) <> 1`).get().n;
    check('each legacy transaction has exactly one payment and one membership period', unlinked === 0, `${unlinked} transactions not linked once`);

    const fk = db.pragma('main.foreign_key_check');
    check('foreign keys', fk.length === 0, `${fk.length} violations`);

    const integrity = db.pragma('main.integrity_check', { simple: true });
    check('integrity_check', integrity === 'ok', integrity);

    const cascade = db.prepare(`SELECT count(*) n FROM sqlite_master WHERE sql LIKE '%ON DELETE CASCADE%' AND name IN ('attendances', 'transactions', 'memberships', 'payments')`).get().n;
    check('no cascade deletes on history tables', cascade === 0, `${cascade} tables with cascade`);

    const noQr = db.prepare(`SELECT count(*) n FROM main.members WHERE qr_token IS NULL`).get().n;
    check('every member has a QR token', noQr === 0, `${noQr} without`);
  } finally {
    db.exec('DETACH DATABASE src');
  }
  return { ok: checks.every((c) => c.ok), checks };
}
