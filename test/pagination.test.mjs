import { test } from 'node:test';
import assert from 'node:assert/strict';
import { paging, pageWindow, pagination } from '../src/views/layout.mjs';
import { freshDb, addUser, appFor, Client } from './helpers.mjs';

test('paging: clamps the page, honours allowed sizes only', () => {
  assert.deepEqual(pick(paging({}, 0)), { page: 1, pages: 1, per: 25, offset: 0 });
  assert.deepEqual(pick(paging({ page: '3' }, 120)), { page: 3, pages: 5, per: 25, offset: 50 });
  assert.deepEqual(pick(paging({ page: '99', per: '50' }, 120)), { page: 3, pages: 3, per: 50, offset: 100 });
  assert.equal(paging({ per: '7' }, 120).per, 25, 'sizes outside the list are ignored');
  assert.equal(paging({ per: '100000' }, 120).per, 25);
  assert.equal(paging({ page: '-4' }, 120).page, 1);
  assert.equal(paging({ pays: '2', per: '100' }, 30, { key: 'pays', per: 10, sizes: null }).per, 10, 'secondary pagers have a fixed size');
});

test('pageWindow: first, last and neighbours with gaps', () => {
  assert.deepEqual(pageWindow(1, 1), [1]);
  assert.deepEqual(pageWindow(1, 4), [1, 2, 3, 4]);
  assert.deepEqual(pageWindow(1, 10), [1, 2, null, 10]);
  assert.deepEqual(pageWindow(5, 10), [1, null, 4, 5, 6, null, 10]);
  assert.deepEqual(pageWindow(3, 10), [1, 2, 3, 4, null, 10]);
});

test('pagination: keeps filters, marks the current page, shows the range', () => {
  const out = String(pagination({ ...paging({ page: '2', per: '50' }, 120), query: { q: 'ra', page: '2', per: '50' }, path: '/payments', noun: 'entries' }));
  assert.match(out, /Showing 51–100 of 120 entries/);
  assert.match(out, /href="\/payments\?q=ra&amp;per=50&amp;page=3" rel="next"/);
  assert.match(out, /aria-current="page"[^>]*>2</);
  assert.match(out, /<select id="per-page" name="per">/);
});

test('long lists come back one page at a time', async () => {
  const t = freshDb();
  const app = appFor(t.db);
  try {
    await addUser(t.db, { username: 'boss', role: 'owner' });
    const c = new Client(app);
    await c.login('boss');
    const res = await c.get('/members?filter=all&per=50');
    assert.equal(res.statusCode, 200);
    const total = t.db.prepare('SELECT count(*) n FROM members').get().n;
    const rows = (res.body.match(/<tr>\s*<td data-label="Name">/g) ?? []).length;
    assert.equal(rows, Math.min(50, total));
    if (total > 50) assert.match(res.body, new RegExp(`Showing 1–50 of ${total.toLocaleString('en-IN')} members`));
    for (const path of ['/attendance?from=2000-01-01&to=2030-12-31', '/payments?from=2000-01-01&to=2030-12-31', '/audit', '/data-issues', '/attendance/access-log', '/messages', '/archive']) {
      const r = await c.get(path);
      assert.equal(r.statusCode, 200, path);
      assert.ok((r.body.match(/<tr[ >]/g) ?? []).length <= 25 + 40, `${path} is not one long table`);
    }
  } finally { await app.close(); t.cleanup(); }
});

function pick(p) { return { page: p.page, pages: p.pages, per: p.per, offset: p.offset }; }
