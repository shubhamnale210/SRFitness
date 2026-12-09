// Encryption for fingerprint templates at rest (AES-256-GCM).
//
// The key lives outside the database: SRF_BIOMETRIC_KEY (base64, 32 bytes) or
// the file data/biometric.key, created on first enrolment. A database backup
// without the key cannot reveal templates. If the key is lost, members simply
// enrol again; nothing else depends on it.
//
// The member ID is bound in as associated data, so a template copied onto
// another member's row fails to decrypt.

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const VERSION = 1;
const DEFAULT_KEY_FILE = resolve(fileURLToPath(new URL('../../data/biometric.key', import.meta.url)));

let cached = null;

export function keyFile() {
  return process.env.SRF_BIOMETRIC_KEY_FILE ?? DEFAULT_KEY_FILE;
}

/** Load the key, creating the key file if none exists and `create` is set. */
export function loadKey({ create = false } = {}) {
  if (cached) return cached;
  let b64 = process.env.SRF_BIOMETRIC_KEY;
  if (!b64) {
    const file = keyFile();
    if (existsSync(file)) b64 = readFileSync(file, 'utf8').trim();
    else if (create) {
      mkdirSync(dirname(file), { recursive: true });
      b64 = randomBytes(32).toString('base64');
      writeFileSync(file, b64 + '\n', { mode: 0o600, flag: 'wx' });
    } else return null;
  }
  const key = Buffer.from(b64, 'base64');
  if (key.length !== 32) throw new Error('The biometric key must be 32 bytes, base64-encoded.');
  cached = key;
  return key;
}

export function resetKeyCache() { cached = null; }

/** @param {string} template base64 template from the scanner service */
export function sealTemplate(template, memberId) {
  const key = loadKey({ create: true });
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(Buffer.from(String(memberId)));
  const body = Buffer.concat([c.update(Buffer.from(template, 'utf8')), c.final()]);
  return Buffer.concat([Buffer.from([VERSION]), iv, c.getAuthTag(), body]);
}

/** Returns the template, or null if it can't be decrypted (wrong key or tampered). */
export function openTemplate(blob, memberId) {
  const key = loadKey();
  if (!key || !blob || blob[0] !== VERSION) return null;
  try {
    const d = createDecipheriv('aes-256-gcm', key, blob.subarray(1, 13));
    d.setAAD(Buffer.from(String(memberId)));
    d.setAuthTag(blob.subarray(13, 29));
    return Buffer.concat([d.update(blob.subarray(29)), d.final()]).toString('utf8');
  } catch {
    return null;
  }
}
