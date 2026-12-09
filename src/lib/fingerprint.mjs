// Fingerprint providers.
//
// mantra: the Mantra MFS100 Client Service that Mantra supplies for the MFS100
//   scanner (NOT the RD Service, which is for Aadhaar and is not used here).
//   It runs on the gym PC and listens on http://127.0.0.1:8004/mfs100/
//   and/or https://localhost:8003/mfs100/. If the saved address doesn't
//   answer, the other known addresses are tried and the working one is kept.
//   This server calls it directly, so templates never pass through the
//   browser. The methods and fields below follow Mantra's own
//   mfs100 JavaScript helper (info, capture, verify; ISO "FMR" templates).
//   They have not yet been tested against the gym's actual device: see
//   docs/fingerprint.md.
//
// test: a clearly labelled stand-in for trying the screens without hardware.
//   Check-ins made in test mode are logged as tests and never count as
//   attendance.

import { localFetch } from './localhttp.mjs';

export class FingerprintError extends Error {
  /** @param {'not_configured'|'service_unreachable'|'device_not_found'|'capture_timeout'|'poor_quality'|'device_error'|'busy'} code */
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export const FINGER_ERRORS = {
  not_configured: 'Fingerprint check-in is turned off. An owner can turn it on in Settings.',
  service_unreachable: 'Can’t reach the Mantra MFS100 Client Service on this PC. Check it is installed and running, then try again. Use QR or search meanwhile.',
  device_not_found: 'The fingerprint scanner isn’t connected. Check the USB cable, then try again. Use QR or search meanwhile.',
  capture_timeout: 'No finger was placed on the scanner in time.',
  poor_quality: 'The fingerprint wasn’t clear enough. Wipe the scanner and the finger, then press firmly and try again.',
  device_error: 'The scanner reported a problem.',
  busy: 'The scanner is already waiting for a finger.',
};

export const FINGERS = [
  ['right_thumb', 'Right thumb'], ['right_index', 'Right index finger'], ['right_middle', 'Right middle finger'],
  ['left_thumb', 'Left thumb'], ['left_index', 'Left index finger'], ['left_middle', 'Left middle finger'],
];
export const FINGER_LABEL = Object.fromEntries(FINGERS);

// Addresses the Client Service is known to use. Mantra's own helper script
// uses https on 8003 in newer versions and http on 8004 in older ones, and
// Windows may accept only "localhost" (not 127.0.0.1) as the host name.
export const MANTRA_ADDRESSES = [
  'http://127.0.0.1:8004/mfs100/',
  'http://localhost:8004/mfs100/',
  'https://localhost:8003/mfs100/',
  'https://127.0.0.1:8003/mfs100/',
];
const workingBase = new Map(); // configured url -> address that answered

/**
 * @param {{url: string, quality?: number, timeoutMs?: number, fetchImpl?: Function, fallbacks?: boolean}} o
 */
export function mantraProvider({ url, quality = 60, timeoutMs = 10000, fetchImpl = localFetch, fallbacks = true }) {
  const configured = url.endsWith('/') ? url : url + '/';
  const candidates = () => {
    const first = workingBase.get(configured) ?? configured;
    return [...new Set([first, configured, ...(fallbacks ? MANTRA_ADDRESSES : [])])];
  };

  async function once(base, method, body, waitMs) {
    let res;
    try {
      res = await fetchImpl(base + method, {
        method: body ? 'POST' : 'GET',
        headers: body ? { 'content-type': 'application/json; charset=utf-8' } : {},
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(waitMs),
      });
    } catch (e) {
      if (e.name === 'TimeoutError') throw new FingerprintError('service_unreachable', 'The Client Service did not answer in time.');
      throw Object.assign(new FingerprintError('service_unreachable', FINGER_ERRORS.service_unreachable), { tryNext: true });
    }
    // 400 "Invalid Hostname", 404 or 405: something answered, but not the Client Service at this address.
    if ([400, 404, 405].includes(res.status)) throw Object.assign(new FingerprintError('service_unreachable', `The Client Service answered with HTTP ${res.status}.`), { tryNext: true });
    if (!res.ok) throw new FingerprintError('service_unreachable', `The Client Service answered with HTTP ${res.status}.`);
    try { return await res.json(); } catch { throw Object.assign(new FingerprintError('device_error', 'The Client Service sent an unreadable answer.'), { tryNext: true }); }
  }

  async function call(method, body, waitMs = 5000) {
    let data, last;
    for (const base of candidates()) {
      try {
        data = await once(base, method, body, waitMs);
        if (base !== configured || workingBase.has(configured)) workingBase.set(configured, base);
        break;
      } catch (e) {
        last = e;
        if (!e.tryNext) throw e;
      }
    }
    if (!data) throw new FingerprintError(last?.code ?? 'service_unreachable', last?.code === 'device_error' ? last.message : FINGER_ERRORS.service_unreachable);
    if (String(data.ErrorCode ?? '0') !== '0') {
      const desc = String(data.ErrorDescription ?? '');
      if (/not\s*(found|connected)|no device/i.test(desc)) throw new FingerprintError('device_not_found', FINGER_ERRORS.device_not_found);
      if (/time\s*out/i.test(desc)) throw new FingerprintError('capture_timeout', FINGER_ERRORS.capture_timeout);
      if (/quality/i.test(desc)) throw new FingerprintError('poor_quality', FINGER_ERRORS.poor_quality);
      // Only the code and Mantra's description are kept; never any capture data.
      throw new FingerprintError('device_error', `${FINGER_ERRORS.device_error} (${String(data.ErrorCode).slice(0, 10)}: ${desc.slice(0, 120)})`);
    }
    return data;
  }

  return {
    name: 'mantra_mfs100',
    test: false,
    async info() {
      const d = await call('info');
      const i = d.DeviceInfo ?? {};
      return { make: i.Make ?? null, model: i.Model ?? null, connected: true };
    },
    async capture() {
      const d = await call('capture', { Quality: quality, TimeOut: timeoutMs }, timeoutMs + 5000);
      const q = Number(d.Quality);
      if (!d.IsoTemplate) throw new FingerprintError('device_error', 'The scanner returned no template.');
      if (Number.isFinite(q) && q < quality) throw new FingerprintError('poor_quality', FINGER_ERRORS.poor_quality);
      // Images (BitmapData, WsqImage, IsoImage, RawData) are deliberately dropped here.
      return { template: String(d.IsoTemplate), quality: Number.isFinite(q) ? q : null };
    },
    async verify(probe, gallery) {
      const d = await call('verify', { ProbTemplate: probe, GalleryTemplate: gallery, BioType: 'FMR' });
      return d.Status === true || d.Status === 'true';
    },
  };
}

/**
 * Test provider. `capture({ simulate })` returns a fake template: 'TEST:<member_id>'
 * for an enrolled test finger, or a random one for "unknown finger".
 */
export function testProvider() {
  return {
    name: 'test',
    test: true,
    async info() { return { make: 'Test mode', model: 'No device', connected: true }; },
    async capture({ simulate } = {}) {
      if (simulate === 'timeout') throw new FingerprintError('capture_timeout', FINGER_ERRORS.capture_timeout);
      if (simulate === 'no_device') throw new FingerprintError('device_not_found', FINGER_ERRORS.device_not_found);
      const template = simulate && simulate !== 'unknown' ? `TEST:${simulate}` : `TEST:unknown-${Math.random().toString(36).slice(2)}`;
      return { template, quality: 100 };
    },
    async verify(probe, gallery) { return probe === gallery; },
  };
}

export function providerFor(settings) {
  const mode = settings.fingerprint_mode;
  if (mode === 'mantra') {
    return mantraProvider({
      url: settings.mfs100_url || 'http://127.0.0.1:8004/mfs100/',
      quality: Number(settings.fingerprint_quality) || 60,
      timeoutMs: Number(settings.fingerprint_timeout_ms) || 10000,
    });
  }
  if (mode === 'test') return testProvider();
  return null;
}

// One capture at a time: the scanner can only serve one request.
let current = null;
export async function exclusive(fn) {
  if (current) throw new FingerprintError('busy', FINGER_ERRORS.busy);
  current = (async () => fn())();
  try { return await current; } finally { current = null; }
}
