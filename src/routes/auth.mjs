import { html } from '../lib/html.mjs';
import { hashPassword, verifyPassword, passwordProblem, newToken, sha256 } from '../lib/auth.mjs';
import { nowStamp } from '../lib/dates.mjs';
import { audit } from '../lib/audit.mjs';
import { csrfField, errorSummary, field } from '../views/layout.mjs';
import { SESSION_COOKIE, PRE_CSRF_COOKIE } from '../server.mjs';

const MAX_FAILS = 5;
const LOCK_MINUTES = 15;

const isLocal = (req) => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);

/** Only same-site relative paths are allowed as a post-login destination. */
const safeNext = (n) => (typeof n === 'string' && /^\/(?!\/)[^\s\\]*$/.test(n) && !n.startsWith('/logout') ? n : '/');

export function startSession(app, req, reply, userId) {
  const sid = newToken(32);
  const now = nowStamp();
  app.db.prepare(`INSERT INTO sessions (id_hash, user_id, csrf_token, created_at, expires_at, last_seen) VALUES (?, ?, ?, ?, ?, ?)`)
    .run(sha256(sid), userId, newToken(24), now, nowStamp(new Date(Date.now() + app.sessionHours * 3600_000)), now);
  reply.setCookie(SESSION_COOKIE, sid, app.cookieOpts);
  reply.clearCookie(PRE_CSRF_COOKIE, app.cookieOpts);
}

