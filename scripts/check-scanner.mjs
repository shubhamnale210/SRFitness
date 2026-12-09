#!/usr/bin/env node
// Why can't SR Fitness reach the Mantra MFS100?  npm run check-scanner
// Prints what is installed and listening. Safe to share: no serial numbers,
// no fingerprint data, no member data.

import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { diagnose } from '../src/lib/scannercheck.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
let configured = 'http://127.0.0.1:8004/mfs100/';
let mode = '(unknown)';
const dbPath = process.env.SRF_DB ?? `${root}data/srfitness.db`;
if (existsSync(dbPath)) {
  try {
    const db = new Database(dbPath, { readonly: true, fileMustExist: true });
    const get = (k) => db.prepare('SELECT value FROM settings WHERE key = ?').get(k)?.value;
    configured = get('mfs100_url') || configured;
    mode = get('fingerprint_mode') || 'off';
    db.close();
  } catch {}
}

console.log('SR Fitness scanner check');
console.log('------------------------');
console.log(`Computer:          ${process.platform === 'win32' ? 'Windows' : process.platform === 'darwin' ? 'Mac' : process.platform} (${process.arch}), Node ${process.version}`);
console.log(`Fingerprint mode:  ${mode}`);
console.log(`Saved address:     ${configured}`);
if (process.platform !== 'win32') console.log('\n!! Mantra’s MFS100 software only runs on Windows. Run this on the gym’s Windows PC.');

if (process.platform === 'win32') {
  console.log('\nWindows services mentioning Mantra / MFS / RD:');
  try {
    const out = execFileSync('sc', ['query', 'state=', 'all'], { encoding: 'utf8', windowsHide: true });
    const blocks = out.split(/\r?\n\r?\n/);
    const hits = blocks.map((b) => ({
      name: /SERVICE_NAME:\s*(.+)/.exec(b)?.[1]?.trim(),
      display: /DISPLAY_NAME:\s*(.+)/.exec(b)?.[1]?.trim(),
      state: /STATE\s*:\s*\d+\s+(\w+)/.exec(b)?.[1],
    })).filter((s) => s.name && /mantra|mfs|rd\s*service|rdservice/i.test(`${s.name} ${s.display}`));
    if (!hits.length) console.log('  none found  -> the MFS100 Client Service is not installed');
    for (const h of hits) console.log(`  ${h.state === 'RUNNING' ? 'RUNNING' : (h.state ?? '?').padEnd(7)}  ${h.display}  [${h.name}]`);
  } catch (e) { console.log(`  could not list services: ${e.message}`); }
}

const r = await diagnose({ configured });
console.log('\nClient Service addresses tried:');
for (const p of r.probes) console.log(`  ${p.state === 'scanner' ? 'OK  ' : p.state === 'service' ? 'HALF' : '--  '}  ${p.base.padEnd(32)} ${p.text}`);
console.log('\nMantra RD Service (Aadhaar; not used by SR Fitness):');
console.log(r.rd.length ? r.rd.map((x) => `  found on port ${x.port}: ${x.info} ${x.status}`).join('\n') : '  not found');
console.log(`\nResult: ${r.verdict}\n${r.advice}`);
process.exit(r.verdict === 'ready' ? 0 : 1);
