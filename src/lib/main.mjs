import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * True when this module is the script node was started with. Compares real
 * paths, ignoring letter case on Windows (where "c:\" and "C:\" are the same).
 */
export function isMain(moduleUrl) {
  if (!process.argv[1]) return false;
  const norm = (p) => {
    try { p = realpathSync(p); } catch { /* keep as given */ }
    return process.platform === 'win32' ? p.toLowerCase() : p;
  };
  return norm(fileURLToPath(moduleUrl)) === norm(process.argv[1]);
}
