import { html, raw } from '../lib/html.mjs';
import { displayDate, displayDateTime, isIsoDate, nowStamp, today } from '../lib/dates.mjs';
import { rupees, count, displayName, formatPhone, METHOD_LABELS } from '../lib/format.mjs';
import { audit, diff } from '../lib/audit.mjs';
import { normalisePhone, isValidPhone, PAYMENT_METHODS } from '../lib/memberships.mjs';
import { csrfField, errorSummary, field, badge, emptyState } from '../views/layout.mjs';

function validateTrainer(body) {
  const v = {
    name: String(body.name ?? '').trim().replace(/\s+/g, ' '),
    phone_number: normalisePhone(body.phone_number),
    email: String(body.email ?? '').trim() || null,
    joining_date: String(body.joining_date ?? '').trim() || null,
    salary: String(body.salary ?? '').trim(),
    notes: String(body.notes ?? '').trim() || null,
  };
  const errors = {};
  if (v.name.length < 2 || v.name.length > 100) errors.name = 'Enter the trainer’s full name.';
  if (!isValidPhone(v.phone_number)) errors.phone_number = 'Enter a 10-digit mobile number starting with 6, 7, 8 or 9.';
  if (v.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.email)) errors.email = 'Enter an email address like name@example.com, or leave it empty.';
  if (v.joining_date && !isIsoDate(v.joining_date)) errors.joining_date = 'Enter a valid date.';
  if (v.salary === '') v.salary = null;
  else if (!/^\d+$/.test(v.salary)) errors.salary = 'Enter the monthly salary in whole rupees, or leave it empty.';
  else v.salary = Number(v.salary);
  if (v.notes && v.notes.length > 1000) errors.notes = 'Use 1,000 characters or fewer.';
  return { v, errors };
}

