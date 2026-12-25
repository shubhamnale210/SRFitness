import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, addUser, appFor, Client, SETTINGS_FORM } from './helpers.mjs';
import { today, addDays, periodEnd } from './dates-reexport.mjs';

async function setup() {
  const t = freshDb();
  const owner = await addUser(t.db, { username: 'owner', role: 'owner' });
  const staff = await addUser(t.db, { username: 'desk', role: 'staff' });
  const app = appFor(t.db);
  await app.ready();
  return { ...t, owner, staff, app, done: async () => { await app.close(); t.cleanup(); } };
}

test('first run sends everyone to setup, which only works from this PC', async () => {
  const t = freshDb();
  const app = appFor(t.db);
  try {
    const c = new Client(app);
    const r = await c.get('/members');
    assert.equal(r.headers.location, '/setup');
    await c.get('/setup');
    const bad = await c.post('/setup', { display_name: 'Owner', username: 'owner', password: 'short', confirm: 'short' });
    assert.equal(bad.statusCode, 422);
    assert.match(bad.body, /at least 10 characters/);
    const ok = await c.post('/setup', { display_name: 'Owner', username: 'owner', password: 'a long enough passphrase', confirm: 'a long enough passphrase' });
    assert.equal(ok.statusCode, 302);
    assert.equal((await c.get('/')).statusCode, 200);
    const remote = await app.inject({ method: 'GET', url: '/setup', remoteAddress: '192.168.1.20' });
    assert.equal(remote.headers.location, '/login', 'setup closes once an owner exists');
  } finally { await app.close(); t.cleanup(); }
});

test('sign-in: wrong password is rejected, five failures lock the account', async () => {
  const s = await setup();
  try {
    const c = new Client(s.app);
    await c.get('/login');
    for (let i = 0; i < 5; i++) {
      const r = await c.post('/login', { username: 'desk', password: 'wrong password!' });
      assert.equal(r.statusCode, 401);
    }
    const locked = await c.post('/login', { username: 'desk', password: 'correct horse battery' });
    assert.equal(locked.statusCode, 429);
    assert.match(locked.body, /Too many wrong passwords/);
  } finally { await s.done(); }
});

test('forms without the CSRF token, or from another site, are rejected', async () => {
  const s = await setup();
  try {
    const c = new Client(s.app);
    await c.login('owner');
    const noToken = await c.req('POST', '/settings', { gym_name: 'Hacked' });
    assert.equal(noToken.statusCode, 403);
    const cross = await s.app.inject({ method: 'POST', url: '/settings', headers: { cookie: c.cookieHeader(), host: 'localhost', origin: 'https://evil.example', 'content-type': 'application/x-www-form-urlencoded' }, payload: `_csrf=${c.csrf}&gym_name=Hacked&expiring_soon_days=7` });
    assert.equal(cross.statusCode, 403);
    assert.equal(s.db.prepare(`SELECT value FROM settings WHERE key = 'gym_name'`).get().value, 'SR Fitness');
  } finally { await s.done(); }
});

test('pages need a session; staff cannot open owner pages', async () => {
  const s = await setup();
  try {
    const anon = await s.app.inject({ url: '/members' });
    assert.equal(anon.statusCode, 302);
    assert.match(anon.headers.location, /^\/login/);
    const c = new Client(s.app);
    await c.login('desk');
    for (const url of ['/payments', '/trainers', '/staff', '/settings', '/data-issues', '/audit', '/members/export.csv', '/payments/export.csv', '/members/mem00000002/delete']) {
      assert.equal((await c.get(url)).statusCode, 403, url);
    }
    for (const url of ['/', '/members', '/members/new', '/attendance', '/members/mem00000001']) {
      assert.equal((await c.get(url)).statusCode, 200, url);
    }
    const dash = (await c.get('/')).body;
    assert.doesNotMatch(dash, /href="\/trainers"/, 'owner-only links are hidden from staff');
    assert.doesNotMatch(dash, /Collected today|How members paid|Recent payments/, 'payment totals are hidden from staff');
    assert.match(dash, /Payments due/, 'staff still see who owes payment');
    const prof = (await c.get('/members/mem00000001')).body;
    assert.doesNotMatch(prof, /Total paid|id="payments"/, 'member payment totals and history hidden from staff');
    assert.match(prof, /Outstanding/, 'staff still see member outstanding balance');
  } finally { await s.done(); }
});

