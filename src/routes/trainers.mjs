import { html, raw } from '../lib/html.mjs';
import { displayDate, displayDateTime, isIsoDate, nowStamp, today } from '../lib/dates.mjs';
import { rupees, count, displayName, formatPhone, METHOD_LABELS } from '../lib/format.mjs';
import { audit, diff } from '../lib/audit.mjs';
import { hashPassword, passwordProblem } from '../lib/auth.mjs';
import { normalisePhone, isValidPhone, newQrToken, PAYMENT_METHODS } from '../lib/memberships.mjs';
import { csrfField, errorSummary, field, badge, emptyState, person } from '../views/layout.mjs';
import { userErrors } from './auth.mjs';
import { avatar } from './members.mjs';

function validateTrainer(body, { db, existingMemberId = null, existingUser = null } = {}) {
  const v = {
    name: String(body.name ?? '').trim().replace(/\s+/g, ' '),
    phone_number: normalisePhone(body.phone_number),
    trainer_email: String(body.email ?? '').trim() || null,
    trainer_joining_date: String(body.joining_date ?? '').trim() || null,
    trainer_salary: String(body.salary ?? '').trim(),
    notes: String(body.notes ?? '').trim() || null,
  };
  const errors = {};
  if (v.name.length < 2 || v.name.length > 100) errors.name = 'Enter the trainer’s full name.';
  if (!isValidPhone(v.phone_number)) errors.phone_number = 'Enter a 10-digit mobile number starting with 6, 7, 8 or 9.';
  if (v.trainer_email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.trainer_email)) errors.email = 'Enter an email address like name@example.com, or leave it empty.';
  if (v.trainer_joining_date && !isIsoDate(v.trainer_joining_date)) errors.joining_date = 'Enter a valid date.';
  if (v.trainer_salary === '') v.trainer_salary = null;
  else if (!/^\d+$/.test(v.trainer_salary)) errors.salary = 'Enter the monthly salary in whole rupees, or leave it empty.';
  else v.trainer_salary = Number(v.trainer_salary);
  if (v.notes && v.notes.length > 1000) errors.notes = 'Use 1,000 characters or fewer.';

  const clash = !errors.name && !errors.phone_number
    ? db.prepare(`SELECT member_id, is_trainer FROM members WHERE lower(trim(name)) = lower(?) AND phone_number = ? AND member_id IS NOT ?`)
      .get(v.name, v.phone_number, existingMemberId)
    : null;

  const login = {
    create: Boolean(body.create_login),
    username: String(body.username ?? '').trim(),
    password: String(body.password ?? ''),
    confirm: String(body.confirm ?? ''),
    active: body.login_active ? 1 : 0,
  };
  if (!existingUser && login.create) {
    const ue = userErrors({ display_name: v.name || 'Trainer', username: login.username, password: login.password, confirm: login.confirm }, { requirePassword: true });
    if (ue.username) errors.username = ue.username;
    else if (db.prepare('SELECT 1 FROM users WHERE username = ?').get(login.username)) errors.username = 'That username is taken.';
    if (ue.password) errors.password = ue.password;
    if (ue.confirm) errors.confirm = ue.confirm;
  } else if (existingUser && login.password) {
    const p = passwordProblem(login.password, existingUser.username);
    if (p) errors.password = p;
    else if (login.password !== login.confirm) errors.confirm = 'The two new passwords don’t match.';
  }

  return { v, errors, login, clash };
}

function nextTrainerId(db) {
  const row = db.prepare(`SELECT coalesce(max(CAST(substr(member_id, 4) AS INTEGER)), 0) + 1 n FROM members WHERE member_id GLOB 'TR-[0-9]*'`).get();
  let n = row.n;
  for (;;) {
    const id = `TR-${String(n).padStart(4, '0')}`;
    if (!db.prepare('SELECT 1 FROM members WHERE member_id = ?').get(id)) return id;
    n++;
  }
}

