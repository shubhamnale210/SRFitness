import { html, raw, escape } from '../lib/html.mjs';

const NAV = [
  { href: '/', label: 'Dashboard', key: 'dashboard', group: 'desk', icon: 'M3 13h8V3H3zm0 8h8v-6H3zm10 0h8V11h-8zm0-18v6h8V3z' },
  { href: '/checkin', label: 'Check-in desk', key: 'checkin', group: 'desk', icon: 'M3 11h8V3H3zm2-6h4v4H5zm8-2v8h8V3zm6 6h-4V5h4zM3 21h8v-8H3zm2-6h4v4H5zm13-2h-2v3h-3v2h3v3h2v-3h3v-2h-3z' },
  { href: '/members', label: 'Members', key: 'members', group: 'desk', icon: 'M16 11a4 4 0 1 0-4-4 4 4 0 0 0 4 4zm-8 0a3 3 0 1 0-3-3 3 3 0 0 0 3 3zm0 2c-2.7 0-8 1.3-8 4v3h8v-3c0-1 .4-2 1.2-2.8A11 11 0 0 0 8 13zm8 0c-2.7 0-8 1.3-8 4v3h16v-3c0-2.7-5.3-4-8-4z' },
  { href: '/payments', label: 'Payments', key: 'payments', owner: true, icon: 'M2 6h20v12H2zm2 2v8h16V8zm8 1.5A2.5 2.5 0 1 1 9.5 12 2.5 2.5 0 0 1 12 9.5z' },
  { href: '/attendance', label: 'Attendance', key: 'attendance', group: 'desk', icon: 'M19 4h-1V2h-2v2H8V2H6v2H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2zm0 16H5V9h14zm-9-2-4-4 1.4-1.4 2.6 2.6 5.6-5.6L17 11z' },
  { href: '/messages', label: 'WhatsApp', key: 'messages', group: 'desk', count: 'toSend', countNote: 'to send', icon: 'M12 2a10 10 0 0 0-8.6 15.1L2 22l5-1.3A10 10 0 1 0 12 2zm0 18a8 8 0 0 1-4.1-1.1l-.3-.2-3 .8.8-2.9-.2-.3A8 8 0 1 1 12 20zm4.4-6c-.2-.1-1.4-.7-1.6-.8s-.4-.1-.5.1-.6.8-.8.9-.3.2-.5 0a6.6 6.6 0 0 1-3.3-2.9c-.2-.4.2-.4.7-1.3a.4.4 0 0 0 0-.4l-.7-1.8c-.2-.5-.4-.4-.5-.4h-.5a.9.9 0 0 0-.7.3 2.8 2.8 0 0 0-.9 2.1 4.9 4.9 0 0 0 1 2.6 11.2 11.2 0 0 0 4.3 3.8c1.6.7 2.2.7 3 .6a2.6 2.6 0 0 0 1.7-1.2 2.1 2.1 0 0 0 .1-1.2c0-.1-.2-.2-.4-.3z' },
  { href: '/trainers', label: 'Trainers', key: 'trainers', owner: true, icon: 'M20.6 14.9 22 13.5 20.6 12l-3.6 3.6L8.4 7l3.6-3.6L10.6 2 9.2 3.4 7.8 2 5.6 4.2 4.2 2.8 2.8 4.2l1.4 1.4L2 7.8l1.4 1.4L2 10.6 3.4 12 7 8.4l8.6 8.6L12 20.6l1.4 1.4 1.4-1.4 1.4 1.4 2.2-2.2 1.4 1.4 1.4-1.4-1.4-1.4 2.2-2.2z' },
  { href: '/data-issues', label: 'Data review', key: 'issues', owner: true, count: 'highIssues', countNote: 'high priority', icon: 'M1 21h22L12 2zm12-3h-2v-2h2zm0-4h-2v-4h2z' },
  { href: '/staff', label: 'Staff accounts', key: 'staff', owner: true, icon: 'M12 12a5 5 0 1 0-5-5 5 5 0 0 0 5 5zm0 2c-3.3 0-10 1.7-10 5v3h20v-3c0-3.3-6.7-5-10-5z' },
  { href: '/archive', label: 'Archive', key: 'archive', owner: true, count: 'archived', countNote: 'archived members', icon: 'M20.5 5.2 19.1 3.5A1.5 1.5 0 0 0 18 3H6a1.5 1.5 0 0 0-1.1.5L3.5 5.2A2 2 0 0 0 3 6.5V19a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6.5a2 2 0 0 0-.5-1.3zM12 17.5 6.5 12H10v-2h4v2h3.5zM5.1 5l.8-1h12l.9 1z' },
  { href: '/backups', label: 'Backups', key: 'backups', owner: true, icon: 'M19 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V7zm-7 16a3 3 0 1 1 3-3 3 3 0 0 1-3 3zm3-10H5V5h10z' },
  { href: '/settings', label: 'Settings', key: 'settings', owner: true, icon: 'M19.4 13a7.6 7.6 0 0 0 0-2l2.1-1.6-2-3.5-2.5 1a7.3 7.3 0 0 0-1.7-1L15 3h-4l-.3 2.7a7.3 7.3 0 0 0-1.7 1l-2.5-1-2 3.5L6.6 11a7.6 7.6 0 0 0 0 2l-2.1 1.6 2 3.5 2.5-1a7.3 7.3 0 0 0 1.7 1L11 21h4l.3-2.7a7.3 7.3 0 0 0 1.7-1l2.5 1 2-3.5zM13 15.5A3.5 3.5 0 1 1 16.5 12 3.5 3.5 0 0 1 13 15.5z' },
];

