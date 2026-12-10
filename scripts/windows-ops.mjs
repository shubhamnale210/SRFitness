#!/usr/bin/env node
// Helpers for Windows batch launchers (pre-update backups, lockfile check,
// health polling, and safe backup restoration).

import Database from 'better-sqlite3';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, openSync, closeSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { nowStamp } from '../src/lib/dates.mjs';
import { isMain } from '../src/lib/main.mjs';

const DEFAULT_DB = resolve('data/srfitness.db');

/** Create a verified VACUUM INTO snapshot before updating code, keeping the newest `keep` copies. */
export function backupPreUpdate(dbPath = DEFAULT_DB, { keep = 10, now = new Date() } = {}) {
  dbPath = resolve(dbPath);
  if (!existsSync(dbPath)) return { skipped: true };
  const dir = join(dirname(dbPath), 'backups', 'pre-update');
  mkdirSync(dir, { recursive: true });
  const stamp = nowStamp(now).slice(0, 19).replace(/[ :]/g, '-');
  const dest = join(dir, `srfitness-${stamp}.db`);
  rmSync(dest, { force: true });

  const db = new Database(dbPath);
  try {
    db.pragma('busy_timeout = 5000');
    db.prepare('VACUUM INTO ?').run(dest);
  } finally {
    db.close();
  }

  const copy = new Database(dest, { readonly: true });
  try {
    const check = copy.pragma('integrity_check', { simple: true });
    if (check !== 'ok') {
      rmSync(dest, { force: true });
      throw new Error(`Pre-update backup failed integrity check: ${check}`);
    }
  } finally {
    copy.close();
  }

  const files = readdirSync(dir).filter((f) => /^srfitness-.*\.db$/.test(f)).sort().reverse();
  for (const old of files.slice(keep)) rmSync(join(dir, old), { force: true });
  return { skipped: false, file: dest };
}

/** SHA-256 hex of a file, or 'missing' if it does not exist. */
export function fileHash(path = resolve('package-lock.json')) {
  if (!existsSync(path)) return 'missing';
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

/** Poll an HTTP endpoint until it returns 2xx or timeoutMs elapses. */
export async function waitForHealth(url = 'http://127.0.0.1:3000/healthz', { timeoutMs = 30_000, intervalMs = 400, fetchImpl = fetch } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetchImpl(url, { signal: AbortSignal.timeout(1500) });
      if (res.ok) return true;
    } catch { /* server still starting */ }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return false;
}

/** Return available .db backups newest-first across daily, pre-update, and root backups folders. */
export function listAllBackups(dbPath = DEFAULT_DB) {
  const base = join(dirname(resolve(dbPath)), 'backups');
  const folders = [
    ['daily', join(base, 'daily')],
    ['pre-update', join(base, 'pre-update')],
    ['upgrade', base],
  ];
  const items = [];
  for (const [kind, dir] of folders) {
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.db')) continue;
      const full = join(dir, name);
      const st = statSync(full);
      if (st.isFile()) items.push({ kind, name, path: full, size: st.size, mtimeMs: st.mtimeMs });
    }
  }
  return items.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
}

/** Verify a backup and restore it over dbPath, moving the old db aside and clearing WAL/SHM. */
export function restoreBackup(backupPath, dbPath = DEFAULT_DB, { now = new Date() } = {}) {
  backupPath = resolve(backupPath);
  dbPath = resolve(dbPath);
  if (!existsSync(backupPath)) throw new Error(`Backup file not found: ${backupPath}`);

  const checkDb = new Database(backupPath, { readonly: true });
  try {
    const ok = checkDb.pragma('integrity_check', { simple: true });
    if (ok !== 'ok') throw new Error(`Backup failed integrity check: ${ok}`);
  } finally {
    checkDb.close();
  }

  mkdirSync(dirname(dbPath), { recursive: true });
  let movedOld = null;
  if (existsSync(dbPath)) {
    const stamp = nowStamp(now).slice(0, 19).replace(/[ :]/g, '-');
    movedOld = `${dbPath}.broken.${stamp}`;
    renameSync(dbPath, movedOld);
  }
  for (const ext of ['-wal', '-shm']) rmSync(dbPath + ext, { force: true });
  copyFileSync(backupPath, dbPath);
  return { restored: dbPath, from: backupPath, previous: movedOld };
}

/** Find Microsoft Edge on Windows, or fall back to the default browser. */
export function openDeskBrowser(url = 'http://localhost:3000/checkin') {
  if (process.platform !== 'win32') return;
  const edgeCandidates = [
    join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Microsoft\\Edge\\Application\\msedge.exe'),
    join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Microsoft\\Edge\\Application\\msedge.exe'),
    join(process.env.LocalAppData ?? '', 'Microsoft\\Edge\\Application\\msedge.exe'),
  ].filter(Boolean);
  const edge = edgeCandidates.find((p) => existsSync(p));
  if (edge) {
    spawn(edge, [`--app=${url}`, '--start-maximized'], { detached: true, stdio: 'ignore' }).unref();
  } else {
    spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref();
  }
}

/** Rotate log file if it exceeds maxBytes (default 5 MB). */
export function rotateLog(logPath, maxBytes = 5 * 1024 * 1024) {
  mkdirSync(dirname(logPath), { recursive: true });
  if (existsSync(logPath) && statSync(logPath).size >= maxBytes) {
    const prev = `${logPath}.1`;
    rmSync(prev, { force: true });
    renameSync(logPath, prev);
  }
}

