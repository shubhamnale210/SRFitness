import Fastify from 'fastify';
import formbody from '@fastify/formbody';
import cookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import { timingSafeEqual } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from './db/connection.mjs';
import { upgradeDatabase } from './db/upgrade.mjs';
import { isMain } from './lib/main.mjs';
import { newToken, sha256 } from './lib/auth.mjs';
import { nowStamp } from './lib/dates.mjs';
import { getSettings } from './lib/settings.mjs';
import { html } from './lib/html.mjs';
import { page } from './views/layout.mjs';
import authRoutes from './routes/auth.mjs';
import dashboardRoutes from './routes/dashboard.mjs';
import memberRoutes from './routes/members.mjs';
import paymentRoutes from './routes/payments.mjs';
import attendanceRoutes from './routes/attendance.mjs';
import trainerRoutes from './routes/trainers.mjs';
import adminRoutes from './routes/admin.mjs';
import checkinRoutes from './routes/checkin.mjs';
import biometricRoutes from './routes/biometrics.mjs';
import faceRoutes, { FACE_NOTICES } from './routes/faces.mjs';
import messageRoutes, { MESSAGE_NOTICES } from './routes/messages.mjs';
import archiveRoutes, { ARCHIVE_NOTICES } from './routes/archive.mjs';
import { startScheduler } from './lib/jobs.mjs';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
export const SESSION_COOKIE = 'srf_sid';
export const PRE_CSRF_COOKIE = 'srf_csrf';
const SESSION_HOURS = 12;
const PUBLIC = new Set(['/login', '/setup', '/healthz']);

/** Messages shown after a redirect. Only keys travel in the URL, never text. */
export const NOTICES = {
  member_created: 'Member registered.',
  member_updated: 'Member details saved.',
  member_archived: 'Member archived. Their payments and attendance are kept.',
  member_restored: 'Member restored to the active list.',
  member_deleted: 'Member permanently deleted.',
  renewed: 'Membership renewed and payment recorded.',
  payment_recorded: 'Payment recorded.',
  payment_reversed: 'Payment reversed. The original entry is kept and marked as reversed.',
  refund_recorded: 'Refund recorded.',
  membership_cancelled: 'Membership period cancelled.',
  qr_reissued: 'New QR code issued. The old code no longer works.',
  trainer_created: 'Trainer added.',
  trainer_promoted: 'Member moved to trainer.',
  trainer_updated: 'Trainer details saved.',
  trainer_deleted: 'Trainer removed.',
  salary_recorded: 'Salary payment recorded.',
  staff_created: 'Staff account created.',
  staff_updated: 'Staff account updated.',
  password_changed: 'Password changed.',
  settings_saved: 'Settings saved.',
  plan_saved: 'Plan saved.',
  issue_updated: 'Review item updated.',
  signed_out: 'You have signed out.',
  backup_done: 'Backup saved and checked.',
  backup_failed: 'The backup failed. See the details below.',
  fingerprint_enrolled: 'Fingerprint enrolled. The member can now check in with that finger.',
  fingerprint_deleted: 'Fingerprint deleted. The consent record is kept.',
};

Object.assign(NOTICES, MESSAGE_NOTICES, ARCHIVE_NOTICES, FACE_NOTICES);

