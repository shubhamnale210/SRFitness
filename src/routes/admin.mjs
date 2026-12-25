import { diagnose } from '../lib/scannercheck.mjs';
import { html, raw } from '../lib/html.mjs';
import { displayDateTime, nowStamp } from '../lib/dates.mjs';
import { count, rupees } from '../lib/format.mjs';
import { audit } from '../lib/audit.mjs';
import { hashPassword, passwordProblem } from '../lib/auth.mjs';
import { getSettings, setSetting } from '../lib/settings.mjs';
import { csrfField, errorSummary, field, badge, pagination, paging, emptyState } from '../views/layout.mjs';
import { FingerprintError, providerFor } from '../lib/fingerprint.mjs';
import { getToken, saveToken } from '../lib/whatsapp.mjs';
import { listBackups, runBackup, lastRun, backupDirFor } from '../lib/jobs.mjs';
import { existsSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { userErrors } from './auth.mjs';

const ISSUE_LABELS = {
  expiry_mismatch: 'Expiry differs from latest payment',
  expiry_before_registration: 'Expiry before registration',
  shared_phone: 'Phone number shared with another member',
  invalid_phone: 'Invalid phone number',
  name_format: 'Name needs tidying',
  no_payments: 'Member with no payments',
  tx_blank_amount: 'Payment with blank amount',
  tx_zero_amount: 'Payment of ₹0',
  tx_unknown_plan: 'Unclear plan code',
  tx_expiry_before_payment: 'Expiry earlier than payment date',
  duplicate_attendance: 'Duplicate check-in',
};

export default async function adminRoutes(app) {
  const { db } = app;
  const ownerPaths = ['/staff', '/settings', '/data-issues', '/audit', '/backups'];
  app.addHook('preHandler', async (req, reply) => {
    if (ownerPaths.some((p) => req.url.startsWith(p))) return app.requireOwner(req, reply);
  });

  // ----- Staff accounts ------------------------------------------------------------
  app.get('/staff', async (req, reply) => {
    const users = db.prepare('SELECT * FROM users ORDER BY active DESC, role, display_name').all();
    return reply.page({
      title: 'Staff accounts', active: 'staff',
      actions: html`<a class="btn btn-primary" href="/staff/new">Add staff account</a>`,
      body: html`<p>Staff can register members, take payments and renewals, and view members and payments. Only owners can manage trainers, staff, settings, refunds, reversals, exports and data review.</p>
        <div class="table-wrap"><table class="table-responsive">
          <thead><tr><th scope="col">Name</th><th scope="col">Username</th><th scope="col">Role</th><th scope="col">Status</th><th scope="col">Created</th></tr></thead>
          <tbody>${users.map((u) => html`<tr>
            <td data-label="Name"><a href="/staff/${u.id}">${u.display_name}</a>${u.id === req.user.id ? ' (you)' : ''}</td>
            <td data-label="Username" class="mono">${u.username}</td>
            <td data-label="Role">${u.role === 'owner' ? 'Owner' : 'Staff'}</td>
            <td data-label="Status">${u.active ? badge('active') : badge('inactive')}${u.locked_until && u.locked_until > nowStamp() ? html` ${badge('due')} locked` : ''}</td>
            <td data-label="Created">${displayDateTime(u.created_at)}</td></tr>`)}</tbody>
        </table></div>`,
    });
  });

  const roleField = (v, errors) => field({ name: 'role', label: 'Role', type: 'select', value: v.role ?? 'staff', error: errors.role, required: true,
    options: [{ value: 'staff', label: 'Staff: front desk' }, { value: 'owner', label: 'Owner: full access' }] });

  const newForm = (req, v = {}, errors = {}) => html`${errorSummary(errors)}
    <form method="post" action="/staff/new" class="panel narrow" novalidate>${csrfField(req)}
      ${field({ name: 'display_name', label: 'Name', value: v.display_name, error: errors.display_name, required: true })}
      ${field({ name: 'username', label: 'Username', value: v.username, error: errors.username, required: true, hint: 'Letters, numbers, dots or dashes.', attrs: { autocapitalize: 'none', spellcheck: 'false', autocomplete: 'off' } })}
      ${roleField(v, errors)}
      ${field({ name: 'password', label: 'Temporary password', type: 'password', error: errors.password, required: true, hint: 'At least 10 characters. Ask them to change it after signing in.', attrs: { autocomplete: 'new-password' } })}
      ${field({ name: 'confirm', label: 'Type the password again', type: 'password', error: errors.confirm, required: true, attrs: { autocomplete: 'new-password' } })}
      <div class="btn-row"><button class="btn btn-primary" type="submit">Create account</button><a class="btn btn-quiet" href="/staff">Cancel</a></div>
    </form>`;

  app.get('/staff/new', async (req, reply) => reply.page({ title: 'Add staff account', active: 'staff', crumbs: [{ href: '/staff', label: 'Staff accounts' }], body: newForm(req) }));

  app.post('/staff/new', async (req, reply) => {
    const v = req.body;
    const errors = userErrors(v, { requirePassword: true });
    if (!['owner', 'staff'].includes(v.role)) errors.role = 'Choose a role.';
    if (!errors.username && db.prepare('SELECT 1 FROM users WHERE username = ?').get(v.username.trim())) errors.username = 'That username is taken.';
    if (Object.keys(errors).length) return reply.code(422).page({ title: 'Add staff account', active: 'staff', body: newForm(req, v, errors) });
    const now = nowStamp();
    const id = db.prepare(`INSERT INTO users (username, display_name, role, password_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(v.username.trim(), v.display_name.trim(), v.role, await hashPassword(v.password), now, now).lastInsertRowid;
    audit(db, { userId: req.user.id, action: 'create_user', entity: 'user', entityId: id, details: { after: { username: v.username.trim(), role: v.role } } });
    return reply.redirect('/staff?n=staff_created');
  });

  const activeOwners = () => db.prepare(`SELECT count(*) n FROM users WHERE role = 'owner' AND active = 1`).get().n;

  const editForm = (req, u, v, errors = {}) => html`${errorSummary(errors)}
    <form method="post" action="/staff/${u.id}" class="panel narrow" novalidate>${csrfField(req)}
      <p>Username: <strong class="mono">${u.username}</strong></p>
      ${field({ name: 'display_name', label: 'Name', value: v.display_name, error: errors.display_name, required: true })}
      ${roleField(v, errors)}
      ${field({ name: 'active', label: 'Account can sign in', type: 'checkbox', value: v.active, error: errors.active, hint: 'Untick to switch off the account. Its history is kept.' })}
      ${field({ name: 'password', label: 'Set a new password', type: 'password', error: errors.password, hint: 'Leave empty to keep the current password. Setting one signs them out everywhere.', attrs: { autocomplete: 'new-password' } })}
      <div class="btn-row"><button class="btn btn-primary" type="submit">Save</button><a class="btn btn-quiet" href="/staff">Cancel</a></div>
    </form>`;

  app.get('/staff/:id', async (req, reply) => {
    const u = db.prepare('SELECT * FROM users WHERE id = ?').get(Number(req.params.id));
    if (!u) return reply.code(404).page({ title: 'Account not found', body: html`<p><a href="/staff">Back to staff accounts</a></p>` });
    return reply.page({ title: `Edit ${u.display_name}`, active: 'staff', crumbs: [{ href: '/staff', label: 'Staff accounts' }], body: editForm(req, u, { ...u, active: u.active === 1 }) });
  });

  app.post('/staff/:id', async (req, reply) => {
    const u = db.prepare('SELECT * FROM users WHERE id = ?').get(Number(req.params.id));
    if (!u) return reply.code(404).send();
    const v = { display_name: String(req.body.display_name ?? '').trim(), role: req.body.role, active: req.body.active ? 1 : 0, password: req.body.password ?? '' };
    const errors = {};
    if (!v.display_name || v.display_name.length > 60) errors.display_name = 'Enter a name (60 characters or fewer).';
    if (!['owner', 'staff'].includes(v.role)) errors.role = 'Choose a role.';
    const losesOwner = u.role === 'owner' && u.active === 1 && (v.role !== 'owner' || !v.active);
    if (losesOwner && activeOwners() <= 1) errors.role = 'There must be at least one active owner account.';
    if (u.id === req.user.id && !v.active) errors.active = 'You can’t switch off your own account.';
    if (v.password) { const p = passwordProblem(v.password, u.username); if (p) errors.password = p; }
    if (Object.keys(errors).length) return reply.code(422).page({ title: `Edit ${u.display_name}`, active: 'staff', body: editForm(req, u, v, errors) });
    const hash = v.password ? await hashPassword(v.password) : null;
    db.transaction(() => {
      db.prepare(`UPDATE users SET display_name = ?, role = ?, active = ?, password_hash = coalesce(?, password_hash),
        failed_logins = CASE WHEN ? IS NOT NULL THEN 0 ELSE failed_logins END, locked_until = CASE WHEN ? IS NOT NULL THEN NULL ELSE locked_until END, updated_at = ? WHERE id = ?`)
        .run(v.display_name, v.role, v.active, hash, hash, hash, nowStamp(), u.id);
      if (hash || !v.active || v.role !== u.role) db.prepare('DELETE FROM sessions WHERE user_id = ? AND id_hash IS NOT ?').run(u.id, u.id === req.user.id ? req.sessionHash : null);
      audit(db, { userId: req.user.id, action: 'edit_user', entity: 'user', entityId: u.id, details: {
        before: { display_name: u.display_name, role: u.role, active: u.active }, after: { display_name: v.display_name, role: v.role, active: v.active, password_reset: Boolean(hash) } } });
    })();
    return reply.redirect('/staff?n=staff_updated');
  });

  // ----- Settings and plans ---------------------------------------------------------
  const settingsPage = (req, v, errors = {}) => {
    const hasToken = Boolean(getToken());
    const plans = db.prepare('SELECT * FROM plans ORDER BY active DESC, sort, id').all();
    return html`${errorSummary(errors)}
      <form method="post" action="/settings" class="panel" novalidate>${csrfField(req)}
        <h2>Gym details (shown on receipts)</h2>
        <div class="form-grid">
          ${field({ name: 'gym_name', label: 'Gym name', value: v.gym_name, error: errors.gym_name, required: true })}
          ${field({ name: 'gym_phone', label: 'Phone', value: v.gym_phone, error: errors.gym_phone })}
          ${field({ name: 'gym_gstin', label: 'GSTIN', value: v.gym_gstin, error: errors.gym_gstin, hint: 'Only if registered for GST.' })}
        </div>
        ${field({ name: 'gym_address', label: 'Address', type: 'textarea', value: v.gym_address, error: errors.gym_address })}
        <h2>Rules</h2>
        <div class="form-grid">
          ${field({ name: 'expiring_soon_days', label: '“Expiring soon” means within (days)', type: 'number', value: v.expiring_soon_days, error: errors.expiring_soon_days, required: true, attrs: { min: 1, max: 60 } })}
        </div>
        <p class="hint">Renewals: the new period starts the day after the current expiry, whether early or late. Owners can set a different start date on a renewal, with a reason.</p>
        ${field({ name: 'salary_module', label: 'Track trainer salary payments', type: 'checkbox', value: v.salary_module === 'on' })}

        <h2 id="checkin-settings">Check-in desk</h2>
        <div class="form-grid">
          ${field({ name: 'duplicate_checkin_minutes', label: 'Ignore repeat check-ins within (minutes)', type: 'number', value: v.duplicate_checkin_minutes, error: errors.duplicate_checkin_minutes, required: true, attrs: { min: 1, max: 1440 }, hint: 'A second scan in this time still opens with “Access granted” but isn’t counted as another visit.' })}
        </div>
        ${field({ name: 'announce', label: 'Speak the result aloud (“Access granted”, “Access denied”, “Membership expired”)', type: 'checkbox', value: v.announce === 'on' })}
        ${field({ name: 'announce_name', label: 'Also say the member’s first name when access is granted', type: 'checkbox', value: v.announce_name === 'on', hint: 'Others nearby will hear it. Leave off if members prefer privacy.' })}

        <h2 id="fingerprint">Fingerprint scanner</h2>
        <fieldset class="${errors.fingerprint_mode ? 'has-error' : ''}" id="f-fingerprint_mode">
          <legend>Fingerprint check-in</legend>
          ${errors.fingerprint_mode ? html`<p class="field-error"><span aria-hidden="true">!</span> ${errors.fingerprint_mode}</p>` : ''}
          <div class="radio-cards">
            ${[['off', 'Off', 'Members use QR codes or name search.'],
               ['mantra', 'Mantra MFS100', 'Uses the Mantra MFS100 Client Service on this PC. Not the RD Service; no Aadhaar.'],
               ['test', 'Test mode', 'No scanner. For trying the screens; nothing counts as attendance.']].map(([value, label, hint]) => html`
              <label class="radio-card"><input type="radio" name="fingerprint_mode" value="${value}" ${v.fingerprint_mode === value ? raw('checked') : ''}>
                <span><strong>${label}</strong><span class="hint">${hint}</span></span></label>`)}
          </div>
        </fieldset>
        <div class="form-grid">
          ${field({ name: 'mfs100_url', label: 'Client Service address', value: v.mfs100_url, error: errors.mfs100_url, required: true, hint: 'Normally http://127.0.0.1:8004/mfs100/' })}
          ${field({ name: 'fingerprint_quality', label: 'Minimum scan quality (1–100)', type: 'number', value: v.fingerprint_quality, error: errors.fingerprint_quality, required: true, attrs: { min: 1, max: 100 } })}
          ${field({ name: 'fingerprint_timeout_s', label: 'Wait for a finger (seconds)', type: 'number', value: v.fingerprint_timeout_s ?? Math.round((Number(v.fingerprint_timeout_ms) || 10000) / 1000), error: errors.fingerprint_timeout_s, required: true, attrs: { min: 3, max: 30 } })}
        </div>
        <p><a href="/settings/fingerprint-test">Check the scanner connection</a> (save first if you changed anything).</p>

        <h2 id="face">Face recognition</h2>
        <p class="hint">Uses a webcam at the desk. The browser works out a face code from the picture; no photo is sent or kept. Members enrol with their consent from their profile. If a face isn’t recognised, staff check the member in by name or QR as usual.</p>
        ${field({ name: 'face_mode', label: 'Use face recognition at the check-in desk', type: 'checkbox', value: v.face_mode === 'on' })}
        <div class="form-grid">
          ${field({ name: 'face_threshold', label: 'Match needed (0.40–0.95)', type: 'number', value: v.face_threshold, error: errors.face_threshold, required: true, attrs: { min: 0.4, max: 0.95, step: 0.01 }, hint: 'Higher is stricter: fewer wrong members, but more “not recognised”. Start at 0.62.' })}
          ${field({ name: 'face_margin', label: 'Lead over the next closest member (0–0.50)', type: 'number', value: v.face_margin, error: errors.face_margin, required: true, attrs: { min: 0, max: 0.5, step: 0.01 }, hint: 'Stops a check-in when two members look alike to the camera. Start at 0.06.' })}
        </div>
        ${field({ name: 'face_live_check', label: 'Reject photos and phone screens held up to the camera', type: 'checkbox', value: v.face_live_check !== 'off', hint: 'Helps, but isn’t foolproof. Staff should still watch the desk.' })}

        <h2 id="whatsapp">WhatsApp reminders</h2>
        <fieldset class="${errors.whatsapp_mode ? 'has-error' : ''}" id="f-whatsapp_mode">
          <legend>How messages are sent</legend>
          ${errors.whatsapp_mode ? html`<p class="field-error"><span aria-hidden="true">!</span> ${errors.whatsapp_mode}</p>` : ''}
          <div class="radio-cards">
            ${[['off', 'Off', 'No messages are prepared.'],
               ['click', 'Click to send', 'Free. Staff open each message in the gym’s WhatsApp and send it.'],
               ['cloud_api', 'WhatsApp Cloud API', 'Automatic. Needs a Meta business account and approved templates (Meta charges per message).'],
               ['test', 'Test mode', 'Messages are prepared but never sent.']].map(([value, label, hint]) => html`
              <label class="radio-card"><input type="radio" name="whatsapp_mode" value="${value}" ${(v.whatsapp_mode || 'off') === value ? raw('checked') : ''}>
                <span><strong>${label}</strong><span class="hint">${hint}</span></span></label>`)}
          </div>
        </fieldset>
        <p class="hint">Only members recorded as agreeing get reminders. Permission requests are always sent from the gym’s own WhatsApp, once per member. See docs/whatsapp.md.</p>
        <div class="form-grid">
          ${field({ name: 'reminder_days_before', label: 'Remind this many days before expiry', type: 'number', value: v.reminder_days_before, error: errors.reminder_days_before, required: true, attrs: { min: 0, max: 30 }, hint: '0 turns this reminder off.' })}
          ${field({ name: 'reminder_days_after', label: 'Remind this many days after expiry', type: 'number', value: v.reminder_days_after, error: errors.reminder_days_after, required: true, attrs: { min: 0, max: 30 }, hint: '0 turns this reminder off.' })}
          ${field({ name: 'reminder_hour', label: 'Prepare reminders after (hour, 0–23)', type: 'number', value: v.reminder_hour, error: errors.reminder_hour, required: true, attrs: { min: 0, max: 23 } })}
        </div>
        ${field({ name: 'reminder_due', label: 'Remind members who owe money (once per amount owed)', type: 'checkbox', value: v.reminder_due === 'on' })}
        <p class="hint">In the messages below you can use {name}, {gym}, {expiry} and {amount}. Keep “Reply STOP” in reminders.</p>
        ${field({ name: 'msg_opt_in', label: 'Permission request (sent once)', type: 'textarea', value: v.msg_opt_in, error: errors.msg_opt_in, required: true, wide: true })}
        ${field({ name: 'msg_expiring', label: 'Expiring soon', type: 'textarea', value: v.msg_expiring, error: errors.msg_expiring, required: true, wide: true })}
        ${field({ name: 'msg_expired', label: 'Expired', type: 'textarea', value: v.msg_expired, error: errors.msg_expired, required: true, wide: true })}
        ${field({ name: 'msg_due', label: 'Payment due', type: 'textarea', value: v.msg_due, error: errors.msg_due, required: true, wide: true })}
        <h3>Cloud API (only if you use it)</h3>
        <p class="hint">With the Cloud API, WhatsApp sends your approved templates, not the texts above. Template parameters are listed in docs/whatsapp.md.</p>
        <div class="form-grid">
          ${field({ name: 'wa_phone_number_id', label: 'Phone number ID', value: v.wa_phone_number_id, error: errors.wa_phone_number_id, hint: 'From Meta’s WhatsApp Manager.' })}
          ${field({ name: 'wa_token', label: hasToken ? 'Access token (saved; leave blank to keep)' : 'Access token', type: 'password', value: '', error: errors.wa_token, attrs: { autocomplete: 'off' }, hint: 'Stored in a file on this PC, never shown again.' })}
          ${field({ name: 'wa_api_version', label: 'API version', value: v.wa_api_version, error: errors.wa_api_version, required: true })}
          ${field({ name: 'wa_template_lang', label: 'Template language code', value: v.wa_template_lang, error: errors.wa_template_lang, required: true })}
          ${field({ name: 'wa_template_expiring', label: 'Template: expiring soon', value: v.wa_template_expiring, error: errors.wa_template_expiring, required: true })}
          ${field({ name: 'wa_template_expired', label: 'Template: expired', value: v.wa_template_expired, error: errors.wa_template_expired, required: true })}
          ${field({ name: 'wa_template_due', label: 'Template: payment due', value: v.wa_template_due, error: errors.wa_template_due, required: true })}
        </div>
        ${hasToken ? field({ name: 'wa_token_remove', label: 'Delete the saved access token', type: 'checkbox', value: false }) : ''}

        <h2 id="archive">Archiving inactive members</h2>
        ${field({ name: 'auto_archive_months', label: 'Archive members after this many inactive months', type: 'number', value: v.auto_archive_months, error: errors.auto_archive_months, required: true, attrs: { min: 0, max: 60 }, hint: 'Inactive means no check-in, no payment and no valid membership. Members who owe money are never archived automatically. 0 turns this off. Archived members are listed under Archive.' })}

        <h2 id="backups">Backups</h2>
        <div class="form-grid">
          ${field({ name: 'backup_hour', label: 'Daily backup after (hour, 0–23)', type: 'number', value: v.backup_hour, error: errors.backup_hour, required: true, attrs: { min: 0, max: 23 }, hint: 'If the PC was off, a backup is made as soon as the app starts.' })}
          ${field({ name: 'backup_keep_days', label: 'Keep daily backups for (days)', type: 'number', value: v.backup_keep_days, error: errors.backup_keep_days, required: true, attrs: { min: 3, max: 365 } })}
        </div>
        ${field({ name: 'backup_extra_dir', label: 'Also copy each backup to this folder', value: v.backup_extra_dir, error: errors.backup_extra_dir, wide: true, hint: 'For example a USB drive (E:\\SRFitness-backups) or a Google Drive or OneDrive folder. It must already exist.' })}
        <div class="btn-row"><button class="btn btn-primary" type="submit">Save settings</button></div>
      </form>
      <section class="panel" aria-labelledby="h-plans">
        <h2 id="h-plans">Membership plans</h2>
        <p class="hint">Changing a fee affects new registrations and renewals only. Past periods keep the fee they were sold at.</p>
        <div class="table-wrap"><table class="table-responsive">
          <thead><tr><th scope="col">Plan</th><th scope="col">Length</th><th scope="col" class="num">Fee</th><th scope="col">Status</th><th scope="col"><span class="visually-hidden">Actions</span></th></tr></thead>
          <tbody>${plans.map((p) => html`<tr>
            <td data-label="Plan">${p.name}</td><td data-label="Length">${p.months ? `${p.months} month${p.months > 1 ? 's' : ''}` : `${p.days} days`}</td>
            <td data-label="Fee" class="num">${rupees(p.fee)}</td><td data-label="Status">${p.active ? badge('active') : badge('inactive')}</td>
            <td><a href="/settings/plans/${p.id}">Edit<span class="visually-hidden"> ${p.name}</span></a></td></tr>`)}</tbody>
        </table></div>
        <div class="btn-row"><a class="btn" href="/settings/plans/new">Add plan</a></div>
      </section>
      <section class="panel"><h2>Records</h2><p><a href="/audit">Change history</a>: who changed what, and when.</p></section>`;
  };

  app.get('/backups', async (req, reply) => {
    const files = listBackups(db);
    const runs = db.prepare(`SELECT * FROM job_runs WHERE job = 'backup' ORDER BY id DESC LIMIT 10`).all();
    const last = lastRun(db, 'backup', { okOnly: true });
    const kb = (n) => `${count(Math.round(n / 1024))} KB`;
    return reply.page({
      title: 'Backups', active: 'backups',
      actions: html`<form method="post" action="/backups">${csrfField(req)}<button class="btn btn-primary" type="submit">Back up now</button></form>`,
      body: html`
        <p>A full copy of the database is made every day after ${Number(req.settings.backup_hour) || 22}:00 while the app is running, checked, and kept for ${Number(req.settings.backup_keep_days) || 30} days.
          ${req.settings.backup_extra_dir ? html`Each copy also goes to <span class="mono">${req.settings.backup_extra_dir}</span>.` : html`<a href="/settings#backups">Add a second folder</a> (a USB drive or cloud folder) so a copy is kept off this PC.`}</p>
        <p>Last good backup: <strong>${last ? displayDateTime(last.finished_at) : 'none yet'}</strong>.</p>
        <p>Backups are in <span class="mono">${backupDirFor(db)}</span> on this PC. They can’t be downloaded through the browser, so the database never leaves the PC by accident. To restore one, see “Restoring a backup” in the README.</p>
        <p class="hint">Fingerprints in a backup can only be read with <span class="mono">data\\biometric.key</span>. Keep a copy of that key somewhere separate.</p>
        <section class="panel" aria-labelledby="h-runs"><h2 id="h-runs">Recent backup runs</h2>
          ${runs.length ? html`<div class="table-wrap"><table class="table-responsive">
            <thead><tr><th scope="col">When</th><th scope="col">Result</th><th scope="col">Detail</th></tr></thead>
            <tbody>${runs.map((r) => html`<tr><td data-label="When" class="nowrap">${displayDateTime(r.started_at)}</td>
              <td data-label="Result">${r.ok ? html`<span class="badge badge-ok">OK</span>` : r.finished_at ? html`<span class="badge badge-bad">Failed</span>` : html`<span class="badge badge-muted">Running</span>`}</td>
              <td data-label="Detail">${r.detail ?? ''}</td></tr>`)}</tbody></table></div>` : html`<p>No backups yet.</p>`}
        </section>
        <section class="panel" aria-labelledby="h-files"><h2 id="h-files">Saved copies (${files.length})</h2>
          ${files.length ? html`<ul class="plain-list">${files.slice(0, 40).map((f) => html`<li><span class="mono">${f.name}</span> <span class="muted">${kb(f.size)}</span></li>`)}</ul>` : html`<p>None yet.</p>`}
        </section>`,
    });
  });

  app.post('/backups', async (req, reply) => {
    const r = runBackup(db, req.settings);
    audit(db, { userId: req.user.id, action: 'backup_now', entity: 'backup', details: { ok: r.ok } });
    return reply.redirect(`/backups?n=${r.ok ? 'backup_done' : 'backup_failed'}`);
  });

  app.get('/settings/fingerprint-test', async (req, reply) => {
    const provider = providerFor(req.settings);
    let notice, report;
    if (!provider) notice = { kind: 'info', text: 'Fingerprint check-in is off, so there is nothing to test.' };
    else {
      try {
        const info = await provider.info();
        notice = provider.test ? { kind: 'warn', text: 'Test mode is on: no scanner is used.' }
          : { kind: 'success', text: `Connected to the Mantra Client Service. Scanner found${info.model ? `: ${info.make ?? ''} ${info.model}` : ''}.` };
      } catch (e) {
        if (!(e instanceof FingerprintError)) throw e;
        notice = { kind: 'error', text: e.message };
        if (e.code === 'service_unreachable' || e.code === 'device_not_found') report = await diagnose({ configured: req.settings.mfs100_url });
      }
    }
    const STATE = { scanner: 'Scanner found', service: 'Service, no scanner', other: 'Not the Client Service', none: 'No answer' };
    return reply.page({ title: 'Scanner connection', active: 'settings', crumbs: [{ href: '/settings', label: 'Settings' }], notice,
      body: html`${report ? html`<section class="panel" aria-labelledby="h-diag">
          <h2 id="h-diag">What was found</h2>
          <p><strong>${report.advice}</strong></p>
          <div class="table-wrap"><table class="table-responsive">
            <caption class="visually-hidden">Addresses checked for the Mantra MFS100 Client Service</caption>
            <thead><tr><th scope="col">Address</th><th scope="col">Result</th><th scope="col">Details</th></tr></thead>
            <tbody>${report.probes.map((p) => html`<tr><td data-label="Address" class="mono">${p.base}</td><td data-label="Result">${STATE[p.state]}</td><td data-label="Details">${p.text}</td></tr>`)}
              <tr><td data-label="Address">Mantra RD Service (Aadhaar)</td><td data-label="Result">${report.rd.length ? 'Running' : 'Not found'}</td><td data-label="Details">${report.rd.length ? `Port ${report.rd.map((x) => x.port).join(', ')}. Not used by SR Fitness.` : 'Not needed.'}</td></tr></tbody>
          </table></div>
          <p class="hint">For a fuller report including Windows services, open Command Prompt in the app folder and run <span class="mono">npm run check-scanner</span>.</p>
        </section>` : ''}
        <p>Checked ${req.settings.fingerprint_mode === 'mantra' ? html`<span class="mono">${req.settings.mfs100_url}</span>` : 'the current setting'} just now.</p>
        <p class="hint">This only checks that the service answers and the scanner is plugged in. Enrol a finger and try a check-in to test the whole path.</p>
        <div class="btn-row"><a class="btn" href="/settings/fingerprint-test">Check again</a><a class="btn btn-quiet" href="/settings#fingerprint">Back to settings</a></div>` });
  });

  app.get('/settings', async (req, reply) => reply.page({ title: 'Settings', active: 'settings', body: settingsPage(req, getSettings(db)) }));

  app.post('/settings', async (req, reply) => {
    const v = { ...req.body, salary_module: req.body.salary_module ? 'on' : 'off',
      announce: req.body.announce ? 'on' : 'off', announce_name: req.body.announce_name ? 'on' : 'off', face_mode: req.body.face_mode ? 'on' : 'off', face_live_check: req.body.face_live_check ? 'on' : 'off', reminder_due: req.body.reminder_due ? 'on' : 'off' };
    const errors = {};
    for (const k of ['gym_name', 'gym_phone', 'gym_gstin', 'gym_address']) v[k] = String(v[k] ?? '').trim();
    if (!v.gym_name || v.gym_name.length > 80) errors.gym_name = 'Enter the gym name (80 characters or fewer).';
    if (v.gym_gstin && !/^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(v.gym_gstin.toUpperCase())) errors.gym_gstin = 'A GSTIN has 15 characters, like 23ABCDE1234F1Z5.';
    if (v.gym_address.length > 300) errors.gym_address = 'Use 300 characters or fewer.';
    const soon = Number(v.expiring_soon_days);
    if (!Number.isInteger(soon) || soon < 1 || soon > 60) errors.expiring_soon_days = 'Enter a number of days from 1 to 60.';
    const dup = Number(v.duplicate_checkin_minutes);
    if (!Number.isInteger(dup) || dup < 1 || dup > 1440) errors.duplicate_checkin_minutes = 'Enter a number of minutes from 1 to 1440.';
    if (!['off', 'mantra', 'test'].includes(v.fingerprint_mode)) errors.fingerprint_mode = 'Choose how fingerprint check-in works.';
    v.mfs100_url = String(v.mfs100_url ?? '').trim();
    // Only this PC: the server must never be pointed at another machine.
    if (!/^https?:\/\/(127\.0\.0\.1|localhost):\d{2,5}\/[\w/.-]*$/.test(v.mfs100_url)) errors.mfs100_url = 'Use an address on this PC, like http://127.0.0.1:8004/mfs100/';
    const q = Number(v.fingerprint_quality);
    if (!Number.isInteger(q) || q < 1 || q > 100) errors.fingerprint_quality = 'Enter a number from 1 to 100.';
    const secs = Number(v.fingerprint_timeout_s);
    if (!Number.isInteger(secs) || secs < 3 || secs > 30) errors.fingerprint_timeout_s = 'Enter a number of seconds from 3 to 30.';
    else v.fingerprint_timeout_ms = String(secs * 1000);
    if (!['off', 'click', 'cloud_api', 'test'].includes(v.whatsapp_mode)) errors.whatsapp_mode = 'Choose how messages are sent.';
    const intIn = (k, lo, hi, msg) => { const n = Number(v[k]); if (!Number.isInteger(n) || n < lo || n > hi) errors[k] = msg; };
    intIn('reminder_days_before', 0, 30, 'Enter a number of days from 0 to 30.');
    intIn('reminder_days_after', 0, 30, 'Enter a number of days from 0 to 30.');
    intIn('reminder_hour', 0, 23, 'Enter an hour from 0 to 23.');
    intIn('backup_hour', 0, 23, 'Enter an hour from 0 to 23.');
    intIn('backup_keep_days', 3, 365, 'Enter a number of days from 3 to 365.');
    intIn('auto_archive_months', 0, 60, 'Enter a number of months from 0 to 60 (0 turns it off).');
    const numIn = (k, lo, hi, msg) => { const n = Number(v[k]); if (String(v[k] ?? '').trim() === '' || !Number.isFinite(n) || n < lo || n > hi) errors[k] = msg; else v[k] = String(Math.round(n * 100) / 100); };
    numIn('face_threshold', 0.4, 0.95, 'Enter a number from 0.40 to 0.95.');
    numIn('face_margin', 0, 0.5, 'Enter a number from 0 to 0.50.');
    for (const k of ['msg_opt_in', 'msg_expiring', 'msg_expired', 'msg_due']) {
      v[k] = String(v[k] ?? '').trim();
      const bad = [...v[k].matchAll(/\{([^}]*)\}/g)].map((x) => x[1]).filter((x) => !['name', 'gym', 'expiry', 'amount'].includes(x));
      if (!v[k] || v[k].length > 600) errors[k] = 'Write the message (600 characters or fewer).';
      else if (bad.length) errors[k] = `Unknown placeholder {${bad[0]}}. Use {name}, {gym}, {expiry} or {amount}.`;
    }
    for (const k of ['wa_phone_number_id', 'wa_api_version', 'wa_template_lang', 'wa_template_expiring', 'wa_template_expired', 'wa_template_due', 'backup_extra_dir']) v[k] = String(v[k] ?? '').trim();
    if (v.wa_phone_number_id && !/^\d{5,20}$/.test(v.wa_phone_number_id)) errors.wa_phone_number_id = 'The phone number ID is digits only.';
    if (!/^v\d{1,2}\.\d$/.test(v.wa_api_version)) errors.wa_api_version = 'Like v21.0';
    if (!/^[a-z]{2,3}(_[A-Z]{2})?$/.test(v.wa_template_lang)) errors.wa_template_lang = 'A language code like en, en_US or hi.';
    for (const k of ['wa_template_expiring', 'wa_template_expired', 'wa_template_due']) if (!/^[a-z0-9_]{1,512}$/.test(v[k])) errors[k] = 'Template names use lower-case letters, numbers and _.';
    const token = String(req.body.wa_token ?? '').trim();
    if (token && !/^[A-Za-z0-9_\-.]{20,1000}$/.test(token)) errors.wa_token = 'That doesn’t look like a Meta access token.';
    if (v.whatsapp_mode === 'cloud_api' && !errors.wa_phone_number_id && !v.wa_phone_number_id) errors.wa_phone_number_id = 'Needed for the Cloud API.';
    if (v.whatsapp_mode === 'cloud_api' && !token && !getToken()) errors.wa_token = 'Needed for the Cloud API.';
    if (v.backup_extra_dir && !(isAbsolute(v.backup_extra_dir) && existsSync(v.backup_extra_dir))) errors.backup_extra_dir = 'Folder not found. Create it first, and use the full path.';
    if (Object.keys(errors).length) return reply.code(422).page({ title: 'Settings', active: 'settings', body: settingsPage(req, v, errors) });
    if (token) saveToken(token);
    else if (req.body.wa_token_remove) saveToken(null);
    const before = getSettings(db);
    const keys = ['gym_name', 'gym_phone', 'gym_gstin', 'gym_address', 'expiring_soon_days', 'salary_module',
      'duplicate_checkin_minutes', 'announce', 'announce_name', 'fingerprint_mode', 'mfs100_url', 'fingerprint_quality', 'fingerprint_timeout_ms',
      'whatsapp_mode', 'reminder_days_before', 'reminder_days_after', 'reminder_hour', 'reminder_due', 'msg_opt_in', 'msg_expiring', 'msg_expired', 'msg_due',
      'wa_phone_number_id', 'wa_api_version', 'wa_template_lang', 'wa_template_expiring', 'wa_template_expired', 'wa_template_due',
      'backup_hour', 'backup_keep_days', 'backup_extra_dir', 'auto_archive_months', 'face_mode', 'face_threshold', 'face_margin', 'face_live_check'];
    db.transaction(() => {
      for (const k of keys) setSetting(db, k, k === 'gym_gstin' ? v[k].toUpperCase() : String(v[k]));
      audit(db, { userId: req.user.id, action: 'edit_settings', entity: 'settings', details: { before: Object.fromEntries(keys.map((k) => [k, before[k]])), after: Object.fromEntries(keys.map((k) => [k, v[k]])) } });
    })();
    return reply.redirect('/settings?n=settings_saved');
  });

  const planForm = (req, action, v, errors = {}) => html`${errorSummary(errors)}
    <form method="post" action="${action}" class="panel narrow" novalidate>${csrfField(req)}
      ${field({ name: 'name', label: 'Plan name', value: v.name, error: errors.name, required: true })}
      <div class="form-grid">
        ${field({ name: 'months', label: 'Length in months', type: 'number', value: v.months, error: errors.months, hint: 'Or give days instead.', attrs: { min: 1, max: 36 } })}
        ${field({ name: 'days', label: 'Length in days', type: 'number', value: v.days, error: errors.days, attrs: { min: 1, max: 365 } })}
        ${field({ name: 'fee', label: 'Fee (₹)', type: 'number', value: v.fee, error: errors.fee, required: true, attrs: { min: 0, step: 1 } })}
      </div>
      ${field({ name: 'active', label: 'Offer this plan', type: 'checkbox', value: v.active })}
      <div class="btn-row"><button class="btn btn-primary" type="submit">Save plan</button><a class="btn btn-quiet" href="/settings">Cancel</a></div>
    </form>`;

  const validatePlan = (b, id = null) => {
    const v = { name: String(b.name ?? '').trim(), months: b.months ? Number(b.months) : null, days: b.days ? Number(b.days) : null, fee: Number(b.fee), active: b.active ? 1 : 0 };
    const e = {};
    if (!v.name || v.name.length > 40) e.name = 'Enter a plan name (40 characters or fewer).';
    else if (db.prepare('SELECT 1 FROM plans WHERE name = ? AND id IS NOT ?').get(v.name, id)) e.name = 'Another plan has this name.';
    if ((v.months === null) === (v.days === null)) e.months = 'Give the length in months or in days, not both.';
    else if (v.months !== null && !(Number.isInteger(v.months) && v.months >= 1 && v.months <= 36)) e.months = 'Enter 1–36 months.';
    else if (v.days !== null && !(Number.isInteger(v.days) && v.days >= 1 && v.days <= 365)) e.days = 'Enter 1–365 days.';
    if (!Number.isInteger(v.fee) || v.fee < 0 || b.fee === '') e.fee = 'Enter the fee in whole rupees.';
    return { v, e };
  };

  app.get('/settings/plans/new', async (req, reply) => reply.page({ title: 'Add plan', active: 'settings', crumbs: [{ href: '/settings', label: 'Settings' }], body: planForm(req, '/settings/plans/new', { active: true }) }));
  app.post('/settings/plans/new', async (req, reply) => {
    const { v, e } = validatePlan(req.body);
    if (Object.keys(e).length) return reply.code(422).page({ title: 'Add plan', active: 'settings', body: planForm(req, '/settings/plans/new', req.body, e) });
    const id = db.prepare('INSERT INTO plans (name, months, days, fee, active, sort) VALUES (?, ?, ?, ?, ?, (SELECT coalesce(max(sort), 0) + 1 FROM plans))').run(v.name, v.months, v.days, v.fee, v.active).lastInsertRowid;
    audit(db, { userId: req.user.id, action: 'create_plan', entity: 'plan', entityId: id, details: { after: v } });
    return reply.redirect('/settings?n=plan_saved');
  });
  app.get('/settings/plans/:id', async (req, reply) => {
    const p = db.prepare('SELECT * FROM plans WHERE id = ?').get(Number(req.params.id));
    if (!p) return reply.code(404).page({ title: 'Plan not found', body: html`<p><a href="/settings">Back to settings</a></p>` });
    return reply.page({ title: `Edit plan: ${p.name}`, active: 'settings', crumbs: [{ href: '/settings', label: 'Settings' }], body: planForm(req, `/settings/plans/${p.id}`, { ...p, active: p.active === 1 }) });
  });
  app.post('/settings/plans/:id', async (req, reply) => {
    const p = db.prepare('SELECT * FROM plans WHERE id = ?').get(Number(req.params.id));
    if (!p) return reply.code(404).send();
    const { v, e } = validatePlan(req.body, p.id);
    if (!e.name && !v.active && db.prepare('SELECT count(*) n FROM plans WHERE active = 1 AND id <> ?').get(p.id).n === 0) e.name = 'At least one plan must stay on offer.';
    if (Object.keys(e).length) return reply.code(422).page({ title: `Edit plan: ${p.name}`, active: 'settings', body: planForm(req, `/settings/plans/${p.id}`, req.body, e) });
    db.transaction(() => {
      db.prepare('UPDATE plans SET name = ?, months = ?, days = ?, fee = ?, active = ? WHERE id = ?').run(v.name, v.months, v.days, v.fee, v.active, p.id);
      audit(db, { userId: req.user.id, action: 'edit_plan', entity: 'plan', entityId: p.id, details: { before: p, after: v } });
    })();
    return reply.redirect('/settings?n=plan_saved');
  });

  // ----- Data review queue -----------------------------------------------------------
  app.get('/data-issues', async (req, reply) => {
    const status = ['open', 'resolved', 'dismissed'].includes(req.query.status) ? req.query.status : 'open';
    const kind = ISSUE_LABELS[req.query.kind] ? req.query.kind : '';
    const kinds = db.prepare(`SELECT kind, severity, count(*) n FROM data_issues WHERE status = ? GROUP BY 1, 2 ORDER BY CASE severity WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END, n DESC`).all(status);
    const where = `d.status = @status${kind ? ' AND d.kind = @kind' : ''}`;
    const total = db.prepare(`SELECT count(*) n FROM data_issues d WHERE ${where}`).get({ status, kind }).n;
    const pg = paging(req.query, total);
    const rows = db.prepare(`SELECT d.*, m.name FROM data_issues d LEFT JOIN members m ON d.entity = 'member' AND m.member_id = d.entity_id
      WHERE ${where} ORDER BY CASE d.severity WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END, d.kind, d.id LIMIT ${pg.per} OFFSET ${pg.offset}`).all({ status, kind });
    const sevBadge = (s) => html`<span class="badge badge-${s === 'high' ? 'bad' : s === 'medium' ? 'warn' : 'muted'}">${s[0].toUpperCase() + s.slice(1)}</span>`;
    const query = Object.fromEntries(Object.entries({ status, kind }).filter(([, v]) => v));
    return reply.page({
      title: 'Data review', active: 'issues',
      body: html`<p>Problems found when the old database was imported. Nothing was changed automatically. Open each item, fix the record if needed, then mark it resolved or dismissed.</p>
        <ul class="chips" aria-label="Status">${['open', 'resolved', 'dismissed'].map((s) => html`<li><a href="/data-issues?status=${s}" ${status === s ? raw('aria-current="true"') : ''}>${s[0].toUpperCase() + s.slice(1)}</a></li>`)}</ul>
        <ul class="chips" aria-label="Type"><li><a href="/data-issues?status=${status}" ${!kind ? raw('aria-current="true"') : ''}>All types</a></li>
          ${kinds.map((k) => html`<li><a href="/data-issues?status=${status}&kind=${k.kind}" ${kind === k.kind ? raw('aria-current="true"') : ''}>${ISSUE_LABELS[k.kind] ?? k.kind} (${count(k.n)})</a></li>`)}</ul>
        ${rows.length === 0 ? emptyState('Nothing here', status === 'open' ? 'All imported data has been reviewed.' : 'No items with this status.') : html`
        <div class="table-wrap"><table class="table-responsive">
          <thead><tr><th scope="col">Priority</th><th scope="col">Issue</th><th scope="col">Record</th><th scope="col">Detail</th></tr></thead>
          <tbody>${rows.map((d) => html`<tr>
            <td data-label="Priority">${sevBadge(d.severity)}</td>
            <td data-label="Issue"><a href="/data-issues/${d.id}">${ISSUE_LABELS[d.kind] ?? d.kind}</a></td>
            <td data-label="Record">${entityLink(db, d)}</td>
            <td data-label="Detail">${d.detail}</td></tr>`)}</tbody>
        </table></div>
        ${pagination({ ...pg, query, path: '/data-issues', noun: 'items' })}`}`,
    });
  });

  app.get('/data-issues/:id', async (req, reply) => {
    const d = db.prepare('SELECT d.*, u.display_name resolver FROM data_issues d LEFT JOIN users u ON u.id = d.resolved_by WHERE d.id = ?').get(Number(req.params.id));
    if (!d) return reply.code(404).page({ title: 'Item not found', body: html`<p><a href="/data-issues">Back to data review</a></p>` });
    return reply.page({
      title: ISSUE_LABELS[d.kind] ?? d.kind, active: 'issues', crumbs: [{ href: '/data-issues', label: 'Data review' }],
      body: html`<section class="panel narrow">
        <dl class="facts"><dt>Record</dt><dd>${entityLink(db, d)}</dd><dt>Detail</dt><dd>${d.detail}</dd><dt>Status</dt><dd>${d.status}${d.resolved_at ? ` by ${d.resolver ?? 'unknown'} on ${displayDateTime(d.resolved_at)}` : ''}</dd>
          ${d.resolution_note ? html`<dt>Note</dt><dd>${d.resolution_note}</dd>` : ''}</dl>
        <form method="post" action="/data-issues/${d.id}" novalidate>${csrfField(req)}
          ${field({ name: 'note', label: 'What did you decide?', value: d.resolution_note, hint: 'For example: “Corrected the phone number” or “Two brothers sharing a phone; not a duplicate”.' })}
          <div class="btn-row">
            <button class="btn btn-primary" type="submit" name="status" value="resolved">Mark resolved</button>
            <button class="btn" type="submit" name="status" value="dismissed">Dismiss: not a problem</button>
            ${d.status !== 'open' ? html`<button class="btn btn-quiet" type="submit" name="status" value="open">Reopen</button>` : ''}
          </div>
        </form></section>`,
    });
  });

  app.post('/data-issues/:id', async (req, reply) => {
    const d = db.prepare('SELECT * FROM data_issues WHERE id = ?').get(Number(req.params.id));
    if (!d) return reply.code(404).send();
    const status = ['open', 'resolved', 'dismissed'].includes(req.body.status) ? req.body.status : 'open';
    const note = String(req.body.note ?? '').trim() || null;
    db.transaction(() => {
      db.prepare('UPDATE data_issues SET status = ?, resolution_note = ?, resolved_by = ?, resolved_at = ? WHERE id = ?')
        .run(status, note, status === 'open' ? null : req.user.id, status === 'open' ? null : nowStamp(), d.id);
      audit(db, { userId: req.user.id, action: 'review_issue', entity: 'data_issue', entityId: d.id, details: { before: { status: d.status }, after: { status, note } } });
    })();
    const nextOpen = db.prepare(`SELECT id FROM data_issues WHERE status = 'open' AND kind = ? AND id > ? ORDER BY id LIMIT 1`).get(d.kind, d.id);
    return reply.redirect(nextOpen && status !== 'open' ? `/data-issues/${nextOpen.id}?n=issue_updated` : `/data-issues?kind=${d.kind}&n=issue_updated`);
  });

  // ----- Change history --------------------------------------------------------------
  app.get('/audit', async (req, reply) => {
    const total = db.prepare('SELECT count(*) n FROM audit_log').get().n;
    const pg = paging(req.query, total);
    const rows = db.prepare(`SELECT a.*, u.display_name FROM audit_log a LEFT JOIN users u ON u.id = a.user_id ORDER BY a.id DESC LIMIT ${pg.per} OFFSET ${pg.offset}`).all();
    return reply.page({
      title: 'Change history', active: 'settings', crumbs: [{ href: '/settings', label: 'Settings' }],
      body: rows.length === 0 ? emptyState('No changes yet', 'Changes to members, payments, staff and settings appear here.') : html`
        <div class="table-wrap"><table class="table-responsive">
          <thead><tr><th scope="col">When</th><th scope="col">Who</th><th scope="col">Action</th><th scope="col">Record</th><th scope="col">Details</th></tr></thead>
          <tbody>${rows.map((a) => html`<tr>
            <td data-label="When" class="nowrap">${displayDateTime(a.at)}</td><td data-label="Who">${a.display_name ?? 'System'}</td>
            <td data-label="Action">${a.action.replace(/_/g, ' ')}</td>
            <td data-label="Record">${a.entity === 'member' && a.entity_id ? html`<a href="/members/${a.entity_id}">${a.entity_id}</a>` : `${a.entity}${a.entity_id ? ` ${a.entity_id}` : ''}`}</td>
            <td data-label="Details"><code class="mono">${a.details ? a.details.slice(0, 300) : ''}</code></td></tr>`)}</tbody>
        </table></div>
        ${pagination({ ...pg, path: '/audit', noun: 'changes' })}`,
    });
  });
}

function entityLink(db, d) {
  if (d.entity === 'member') return html`<a href="/members/${d.entity_id}">${d.name ?? d.entity_id}</a>`;
  if (d.entity === 'transaction') {
    const p = db.prepare('SELECT id FROM payments WHERE legacy_transaction_id = ?').get(Number(d.entity_id));
    return p ? html`<a href="/payments/${p.id}/receipt">Legacy payment #${d.entity_id}</a>` : `Legacy payment #${d.entity_id}`;
  }
  if (d.entity === 'attendance') {
    const a = db.prepare('SELECT member_id FROM attendances WHERE id = ?').get(Number(d.entity_id));
    return a ? html`<a href="/members/${a.member_id}/attendance">Check-in #${d.entity_id}</a>` : `Check-in #${d.entity_id}`;
  }
  return `${d.entity} ${d.entity_id}`;
}
