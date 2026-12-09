// Scheduled jobs: the daily backup and WhatsApp reminders.
//
// They run inside the app, so they only run while the app is running. A check
// every few minutes catches up anything missed while the PC was off: if the
// last good backup is more than a day and a half old, one is made straight away.

import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import Database from 'better-sqlite3';
import { addDays, nowStamp, today as todayIST } from './dates.mjs';
import { getSettings } from './settings.mjs';
import { buildReminders, sendPendingCloud, settleTestMessages } from './whatsapp.mjs';
import { archiveInactive, archiveMonthsOf } from './archive.mjs';

export const backupDirFor = (db) => join(dirname(db.name), 'backups', 'daily');

function startRun(db, job) {
  return Number(db.prepare('INSERT INTO job_runs (job, started_at) VALUES (?, ?)').run(job, nowStamp()).lastInsertRowid);
}
function endRun(db, id, ok, detail) {
  db.prepare('UPDATE job_runs SET finished_at = ?, ok = ?, detail = ? WHERE id = ?').run(nowStamp(), ok ? 1 : 0, String(detail).slice(0, 500), id);
}
export const lastRun = (db, job, { okOnly = false } = {}) =>
  db.prepare(`SELECT * FROM job_runs WHERE job = ? ${okOnly ? 'AND ok = 1' : ''} AND finished_at IS NOT NULL ORDER BY id DESC LIMIT 1`).get(job) ?? null;

/**
 * Copy the live database with VACUUM INTO (safe while the app is running),
 * check the copy, prune old copies, and optionally copy it to a second folder
 * (a USB drive or a synced cloud folder).
 */
export function runBackup(db, settings = getSettings(db), { now = new Date() } = {}) {
  const id = startRun(db, 'backup');
  try {
    const dir = backupDirFor(db);
    mkdirSync(dir, { recursive: true });
    const stamp = nowStamp(now).slice(0, 16).replace(/[ :]/g, '-');
    const file = join(dir, `srfitness-${stamp}.db`);
    rmSync(file, { force: true });
    db.prepare('VACUUM INTO ?').run(file);
    const copy = new Database(file, { readonly: true });
    const check = copy.pragma('integrity_check', { simple: true });
    const members = copy.prepare('SELECT count(*) n FROM members').get().n;
    copy.close();
    if (check !== 'ok') throw new Error(`The copy failed its integrity check: ${check}`);
    if (members !== db.prepare('SELECT count(*) n FROM members').get().n) throw new Error('The copy has a different number of members.');

    const keep = Math.max(3, Number(settings.backup_keep_days) || 30);
    const cutoff = addDays(todayIST(now), -keep);
    let pruned = 0;
    for (const f of readdirSync(dir)) {
      const m = /^srfitness-(\d{4}-\d{2}-\d{2})-\d{2}-\d{2}\.db$/.exec(f);
      if (m && m[1] < cutoff) { rmSync(join(dir, f)); pruned++; }
    }
    let extra = '';
    if (settings.backup_extra_dir) {
      try {
        if (!existsSync(settings.backup_extra_dir)) throw new Error('folder not found (is the drive plugged in?)');
        copyFileSync(file, join(settings.backup_extra_dir, basename(file)));
        extra = `; also copied to ${settings.backup_extra_dir}`;
      } catch (e) {
        extra = `; NOT copied to ${settings.backup_extra_dir}: ${e.message}`;
        endRun(db, id, false, `Saved ${basename(file)} (${Math.round(statSync(file).size / 1024)} KB)${extra}`);
        return { ok: false, file, error: extra.slice(2) };
      }
    }
    endRun(db, id, true, `Saved ${basename(file)} (${Math.round(statSync(file).size / 1024)} KB, ${members} members)${pruned ? `, removed ${pruned} older than ${keep} days` : ''}${extra}`);
    return { ok: true, file };
  } catch (e) {
    endRun(db, id, false, e.message);
    return { ok: false, error: e.message };
  }
}

export function listBackups(db) {
  const dir = backupDirFor(db);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith('.db')).sort().reverse()
    .map((f) => ({ name: f, size: statSync(join(dir, f)).size }));
}