export function buildApp({ db, logger = false, secureCookies = false } = {}) {
  const app = Fastify({
    logger: logger && { level: 'info', redact: ['req.headers.cookie', 'req.body.password'] },
    trustProxy: false,
    bodyLimit: 1_000_000,
  });

  app.decorate('db', db);
  app.decorateRequest('user', null);
  app.decorateRequest('csrf', null);
  app.decorateRequest('settings', null);
  app.decorateRequest('sessionHash', null);

  app.register(formbody);
  app.register(cookie);
  app.register(fastifyStatic, { root: resolve(ROOT, 'public'), prefix: '/static/', maxAge: '1h' });

  const cookieOpts = { path: '/', httpOnly: true, sameSite: 'strict', secure: secureCookies };
  app.decorate('cookieOpts', cookieOpts);
  app.decorate('sessionHours', SESSION_HOURS);

  app.addHook('onSend', async (req, reply, payload) => {
    reply.header('Content-Security-Policy',
      "default-src 'self'; img-src 'self' data: blob:; style-src 'self'; script-src 'self'; media-src 'self' blob:; " +
      "connect-src 'self'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'; object-src 'none'");
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'same-origin');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Permissions-Policy', 'camera=(self), microphone=(), geolocation=()');
    if (!reply.getHeader('Cache-Control') && !req.url.startsWith('/static/')) reply.header('Cache-Control', 'no-store');
    return payload;
  });

  app.addHook('onRequest', async (req, reply) => {
    req.settings = getSettings(db);
    const path = req.url.split('?')[0];
    if (path.startsWith('/static/')) return;

    // Reject cross-site form posts even if a cookie were somehow sent.
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const origin = req.headers.origin;
      if (origin && origin !== 'null') {
        let host;
        try { host = new URL(origin).host; } catch { host = null; }
        if (host !== req.headers.host) return reply.code(403).type('text/plain').send('Cross-site request blocked.');
      }
    }

    const sid = req.cookies[SESSION_COOKIE];
    if (sid) {
      const hash = sha256(sid);
      const row = db.prepare(`SELECT s.csrf_token, s.last_seen, u.id, u.username, u.display_name, u.role
        FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.id_hash = ? AND s.expires_at > ? AND u.active = 1`).get(hash, nowStamp());
      if (row) {
        req.user = { id: row.id, username: row.username, display_name: row.display_name, role: row.role };
        req.csrf = row.csrf_token;
        req.sessionHash = hash;
        const now = nowStamp();
        if (now.slice(0, 16) !== row.last_seen.slice(0, 16)) {
          const exp = nowStamp(new Date(Date.now() + SESSION_HOURS * 3600_000));
          db.prepare('UPDATE sessions SET last_seen = ?, expires_at = ? WHERE id_hash = ?').run(now, exp, hash);
        }
      } else {
        reply.clearCookie(SESSION_COOKIE, cookieOpts);
      }
    }

    if (!req.user) {
      // Login and setup forms use a double-submit CSRF cookie.
      let pre = req.cookies[PRE_CSRF_COOKIE];
      if (!pre) {
        pre = newToken(16);
        reply.setCookie(PRE_CSRF_COOKIE, pre, cookieOpts);
      }
      req.csrf = pre;
    }

    const userCount = db.prepare('SELECT count(*) n FROM users').get().n;
    if (userCount === 0 && path !== '/setup' && path !== '/healthz') return reply.redirect('/setup');
    if (!req.user && !PUBLIC.has(path)) {
      if (req.method === 'GET') return reply.redirect(`/login?next=${encodeURIComponent(req.url)}`);
      return reply.code(401).type('text/plain').send('Please sign in again.');
    }
  });

  // CSRF check for every state-changing request.
  app.addHook('preHandler', async (req, reply) => {
    if (req.method === 'GET' || req.method === 'HEAD') return;
    // Multipart uploads can't be read before the handler, so they carry the token in the query string.
    const isMultipart = String(req.headers['content-type'] ?? '').startsWith('multipart/form-data');
    const sent = String((isMultipart ? req.query?._csrf : req.body?._csrf) ?? req.headers['x-csrf-token'] ?? '');
    const expected = String(req.csrf ?? '');
    const ok = sent.length === expected.length && expected.length > 0
      && timingSafeEqual(Buffer.from(sent), Buffer.from(expected));
    if (!ok) {
      return reply.code(403).type('text/html').send(String(page({
        title: 'Form expired', req,
        body: html`<p>This form was open too long or came from another site, so it wasn’t saved.</p>
          <p>Go back, reload the page, and submit it again.</p><p><a class="btn" href="/">Back to dashboard</a></p>`,
      })));
    }
  });

  app.decorate('requireOwner', async (req, reply) => {
    if (req.user?.role !== 'owner') {
      return reply.code(403).type('text/html').send(String(page({
        title: 'Owner access only', req,
        body: html`<p>Only the owner account can open this page. Ask the owner if you need this changed.</p><p><a class="btn" href="/">Back to dashboard</a></p>`,
      })));
    }
  });

  /** Render a page; notice keys come from ?n= */
  app.decorateReply('page', function (opts) {
    const req = this.request;
    const n = req.query?.n;
    const notice = opts.notice ?? (n && NOTICES[n] ? { kind: 'success', text: NOTICES[n] } : null);
    let navCounts = {};
    if (req.user) {
      navCounts.toSend = db.prepare(`SELECT count(*) n FROM messages WHERE status = 'pending' AND channel = 'click'`).get().n;
      if (req.user.role === 'owner') navCounts.archived = db.prepare(`SELECT count(*) n FROM members WHERE status = 'archived' AND erased_at IS NULL`).get().n;
      if (req.user.role === 'owner') navCounts.highIssues = db.prepare(`SELECT count(*) n FROM data_issues WHERE status = 'open' AND severity = 'high'`).get().n;
    }
    return this.type('text/html; charset=utf-8').send(String(page({ ...opts, req, notice, navCounts })));
  });

  app.get('/healthz', async () => ({ ok: true }));

  // Erased members keep only their history: no editing, renewing, restoring or new photos.
  app.addHook('preHandler', async (req, reply) => {
    const m = /^\/members\/([\w-]{1,40})\/([^?]+)/.exec(req.url);
    if (!m || m[2] === 'attendance' || !req.user) return;
    if (db.prepare('SELECT erased_at FROM members WHERE member_id = ?').get(m[1])?.erased_at) {
      return reply.code(409).page({ title: 'Personal details erased', body: html`<p>This member’s personal details were erased. Their payments and check-ins are kept, but the record can’t be changed or restored.</p><p><a class="btn" href="/members/${m[1]}">Back to the record</a></p>` });
    }
  });

  app.register(authRoutes);
  app.register(dashboardRoutes);
  app.register(memberRoutes);
  app.register(paymentRoutes);
  app.register(attendanceRoutes);
  app.register(trainerRoutes);
  app.register(adminRoutes);
  app.register(checkinRoutes);
  app.register(biometricRoutes);
  app.register(faceRoutes);
  app.register(messageRoutes);
  app.register(archiveRoutes);

  app.setNotFoundHandler((req, reply) => {
    reply.code(404).page({
      title: 'Page not found',
      body: html`<p>There’s nothing at this address. It may have been a mistyped link.</p><p><a class="btn" href="/">Back to dashboard</a></p>`,
    });
  });

  app.setErrorHandler((err, req, reply) => {
    req.log.error(err);
    if (err.validation || err.statusCode === 400) {
      return reply.code(400).page({ title: 'Request not understood', body: html`<p>${err.message}</p>` });
    }
    reply.code(500).page({
      title: 'Something went wrong',
      body: html`<p>The action wasn’t completed and nothing was changed. Try again; if it keeps happening, note the time (${nowStamp().slice(0, 19)}) and tell the owner.</p>
        <p><a class="btn" href="/">Back to dashboard</a></p>`,
    });
  });

  return app;
}

if (isMain(import.meta.url)) {
  const dbPath = process.env.SRF_DB ?? resolve(ROOT, 'data/srfitness.db');
  const host = process.env.HOST ?? '127.0.0.1';
  const port = Number(process.env.PORT ?? 3000);
  upgradeDatabase(dbPath);
  const db = openDb(dbPath);
  const app = buildApp({ db, logger: true, secureCookies: process.env.SECURE_COOKIES === '1' });
  // Expired sessions are removed at start and every hour.
  const sweep = () => db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(nowStamp());
  sweep();
  setInterval(sweep, 3600_000).unref();
  // Daily backup and WhatsApp reminders, while the app is running.
  startScheduler(db, { log: (m) => app.log.info(m) });
  app.listen({ host, port }).then(() => {
    console.log(`SR Fitness is running at http://${host === '0.0.0.0' ? 'localhost' : host}:${port}`);
  });
  const stop = () => app.close().then(() => { db.close(); process.exit(0); });
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
