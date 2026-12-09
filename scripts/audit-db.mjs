#!/usr/bin/env node
// Phase 1 database audit. Read-only: never writes to the source database.
//
//   node scripts/audit-db.mjs path/to/gym.db
//
// 1. Copies the database to data/backups/ and verifies the copy by SHA-256.
// 2. Runs PRAGMA integrity_check and foreign_key_check on the source.
// 3. Writes data/reports/audit-<timestamp>.md describing the schema and data
//    problems. The report contains member data, so it stays in data/, which
//    is git-ignored.

import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { basename, join, resolve } from 'node:path';

const src = process.argv[2];
if (!src || !existsSync(src)) {
  console.error('Usage: node scripts/audit-db.mjs path/to/gym.db');
  process.exit(2);
}

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const backupDir = join(root, 'data', 'backups');
const reportDir = join(root, 'data', 'reports');
mkdirSync(backupDir, { recursive: true });
mkdirSync(reportDir, { recursive: true });

const sha = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');

// --- 1. Verified backup -------------------------------------------------
const backupPath = join(backupDir, `${basename(src, '.db')}.original.${stamp}.db`);
copyFileSync(src, backupPath);
const srcHash = sha(src);
const backupHash = sha(backupPath);
if (srcHash !== backupHash) {
  console.error('Backup checksum mismatch. Stopping.');
  process.exit(1);
}

const db = new DatabaseSync(src, { readOnly: true });
const q = (sql, ...p) => db.prepare(sql).all(...p);
const one = (sql, ...p) => db.prepare(sql).get(...p);
const id = (n) => `"${String(n).replace(/"/g, '""')}"`;

const out = [];
const h = (s) => out.push(`\n## ${s}\n`);
const line = (s = '') => out.push(s);
const table = (rows) => {
  if (!rows.length) return line('_none_');
  const cols = Object.keys(rows[0]);
  line(`| ${cols.join(' | ')} |`);
  line(`| ${cols.map(() => '---').join(' | ')} |`);
  for (const r of rows) line(`| ${cols.map((c) => String(r[c] ?? 'NULL').replace(/\|/g, '\\|')).join(' | ')} |`);
};

line(`# gym.db audit — ${new Date().toISOString()}`);
line(`\nSource: \`${src}\`  \nSHA-256: \`${srcHash}\`  \nBackup: \`${backupPath}\` (checksum verified)`);
line(`SQLite: ${one('select sqlite_version() v').v}`);

// --- 2. Integrity -------------------------------------------------------
h('Integrity');
line(`integrity_check: ${q('pragma integrity_check').map((r) => r.integrity_check).join(', ')}`);
const fkViolations = q('pragma foreign_key_check');
line(`foreign_key_check violations: ${fkViolations.length}`);
line(`journal_mode: ${one('pragma journal_mode').journal_mode}, user_version: ${one('pragma user_version').user_version}`);

// --- 3. Schema ----------------------------------------------------------
const objects = q(`select type, name, tbl_name, sql from sqlite_master where name not like 'sqlite_%' order by type, name`);
const tables = objects.filter((o) => o.type === 'table').map((o) => o.name);

h('Schema (verbatim DDL)');
line('```sql');
for (const o of objects) if (o.sql) line(o.sql + ';');
line('```');

const info = {};
for (const t of tables) {
  info[t] = {
    cols: q(`pragma table_xinfo(${id(t)})`),
    fks: q(`pragma foreign_key_list(${id(t)})`),
    idx: q(`pragma index_list(${id(t)})`),
    count: one(`select count(*) n from ${id(t)}`).n,
  };
}

h('Row counts');
table(tables.map((t) => ({ table: t, rows: info[t].count })));

// --- 4. Per-column profile: declared vs stored types --------------------
h('Column profile (declared type vs. what is actually stored)');
for (const t of tables) {
  line(`\n### ${t}`);
  const rows = [];
  for (const c of info[t].cols) {
    const col = id(c.name);
    const types = q(`select typeof(${col}) t, count(*) n from ${id(t)} group by 1 order by 2 desc`)
      .map((r) => `${r.t}:${r.n}`).join(', ');
    const d = one(`select count(distinct ${col}) d, min(${col}) mn, max(${col}) mx from ${id(t)}`);
    const sample = q(`select ${col} v from ${id(t)} where ${col} is not null limit 3`).map((r) => r.v);
    rows.push({
      column: c.name, declared: c.type || '(none)', pk: c.pk || '', notnull: c.notnull ? 'yes' : '',
      stored: types, distinct: d.d, min: d.mn, max: d.mx,
      sample: sample.map((v) => String(v).slice(0, 30)).join(' / '),
    });
  }
  table(rows);
  if (info[t].fks.length) { line('\nForeign keys:'); table(info[t].fks.map(({ table: ref, from, to, on_delete }) => ({ from, ref, to, on_delete }))); }
  if (info[t].idx.length) { line('\nIndexes:'); table(info[t].idx.map(({ name, unique, origin }) => ({ name, unique, origin }))); }
}