/** Check if the server is currently answering /healthz. */
export async function isServerRunning(healthUrl = 'http://127.0.0.1:3000/healthz', fetchImpl = fetch) {
  try {
    const res = await fetchImpl(healthUrl, { signal: AbortSignal.timeout(1200) });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Supervise `src/server.mjs` in the background, logging to `data/logs/server.log`
 * and restarting on unexpected crashes (stopping if it crashes rapidly 5 times in a row).
 */
export async function runService({ root = resolve('.'), port = Number(process.env.PORT ?? 3000) } = {}) {
  const healthUrl = `http://127.0.0.1:${port}/healthz`;
  if (await isServerRunning(healthUrl)) return 0;

  const logPath = join(root, 'data', 'logs', 'server.log');
  const pidPath = join(root, 'data', 'server.pid');
  const serverScript = join(root, 'src', 'server.mjs');
  let stopping = false;
  let child = null;
  let fastCrashes = 0;

  const writePid = (childPid) => {
    mkdirSync(dirname(pidPath), { recursive: true });
    writeFileSync(pidPath, JSON.stringify({ supervisor: process.pid, server: childPid }), 'utf8');
  };
  const cleanup = () => {
    stopping = true;
    if (child && !child.killed) {
      try { child.kill('SIGTERM'); } catch { /* already dead */ }
    }
    rmSync(pidPath, { force: true });
  };
  process.on('SIGINT', cleanup);
  process.on('SIGTERM', cleanup);

  while (!stopping) {
    rotateLog(logPath);
    appendFileSync(logPath, `\n[${nowStamp()}] Starting SR Fitness server...\n`);
    const outFd = openSync(logPath, 'a');
    const startedAt = Date.now();

    const code = await new Promise((resolveExit) => {
      child = spawn(process.execPath, ['--no-warnings', serverScript], {
        cwd: root,
        stdio: ['ignore', outFd, outFd],
        windowsHide: true,
      });
      writePid(child.pid);
      child.on('exit', (exitCode) => {
        try { closeSync(outFd); } catch { /* ignore */ }
        resolveExit(exitCode ?? 1);
      });
      child.on('error', (err) => {
        try { closeSync(outFd); } catch { /* ignore */ }
        appendFileSync(logPath, `[${nowStamp()}] Spawn error: ${err.message}\n`);
        resolveExit(1);
      });
    });

    if (stopping || code === 0) break;
    const uptimeMs = Date.now() - startedAt;
    fastCrashes = uptimeMs < 10_000 ? fastCrashes + 1 : 0;
    appendFileSync(logPath, `[${nowStamp()}] Server exited with code ${code} after ${Math.round(uptimeMs / 1000)}s.\n`);
    if (fastCrashes >= 5) {
      appendFileSync(logPath, `[${nowStamp()}] Too many rapid crashes; stopping supervisor.\n`);
      rmSync(pidPath, { force: true });
      return 1;
    }
    await new Promise((r) => setTimeout(r, 3000));
  }
  rmSync(pidPath, { force: true });
  return 0;
}

async function main() {
  const [cmd, ...args] = process.argv.slice(2);
  if (cmd === 'is-running') {
    const ok = await isServerRunning(args[0]);
    process.exit(ok ? 0 : 1);
  }
  if (cmd === 'run-service') {
    const code = await runService();
    process.exit(code);
  }
  if (cmd === 'backup-pre-update') {
    const r = backupPreUpdate(args[0] ?? process.env.SRF_DB ?? DEFAULT_DB);
    console.log(r.skipped ? 'No existing database to back up.' : `Pre-update backup saved: ${basename(r.file)}`);
    return;
  }
  if (cmd === 'lock-hash') {
    console.log(fileHash(args[0] ?? 'package-lock.json'));
    return;
  }
  if (cmd === 'wait-health') {
    const ok = await waitForHealth(args[0], { timeoutMs: Number(args[1]) || 30_000 });
    process.exit(ok ? 0 : 1);
  }
  if (cmd === 'wait-and-open') {
    const targetUrl = args[0] ?? 'http://localhost:3000/checkin';
    const healthUrl = new URL('/healthz', targetUrl).toString();
    const ok = await waitForHealth(healthUrl, { timeoutMs: Number(args[1]) || 30_000 });
    if (!ok) { console.error('Server did not become ready in time.'); process.exit(1); }
    openDeskBrowser(targetUrl);
    return;
  }
  if (cmd === 'list-backups') {
    const list = listAllBackups(args[0] ?? process.env.SRF_DB ?? DEFAULT_DB).slice(0, 15);
    if (!list.length) { console.log('No backups found.'); process.exit(1); }
    list.forEach((b, i) => console.log(`[${i + 1}] (${b.kind}) ${b.name} (${Math.round(b.size / 1024)} KB)`));
    return;
  }
  if (cmd === 'restore-backup') {
    const idx = Number(args[0]);
    const dbPath = args[1] ?? process.env.SRF_DB ?? DEFAULT_DB;
    const list = listAllBackups(dbPath).slice(0, 15);
    if (!Number.isInteger(idx) || idx < 1 || idx > list.length) {
      console.error('Invalid backup number.');
      process.exit(2);
    }
    const r = restoreBackup(list[idx - 1].path, dbPath);
    console.log(`Restored ${basename(r.from)} to ${r.restored}`);
    return;
  }
  console.error('Unknown command.');
  process.exit(2);
}

if (isMain(import.meta.url)) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