const icon = (d) => html`<svg class="icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="${d}"/></svg>`;

/**
 * @param {object} o
 * @param {string} o.title       Page title (also the h1 unless heading is given)
 * @param {object} o.req         Fastify request, for user, csrf and gym name
 * @param {string} [o.active]    NAV key for aria-current
 * @param {*} o.body             html`` content
 * @param {*} [o.actions]        html`` buttons beside the heading
 * @param {Array} [o.crumbs]     [{href, label}] breadcrumb trail
 */
export function page({ title, req, active, body, actions, crumbs, notice, heading, navCounts = {} }) {
  const user = req.user;
  const gym = req.settings?.gym_name || 'SR Fitness';
  const nav = NAV.filter((n) => !n.owner || user?.role === 'owner');
  const groups = [['desk', 'Front desk'], ['owner', 'Owner']]
    .map(([g, label]) => [g, label, nav.filter((n) => (n.group ?? 'owner') === g)])
    .filter(([, , items]) => items.length);
  const navItem = (n) => {
    const c = n.count ? navCounts[n.count] : 0;
    return html`<li><a href="${n.href}" ${n.key === active ? raw('aria-current="page"') : ''}>${icon(n.icon)}<span class="nav-label">${n.label}</span>${c ? html`<span class="nav-count">${c > 999 ? '999+' : c}<span class="visually-hidden"> ${n.countNote}</span></span>` : ''}</a></li>`;
  };
  return html`<!doctype html>
<html lang="en-IN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · ${gym}</title>
<link rel="preload" href="/static/vendor/fonts/plus-jakarta-sans-latin-wght-normal.woff2" as="font" type="font/woff2" crossorigin>
<link rel="stylesheet" href="/static/app.css">
<link rel="icon" href="/static/favicon.svg" type="image/svg+xml">
<script src="/static/app.js" defer></script>
</head>
<body>
<a class="skip-link" href="#main">Skip to main content</a>
${user ? html`
<div class="shell">
  <nav id="sidebar" class="sidebar" aria-label="Main">
    <a class="brand" href="/"><span class="brand-mark" aria-hidden="true">${gymMark(gym)}</span><span>${gym}</span></a>
    ${groups.map(([g, label, items]) => html`<p class="nav-group" id="nav-${g}">${label}</p>
    <ul aria-labelledby="nav-${g}">${items.map(navItem)}</ul>`)}
    <div class="user-card">
      <span class="avatar avatar-sm ${tint(user.display_name)}" aria-hidden="true">${initials(user.display_name)}</span>
      <span class="user-meta"><span class="user-name">${user.display_name}</span><span class="user-role">${user.role === 'owner' ? 'Owner' : 'Staff'}</span></span>
      <span class="user-actions">
        <a class="btn btn-quiet btn-sm" href="/account">Account</a>
        <form method="post" action="/logout">${csrfField(req)}<button class="btn btn-quiet btn-sm" type="submit">Sign out</button></form>
      </span>
    </div>
    <p class="sidebar-foot">Times in IST (Asia/Kolkata)</p>
  </nav>
  <div class="content">
    <header class="topbar">
      <button type="button" class="nav-toggle" aria-expanded="false" aria-controls="sidebar" data-nav-toggle hidden>
        ${icon('M3 6h18v2H3zm0 5h18v2H3zm0 5h18v2H3z')}<span>Menu</span>
      </button>
      <a class="brand brand-mobile" href="/"><span class="brand-mark" aria-hidden="true">${gymMark(gym)}</span><span>${gym}</span></a>
      <form class="topsearch" role="search" aria-label="Member search" action="/members" method="get">
        <label for="global-search" class="visually-hidden">Search members by name, member ID or phone</label>
        <svg class="search-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><circle cx="10.5" cy="10.5" r="6.5"/><path d="m15.5 15.5 5 5"/></svg>
        <input id="global-search" name="q" type="search" placeholder="Search name, phone or member ID" autocomplete="off" value="${req.query?.q && active === 'members' ? req.query.q : ''}">
        <kbd aria-hidden="true">/</kbd>
        <button type="submit" class="visually-hidden">Search</button>
      </form>
      <p class="today-chip">${icon('M12 2a10 10 0 1 0 10 10A10 10 0 0 0 12 2zm0 18a8 8 0 1 1 8-8 8 8 0 0 1-8 8zm.5-13H11v6l5.2 3.2.8-1.3-4.5-2.7z')}<span>${todayLabel()}</span></p>
    </header>
    <main id="main" class="main" tabindex="-1">
      ${crumbs?.length ? html`<nav aria-label="Breadcrumb" class="crumbs"><ol>${crumbs.map((c) => html`<li><a href="${c.href}">${c.label}</a></li>`)}<li aria-current="page">${title}</li></ol></nav>` : ''}
      <div class="page-head">
        <h1>${heading ?? title}</h1>
        ${actions ? html`<div class="page-actions">${actions}</div>` : ''}
      </div>
      ${notice ? noticeBox(notice) : ''}
      ${body}
    </main>
  </div>
</div>` : html`<main id="main" class="auth-main" tabindex="-1">${notice ? noticeBox(notice) : ''}${body}</main>`}
</body>
</html>`;
}