// --- 5. Heuristic relationship checks -----------------------------------
// Find the member table and columns elsewhere that look like member references.
const memberTable = tables.find((t) => /member/i.test(t)) ?? null;
h('Member-reference consistency');
if (!memberTable) {
  line('No table with "member" in its name. Relationship checks skipped; review manually.');
} else {
  const pkCol = info[memberTable].cols.find((c) => c.pk)?.name
    ?? info[memberTable].cols.find((c) => /^(id|member_?id)$/i.test(c.name))?.name;
  line(`Member table: \`${memberTable}\`, key column: \`${pkCol ?? 'NOT FOUND'}\``);
  if (pkCol) {
    const dupKeys = one(`select count(*) n from (select ${id(pkCol)} from ${id(memberTable)} group by ${id(pkCol)} having count(*) > 1)`).n;
    line(`Duplicate member keys: ${dupKeys}`);
    for (const t of tables.filter((x) => x !== memberTable)) {
      for (const c of info[t].cols.filter((c) => /^member_?id$/i.test(c.name))) {
        const col = id(c.name);
        const typeMix = q(`select typeof(${col}) t, count(*) n from ${id(t)} group by 1`).map((r) => `${r.t}:${r.n}`).join(', ');
        // Compare as text so INTEGER 12 and TEXT '12' are matched, then separately count exact-type mismatches.
        const orphans = one(`select count(*) n from ${id(t)} x where x.${col} is not null and not exists
          (select 1 from ${id(memberTable)} m where cast(m.${id(pkCol)} as text) = trim(cast(x.${col} as text)))`).n;
        const strictOrphans = one(`select count(*) n from ${id(t)} x where x.${col} is not null and not exists
          (select 1 from ${id(memberTable)} m where m.${id(pkCol)} = x.${col})`).n;
        const nulls = one(`select count(*) n from ${id(t)} where ${col} is null`).n;
        line(`\n- \`${t}.${c.name}\` (declared ${c.type || 'none'}; stored ${typeMix})`);
        line(`  - rows with no matching member (comparing as text): **${orphans}**`);
        line(`  - rows that fail an exact-type join: ${strictOrphans}${strictOrphans !== orphans ? '  ← type mismatch between tables' : ''}`);
        line(`  - NULL member references: ${nulls}`);
      }
    }
  }

  // Duplicate-member candidates by phone. Reported for review only.
  const phoneCol = info[memberTable].cols.find((c) => /phone|mobile|contact/i.test(c.name))?.name;
  const nameCol = info[memberTable].cols.find((c) => /name/i.test(c.name))?.name;
  if (phoneCol) {
    const norm = `substr(replace(replace(replace(replace(cast(${id(phoneCol)} as text),' ',''),'-',''),'+',''),'.',''), -10)`;
    h('Possible duplicate members (same last 10 phone digits) — for review, nothing merged');
    const groups = q(`select ${norm} phone, count(*) n, group_concat(${id(pkCol)}, ', ') ids
      from ${id(memberTable)} where ${id(phoneCol)} is not null and trim(${id(phoneCol)}) <> ''
      group by 1 having count(*) > 1 order by n desc limit 200`);
    line(`Groups: ${groups.length}${groups.length === 200 ? ' (first 200 shown)' : ''}`);
    table(groups);
    h('Phone number quality');
    table([{
      empty: one(`select count(*) n from ${id(memberTable)} where ${id(phoneCol)} is null or trim(${id(phoneCol)}) = ''`).n,
      not_10_digits: one(`select count(*) n from ${id(memberTable)} where length(${norm}) <> 10 or ${norm} glob '*[^0-9]*'`).n,
      not_starting_6to9: one(`select count(*) n from ${id(memberTable)} where length(${norm}) = 10 and substr(${norm},1,1) not in ('6','7','8','9')`).n,
    }]);
  }
  if (nameCol) {
    h('Possible duplicate members (same normalised name) — for review');
    const g = q(`select lower(trim(${id(nameCol)})) name, count(*) n, group_concat(${id(pkCol)}, ', ') ids
      from ${id(memberTable)} group by 1 having count(*) > 1 order by n desc limit 100`);
    line(`Groups: ${g.length}${g.length === 100 ? ' (first 100 shown)' : ''}`);
    table(g);
  }
}