export default async function trainerRoutes(app) {
  const { db } = app;
  app.addHook('preHandler', async (req, reply) => {
    if (req.url.startsWith('/trainers')) return app.requireOwner(req, reply);
  });

  const get = (id) => db.prepare('SELECT * FROM trainers WHERE trainer_id = ?').get(id);
  const notFound = (reply) => reply.code(404).page({ title: 'Trainer not found', body: html`<p>No trainer has that ID.</p><p><a class="btn" href="/trainers">Back to trainers</a></p>` });
  const salaryOn = (req) => req.settings.salary_module === 'on';
  const crumbs = [{ href: '/trainers', label: 'Trainers' }];

  app.get('/trainers', async (req, reply) => {
    const q = String(req.query.q ?? '').trim();
    const status = ['active', 'inactive'].includes(req.query.status) ? req.query.status : 'active';
    const like = `%${q.replace(/[\\%_]/g, (c) => '\\' + c)}%`;
    const rows = db.prepare(`SELECT * FROM trainers WHERE status = ? AND (? = '' OR name LIKE ? ESCAPE '\\' OR phone_number LIKE ? ESCAPE '\\' OR trainer_id LIKE ? ESCAPE '\\') ORDER BY name COLLATE NOCASE`)
      .all(status, q, like, like, like);
    const counts = db.prepare(`SELECT sum(status = 'active') active, sum(status = 'inactive') inactive FROM trainers`).get();
    return reply.page({
      title: 'Trainers', active: 'trainers',
      actions: html`<a class="btn btn-primary" href="/trainers/new">Add trainer</a>`,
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
        ${rows.length === 0 ? emptyState(q ? `No trainers match “${q}”` : `No ${status} trainers`, 'Trainers are staff, kept separately from gym members.', html`<a class="btn btn-primary" href="/trainers/new">Add trainer</a>`) : html`
        <div class="table-wrap"><table class="table-responsive">
          <thead><tr><th scope="col">Name</th><th scope="col">Trainer ID</th><th scope="col">Phone</th><th scope="col">Joined</th>${salaryOn(req) ? html`<th scope="col" class="num">Monthly salary</th>` : ''}<th scope="col">Status</th></tr></thead>
          <tbody>${rows.map((t) => html`<tr>
            <td data-label="Name"><a href="/trainers/${t.trainer_id}">${displayName(t.name)}</a></td>
            <td data-label="Trainer ID" class="mono">${t.trainer_id}</td>
            <td data-label="Phone">${formatPhone(t.phone_number)}</td>
            <td data-label="Joined">${displayDate(t.joining_date)}</td>
            ${salaryOn(req) ? html`<td data-label="Salary" class="num">${t.salary === null ? '—' : rupees(t.salary)}</td>` : ''}
            <td data-label="Status">${badge(t.status === 'active' ? 'active' : 'inactive')}</td>
          </tr>`)}</tbody>
        </table></div>`}`,
    });
  });

  const form = (req, action, v, errors = {}, submit = 'Save') => html`${errorSummary(errors)}
    <form method="post" action="${action}" class="panel" novalidate>
      ${csrfField(req)}
      <div class="form-grid">
        ${field({ name: 'name', label: 'Full name', value: v.name, error: errors.name, required: true })}
        ${field({ name: 'phone_number', label: 'Mobile number', type: 'tel', value: v.phone_number, error: errors.phone_number, required: true, attrs: { inputmode: 'numeric' } })}
        ${field({ name: 'email', label: 'Email', type: 'email', value: v.email, error: errors.email })}
        ${field({ name: 'joining_date', label: 'Joining date', type: 'date', value: v.joining_date, error: errors.joining_date })}
        ${field({ name: 'salary', label: 'Monthly salary (₹)', type: 'number', value: v.salary, error: errors.salary, attrs: { min: 0, step: 1, inputmode: 'numeric' }, hint: 'Visible to the owner only.' })}
      </div>
      ${field({ name: 'notes', label: 'Notes', type: 'textarea', value: v.notes, error: errors.notes })}
      <div class="btn-row"><button class="btn btn-primary" type="submit">${submit}</button><a class="btn btn-quiet" href="/trainers">Cancel</a></div>
    </form>`;

  app.get('/trainers/new', async (req, reply) => reply.page({ title: 'Add trainer', active: 'trainers', crumbs, body: form(req, '/trainers/new', { joining_date: today() }, {}, 'Add trainer') }));

  app.post('/trainers/new', async (req, reply) => {
    const { v, errors } = validateTrainer(req.body);
    if (Object.keys(errors).length) return reply.code(422).page({ title: 'Add trainer', active: 'trainers', crumbs, body: form(req, '/trainers/new', req.body, errors, 'Add trainer') });
    const id = db.transaction(() => {
      const n = db.prepare(`SELECT coalesce(max(CAST(substr(trainer_id, 4) AS INTEGER)), 0) + 1 n FROM trainers`).get().n;
      const tid = `TR-${String(n).padStart(4, '0')}`;
      const now = nowStamp();
      db.prepare(`INSERT INTO trainers (trainer_id, name, phone_number, email, joining_date, salary, notes, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(tid, v.name, v.phone_number, v.email, v.joining_date, v.salary, v.notes, now, now);
      audit(db, { userId: req.user.id, action: 'create_trainer', entity: 'trainer', entityId: tid, details: { after: v } });
      return tid;
    })();
    return reply.redirect(`/trainers/${id}?n=trainer_created`);
  });

  app.get('/trainers/:id', async (req, reply) => {
    const t = get(req.params.id);
    if (!t) return notFound(reply);
    const pays = db.prepare('SELECT * FROM trainer_payments WHERE trainer_id = ? ORDER BY period DESC, id DESC').all(t.trainer_id);
    return reply.page({
      title: displayName(t.name), active: 'trainers', crumbs,
      heading: html`${displayName(t.name)} ${badge(t.status === 'active' ? 'active' : 'inactive')}`,
      actions: html`<a class="btn" href="/trainers/${t.trainer_id}/edit">Edit</a>
        <form class="inline-form" method="post" action="/trainers/${t.trainer_id}/status" ${t.status === 'active' ? raw('data-confirm="Mark this trainer as inactive?"') : ''}>${csrfField(req)}
          <input type="hidden" name="status" value="${t.status === 'active' ? 'inactive' : 'active'}">
          <button class="btn" type="submit">${t.status === 'active' ? 'Mark inactive' : 'Mark active'}</button></form>`,
      body: html`
        <section class="panel"><h2>Details</h2><dl class="facts">
          <dt>Trainer ID</dt><dd class="mono">${t.trainer_id}</dd>
          <dt>Mobile</dt><dd>${formatPhone(t.phone_number)}</dd>
          <dt>Email</dt><dd>${t.email ?? '—'}</dd>
          <dt>Joined</dt><dd>${displayDate(t.joining_date)}</dd>
          <dt>Monthly salary</dt><dd>${t.salary === null ? '—' : rupees(t.salary)}</dd>
          ${t.notes ? html`<dt>Notes</dt><dd>${t.notes}</dd>` : ''}
        </dl></section>
        ${salaryOn(req) ? html`<section class="panel"><div class="panel-head"><h2>Salary payments</h2><a href="/trainers/${t.trainer_id}/salary">Record salary payment</a></div>
          ${pays.length ? html`<div class="table-wrap"><table><thead><tr><th scope="col">Month</th><th scope="col">Paid on</th><th scope="col" class="num">Amount</th><th scope="col">Method</th><th scope="col">Note</th></tr></thead>
            <tbody>${pays.map((p) => html`<tr><td>${p.period}</td><td>${displayDateTime(p.paid_at)}</td><td class="num">${rupees(p.amount)}</td><td>${METHOD_LABELS[p.method]}${p.reference ? html` <span class="mono">${p.reference}</span>` : ''}</td><td>${p.note ?? ''}</td></tr>`)}</tbody></table></div>`
            : html`<p class="muted">No salary payments recorded.</p>`}</section>`
          : html`<p class="muted">Salary tracking is off. Turn it on in <a href="/settings">Settings</a> to record salary payments.</p>`}
        <section class="panel danger-zone"><h2>Remove trainer</h2>
          ${pays.length ? html`<p>This trainer has salary records, so they can’t be removed. Mark them inactive instead; their records are kept.</p>`
            : html`<p>Removes this trainer permanently. Use “Mark inactive” if they might return.</p>
              <form method="post" action="/trainers/${t.trainer_id}/delete" data-confirm="Remove ${displayName(t.name)} permanently? This can’t be undone.">${csrfField(req)}<button class="btn btn-danger" type="submit">Remove trainer</button></form>`}
        </section>`,
    });
  });

  app.get('/trainers/:id/edit', async (req, reply) => {
    const t = get(req.params.id);
    if (!t) return notFound(reply);
    return reply.page({ title: `Edit ${displayName(t.name)}`, active: 'trainers', crumbs, body: form(req, `/trainers/${t.trainer_id}/edit`, t) });
  });

  app.post('/trainers/:id/edit', async (req, reply) => {
    const t = get(req.params.id);
    if (!t) return notFound(reply);
    const { v, errors } = validateTrainer(req.body);
    if (Object.keys(errors).length) return reply.code(422).page({ title: `Edit ${displayName(t.name)}`, active: 'trainers', crumbs, body: form(req, `/trainers/${t.trainer_id}/edit`, req.body, errors) });
    const d = diff(t, v);
    if (d.changed) {
      db.transaction(() => {
        db.prepare(`UPDATE trainers SET name = @name, phone_number = @phone_number, email = @email, joining_date = @joining_date, salary = @salary, notes = @notes, updated_at = @now WHERE trainer_id = @id`)
          .run({ ...v, now: nowStamp(), id: t.trainer_id });
        audit(db, { userId: req.user.id, action: 'edit_trainer', entity: 'trainer', entityId: t.trainer_id, details: d });
      })();
    }
    return reply.redirect(`/trainers/${t.trainer_id}?n=trainer_updated`);
  });

  app.post('/trainers/:id/status', async (req, reply) => {
    const t = get(req.params.id);
    if (!t) return notFound(reply);
    const status = req.body.status === 'inactive' ? 'inactive' : 'active';
    db.prepare('UPDATE trainers SET status = ?, updated_at = ? WHERE trainer_id = ?').run(status, nowStamp(), t.trainer_id);
    audit(db, { userId: req.user.id, action: 'trainer_status', entity: 'trainer', entityId: t.trainer_id, details: { before: { status: t.status }, after: { status } } });
    return reply.redirect(`/trainers/${t.trainer_id}?n=trainer_updated`);
  });

  app.post('/trainers/:id/delete', async (req, reply) => {
    const t = get(req.params.id);
    if (!t) return notFound(reply);
    const n = db.prepare('SELECT count(*) n FROM trainer_payments WHERE trainer_id = ?').get(t.trainer_id).n;
    if (n) return reply.code(409).page({ title: 'Can’t remove trainer', active: 'trainers', body: html`<p>${displayName(t.name)} has ${n} salary records, which must be kept. Mark them inactive instead.</p><p><a class="btn" href="/trainers/${t.trainer_id}">Back</a></p>` });
    db.transaction(() => {
      audit(db, { userId: req.user.id, action: 'delete_trainer', entity: 'trainer', entityId: t.trainer_id, details: { before: t } });
      db.prepare('DELETE FROM trainers WHERE trainer_id = ?').run(t.trainer_id);
    })();
    return reply.redirect('/trainers?n=trainer_deleted');
  });

  // ----- Salary (only when the salary module is on) ------------------------------
  const salaryForm = (req, t, v, errors = {}) => html`${errorSummary(errors)}
    <form method="post" action="/trainers/${t.trainer_id}/salary" class="panel narrow" novalidate>
      ${csrfField(req)}
      <div class="form-grid">
        ${field({ name: 'period', label: 'Salary for month', type: 'month', value: v.period, error: errors.period, required: true })}
        ${field({ name: 'amount', label: 'Amount (₹)', type: 'number', value: v.amount, error: errors.amount, required: true, attrs: { min: 1, step: 1, inputmode: 'numeric' } })}
        ${field({ name: 'method', label: 'Paid by', type: 'select', value: v.method, error: errors.method, required: true, options: [{ value: '', label: 'Choose…' }, ...PAYMENT_METHODS.map((k) => ({ value: k, label: METHOD_LABELS[k] }))] })}
        ${field({ name: 'reference', label: 'Reference', value: v.reference })}
      </div>
      ${field({ name: 'note', label: 'Note', value: v.note })}
      <div class="btn-row"><button class="btn btn-primary" type="submit">Record payment</button><a class="btn btn-quiet" href="/trainers/${t.trainer_id}">Cancel</a></div>
    </form>`;

  app.get('/trainers/:id/salary', async (req, reply) => {
    const t = get(req.params.id);
    if (!t || !salaryOn(req)) return notFound(reply);
    return reply.page({ title: `Salary: ${displayName(t.name)}`, active: 'trainers', crumbs, body: salaryForm(req, t, { period: today().slice(0, 7), amount: t.salary ?? '', method: 'cash' }) });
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
        .run(t.trainer_id, v.period, Number(v.amount), v.method, v.reference?.trim() || null, nowStamp(), v.note?.trim() || null, req.user.id, nowStamp()).lastInsertRowid;
      audit(db, { userId: req.user.id, action: 'trainer_salary', entity: 'trainer', entityId: t.trainer_id, details: { after: { id: Number(id), period: v.period, amount: Number(v.amount) } } });
    })();
    return reply.redirect(`/trainers/${t.trainer_id}?n=salary_recorded`);
  });
}