test('security headers are set on every page', async () => {
  const s = await setup();
  try {
    const r = await s.app.inject({ url: '/login' });
    assert.match(r.headers['content-security-policy'], /script-src 'self'/);
    assert.equal(r.headers['x-frame-options'], 'DENY');
    assert.match(String(r.headers['set-cookie']), /HttpOnly; SameSite=Strict/);
  } finally { await s.done(); }
});

test('register with part payment → dues → pay balance → receipt numbers in sequence', async () => {
  const s = await setup();
  try {
    const c = new Client(s.app);
    await c.login('desk');
    await c.get('/members/new');
    const t = today();
    const r = await c.post('/members/new', { name: 'Priya  Sharma', phone_number: '+91 91234 56789', registration_date: t, start_date: t, plan_id: '2', fee: '1500', discount: '100', amount_paid: '1000', method: 'upi', reference: '412345678901' });
    assert.equal(r.statusCode, 302, r.body.slice(0, 500));
    const id = /\/members\/(mem[0-9a-f]{8})/.exec(r.headers.location)[1];
    const m = s.db.prepare('SELECT * FROM members WHERE member_id = ?').get(id);
    assert.equal(m.name, 'Priya Sharma');
    assert.equal(m.phone_number, '9123456789');
    assert.equal(m.expiration_date, periodEnd(t, { months: 3 }));
    const b = s.db.prepare('SELECT * FROM membership_balances WHERE member_id = ?').get(id);
    assert.deepEqual([b.amount_due, b.paid, b.balance], [1400, 1000, 400]);
    const p1 = s.db.prepare('SELECT * FROM payments WHERE member_id = ?').get(id);
    assert.match(p1.receipt_no, /^SRF\/\d{4}-\d{2}\/00001$/);
    assert.equal(p1.reference, '412345678901');

    const unpaid = await c.get('/members?filter=unpaid');
    assert.match(unpaid.body, /Priya Sharma/);

    await c.get(`/members/${id}/pay?membership=${b.membership_id}`);
    const over = await c.post(`/members/${id}/pay`, { membership: String(b.membership_id), amount_paid: '500', method: 'cash' });
    assert.equal(over.statusCode, 422, 'cannot pay more than the balance');
    const pay = await c.post(`/members/${id}/pay`, { membership: String(b.membership_id), amount_paid: '400', method: 'cash' });
    assert.equal(pay.statusCode, 302);
    assert.equal(s.db.prepare('SELECT balance FROM membership_balances WHERE membership_id = ?').get(b.membership_id).balance, 0);
    const nos = s.db.prepare('SELECT receipt_no FROM payments WHERE member_id = ? ORDER BY id').all(id).map((x) => x.receipt_no.slice(-5));
    assert.deepEqual(nos, ['00001', '00002']);

    const receipt = await c.get(pay.headers.location.split('?')[0]);
    assert.match(receipt.body, /Balance remaining/);
    const pdf = await c.get(`/payments/${p1.id}/receipt.pdf`);
    assert.equal(pdf.headers['content-type'], 'application/pdf');
    assert.equal(pdf.rawPayload.subarray(0, 5).toString(), '%PDF-');
    assert.ok(s.db.prepare(`SELECT 1 FROM audit_log WHERE action = 'register_member' AND entity_id = ?`).get(id));
  } finally { await s.done(); }
});