/** "SR Fitness" -> "SR"; "Iron Gym" -> "IG". */
const gymMark = (gym) => (gym.split(/\s+/).filter(Boolean).length > 1 && gym.split(/\s+/)[0].length <= 3 ? gym.split(/\s+/)[0] : gym.split(/\s+/).slice(0, 2).map((w) => w[0]).join('')).toUpperCase();

/** "Aarsh Pal" -> "AP". Placeholders such as "(no name)" get "?". */
export function initials(name) {
  const s = String(name ?? '').trim();
  if (!s || /^\(.*\)$/.test(s)) return '?';
  return s.split(/\s+/).map((w) => w.match(/[\p{L}\p{N}]/u)?.[0]).filter(Boolean).slice(0, 2).join('').toUpperCase() || '?';
}

/** A stable tint class for an initials avatar, so the same person keeps the same colour. */
export function tint(name) {
  let h = 0;
  for (const ch of String(name ?? '')) h = (h * 31 + ch.codePointAt(0)) >>> 0;
  return `tint-${h % 6}`;
}

/** Name with an initials avatar and an optional second line, for lists and tables. */
export function person({ name, href, sub, photo }) {
  const av = photo ? html`<img class="avatar avatar-sm" src="${photo}" alt="">` : html`<span class="avatar avatar-sm ${tint(name)}" aria-hidden="true">${initials(name)}</span>`;
  return html`<span class="person">${av}<span class="person-text">${href ? html`<a href="${href}">${name}</a>` : html`<span class="person-name">${name}</span>`}${sub ? html`<span class="person-sub">${sub}</span>` : ''}</span></span>`;
}