// --- 6. Date / timestamp columns ----------------------------------------
h('Date and timestamp columns');
line('Formats are inferred from stored values. Unix epochs are detected by magnitude.');
for (const t of tables) {
  for (const c of info[t].cols.filter((c) => /date|time|_at$|expir|valid|checkin|check_in|created|updated/i.test(c.name))) {
    const col = id(c.name);
    const shapes = q(`select case
        when ${col} is null then 'NULL'
        when typeof(${col}) in ('integer','real') and ${col} > 1e12 then 'epoch-ms'
        when typeof(${col}) in ('integer','real') and ${col} > 1e9 then 'epoch-s'
        when typeof(${col}) in ('integer','real') then 'number(other)'
        when ${col} glob '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T*' then 'ISO datetime (T)'
        when ${col} glob '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] *' then 'YYYY-MM-DD hh:mm'
        when ${col} glob '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]' then 'YYYY-MM-DD'
        when ${col} glob '[0-9][0-9]/[0-9][0-9]/[0-9][0-9][0-9][0-9]*' then 'DD/MM/YYYY or MM/DD/YYYY'
        when ${col} glob '[0-9][0-9]-[0-9][0-9]-[0-9][0-9][0-9][0-9]*' then 'DD-MM-YYYY'
        else 'other text' end shape, count(*) n, min(${col}) example
      from ${id(t)} group by 1 order by 2 desc`);
    const tz = one(`select sum(cast(${col} as text) like '%Z') z, sum(cast(${col} as text) glob '*[+-][0-9][0-9]:[0-9][0-9]') off from ${id(t)}`);
    line(`\n- \`${t}.${c.name}\` — UTC 'Z' suffix: ${tz.z ?? 0}, explicit offset: ${tz.off ?? 0}`);
    for (const s of shapes) line(`  - ${s.shape}: ${s.n} (e.g. \`${s.example}\`)`);
  }
}

// Registration vs expiry sanity, if both exist on the member table.
if (memberTable) {
  const cols = info[memberTable].cols.map((c) => c.name);
  const reg = cols.find((c) => /regist|join|created|start/i.test(c));
  const exp = cols.find((c) => /expir|valid|end/i.test(c));
  if (reg && exp) {
    h(`Membership dates (${memberTable}.${reg} vs ${exp})`);
    table([{
      expiry_before_registration: one(`select count(*) n from ${id(memberTable)} where ${id(exp)} < ${id(reg)}`).n,
      missing_registration: one(`select count(*) n from ${id(memberTable)} where ${id(reg)} is null or ${id(reg)} = ''`).n,
      missing_expiry: one(`select count(*) n from ${id(memberTable)} where ${id(exp)} is null or ${id(exp)} = ''`).n,
      expiry_in_future: one(`select count(*) n from ${id(memberTable)} where date(${id(exp)}) >= date('now','localtime')`).n,
    }]);
    line('\n(Comparisons assume ISO-style dates; if the formats above are mixed, these counts are unreliable until normalised.)');
  }
}

// --- 7. Money columns ---------------------------------------------------
h('Amount columns');
for (const t of tables) {
  for (const c of info[t].cols.filter((c) => /amount|fee|price|paid|total|balance|due/i.test(c.name))) {
    const col = id(c.name);
    table([{
      column: `${t}.${c.name}`,
      stored: q(`select typeof(${col}) t, count(*) n from ${id(t)} group by 1`).map((r) => `${r.t}:${r.n}`).join(', '),
      negative: one(`select count(*) n from ${id(t)} where cast(${col} as real) < 0`).n,
      zero: one(`select count(*) n from ${id(t)} where cast(${col} as real) = 0`).n,
      non_numeric_text: one(`select count(*) n from ${id(t)} where typeof(${col}) = 'text' and trim(${col}) not glob '[0-9]*'`).n,
      fractional: one(`select count(*) n from ${id(t)} where cast(${col} as real) <> cast(cast(${col} as real) as integer)`).n,
      sum: one(`select round(sum(cast(${col} as real)), 2) s from ${id(t)}`).s,
    }]);
  }
}

// Categorical columns (plans, payment methods): distinct values with counts.
h('Categorical values (plan, method, mode, type, status)');
for (const t of tables) {
  for (const c of info[t].cols.filter((c) => /plan|method|mode|type|status|package|duration/i.test(c.name))) {
    line(`\n- \`${t}.${c.name}\``);
    table(q(`select ${id(c.name)} value, count(*) n from ${id(t)} group by 1 order by 2 desc limit 40`));
  }
}

// --- 8. Exact duplicate rows in history tables ---------------------------
h('Exact duplicate rows (all non-key columns equal)');
for (const t of tables) {
  const nonKey = info[t].cols.filter((c) => !c.pk).map((c) => id(c.name));
  if (!nonKey.length) continue;
  const n = one(`select coalesce(sum(n - 1), 0) n from (select count(*) n from ${id(t)} group by ${nonKey.join(', ')} having count(*) > 1)`).n;
  line(`- ${t}: ${n} extra copies`);
}

const reportPath = join(reportDir, `audit-${stamp}.md`);
writeFileSync(reportPath, out.join('\n') + '\n');
db.close();
console.log(`Backup:  ${backupPath}\nSHA-256: ${srcHash}\nReport:  ${reportPath}`);