test('registration validation messages appear beside fields; duplicates need confirmation', async () => {
  const s = await setup();
  try {
    const c = new Client(s.app);
    await c.login('desk');
    await c.get('/members/new');
    const t = today();
    const r = await c.post('/members/new', { name: '', phone_number: '12345', registration_date: t, start_date: t, plan_id: '1', fee: '500', amount_paid: '700', method: 'cash' });
    assert.equal(r.statusCode, 422);
    assert.match(r.body, /id="f-name-error"/);
    assert.match(r.body, /id="f-phone_number-error"/);
    assert.match(r.body, /aria-invalid="true"/);
    assert.match(r.body, /can’t be more than the amount due/);
    const same = await c.post('/members/new', { name: 'Asha Verma', phone_number: '9876543210', registration_date: t, start_date: t, plan_id: '1', fee: '500', amount_paid: '500', method: 'cash' });
    assert.match(same.body, /already registered with this number/);
    const sibling = await c.post('/members/new', { name: 'Arun Verma', phone_number: '9876543210', registration_date: t, start_date: t, plan_id: '1', fee: '500', amount_paid: '500', method: 'cash' });
    assert.equal(sibling.statusCode, 422);
    const ok = await c.post('/members/new', { name: 'Arun Verma', phone_number: '9876543210', registration_date: t, start_date: t, plan_id: '1', fee: '500', amount_paid: '500', method: 'cash', confirm_duplicate: '1' });
    assert.equal(ok.statusCode, 302);
  } finally { await s.done(); }
});

test('renewal follows the after-expiry rule and never edits history; owner override needs a reason', async () => {
  const s = await setup();
  try {
    const before = s.db.prepare(`SELECT * FROM transactions`).all();
    const staff = new Client(s.app);
    await staff.login('desk');
    await staff.get('/members/mem00000001/renew');
    const r = await staff.post('/members/mem00000001/renew', { plan_id: '1', fee: '500', amount_paid: '500', method: 'cash' });
    assert.equal(r.statusCode, 302);
    const ms = s.db.prepare(`SELECT * FROM memberships WHERE member_id = 'mem00000001' AND source = 'app'`).get();
    assert.equal(ms.start_date, '2026-09-01', 'day after legacy expiry 2026-08-31');
    assert.equal(ms.end_date, '2026-09-30');
    assert.equal(s.db.prepare(`SELECT expiration_date FROM members WHERE member_id = 'mem00000001'`).get().expiration_date, '2026-09-30');
    assert.deepEqual(s.db.prepare(`SELECT * FROM transactions`).all(), before, 'legacy transactions untouched');

    const denied = await staff.post('/members/mem00000001/renew', { plan_id: '1', fee: '500', amount_paid: '500', method: 'cash', override_start: today(), override_reason: 'x' });
    assert.equal(denied.statusCode, 422);
    assert.match(denied.body, /Only the owner/);

    const owner = new Client(s.app);
    await owner.login('owner');
    await owner.get('/members/mem00000001/renew');
    const noReason = await owner.post('/members/mem00000001/renew', { plan_id: '1', fee: '500', amount_paid: '500', method: 'cash', override_start: today() });
    assert.equal(noReason.statusCode, 422);
    const ok = await owner.post('/members/mem00000001/renew', { plan_id: '1', fee: '500', amount_paid: '500', method: 'cash', override_start: today(), override_reason: 'Returned after injury' });
    assert.equal(ok.statusCode, 302);
    assert.equal(s.db.prepare(`SELECT expiration_date FROM members WHERE member_id = 'mem00000001'`).get().expiration_date, periodEnd(today(), { months: 1 }));
    assert.ok(s.db.prepare(`SELECT 1 FROM audit_log WHERE action = 'renew_membership' AND details LIKE '%Returned after injury%'`).get());
  } finally { await s.done(); }
});