const todayFmt = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
const todayLabel = () => todayFmt.format(new Date());

export const csrfField = (req) => html`<input type="hidden" name="_csrf" value="${req.csrf ?? ''}">`;

export function noticeBox({ kind = 'success', text }) {
  const role = kind === 'error' ? 'alert' : 'status';
  return html`<div class="notice notice-${kind}" role="${role}">${text}</div>`;
}

/** Error summary at the top of a form, linking to each field (WCAG 3.3.1). */
export function errorSummary(errors) {
  const entries = Object.entries(errors ?? {}).filter(([, v]) => v);
  if (!entries.length) return '';
  return html`<div class="error-summary" role="alert" tabindex="-1" data-autofocus>
    <h2>Please fix ${entries.length === 1 ? 'this problem' : `these ${entries.length} problems`}</h2>
    <ul>${entries.map(([k, v]) => html`<li><a href="#f-${k}">${v}</a></li>`)}</ul>
  </div>`;
}

/**
 * Labelled form field with hint and inline error.
 * type: text|tel|email|date|number|select|textarea|checkbox|password|search
 */
export function field({ name, label, type = 'text', value, error, hint, required, options, attrs = {}, wide, optionalTag = true }) {
  const id = `f-${name}`;
  const describedBy = [hint && `${id}-hint`, error && `${id}-error`].filter(Boolean).join(' ');
  const a = Object.entries(attrs).map(([k, v]) => (v === true ? ` ${k}` : v === false || v == null ? '' : ` ${k}="${escape(v)}"`)).join('');
  const common = raw(`id="${id}" name="${name}"${required ? ' required aria-required="true"' : ''}${error ? ' aria-invalid="true"' : ''}${describedBy ? ` aria-describedby="${describedBy}"` : ''}${a}`);
  let control;
  if (type === 'select') {
    control = html`<select ${common}>${options.map((o) => html`<option value="${o.value}" ${String(o.value) === String(value ?? '') ? raw('selected') : ''}>${o.label}</option>`)}</select>`;
  } else if (type === 'textarea') {
    control = html`<textarea ${common} rows="3">${value ?? ''}</textarea>`;
  } else if (type === 'checkbox') {
    return html`<div class="field field-check${error ? ' has-error' : ''}">
      <input type="checkbox" value="1" ${common} ${value ? raw('checked') : ''}>
      <label for="${id}">${label}</label>
      ${hint ? html`<p class="hint" id="${id}-hint">${hint}</p>` : ''}
      ${error ? html`<p class="field-error" id="${id}-error">${error}</p>` : ''}
    </div>`;
  } else {
    control = html`<input type="${type}" ${common} value="${value ?? ''}">`;
  }
  return html`<div class="field${wide ? ' field-wide' : ''}${error ? ' has-error' : ''}">
    <label for="${id}">${label}${!required && optionalTag ? html` <span class="optional">(optional)</span>` : ''}</label>
    ${hint ? html`<p class="hint" id="${id}-hint">${hint}</p>` : ''}
    ${error ? html`<p class="field-error" id="${id}-error"><span aria-hidden="true">!</span> ${error}</p>` : ''}
    ${control}
  </div>`;
}

const STATUS = {
  active: ['Active', 'ok'],
  has_membership: ['Has membership', 'ok'],
  trainer: ['Trainer', 'ok'],
  expiring: ['Expiring soon', 'warn'],
  expired: ['Expired', 'bad'],
  archived: ['Archived', 'muted'],
  none: ['No membership', 'muted'],
  unknown: ['Not recorded', 'muted'],
  due: ['Payment due', 'warn'],
  inactive: ['Inactive', 'muted'],
};
export const badge = (key) => {
  const [label, tone] = STATUS[key] ?? [key, 'muted'];
  return html`<span class="badge badge-${tone}">${label}</span>`;
};

/** Pagination preserving the current query string. */
export const PAGE_SIZES = [25, 50, 100];

