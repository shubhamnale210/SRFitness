import { addDays, today as todayIST } from './dates.mjs';

export const MEMBER_FILTERS = {
  all: 'All current',
  active: 'Active',
  expiring: 'Expiring soon',
  expired: 'Expired',
  unpaid: 'Payment due',
  archived: 'Archived',
};
export const MEMBER_SORTS = {
  name: 'm.name COLLATE NOCASE',
  registered: 'm.registration_date',
  expiry: 'm.expiration_date',
  balance: 'balance',
};

// Per-member outstanding balance (app periods only; legacy dues are unknown).
const BALANCE = `(SELECT coalesce(sum(b.balance), 0) FROM membership_balances b WHERE b.member_id = m.member_id AND b.balance > 0)`;

/** Directory query with search, filter, sort and pagination. */
export function listMembers(db, { q = '', filter = 'all', sort = 'name', dir = 'asc', page = 1, perPage = 50, soonDays = 7, today = todayIST() } = {}) {
  const where = [];
  const params = {};
  const soon = addDays(today, soonDays);
  switch (filter) {
    case 'active': where.push(`m.status = 'active' AND (m.expiration_date >= @today OR (m.is_trainer = 1 AND m.trainer_status = 'active'))`); break;
    case 'expiring': where.push(`m.status = 'active' AND m.expiration_date BETWEEN @today AND @soon`); break;
    case 'expired': where.push(`m.status = 'active' AND NOT (m.is_trainer = 1 AND m.trainer_status = 'active') AND (m.expiration_date < @today OR m.expiration_date IS NULL)`); break;
    case 'unpaid': where.push(`m.status = 'active' AND ${BALANCE} > 0`); break;
    case 'archived': where.push(`m.status = 'archived'`); break;
    default: where.push(`m.status = 'active'`); filter = 'all';
  }
  const term = String(q).trim();
  if (term) {
    const digits = term.replace(/\D/g, '');
    const parts = [`m.name LIKE @like ESCAPE '\\'`, `m.member_id LIKE @like ESCAPE '\\'`];
    if (digits.length >= 3) parts.push(`m.phone_number LIKE @digits`);
    where.push(`(${parts.join(' OR ')})`);
    params.like = `%${term.replace(/[\\%_]/g, (c) => '\\' + c)}%`;
    params.digits = `%${digits}%`;
  }
  const sortCol = MEMBER_SORTS[sort] ?? MEMBER_SORTS.name;
  const direction = dir === 'desc' ? 'DESC' : 'ASC';
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  Object.assign(params, { today, soon });

  const total = db.prepare(`SELECT count(*) n FROM members m ${whereSql}`).get(params).n;
  const pages = Math.max(1, Math.ceil(total / perPage));
  const p = Math.min(Math.max(1, Number(page) || 1), pages);
  const rows = db.prepare(`SELECT m.member_id, m.name, m.phone_number, m.registration_date, m.registration_date_approx,
      m.expiration_date, m.status, m.photo_path, m.updated_at, m.is_trainer, m.trainer_status, ${BALANCE} AS balance,
      (SELECT max(check_in) FROM attendances a WHERE a.member_id = m.member_id) AS last_visit
    FROM members m ${whereSql}
    ORDER BY ${sortCol} ${direction} NULLS LAST, m.member_id
    LIMIT @limit OFFSET @offset`).all({ ...params, limit: perPage, offset: (p - 1) * perPage });
  return { rows, total, page: p, pages, filter, sort: MEMBER_SORTS[sort] ? sort : 'name', dir: direction.toLowerCase() };
}

/** Counts for the filter chips. */
export function memberCounts(db, { soonDays = 7, today = todayIST() } = {}) {
  const soon = addDays(today, soonDays);
  return db.prepare(`SELECT
      sum(status = 'active') AS "all",
      sum(status = 'active' AND (expiration_date >= @today OR (is_trainer = 1 AND trainer_status = 'active'))) AS active,
      sum(status = 'active' AND expiration_date BETWEEN @today AND @soon) AS expiring,
      sum(status = 'active' AND NOT (is_trainer = 1 AND trainer_status = 'active') AND (expiration_date < @today OR expiration_date IS NULL)) AS expired,
      (SELECT count(DISTINCT b.member_id) FROM membership_balances b JOIN members m2 ON m2.member_id = b.member_id
        WHERE b.balance > 0 AND m2.status = 'active') AS unpaid,
      sum(status = 'archived') AS archived
    FROM members`).get({ today, soon });
}

export const memberBalance = (db, memberId) =>
  db.prepare(`SELECT coalesce(sum(balance), 0) s FROM membership_balances WHERE member_id = ? AND balance > 0`).get(memberId).s;