export default async function trainerRoutes(app) {
  const { db } = app;
  app.addHook('preHandler', async (req, reply) => {
    if (req.url.startsWith('/trainers')) return app.requireOwner(req, reply);
  });

  const get = (id) => db.prepare(`SELECT m.*, u.username AS login_username, u.active AS login_active, u.role AS login_role
    FROM members m LEFT JOIN users u ON u.id = m.user_id
    WHERE m.member_id = ? AND m.is_trainer = 1`).get(id);
  const notFound = (reply) => reply.code(404).page({ title: 'Trainer not found', body: html`<p>No trainer has that ID.</p><p><a class="btn" href="/trainers">Back to trainers</a></p>` });
  const salaryOn = (req) => req.settings.salary_module === 'on';
  const crumbs = [{ href: '/trainers', label: 'Trainers' }];

  const trainerHistory = (id) => db.prepare(`SELECT
      (SELECT count(*) FROM payments WHERE member_id = @id) payments,
      (SELECT count(*) FROM attendances WHERE member_id = @id) visits,
      (SELECT count(*) FROM memberships WHERE member_id = @id) periods,
      (SELECT count(*) FROM transactions WHERE member_id = @id) legacy,
      (SELECT count(*) FROM trainer_payments WHERE trainer_id = @id) salaries`).get({ id });

  app.get('/trainers', async (req, reply) => {
    const q = String(req.query.q ?? '').trim();
    const status = ['active', 'inactive'].includes(req.query.status) ? req.query.status : 'active';
    const like = `%${q.replace(/[\\%_]/g, (c) => '\\' + c)}%`;
    const rows = db.prepare(`SELECT m.*, u.username AS login_username, u.active AS login_active
      FROM members m LEFT JOIN users u ON u.id = m.user_id
      WHERE m.is_trainer = 1 AND m.trainer_status = ?
        AND (? = '' OR m.name LIKE ? ESCAPE '\\' OR m.phone_number LIKE ? ESCAPE '\\' OR m.member_id LIKE ? ESCAPE '\\')
      ORDER BY m.name COLLATE NOCASE`).all(status, q, like, like, like);
    const counts = db.prepare(`SELECT sum(trainer_status = 'active') active, sum(trainer_status = 'inactive') inactive FROM members WHERE is_trainer = 1`).get();
    return reply.page({
      title: 'Trainers', active: 'trainers',
      actions: html`<a class="btn btn-primary" href="/trainers/new">Add trainer</a> <a class="btn" href="/trainers/promote">Move member to trainer</a>`,
      body: html`
        <form class="toolbar" method="get" action="/trainers" role="search" aria-label="Filter this list">
          <div class="field grow"><label for="f-q">Search trainers</label><input id="f-q" name="q" type="search" value="${q}"></div>
          <input type="hidden" name="status" value="${status}">
          <button class="btn" type="submit">Search</button>
        </form>
        <ul class="chips" aria-label="Filter trainers">
          <li><a href="/trainers?status=active" ${status === 'active' ? raw('aria-current="true"') : ''}>Active (${count(counts.active)})</a></li>
          <li><a href="/trainers?status=inactive" ${status === 'inactive' ? raw('aria-current="true"') : ''}>Inactive (${count(counts.inactive)})</a></li>
        </ul>
        ${rows.length === 0 ? emptyState(q ? `No trainers match “${q}”` : `No ${status} trainers`, 'Trainers share face, QR and attendance check-in with members, plus salary and staff login.', html`<a class="btn btn-primary" href="/trainers/new">Add trainer</a>`) : html`
        <div class="table-wrap"><table class="table-responsive">
          <thead><tr><th scope="col">Name</th><th scope="col">ID</th><th scope="col">Phone</th><th scope="col">Joined</th>${salaryOn(req) ? html`<th scope="col" class="num">Monthly salary</th>` : ''}<th scope="col">System login</th><th scope="col">Status</th></tr></thead>
          <tbody>${rows.map((t) => html`<tr>
            <td data-label="Name">${person({ name: displayName(t.name), href: `/trainers/${t.member_id}`, photo: t.photo_path ? `/members/${t.member_id}/photo?v=${t.updated_at ?? ''}` : null })}</td>
            <td data-label="ID" class="mono">${t.member_id}</td>
            <td data-label="Phone">${formatPhone(t.phone_number)}</td>
            <td data-label="Joined">${displayDate(t.trainer_joining_date)}</td>
            ${salaryOn(req) ? html`<td data-label="Salary" class="num">${t.trainer_salary === null ? '—' : rupees(t.trainer_salary)}</td>` : ''}
            <td data-label="System login">${t.login_username ? html`<span class="mono">${t.login_username}</span>${t.login_active ? '' : ' (off)'}` : '—'}</td>
            <td data-label="Status">${badge(t.trainer_status === 'active' ? 'active' : 'inactive')}</td>
          </tr>`)}</tbody>
        </table></div>`}`,
    });
  });

  const form = (req, action, v, errors = {}, { submit = 'Save', existingUser = null, lockIdentity = false, clash = null } = {}) => html`${errorSummary(errors)}
    ${clash ? html`<div class="notice notice-warn" role="alert"><strong>${displayName(clash.name)}</strong> (${clash.member_id}) is already in the member list.
      ${clash.is_trainer ? html`<a href="/trainers/${clash.member_id}">Open trainer profile</a>` : html`<a href="/trainers/from-member/${clash.member_id}">Move this member to trainer instead</a>`}.</div>` : ''}
    <form method="post" action="${action}" class="panel" novalidate>
      ${csrfField(req)}
      <div class="form-grid">
        ${field({ name: 'name', label: 'Full name', value: v.name, error: errors.name, required: true, attrs: lockIdentity ? { readonly: true } : {} })}
        ${field({ name: 'phone_number', label: 'Mobile number', type: 'tel', value: v.phone_number, error: errors.phone_number, required: true, attrs: { inputmode: 'numeric', ...(lockIdentity ? { readonly: true } : {}) } })}
        ${field({ name: 'email', label: 'Email', type: 'email', value: v.email, error: errors.email })}
        ${field({ name: 'joining_date', label: 'Joining date', type: 'date', value: v.joining_date, error: errors.joining_date })}
        ${field({ name: 'salary', label: 'Monthly salary (₹)', type: 'number', value: v.salary, error: errors.salary, attrs: { min: 0, step: 1, inputmode: 'numeric' }, hint: 'Visible to the owner only.' })}
      </div>
      ${field({ name: 'notes', label: 'Notes', type: 'textarea', value: v.notes, error: errors.notes })}

      <h2>System access (Staff login)</h2>
      ${existingUser ? html`
        <p>Linked account: <strong class="mono">${existingUser.username}</strong> (${existingUser.role === 'owner' ? 'Owner' : 'Staff'}).
          <a href="/staff/${existingUser.id}">Manage in Staff accounts</a></p>
        ${field({ name: 'login_active', label: 'Account can sign in', type: 'checkbox', value: v.login_active })}
        <div class="form-grid">
          ${field({ name: 'password', label: 'Reset password (optional)', type: 'password', error: errors.password, hint: 'Leave empty to keep the current password.', attrs: { autocomplete: 'new-password' } })}
          ${field({ name: 'confirm', label: 'Type the new password again', type: 'password', error: errors.confirm, attrs: { autocomplete: 'new-password' } })}
        </div>`
      : html`
        ${field({ name: 'create_login', label: 'Give this trainer a Staff login account', type: 'checkbox', value: v.create_login, hint: 'Lets them sign in to the desk, members and check-in screens (without access to payment totals or settings).' })}
        <div class="form-grid">
          ${field({ name: 'username', label: 'Username', value: v.username, error: errors.username, hint: 'Letters, numbers, dots or dashes.', attrs: { autocapitalize: 'none', spellcheck: 'false', autocomplete: 'off' } })}
          ${field({ name: 'password', label: 'Password', type: 'password', error: errors.password, hint: 'At least 10 characters.', attrs: { autocomplete: 'new-password' } })}
          ${field({ name: 'confirm', label: 'Type the password again', type: 'password', error: errors.confirm, attrs: { autocomplete: 'new-password' } })}
        </div>`}
      <div class="btn-row"><button class="btn btn-primary" type="submit">${submit}</button><a class="btn btn-quiet" href="/trainers">Cancel</a></div>
    </form>`;

  app.get('/trainers/new', async (req, reply) => reply.page({
    title: 'Add trainer', active: 'trainers', crumbs,
    body: form(req, '/trainers/new', { joining_date: today() }, {}, { submit: 'Add trainer' }),
  }));

  app.post('/trainers/new', async (req, reply) => {
    const { v, errors, login, clash } = validateTrainer(req.body, { db });
    if (clash) errors.phone_number = errors.phone_number ?? `${displayName(clash.name)} is already registered (${clash.member_id}).`;
    if (Object.keys(errors).length) {
      return reply.code(422).page({ title: 'Add trainer', active: 'trainers', crumbs, body: form(req, '/trainers/new', req.body, errors, { submit: 'Add trainer', clash }) });
    }
    const passwordHash = login.create ? await hashPassword(login.password) : null;
    const id = db.transaction(() => {
      const tid = nextTrainerId(db);
      const now = nowStamp();
      let userId = null;
      if (login.create) {
        userId = Number(db.prepare(`INSERT INTO users (username, display_name, role, password_hash, created_at, updated_at) VALUES (?, ?, 'staff', ?, ?, ?)`)
          .run(login.username, v.name, passwordHash, now, now).lastInsertRowid);
        audit(db, { userId: req.user.id, action: 'create_user', entity: 'user', entityId: userId, details: { after: { username: login.username, role: 'staff', trainer_id: tid } } });
      }
      db.prepare(`INSERT INTO members (member_id, name, phone_number, registration_date, expiration_date, status, notes, qr_token,
          source, is_trainer, trainer_email, trainer_joining_date, trainer_salary, trainer_status, user_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, NULL, 'active', ?, ?, 'app', 1, ?, ?, ?, 'active', ?, ?, ?)`)
        .run(tid, v.name, v.phone_number, v.trainer_joining_date || today(), v.notes, newQrToken(),
          v.trainer_email, v.trainer_joining_date, v.trainer_salary, userId, now, now);
      audit(db, { userId: req.user.id, action: 'create_trainer', entity: 'trainer', entityId: tid, details: { after: { ...v, username: login.create ? login.username : null } } });
      return tid;
    })();
    return reply.redirect(`/trainers/${id}?n=trainer_created`);
  });

  // ----- Move existing member to trainer ----------------------------------------
  app.get('/trainers/promote', async (req, reply) => {
    const q = String(req.query.q ?? '').trim();
    const like = `%${q.replace(/[\\%_]/g, (c) => '\\' + c)}%`;
    const rows = q
      ? db.prepare(`SELECT member_id, name, phone_number, expiration_date, photo_path, updated_at FROM members
          WHERE status = 'active' AND is_trainer = 0 AND (name LIKE ? ESCAPE '\\' OR phone_number LIKE ? ESCAPE '\\' OR member_id LIKE ? ESCAPE '\\')
          ORDER BY name COLLATE NOCASE LIMIT 30`).all(like, like, like)
      : db.prepare(`SELECT member_id, name, phone_number, expiration_date, photo_path, updated_at FROM members
          WHERE status = 'active' AND is_trainer = 0 ORDER BY created_at DESC, name COLLATE NOCASE LIMIT 20`).all();
    return reply.page({
      title: 'Move member to trainer', active: 'trainers', crumbs,
      body: html`<p class="hint">Select an existing active member to make them a trainer. Their photo, face recognition, QR code and attendance history stay in one record.</p>
        <form class="toolbar" method="get" action="/trainers/promote" role="search">
          <div class="field grow"><label for="f-q">Search members by name, phone or ID</label><input id="f-q" name="q" type="search" value="${q}"></div>
          <button class="btn btn-primary" type="submit">Search</button>
        </form>
        ${rows.length === 0 ? emptyState('No matching active members', 'Try a different name or phone number.') : html`
        <div class="table-wrap"><table class="table-responsive">
          <thead><tr><th scope="col">Member</th><th scope="col">ID</th><th scope="col">Phone</th><th scope="col"><span class="visually-hidden">Action</span></th></tr></thead>
          <tbody>${rows.map((m) => html`<tr>
            <td data-label="Member">${person({ name: displayName(m.name), href: `/members/${m.member_id}`, photo: m.photo_path ? `/members/${m.member_id}/photo?v=${m.updated_at ?? ''}` : null })}</td>
            <td data-label="ID" class="mono">${m.member_id}</td>
            <td data-label="Phone">${formatPhone(m.phone_number)}</td>
            <td><a class="btn btn-primary" href="/trainers/from-member/${m.member_id}">Select</a></td>
          </tr>`)}</tbody>
        </table></div>`}`,
    });
  });

  app.get('/trainers/from-member/:id', async (req, reply) => {
    const m = db.prepare('SELECT * FROM members WHERE member_id = ?').get(req.params.id);
    if (!m) return notFound(reply);
    if (m.is_trainer) return reply.redirect(`/trainers/${m.member_id}`);
    if (m.status === 'archived') {
      return reply.code(409).page({ title: 'Member is archived', active: 'trainers', crumbs, body: html`<p>Restore <a href="/members/${m.member_id}">${displayName(m.name)}</a> before making them a trainer.</p>` });
    }
    return reply.page({
      title: `Make trainer: ${displayName(m.name)}`, active: 'trainers', crumbs,
      body: form(req, `/trainers/from-member/${m.member_id}`, { name: m.name, phone_number: m.phone_number, notes: m.notes, joining_date: today() }, {}, { submit: 'Make trainer', lockIdentity: true }),
    });
  });

  app.post('/trainers/from-member/:id', async (req, reply) => {
    const m = db.prepare('SELECT * FROM members WHERE member_id = ?').get(req.params.id);
    if (!m) return notFound(reply);
    if (m.is_trainer) return reply.redirect(`/trainers/${m.member_id}`);
    if (m.status === 'archived') return reply.redirect(`/members/${m.member_id}`);
    const existingUser = m.user_id ? db.prepare('SELECT * FROM users WHERE id = ?').get(m.user_id) : null;
    const { v, errors, login } = validateTrainer({ ...req.body, name: m.name, phone_number: m.phone_number }, { db, existingMemberId: m.member_id, existingUser });
    if (Object.keys(errors).length) {
      return reply.code(422).page({ title: `Make trainer: ${displayName(m.name)}`, active: 'trainers', crumbs,
        body: form(req, `/trainers/from-member/${m.member_id}`, { ...req.body, name: m.name, phone_number: m.phone_number }, errors, { submit: 'Make trainer', existingUser, lockIdentity: true }) });
    }
    const passwordHash = !existingUser && login.create ? await hashPassword(login.password) : null;
    db.transaction(() => {
      const now = nowStamp();
      let userId = m.user_id ?? null;
      if (!existingUser && login.create) {
        userId = Number(db.prepare(`INSERT INTO users (username, display_name, role, password_hash, created_at, updated_at) VALUES (?, ?, 'staff', ?, ?, ?)`)
          .run(login.username, m.name, passwordHash, now, now).lastInsertRowid);
        audit(db, { userId: req.user.id, action: 'create_user', entity: 'user', entityId: userId, details: { after: { username: login.username, role: 'staff', trainer_id: m.member_id } } });
      }
      db.prepare(`UPDATE members SET is_trainer = 1, trainer_email = ?, trainer_joining_date = ?, trainer_salary = ?, trainer_status = 'active',
          notes = ?, user_id = ?, updated_at = ? WHERE member_id = ?`)
        .run(v.trainer_email, v.trainer_joining_date, v.trainer_salary, v.notes, userId, now, m.member_id);
      audit(db, { userId: req.user.id, action: 'promote_trainer', entity: 'trainer', entityId: m.member_id, details: { after: { ...v, username: login.create ? login.username : null } } });
    })();
    return reply.redirect(`/trainers/${m.member_id}?n=trainer_promoted`);
  });

  // ----- Trainer profile --------------------------------------------------------
  app.get('/trainers/:id', async (req, reply) => {
    const t = get(req.params.id);
    if (!t) return notFound(reply);
    const pays = db.prepare('SELECT * FROM trainer_payments WHERE trainer_id = ? ORDER BY period DESC, id DESC').all(t.member_id);
    const h = trainerHistory(t.member_id);
    const hasMemberHistory = h.payments + h.visits + h.periods + h.legacy > 0;
    const hasFace = Boolean(db.prepare('SELECT 1 FROM face_enrollments WHERE member_id = ? AND revoked_at IS NULL').get(t.member_id));
    const hasFinger = Boolean(db.prepare('SELECT 1 FROM biometric_enrollments WHERE member_id = ? AND revoked_at IS NULL').get(t.member_id));
    return reply.page({
      title: displayName(t.name), active: 'trainers', crumbs,
      heading: html`<span class="member-head">${avatar(t)}<span>${displayName(t.name)} ${badge(t.trainer_status === 'active' ? 'active' : 'inactive')}</span></span>`,
      actions: html`<a class="btn" href="/trainers/${t.member_id}/edit">Edit</a>
        <a class="btn" href="/members/${t.member_id}">Member profile</a>
        <form class="inline-form" method="post" action="/trainers/${t.member_id}/status" ${t.trainer_status === 'active' ? raw('data-confirm="Mark this trainer as inactive? Their staff login will also be turned off."') : ''}>${csrfField(req)}
          <input type="hidden" name="status" value="${t.trainer_status === 'active' ? 'inactive' : 'active'}">
          <button class="btn" type="submit">${t.trainer_status === 'active' ? 'Mark inactive' : 'Mark active'}</button></form>`,
      body: html`
        <div class="cols">
          <section class="panel"><h2>Details</h2><dl class="facts">
            <dt>ID</dt><dd class="mono">${t.member_id}</dd>
            <dt>Mobile</dt><dd>${formatPhone(t.phone_number)}</dd>
            <dt>Email</dt><dd>${t.trainer_email ?? '—'}</dd>
            <dt>Joined</dt><dd>${displayDate(t.trainer_joining_date)}</dd>
            <dt>Monthly salary</dt><dd>${t.trainer_salary === null ? '—' : rupees(t.trainer_salary)}</dd>
            <dt>System login</dt><dd>${t.login_username ? html`<span class="mono">${t.login_username}</span> (${t.login_role}, ${t.login_active ? 'active' : 'off'})` : 'None'}</dd>
            ${t.notes ? html`<dt>Notes</dt><dd>${t.notes}</dd>` : ''}
          </dl></section>
          <section class="panel"><h2>Check-in &amp; biometrics</h2>
            <p class="hint">Trainers check in with the same face, fingerprint or QR scanner at the desk—one scan records their attendance.</p>
            <p><strong>Face:</strong> ${hasFace ? 'enrolled' : 'not enrolled'} · <a href="/members/${t.member_id}/face">${hasFace ? 'Manage face' : 'Enrol face'}</a></p>
            <p><strong>Fingerprint:</strong> ${hasFinger ? 'enrolled' : 'not enrolled'} · <a href="/members/${t.member_id}/fingerprint">${hasFinger ? 'Manage fingerprint' : 'Enrol fingerprint'}</a></p>
            <div class="btn-row">
              <a class="btn" href="/members/${t.member_id}/card">Print QR card</a>
              <a class="btn" href="/members/${t.member_id}/attendance">Attendance (${count(h.visits)})</a>
            </div>
          </section>
        </div>
        ${salaryOn(req) ? html`<section class="panel"><div class="panel-head"><h2>Salary payments</h2><a href="/trainers/${t.member_id}/salary">Record salary payment</a></div>
          ${pays.length ? html`<div class="table-wrap"><table><thead><tr><th scope="col">Month</th><th scope="col">Paid on</th><th scope="col" class="num">Amount</th><th scope="col">Method</th><th scope="col">Note</th></tr></thead>
            <tbody>${pays.map((p) => html`<tr><td>${p.period}</td><td>${displayDateTime(p.paid_at)}</td><td class="num">${rupees(p.amount)}</td><td>${METHOD_LABELS[p.method]}${p.reference ? html` <span class="mono">${p.reference}</span>` : ''}</td><td>${p.note ?? ''}</td></tr>`)}</tbody></table></div>`
            : html`<p class="muted">No salary payments recorded.</p>`}</section>`
          : html`<p class="muted">Salary tracking is off. Turn it on in <a href="/settings">Settings</a> to record salary payments.</p>`}
        <section class="panel danger-zone"><h2>Remove trainer</h2>
          ${pays.length ? html`<p>This trainer has salary records, so they can’t be removed. Mark them inactive instead; their records are kept.</p>`
            : hasMemberHistory ? html`<p>This person has member attendance or payment history, so their member record is kept. Removing the trainer role ends trainer access and disables their staff login.</p>
              <form method="post" action="/trainers/${t.member_id}/delete" data-confirm="Remove trainer role from ${displayName(t.name)}?">${csrfField(req)}<input type="hidden" name="mode" value="demote"><button class="btn btn-danger" type="submit">Remove trainer role</button></form>`
            : html`<p>Removes this trainer permanently. Use “Mark inactive” if they might return.</p>
              <form method="post" action="/trainers/${t.member_id}/delete" data-confirm="Remove ${displayName(t.name)} permanently? This can’t be undone.">${csrfField(req)}<button class="btn btn-danger" type="submit">Remove trainer</button></form>`}
        </section>`,
    });
  });

  app.get('/trainers/:id/edit', async (req, reply) => {
    const t = get(req.params.id);
    if (!t) return notFound(reply);
    const existingUser = t.user_id ? db.prepare('SELECT * FROM users WHERE id = ?').get(t.user_id) : null;
    return reply.page({
      title: `Edit ${displayName(t.name)}`, active: 'trainers', crumbs,
      body: form(req, `/trainers/${t.member_id}/edit`, {
        name: t.name, phone_number: t.phone_number, email: t.trainer_email, joining_date: t.trainer_joining_date,
        salary: t.trainer_salary, notes: t.notes, login_active: existingUser ? existingUser.active === 1 : false,
      }, {}, { existingUser }),
    });
  });

  app.post('/trainers/:id/edit', async (req, reply) => {
    const t = get(req.params.id);
    if (!t) return notFound(reply);
    const existingUser = t.user_id ? db.prepare('SELECT * FROM users WHERE id = ?').get(t.user_id) : null;
    const { v, errors, login, clash } = validateTrainer(req.body, { db, existingMemberId: t.member_id, existingUser });
    if (clash) errors.phone_number = errors.phone_number ?? `${displayName(clash.name)} is already registered (${clash.member_id}).`;
    if (Object.keys(errors).length) {
      return reply.code(422).page({ title: `Edit ${displayName(t.name)}`, active: 'trainers', crumbs,
        body: form(req, `/trainers/${t.member_id}/edit`, { ...req.body, login_active: Boolean(req.body.login_active) }, errors, { existingUser, clash }) });
    }
    const newHash = (login.create || (existingUser && login.password)) ? await hashPassword(login.password) : null;
    const before = { name: t.name, phone_number: t.phone_number, trainer_email: t.trainer_email, trainer_joining_date: t.trainer_joining_date, trainer_salary: t.trainer_salary, notes: t.notes };
    const d = diff(before, v);
    db.transaction(() => {
      const now = nowStamp();
      let userId = t.user_id ?? null;
      if (!existingUser && login.create) {
        userId = Number(db.prepare(`INSERT INTO users (username, display_name, role, password_hash, created_at, updated_at) VALUES (?, ?, 'staff', ?, ?, ?)`)
          .run(login.username, v.name, newHash, now, now).lastInsertRowid);
        audit(db, { userId: req.user.id, action: 'create_user', entity: 'user', entityId: userId, details: { after: { username: login.username, role: 'staff', trainer_id: t.member_id } } });
      } else if (existingUser) {
        const nextActive = existingUser.id === req.user.id ? existingUser.active : login.active;
        db.prepare(`UPDATE users SET display_name = ?, active = ?, password_hash = coalesce(?, password_hash),
          failed_logins = CASE WHEN ? IS NOT NULL THEN 0 ELSE failed_logins END,
          locked_until = CASE WHEN ? IS NOT NULL THEN NULL ELSE locked_until END, updated_at = ? WHERE id = ?`)
          .run(v.name, nextActive, newHash, newHash, newHash, now, existingUser.id);
        if (newHash || !nextActive) db.prepare('DELETE FROM sessions WHERE user_id = ?').run(existingUser.id);
      }
      if (d.changed || userId !== t.user_id) {
        db.prepare(`UPDATE members SET name = @name, phone_number = @phone_number, trainer_email = @trainer_email,
            trainer_joining_date = @trainer_joining_date, trainer_salary = @trainer_salary, notes = @notes, user_id = @userId, updated_at = @now
          WHERE member_id = @id`).run({ ...v, userId, now, id: t.member_id });
        audit(db, { userId: req.user.id, action: 'edit_trainer', entity: 'trainer', entityId: t.member_id, details: d });
      }
    })();
    return reply.redirect(`/trainers/${t.member_id}?n=trainer_updated`);
  });

  app.post('/trainers/:id/status', async (req, reply) => {
    const t = get(req.params.id);
    if (!t) return notFound(reply);
    const status = req.body.status === 'inactive' ? 'inactive' : 'active';
    const now = nowStamp();
    db.transaction(() => {
      db.prepare('UPDATE members SET trainer_status = ?, updated_at = ? WHERE member_id = ?').run(status, now, t.member_id);
      if (t.user_id && t.user_id !== req.user.id) {
        const active = status === 'active' ? 1 : 0;
        db.prepare('UPDATE users SET active = ?, updated_at = ? WHERE id = ?').run(active, now, t.user_id);
        if (!active) db.prepare('DELETE FROM sessions WHERE user_id = ?').run(t.user_id);
      }
      audit(db, { userId: req.user.id, action: 'trainer_status', entity: 'trainer', entityId: t.member_id, details: { before: { status: t.trainer_status }, after: { status } } });
    })();
    return reply.redirect(`/trainers/${t.member_id}?n=trainer_updated`);
  });

  app.post('/trainers/:id/delete', async (req, reply) => {
    const t = get(req.params.id);
    if (!t) return notFound(reply);
    const h = trainerHistory(t.member_id);
    if (h.salaries) {
      return reply.code(409).page({ title: 'Can’t remove trainer', active: 'trainers', body: html`<p>${displayName(t.name)} has ${h.salaries} salary records, which must be kept. Mark them inactive instead.</p><p><a class="btn" href="/trainers/${t.member_id}">Back</a></p>` });
    }
    const hasMemberHistory = h.payments + h.visits + h.periods + h.legacy > 0;
    const now = nowStamp();
    db.transaction(() => {
      if (t.user_id && t.user_id !== req.user.id) {
        db.prepare('UPDATE users SET active = 0, updated_at = ? WHERE id = ?').run(now, t.user_id);
        db.prepare('DELETE FROM sessions WHERE user_id = ?').run(t.user_id);
      }
      if (hasMemberHistory || req.body?.mode === 'demote') {
        audit(db, { userId: req.user.id, action: 'demote_trainer', entity: 'trainer', entityId: t.member_id, details: { before: t } });
        db.prepare(`UPDATE members SET is_trainer = 0, trainer_status = NULL, user_id = NULL, updated_at = ? WHERE member_id = ?`).run(now, t.member_id);
      } else {
        audit(db, { userId: req.user.id, action: 'delete_trainer', entity: 'trainer', entityId: t.member_id, details: { before: t } });
        db.prepare('DELETE FROM data_issues WHERE entity = ? AND entity_id = ?').run('member', t.member_id);
        db.prepare('DELETE FROM members WHERE member_id = ?').run(t.member_id);
      }
    })();
    return reply.redirect('/trainers?n=trainer_deleted');
  });

  // ----- Salary (only when the salary module is on) ------------------------------
  const salaryForm = (req, t, v, errors = {}) => html`${errorSummary(errors)}
    <form method="post" action="/trainers/${t.member_id}/salary" class="panel narrow" novalidate>
      ${csrfField(req)}
      <div class="form-grid">
        ${field({ name: 'period', label: 'Salary for month', type: 'month', value: v.period, error: errors.period, required: true })}
        ${field({ name: 'amount', label: 'Amount (₹)', type: 'number', value: v.amount, error: errors.amount, required: true, attrs: { min: 1, step: 1, inputmode: 'numeric' } })}
        ${field({ name: 'method', label: 'Paid by', type: 'select', value: v.method, error: errors.method, required: true, options: [{ value: '', label: 'Choose…' }, ...PAYMENT_METHODS.map((k) => ({ value: k, label: METHOD_LABELS[k] }))] })}
        ${field({ name: 'reference', label: 'Reference', value: v.reference })}
      </div>
      ${field({ name: 'note', label: 'Note', value: v.note })}
      <div class="btn-row"><button class="btn btn-primary" type="submit">Record payment</button><a class="btn btn-quiet" href="/trainers/${t.member_id}">Cancel</a></div>
    </form>`;

  app.get('/trainers/:id/salary', async (req, reply) => {
    const t = get(req.params.id);
    if (!t || !salaryOn(req)) return notFound(reply);
    return reply.page({ title: `Salary: ${displayName(t.name)}`, active: 'trainers', crumbs, body: salaryForm(req, t, { period: today().slice(0, 7), amount: t.trainer_salary ?? '', method: 'cash' }) });
  });

  app.post('/trainers/:id/salary', async (req, reply) => {
    const t = get(req.params.id);
    if (!t || !salaryOn(req)) return notFound(reply);
    const v = req.body;
    const errors = {};
    if (!/^\d{4}-\d{2}$/.test(v.period ?? '')) errors.period = 'Choose the month.';
    if (!/^\d+$/.test(v.amount ?? '') || Number(v.amount) <= 0) errors.amount = 'Enter the amount in whole rupees.';
    if (!PAYMENT_METHODS.includes(v.method)) errors.method = 'Choose how it was paid.';
    if (Object.keys(errors).length) return reply.code(422).page({ title: `Salary: ${displayName(t.name)}`, active: 'trainers', body: salaryForm(req, t, v, errors) });
    db.transaction(() => {
      const id = db.prepare(`INSERT INTO trainer_payments (trainer_id, period, amount, method, reference, paid_at, note, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(t.member_id, v.period, Number(v.amount), v.method, v.reference?.trim() || null, nowStamp(), v.note?.trim() || null, req.user.id, nowStamp()).lastInsertRowid;
      audit(db, { userId: req.user.id, action: 'trainer_salary', entity: 'trainer', entityId: t.member_id, details: { after: { id: Number(id), period: v.period, amount: Number(v.amount) } } });
    })();
    return reply.redirect(`/trainers/${t.member_id}?n=salary_recorded`);
  });
}