/**
 * Work out which slice of a list to show. `key` lets one page carry more than one
 * pager (profile payments and periods). Only the main pager offers a rows-per-page choice.
 */
export function paging(query, total, { key = 'page', per = 25, sizes = PAGE_SIZES } = {}) {
  const asked = Number(query?.per);
  const size = sizes?.includes(asked) ? asked : per;
  const pages = Math.max(1, Math.ceil(total / size));
  const page = Math.min(Math.max(1, Number.parseInt(query?.[key], 10) || 1), pages);
  return { page, pages, total, per: size, offset: (page - 1) * size, key, defaultPer: per, sizes };
}

/** Page numbers to show: first, last, and the current page with one each side. */
export function pageWindow(page, pages) {
  const want = new Set([1, pages, page - 1, page, page + 1].filter((n) => n >= 1 && n <= pages));
  const list = [...want].sort((a, b) => a - b);
  const out = [];
  list.forEach((n, i) => {
    if (i && n - list[i - 1] === 2) out.push(n - 1); // fill a single gap instead of “…”
    else if (i && n - list[i - 1] > 2) out.push(null);
    out.push(n);
  });
  return out;
}

export function pagination({ page, pages, total, query = {}, path, noun = 'results', per, key = 'page', defaultPer = per, sizes = null, anchor = '' }) {
  const n = (x) => Number(x).toLocaleString('en-IN');
  const keep = Object.fromEntries(Object.entries(query).filter(([k, v]) => v !== '' && v != null && k !== key && k !== 'per'));
  if (sizes && per !== defaultPer) keep.per = String(per);
  const link = (p) => `${path}?${new URLSearchParams({ ...keep, [key]: String(p) })}${anchor}`;
  const shown = per && total ? html`Showing ${n((page - 1) * per + 1)}–${n(Math.min(total, page * per))} of ${n(total)} ${noun}` : html`${n(total)} ${noun}`;
  const sizeForm = sizes && total > Math.min(...sizes) ? html`<form class="pager-size" method="get" action="${path}${anchor}">
      ${Object.entries(keep).filter(([k]) => k !== 'per').map(([k, v]) => html`<input type="hidden" name="${k}" value="${v}">`)}
      <label for="per-${key}">Rows per page</label>
      <select id="per-${key}" name="per">${sizes.map((s) => html`<option value="${s}" ${s === per ? raw('selected') : ''}>${s}</option>`)}</select>
      <button class="btn btn-sm" type="submit">Apply</button>
    </form>` : '';
  if (pages <= 1) return sizeForm ? html`<div class="pager"><p class="result-count">${shown}</p>${sizeForm}</div>` : html`<p class="result-count">${shown}</p>`;
  return html`<nav class="pager" aria-label="Pages of ${noun}">
    <p class="result-count">${shown}</p>
    <ul class="pager-pages">
      <li>${page > 1 ? html`<a class="btn btn-sm" href="${link(page - 1)}" rel="prev"><span aria-hidden="true">‹</span> Previous</a>` : html`<span class="btn btn-sm" aria-disabled="true"><span aria-hidden="true">‹</span> Previous</span>`}</li>
      ${pageWindow(page, pages).map((p) => p === null ? html`<li class="pager-gap" aria-hidden="true">…</li>`
        : p === page ? html`<li class="pager-num"><a class="btn btn-sm is-current" href="${link(p)}" aria-current="page" aria-label="Page ${p}, current page">${p}</a></li>`
        : html`<li class="pager-num"><a class="btn btn-sm" href="${link(p)}" aria-label="Page ${p}">${p}</a></li>`)}
      <li>${page < pages ? html`<a class="btn btn-sm" href="${link(page + 1)}" rel="next">Next <span aria-hidden="true">›</span></a>` : html`<span class="btn btn-sm" aria-disabled="true">Next <span aria-hidden="true">›</span></span>`}</li>
    </ul>
    ${sizeForm}
  </nav>`;
}

export function emptyState(title, text, action) {
  return html`<div class="empty"><h2>${title}</h2><p>${text}</p>${action ?? ''}</div>`;
}