test('reversal reopens the due and keeps the original; refunds are separate and owner-only', async () => {
  const s = await setup();
  try {
    const owner = new Client(s.app);
    await owner.login('owner');
    await owner.get('/members/mem00000001/renew');
    await owner.post('/members/mem00000001/renew', { plan_id: '1', fee: '500', amount_paid: '500', method: 'cash' });
    const p = s.db.prepare(`SELECT * FROM payments WHERE member_id = 'mem00000001' AND source = 'app'`).get();
    await owner.get(`/payments/${p.id}/reverse`);
    assert.equal((await owner.post(`/payments/${p.id}/reverse`, {})).statusCode, 422, 'reason required');
    assert.equal((await owner.post(`/payments/${p.id}/reverse`, { reason: 'Entered for wrong member' })).statusCode, 302);
    assert.equal((await owner.post(`/payments/${p.id}/reverse`, { reason: 'again' })).statusCode, 422, 'only once');
    assert.equal(s.db.prepare('SELECT amount FROM payments WHERE id = ?').get(p.id).amount, 500, 'original kept');
    assert.equal(s.db.prepare('SELECT balance FROM membership_balances WHERE membership_id = ?').get(p.membership_id).balance, 500);

    const net = () => s.db.prepare(`SELECT sum(amount) s FROM payments WHERE member_id = 'mem00000001'`).get().s;
    assert.equal(net(), 1000, 'two legacy ₹500 payments; app payment and reversal cancel out');
    await owner.get('/members/mem00000001/refund');
    assert.equal((await owner.post('/members/mem00000001/refund', { amount: '5000', method: 'cash', reason: 'x' })).statusCode, 422, 'cannot refund more than was paid');
    assert.equal((await owner.post('/members/mem00000001/refund', { amount: '200', method: 'cash', reason: 'Goodwill' })).statusCode, 302);
    assert.equal(net(), 800);

    const staff = new Client(s.app);
    await staff.login('desk');
    assert.equal((await staff.get(`/payments/${p.id}/reverse`)).statusCode, 403);
    assert.equal((await staff.get('/members/mem00000001/refund')).statusCode, 403);
  } finally { await s.done(); }
});

test('archive keeps history; delete is refused for members with history', async () => {
  const s = await setup();
  try {
    const c = new Client(s.app);
    await c.login('owner');
    await c.get('/members/mem00000001/archive');
    assert.equal((await c.post('/members/mem00000001/archive', {})).statusCode, 422);
    assert.equal((await c.post('/members/mem00000001/archive', { reason: 'Moved to Pune' })).statusCode, 302);
    assert.equal(s.db.prepare(`SELECT status FROM members WHERE member_id = 'mem00000001'`).get().status, 'archived');
    assert.equal(s.db.prepare(`SELECT count(*) n FROM attendances WHERE member_id = 'mem00000001'`).get().n, 2);
    assert.match((await c.get('/members?filter=archived')).body, /Asha Verma/);
    assert.doesNotMatch((await c.get('/members')).body, /Asha Verma/);

    await c.get('/members/mem00000001/delete');
    const del = await c.post('/members/mem00000001/delete', { confirm_id: 'mem00000001', reason: 'test' });
    assert.equal(del.statusCode, 422);
    assert.ok(s.db.prepare(`SELECT 1 FROM members WHERE member_id = 'mem00000001'`).get());

    await c.get('/members/mem00000004/delete');
    assert.equal((await c.post('/members/mem00000004/delete', { confirm_id: 'wrong', reason: 'blank row' })).statusCode, 422);
    assert.equal((await c.post('/members/mem00000004/delete', { confirm_id: 'mem00000004', reason: 'blank row' })).statusCode, 302);
    assert.equal(s.db.prepare(`SELECT 1 FROM members WHERE member_id = 'mem00000004'`).get(), undefined);
    assert.ok(s.db.prepare(`SELECT 1 FROM audit_log WHERE action = 'delete_member' AND entity_id = 'mem00000004'`).get());
  } finally { await s.done(); }
});

test('member names are escaped everywhere (no stored XSS)', async () => {
  const s = await setup();
  try {
    s.db.prepare(`UPDATE members SET name = ? WHERE member_id = 'mem00000002'`).run('<script>alert(1)</script>');
    const c = new Client(s.app);
    await c.login('owner');
    for (const url of ['/members?q=script', '/members/mem00000002', '/payments?from=2000-01-01', '/data-issues']) {
      const r = await c.get(url);
      assert.equal(r.statusCode, 200, url);
      assert.doesNotMatch(r.body, /<script>alert/, url);
    }
  } finally { await s.done(); }
});

test('search finds members by name, ID and phone; dashboard cards link to filtered lists', async () => {
  const s = await setup();
  try {
    const c = new Client(s.app);
    await c.login('desk');
    assert.match((await c.get('/members?q=asha')).body, /Asha Verma/);
    assert.match((await c.get('/members?q=mem00000003')).body, /Ravi Kumar/);
    assert.match((await c.get('/members?q=98765%2043210')).body, /Asha Verma/);
    assert.match((await c.get('/members?q=100%25')).body, /No members match/);
    const d = await c.get('/');
    for (const href of ['/members?filter=active', '/members?filter=expiring', '/members?filter=expired', '/members?filter=unpaid']) {
      assert.ok(d.body.includes(`href="${href}`), href);
    }
  } finally { await s.done(); }
});

