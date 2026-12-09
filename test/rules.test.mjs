import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addMonths, addDays, financialYear, isIsoDate, displayDateTime } from '../src/lib/dates.mjs';
import { periodEnd, renewalPeriod, validateMoney, RuleError, normalisePhone, isValidPhone, memberStatus } from '../src/lib/memberships.mjs';
import { interpretLegacyPlan } from '../src/lib/plans.mjs';
import { html, raw } from '../src/lib/html.mjs';
import { toCsv } from '../src/routes/util.mjs';
import { displayName, rupees } from '../src/lib/format.mjs';
import { sniffImage } from '../src/routes/members.mjs';

const monthly = { months: 1 }, quarterly = { months: 3 }, week = { days: 7 };

test('calendar month arithmetic clamps to month end', () => {
  assert.equal(addMonths('2026-01-31', 1), '2026-02-28');
  assert.equal(addMonths('2028-01-31', 1), '2028-02-29');
  assert.equal(addMonths('2026-12-15', 1), '2027-01-15');
  assert.equal(addDays('2026-12-31', 1), '2027-01-01');
});

test('a period ends the day before the same date next period', () => {
  assert.equal(periodEnd('2026-12-05', monthly), '2027-01-04');
  assert.equal(periodEnd('2026-12-01', monthly), '2026-12-31');
  assert.equal(periodEnd('2026-01-01', quarterly), '2026-03-31');
  assert.equal(periodEnd('2026-12-05', week), '2026-12-11');
});

test('renewal starts the day after current expiry when renewing early', () => {
  const r = renewalPeriod({ currentExpiry: '2026-12-20', plan: monthly, today: '2026-12-05' });
  assert.deepEqual([r.start, r.end, r.basis, r.endsInPast], ['2026-12-21', '2027-01-20', 'after_expiry', false]);
});

test('renewal starts the day after current expiry when renewing late (lapsed days not added back)', () => {
  const r = renewalPeriod({ currentExpiry: '2026-11-20', plan: monthly, today: '2026-12-05' });
  assert.equal(r.start, '2026-11-21');
  assert.equal(r.end, '2026-12-20');
  assert.equal(r.lapsedDays, 15);
  assert.equal(r.endsInPast, false);
});

test('a long-lapsed renewal is flagged as ending in the past', () => {
  const r = renewalPeriod({ currentExpiry: '2026-08-29', plan: monthly, today: '2026-12-05' });
  assert.equal(r.end, '2026-09-29');
  assert.equal(r.endsInPast, true);
});

test('renewal with no previous membership starts today; override wins', () => {
  assert.equal(renewalPeriod({ currentExpiry: null, plan: monthly, today: '2026-12-05' }).start, '2026-12-05');
  const o = renewalPeriod({ currentExpiry: '2026-08-29', plan: monthly, today: '2026-12-05', overrideStart: '2026-12-05' });
  assert.deepEqual([o.start, o.basis], ['2026-12-05', 'override']);
});

test('money: fee − discount = due; received may be partial but never more than due', () => {
  assert.deepEqual(validateMoney({ fee: '1500', discount: '100', amount_paid: '1000', method: 'cash' }),
    { fee: 1500, discount: 100, due: 1400, paid: 1000, method: 'cash', reference: null });
  assert.throws(() => validateMoney({ fee: '500', discount: '0', amount_paid: '600', method: 'cash' }), (e) => e instanceof RuleError && Boolean(e.fields.amount_paid));
  assert.throws(() => validateMoney({ fee: '500', discount: '600', amount_paid: '0' }), (e) => Boolean(e.fields.discount));
  assert.throws(() => validateMoney({ fee: '500.5', amount_paid: '0' }), (e) => Boolean(e.fields.fee));
  assert.equal(validateMoney({ fee: '500', amount_paid: '0' }).paid, 0);
});