export default async function authRoutes(app) {
  const { db } = app;

  // ----- First run: create the owner account (only from this PC) -----------
  const setupForm = (req, values = {}, errors = {}) => html`
    <div class="auth-card">
      <h1>Set up SR Fitness</h1>
      <p>Create the owner account. The owner can add staff accounts later.</p>
      ${errorSummary(errors)}
      <form method="post" action="/setup" novalidate>
        ${csrfField(req)}
        ${field({ name: 'display_name', label: 'Your name', value: values.display_name, error: errors.display_name, required: true, attrs: { autocomplete: 'name' } })}
        ${field({ name: 'username', label: 'Username', value: values.username, error: errors.username, required: true, hint: 'Letters, numbers, dots or dashes. Used to sign in.', attrs: { autocomplete: 'username', autocapitalize: 'none', spellcheck: 'false' } })}
        ${field({ name: 'password', label: 'Password', type: 'password', error: errors.password, required: true, hint: 'At least 10 characters. A short sentence is easy to remember.', attrs: { autocomplete: 'new-password' } })}
        ${field({ name: 'confirm', label: 'Type the password again', type: 'password', error: errors.confirm, required: true, attrs: { autocomplete: 'new-password' } })}
        <button class="btn btn-primary btn-block" type="submit">Create owner account</button>
      </form>
    </div>`;

  const noUsers = () => db.prepare('SELECT count(*) n FROM users').get().n === 0;

  app.get('/setup', async (req, reply) => {
    if (!noUsers()) return reply.redirect('/login');
    if (!isLocal(req)) return reply.code(403).page({ title: 'Set up on the gym PC', body: html`<p>For safety, the owner account can only be created on the computer running SR Fitness. Open <strong>http://localhost:3000</strong> there.</p>` });
    return reply.page({ title: 'Set up', body: setupForm(req) });
  });

  app.post('/setup', async (req, reply) => {
    if (!noUsers()) return reply.redirect('/login');
    if (!isLocal(req)) return reply.code(403).send('Forbidden');
    const v = req.body ?? {};
    const errors = userErrors(v, { requirePassword: true });
    if (Object.keys(errors).length) return reply.code(422).page({ title: 'Set up', body: setupForm(req, v, errors) });
    const now = nowStamp();
    const id = db.prepare(`INSERT INTO users (username, display_name, role, password_hash, created_at, updated_at) VALUES (?, ?, 'owner', ?, ?, ?)`)
      .run(v.username.trim(), v.display_name.trim(), await hashPassword(v.password), now, now).lastInsertRowid;
    audit(db, { userId: id, action: 'create_owner', entity: 'user', entityId: id });
    startSession(app, req, reply, id);
    return reply.redirect('/');
  });

  // ----- Sign in / out -------------------------------------------------------
  const loginForm = (req, { username = '', error, next = '/' } = {}) => html`
    <div class="auth-card">
      <h1>${req.settings.gym_name || 'SR Fitness'}</h1>
      <p>Sign in to continue.</p>
      ${error ? html`<div class="notice notice-error" role="alert">${error}</div>` : ''}
      <form method="post" action="/login">
        ${csrfField(req)}
        <input type="hidden" name="next" value="${next}">
        ${field({ name: 'username', label: 'Username', value: username, required: true, optionalTag: false, attrs: { autocomplete: 'username', autocapitalize: 'none', spellcheck: 'false', autofocus: !username } })}
        ${field({ name: 'password', label: 'Password', type: 'password', required: true, attrs: { autocomplete: 'current-password', autofocus: Boolean(username) } })}
        <button class="btn btn-primary btn-block" type="submit">Sign in</button>
      </form>
    </div>`;

  app.get('/login', async (req, reply) => {
    if (req.user) return reply.redirect('/');
    return reply.page({ title: 'Sign in', body: loginForm(req, { next: safeNext(req.query.next) }) });
  });

  app.post('/login', async (req, reply) => {
    const username = String(req.body?.username ?? '').trim();
    const password = String(req.body?.password ?? '');
    const next = safeNext(req.body?.next);
    const fail = (msg, code = 401) => reply.code(code).page({ title: 'Sign in', body: loginForm(req, { username, error: msg, next }) });

    const user = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
    const now = nowStamp();
    if (user?.locked_until && user.locked_until > now) {
      return fail(`Too many wrong passwords. Try again after ${user.locked_until.slice(11, 16)}, or ask the owner to reset your password.`, 429);
    }
    // Hash even when the user doesn't exist, so timing doesn't reveal usernames.
    const ok = user ? await verifyPassword(password, user.password_hash)
      : (await verifyPassword(password, 'scrypt$32768$8$1$AAAAAAAAAAAAAAAAAAAAAA==$' + 'A'.repeat(86) + '=='), false);
    if (!user || !ok || !user.active) {
      if (user) {
        const fails = user.failed_logins + 1;
        const lock = fails >= MAX_FAILS ? nowStamp(new Date(Date.now() + LOCK_MINUTES * 60_000)) : null;
        db.prepare('UPDATE users SET failed_logins = ?, locked_until = ? WHERE id = ?').run(lock ? 0 : fails, lock, user.id);
        if (lock) audit(db, { userId: user.id, action: 'login_locked', entity: 'user', entityId: user.id });
      }
      return fail(user && !user.active && ok ? 'This account has been switched off. Ask the owner.' : 'The username or password is wrong.');
    }
    db.prepare('UPDATE users SET failed_logins = 0, locked_until = NULL WHERE id = ?').run(user.id);
    startSession(app, req, reply, user.id);
    return reply.redirect(next);
  });

  app.post('/logout', async (req, reply) => {
    if (req.sessionHash) db.prepare('DELETE FROM sessions WHERE id_hash = ?').run(req.sessionHash);
    reply.clearCookie(SESSION_COOKIE, app.cookieOpts);
    return reply.redirect('/login?n=signed_out');
  });

  // ----- Own account ---------------------------------------------------------
  const accountForm = (req, errors = {}) => html`
    <section class="panel narrow" aria-labelledby="pw-h">
      <h2 id="pw-h">Change password</h2>
      ${errorSummary(errors)}
      <form method="post" action="/account/password" novalidate>
        ${csrfField(req)}
        ${field({ name: 'current', label: 'Current password', type: 'password', error: errors.current, required: true, attrs: { autocomplete: 'current-password' } })}
        ${field({ name: 'password', label: 'New password', type: 'password', error: errors.password, required: true, hint: 'At least 10 characters.', attrs: { autocomplete: 'new-password' } })}
        ${field({ name: 'confirm', label: 'Type the new password again', type: 'password', error: errors.confirm, required: true, attrs: { autocomplete: 'new-password' } })}
        <p class="hint">Changing your password signs you out on every other device.</p>
        <button class="btn btn-primary" type="submit">Change password</button>
      </form>
    </section>`;

  app.get('/account', async (req, reply) => reply.page({
    title: 'Your account', heading: `Your account: ${req.user.display_name}`,
    body: html`<p>Signed in as <strong>${req.user.username}</strong> (${req.user.role === 'owner' ? 'Owner' : 'Staff'}).</p>${accountForm(req)}`,
  }));

  app.post('/account/password', async (req, reply) => {
    const v = req.body ?? {};
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
    const errors = {};
    if (!(await verifyPassword(String(v.current ?? ''), user.password_hash))) errors.current = 'Current password is wrong.';
    const problem = passwordProblem(v.password, user.username);
    if (problem) errors.password = problem;
    else if (v.password !== v.confirm) errors.confirm = 'The two new passwords don’t match.';
    if (Object.keys(errors).length) {
      return reply.code(422).page({ title: 'Your account', body: accountForm(req, errors) });
    }
    db.prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?').run(await hashPassword(v.password), nowStamp(), user.id);
    db.prepare('DELETE FROM sessions WHERE user_id = ? AND id_hash <> ?').run(user.id, req.sessionHash);
    audit(db, { userId: user.id, action: 'change_password', entity: 'user', entityId: user.id });
    return reply.redirect('/account?n=password_changed');
  });
}

/** Shared validation for creating users (setup and staff screens). */
export function userErrors(v, { requirePassword }) {
  const errors = {};
  const name = String(v.display_name ?? '').trim();
  const username = String(v.username ?? '').trim();
  if (!name) errors.display_name = 'Enter a name.';
  else if (name.length > 60) errors.display_name = 'Use 60 characters or fewer.';
  if (!/^[A-Za-z0-9._-]{3,30}$/.test(username)) errors.username = 'Use 3–30 letters, numbers, dots, dashes or underscores.';
  if (requirePassword) {
    const p = passwordProblem(v.password, username);
    if (p) errors.password = p;
    else if (v.password !== v.confirm) errors.confirm = 'The two passwords don’t match.';
  }
  return errors;
}
