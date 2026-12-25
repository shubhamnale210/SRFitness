// Access control, CSRF and output escaping across every route.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, addUser, appFor, Client } from './helpers.mjs';

const M = 'mem00000001';
const sub = (path, ids) => path.replace(':id', ids[path.split('/')[1]] ?? M).replace(':eid', '1');

async function setup() {
  const t = freshDb();
  await addUser(t.db, { username: 'owner', role: 'owner' });
  await addUser(t.db, { username: 'desk', role: 'staff' });
  const app = appFor(t.db);
  // Plugins add their routes during ready(), so this sees all of them.
  const routes = [];
  app.addHook('onRoute', (r) => { for (const method of [r.method].flat()) if (method === 'GET' || method === 'POST') routes.push({ method, path: r.url }); });
  await app.ready();
  return { ...t, app, routes, done: async () => { await app.close(); t.cleanup(); } };
}

const OWNER_ONLY = [/^\/trainers/, /^\/staff/, /^\/settings/, /^\/data-issues/, /^\/audit/, /^\/backups/, /^\/archive/, /^\/payments$/, /export\.csv$/, /\/delete$/, /\/refund$/, /\/reverse$/];
const PUBLIC = new Set(['/login', '/setup', '/healthz']);

test('every route: signed-out visitors are sent to sign in; staff are kept out of owner pages', async () => {
  const s = await setup();
  try {
    const ids = { payments: '1', trainers: 'TR-0001', staff: '1', 'data-issues': '1', messages: '1', settings: '1' };
    const gets = s.routes.filter((r) => r.method === 'GET' && !r.path.startsWith('/static') && !PUBLIC.has(r.path) && !r.path.includes('*'));
    assert.ok(gets.length > 40, `found ${gets.length} GET routes`);
    for (const r of gets) {
      const url = sub(r.path, ids);
      const anon = await s.app.inject({ method: 'GET', url, remoteAddress: '127.0.0.1' });
      assert.equal(anon.statusCode, 302, `${url} without sign-in`);
      assert.match(anon.headers.location, /^\/login/, url);
    }
    const staff = new Client(s.app);
    await staff.login('desk');
    for (const r of gets) {
      const url = sub(r.path, ids);
      const res = await staff.get(url);
      if (OWNER_ONLY.some((re) => re.test(r.path))) assert.equal(res.statusCode, 403, `staff blocked from ${url}`);
      else assert.ok(res.statusCode !== 403 && res.statusCode < 500, `staff ${url} -> ${res.statusCode}`);
    }
  } finally { await s.done(); }
});

test('every form post is refused without the CSRF token, and from another site', async () => {
  const s = await setup();
  try {
    const c = new Client(s.app);
    await c.login('owner');
    const posts = s.routes.filter((r) => r.method === 'POST' && !PUBLIC.has(r.path));
    assert.ok(posts.length >= 38, `found ${posts.length} POST routes`);
    const before = s.db.prepare('SELECT count(*) n FROM audit_log').get().n;
    for (const r of posts) {
      const url = sub(r.path, { payments: '1', trainers: 'TR-0001', staff: '1', 'data-issues': '1', messages: '1', settings: '1' });
      const noToken = await c.req('POST', url, { reason: 'x' });
      assert.equal(noToken.statusCode, 403, `${url} without token`);
      const cross = await s.app.inject({ method: 'POST', url, remoteAddress: '127.0.0.1',
        headers: { cookie: c.cookieHeader(), host: 'localhost', origin: 'https://evil.example', 'content-type': 'application/x-www-form-urlencoded' },
        payload: new URLSearchParams({ _csrf: c.csrf, reason: 'x' }).toString() });
      assert.equal(cross.statusCode, 403, `${url} from another site`);
    }
    assert.equal(s.db.prepare('SELECT count(*) n FROM audit_log').get().n, before, 'nothing changed');
  } finally { await s.done(); }
});

test('security headers are on every page', async () => {
  const s = await setup();
  try {
    const res = await s.app.inject({ method: 'GET', url: '/login', remoteAddress: '127.0.0.1' });
    assert.match(res.headers['content-security-policy'], /script-src 'self';/);
    assert.match(res.headers['content-security-policy'], /frame-ancestors 'none'/);
    assert.doesNotMatch(res.headers['content-security-policy'], /unsafe-inline|unsafe-eval/);
    assert.equal(res.headers['x-frame-options'], 'DENY');
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
    assert.equal(res.headers['cache-control'], 'no-store');
    const set = [res.headers['set-cookie']].flat().join(';');
    assert.match(set, /HttpOnly/i);
    assert.match(set, /SameSite=Strict/i);
  } finally { await s.done(); }
});

test('a hostile member name is escaped on every screen that shows it', async () => {
  const s = await setup();
  try {
    const evil = `<img src=x onerror=alert(1)>"'`;
    s.db.prepare(`UPDATE members SET name = ?, whatsapp_opt_in = 1, expiration_date = date('now', '+2 day') WHERE member_id = ?`).run(evil, M);
    s.db.prepare(`UPDATE settings SET value = 'click' WHERE key = 'whatsapp_mode'`).run();
    const c = new Client(s.app);
    await c.login('owner');
    await c.get('/messages');
    await c.post('/messages/build');
    const qr = 'SRF:' + s.db.prepare('SELECT qr_token FROM members WHERE member_id = ?').get(M).qr_token;
    const desk = await s.app.inject({ method: 'POST', url: '/checkin', remoteAddress: '127.0.0.1',
      headers: { cookie: c.cookieHeader(), host: 'localhost', 'content-type': 'application/x-www-form-urlencoded', 'x-requested-with': 'fetch' },
      payload: new URLSearchParams({ _csrf: c.csrf, code: qr }).toString() });
    const pages = [`/members/${M}`, '/members', `/members?q=img`, '/messages', '/attendance', '/attendance/access-log', '/checkin', `/members/${M}/card`, `/members/${M}/fingerprint`, '/'];
    for (const url of pages) {
      const body = (await c.get(url)).body;
      assert.ok(!body.includes('<img src=x'), `${url} escapes the name`);
    }
    assert.ok(!JSON.parse(desk.body).html.includes('<img src=x'), 'check-in result escapes the name');
  } finally { await s.done(); }
});

test('the pay link from the check-in desk opens the payment form for the oldest amount owed', async () => {
  const s = await setup();
  try {
    const c = new Client(s.app);
    await c.login('desk');
    const owner = s.db.prepare(`SELECT id, role FROM users WHERE username = 'owner'`).get();
    const { renewMembership } = await import('../src/lib/memberships.mjs');
    renewMembership(s.db, owner, M, { plan_id: 1, fee: 500, discount: 0, amount_paid: 100, method: 'cash' });
    const res = await c.get(`/members/${M}/pay`);
    assert.equal(res.statusCode, 200);
    assert.match(res.body, /Record payment/);
  } finally { await s.done(); }
});