test('trainers share the member record, support staff login, check-in, and member promotion; removal blocked once salary is recorded', async () => {
  const s = await setup();
  try {
    const c = new Client(s.app);
    await c.login('owner');
    await c.get('/trainers/new');
    const r = await c.post('/trainers/new', {
      name: 'Vikram Singh', phone_number: '9988776655', joining_date: '2025-06-01', salary: '15000',
      create_login: '1', username: 'vikram', password: 'a trainer password', confirm: 'a trainer password',
    });
    assert.equal(r.headers.location, '/trainers/TR-0001?n=trainer_created');
    const trainerRow = s.db.prepare(`SELECT * FROM members WHERE member_id = 'TR-0001'`).get();
    assert.equal(trainerRow.is_trainer, 1);
    assert.equal(trainerRow.trainer_status, 'active');
    assert.ok(trainerRow.user_id, 'trainer linked to a staff user account');

    // Trainer can sign in with staff access, and cannot open owner pages.
    const tClient = new Client(s.app);
    await tClient.login('vikram', 'a trainer password');
    assert.equal((await tClient.get('/checkin')).statusCode, 200);
    assert.equal((await tClient.get('/payments')).statusCode, 403);

    // Trainer checks in at the desk in one scan without a paid membership, marking attendance.
    const qr = 'SRF:' + trainerRow.qr_token;
    const ciRes = await tClient.post('/checkin', { code: qr });
    assert.equal(ciRes.statusCode, 200);
    assert.match(ciRes.body, /Access granted/);
    assert.equal(s.db.prepare(`SELECT count(*) n FROM attendances WHERE member_id = 'TR-0001'`).get().n, 1);

    // Move an existing member to trainer while preserving their member ID and history.
    await c.get('/trainers/from-member/mem00000001');
    const prom = await c.post('/trainers/from-member/mem00000001', { email: 'asha@gym.in', joining_date: '2026-01-01', salary: '12000' });
    assert.equal(prom.headers.location, '/trainers/mem00000001?n=trainer_promoted');
    assert.equal(s.db.prepare(`SELECT is_trainer FROM members WHERE member_id = 'mem00000001'`).get().is_trainer, 1);

    // Settings duplicate check-in window accepts up to 1440 minutes and rejects 1441.
    await c.get('/settings');
    assert.equal((await c.post('/settings', { ...SETTINGS_FORM, salary_module: '1', duplicate_checkin_minutes: '1440' })).statusCode, 302);
    assert.equal((await c.post('/settings', { ...SETTINGS_FORM, salary_module: '1', duplicate_checkin_minutes: '1441' })).statusCode, 422);

    await c.get('/trainers/TR-0001/salary');
    assert.equal((await c.post('/trainers/TR-0001/salary', { period: '2026-11', amount: '15000', method: 'bank', reference: 'NEFT123' })).statusCode, 302);
    await c.get('/trainers/TR-0001');
    assert.equal((await c.post('/trainers/TR-0001/delete', {})).statusCode, 409);
    assert.equal((await c.post('/trainers/TR-0001/status', { status: 'inactive' })).statusCode, 302);
    assert.equal(s.db.prepare(`SELECT trainer_status FROM members WHERE member_id = 'TR-0001'`).get().trainer_status, 'inactive');
    assert.equal(s.db.prepare(`SELECT active FROM users WHERE id = ?`).get(trainerRow.user_id).active, 0, 'inactive trainer login is switched off');
  } finally { await s.done(); }
});

test('the last owner cannot be demoted or switched off', async () => {
  const s = await setup();
  try {
    const c = new Client(s.app);
    await c.login('owner');
    await c.get(`/staff/${s.owner.id}`);
    const r = await c.post(`/staff/${s.owner.id}`, { display_name: 'owner', role: 'staff', active: '1' });
    assert.equal(r.statusCode, 422);
    assert.match(r.body, /at least one active owner/);
  } finally { await s.done(); }
});
