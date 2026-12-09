// Finds out why the Mantra MFS100 Client Service can't be reached.
// Used by Settings → Check the scanner connection and `npm run check-scanner`.
// Never reports the scanner's serial number or any fingerprint data.

import { localFetch } from './localhttp.mjs';
import { MANTRA_ADDRESSES } from './fingerprint.mjs';

const RD_PORTS = Array.from({ length: 21 }, (_, i) => 11100 + i);

async function probeClient(base, fetchImpl) {
  try {
    const res = await fetchImpl(base + 'info', { method: 'GET', signal: AbortSignal.timeout(4000) });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch {}
    if (data && 'ErrorCode' in data) {
      const ok = String(data.ErrorCode) === '0';
      const d = data.DeviceInfo ?? {};
      return { base, state: ok ? 'scanner' : 'service', text: ok ? `Client Service answered. Scanner: ${[d.Make, d.Model].filter(Boolean).join(' ') || 'found'}.` : `Client Service answered, but: ${String(data.ErrorDescription ?? data.ErrorCode).slice(0, 120)}` };
    }
    return { base, state: 'other', text: `Something answered (HTTP ${res.status}), but not the Client Service.` };
  } catch (e) {
    return { base, state: 'none', text: e.name === 'TimeoutError' ? 'No answer in time.' : 'Nothing is listening here.' };
  }
}

async function probeRd(port, fetchImpl) {
  try {
    const res = await fetchImpl(`http://127.0.0.1:${port}/`, { method: 'RDSERVICE', signal: AbortSignal.timeout(1500) });
    const text = await res.text();
    if (!/<RDService/i.test(text)) return null;
    const status = /status="([^"]*)"/i.exec(text)?.[1] ?? '';
    const info = /info="([^"]*)"/i.exec(text)?.[1] ?? '';
    return { port, status, info: info.slice(0, 80) };
  } catch { return null; }
}

/**
 * @returns {Promise<{verdict: 'ready'|'no_scanner'|'rd_only'|'port_taken'|'not_running', advice: string, probes: object[], rd: object[]}>}
 */
export async function diagnose({ configured, fetchImpl = localFetch } = {}) {
  const bases = [...new Set([configured, ...MANTRA_ADDRESSES].filter(Boolean).map((u) => (u.endsWith('/') ? u : u + '/')))];
  const probes = await Promise.all(bases.map((b) => probeClient(b, fetchImpl)));
  const rd = (await Promise.all(RD_PORTS.map((p) => probeRd(p, fetchImpl)))).filter(Boolean);
  const good = probes.find((p) => p.state === 'scanner');
  const svc = probes.find((p) => p.state === 'service');
  let verdict, advice;
  if (good) {
    verdict = 'ready';
    advice = good.base === bases[0] ? 'The scanner is ready.' : `The scanner is ready at ${good.base}. Put this address in Settings → Client Service address and save (the app also finds it by itself).`;
  } else if (svc) {
    verdict = 'no_scanner';
    advice = 'The Client Service is running but can’t see the scanner. Re-plug the USB cable directly into the PC (not a hub), check Device Manager for a warning sign, then try again.' + (rd.length ? ' Mantra RD Service is also running and may be holding the scanner: stop it in Windows Services and try again.' : '');
  } else if (rd.length) {
    verdict = 'rd_only';
    advice = 'Only Mantra RD Service was found. RD Service is for Aadhaar and can’t be used for gym check-in. Install the “MFS100 Client Service” from Mantra’s download page (Drivers section), restart the PC, and try again. If the scanner isn’t found afterwards, stop RD Service in Windows Services.';
  } else if (probes.some((p) => p.state === 'other')) {
    verdict = 'port_taken';
    advice = 'Another program is using the Client Service’s port. Restart the PC; if it continues, send this report to the developer.';
  } else {
    verdict = 'not_running';
    advice = 'Nothing is answering. Install the “MFS100 Client Service” from Mantra’s download page (Drivers section), or start it in Windows Services (press Windows + R, type services.msc, find the Mantra / MFS100 service, click Start). Then try again. Note: Mantra’s software runs on Windows only.';
  }
  return { verdict, advice, probes, rd };
}