/** Prepare (and in Cloud API mode, send) today's reminders. */
export async function runReminders(db, settings = getSettings(db), { userId = null, sender, now = new Date() } = {}) {
  const id = startRun(db, 'reminders');
  try {
    const c = buildReminders(db, settings, { userId, today: todayIST(now) });
    let detail = `Prepared ${c.expiring} expiring, ${c.expired} expired, ${c.due} payment-due`;
    if (settings.whatsapp_mode === 'test') detail += `; ${settleTestMessages(db)} marked as test (not sent)`;
    if (settings.whatsapp_mode === 'cloud_api') {
      const s = await sendPendingCloud(db, settings, { sender });
      detail += `; WhatsApp accepted ${s.accepted}, failed ${s.failed}`;
    }
    endRun(db, id, true, detail);
    return { ok: true, ...c };
  } catch (e) {
    endRun(db, id, false, e.message);
    return { ok: false, error: e.message };
  }
}

const hourIST = (now) => Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', hourCycle: 'h23' }).format(now));

/** Archive members inactive for the set number of months. Logged in job_runs. */
export function runArchive(db, settings = getSettings(db), { now = new Date(), userId = null } = {}) {
  const id = startRun(db, 'archive');
  try {
    const months = archiveMonthsOf(settings);
    const r = archiveInactive(db, { months, userId, today: todayIST(now) });
    endRun(db, id, true, r.count ? `Archived ${r.count} member${r.count === 1 ? '' : 's'} inactive since ${r.cutoff}.` : 'No inactive members to archive.');
    return { ok: true, ...r };
  } catch (e) {
    endRun(db, id, false, e.message);
    return { ok: false, error: e.message };
  }
}

/** Run whatever is due. Safe to call often. */
export async function runDueJobs(db, { now = new Date(), sender } = {}) {
  const settings = getSettings(db);
  const done = [];
  const today = todayIST(now);
  const hour = hourIST(now);

  const lastBackup = lastRun(db, 'backup', { okOnly: true });
  const lastBackupAt = lastBackup ? new Date(lastBackup.finished_at.replace(' ', 'T').slice(0, 19) + '+05:30') : null;
  const ageH = lastBackupAt ? (now - lastBackupAt) / 3_600_000 : Infinity;
  const backedUpToday = lastBackup && lastBackup.finished_at.slice(0, 10) === today;
  if (!backedUpToday && (hour >= (Number(settings.backup_hour) || 22) || ageH > 36)) {
    // Don't retry a failing backup more than once an hour.
    const last = lastRun(db, 'backup');
    const lastAt = last ? new Date(last.finished_at.replace(' ', 'T').slice(0, 19) + '+05:30') : null;
    if (!last || last.ok || (now - lastAt) > 3_600_000) { runBackup(db, settings, { now }); done.push('backup'); }
  }

  // Archive inactive members once a day, after the backup has had its chance.
  const months = archiveMonthsOf(settings);
  if (months > 0) {
    const lastArc = lastRun(db, 'archive', { okOnly: true });
    if (!lastArc || lastArc.finished_at.slice(0, 10) !== today) { runArchive(db, settings, { now }); done.push('archive'); }
  }

  if (settings.whatsapp_mode && settings.whatsapp_mode !== 'off') {
    const lastRem = lastRun(db, 'reminders', { okOnly: true });
    if ((!lastRem || lastRem.finished_at.slice(0, 10) !== today) && hour >= (Number(settings.reminder_hour) || 9)) {
      await runReminders(db, settings, { sender, now });
      done.push('reminders');
    } else if (settings.whatsapp_mode === 'cloud_api') {
      await sendPendingCloud(db, settings, { sender });
    }
  }
  return done;
}

export function startScheduler(db, { everyMs = 5 * 60_000, log = console.log } = {}) {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const done = await runDueJobs(db);
      if (done.length) log(`Scheduled jobs ran: ${done.join(', ')}`);
    } catch (e) {
      log(`Scheduled jobs failed: ${e.message}`);
    } finally {
      running = false;
    }
  };
  const first = setTimeout(tick, 20_000);
  const timer = setInterval(tick, everyMs);
  first.unref(); timer.unref();
  return () => { clearTimeout(first); clearInterval(timer); };
}