test('UPI and bank payments need a reference; cash does not', () => {
  assert.throws(() => validateMoney({ fee: '500', amount_paid: '500', method: 'upi', reference: '' }), (e) => Boolean(e.fields.reference));
  assert.throws(() => validateMoney({ fee: '500', amount_paid: '500', method: 'upi', reference: 'abc' }), (e) => Boolean(e.fields.reference));
  assert.equal(validateMoney({ fee: '500', amount_paid: '500', method: 'upi', reference: '412345678901' }).reference, '412345678901');
  assert.throws(() => validateMoney({ fee: '500', amount_paid: '500', method: 'barter' }), (e) => Boolean(e.fields.method));
});

test('phone normalisation and validation (India)', () => {
  assert.equal(normalisePhone('+91 98765-43210'), '9876543210');
  assert.equal(normalisePhone('09876543210'), '9876543210');
  assert.equal(normalisePhone('919876543210'), '9876543210');
  assert.ok(isValidPhone('9876543210'));
  assert.ok(!isValidPhone('5876543210'));
  assert.ok(!isValidPhone('987654321'));
});

test('member status', () => {
  const t = '2026-12-05';
  assert.equal(memberStatus({ status: 'active', expiration_date: '2026-12-31' }, { today: t }), 'active');
  assert.equal(memberStatus({ status: 'active', expiration_date: '2026-12-12' }, { today: t }), 'expiring');
  assert.equal(memberStatus({ status: 'active', expiration_date: '2026-12-05' }, { today: t }), 'expiring');
  assert.equal(memberStatus({ status: 'active', expiration_date: '2026-12-04' }, { today: t }), 'expired');
  assert.equal(memberStatus({ status: 'archived', expiration_date: '2027-01-01' }, { today: t }), 'archived');
});

test('legacy plan codes', () => {
  assert.deepEqual(interpretLegacyPlan(1), { months: 1, days: null, label: '1 month', known: true });
  assert.equal(interpretLegacyPlan(3).months, 3);
  assert.equal(interpretLegacyPlan('7day').days, 7);
  assert.equal(interpretLegacyPlan('1month').months, 1);
  assert.equal(interpretLegacyPlan(0).known, false);
  assert.equal(interpretLegacyPlan('').known, false);
  assert.equal(interpretLegacyPlan(500).known, false);
});

test('Indian financial year', () => {
  assert.equal(financialYear('2026-12-05'), '2026-27');
  assert.equal(financialYear('2027-03-31'), '2026-27');
  assert.equal(financialYear('2027-04-01'), '2027-28');
});

test('date helpers', () => {
  assert.ok(isIsoDate('2026-02-28'));
  assert.ok(!isIsoDate('2026-02-30'));
  assert.ok(!isIsoDate('05/12/2026'));
  assert.equal(displayDateTime('2026-12-05 18:04:11.123000'), '5 Dec 2026, 6:04 pm');
  assert.equal(displayDateTime('2026-12-05 00:15:00.000000'), '5 Dec 2026, 12:15 am');
});

test('templates escape interpolated values', () => {
  const evil = '<img src=x onerror=alert(1)>"';
  assert.equal(String(html`<p title="${evil}">${evil}</p>`), '<p title="&lt;img src=x onerror=alert(1)&gt;&quot;">&lt;img src=x onerror=alert(1)&gt;&quot;</p>');
  assert.equal(String(html`${raw('<b>')}${['<', '>']}`), '<b>&lt;&gt;');
});

test('CSV neutralises spreadsheet formulas and quotes properly', () => {
  const out = toCsv(['a', 'b', 'c'], [['=HYPERLINK("x")', '-500', 'x,"y"'], ['+91 98', '@SUM(1)', -2]]);
  assert.ok(out.startsWith('﻿'));
  assert.match(out, /"'=HYPERLINK\(""x""\)",-500,"x,""y"""/);
  assert.match(out, /'\+91 98,'@SUM\(1\),-2/);
});

test('display helpers', () => {
  assert.equal(displayName('  RAVI   kumar '), 'Ravi Kumar');
  assert.equal(displayName(''), '(no name)');
  assert.equal(rupees(6408754), '₹64,08,754');
  assert.equal(rupees(-500), '−₹500');
  assert.equal(rupees(null), 'Unknown');
});

test('photo uploads are identified by content, not name', () => {
  assert.equal(sniffImage(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0])), 'jpg');
  assert.equal(sniffImage(Buffer.from('<svg onload=alert(1)>...')), null);
});
