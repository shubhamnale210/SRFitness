// Minimal fetch-like client for services on THIS PC only (the Mantra Client
// Service). Mantra's HTTPS port uses a self-signed certificate, so for
// localhost / 127.0.0.1 only, the certificate is not verified. Any other host
// is refused outright.

import http from 'node:http';
import https from 'node:https';

const LOCAL = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

export function localFetch(url, { method = 'GET', headers = {}, body, signal } = {}) {
  const u = new URL(url);
  if (!LOCAL.has(u.hostname)) return Promise.reject(new TypeError(`Only services on this PC are allowed, not ${u.hostname}`));
  const lib = u.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const req = lib.request(u, {
      method,
      headers: { ...headers, ...(body ? { 'content-length': Buffer.byteLength(body) } : {}) },
      ...(u.protocol === 'https:' ? { rejectUnauthorized: false } : {}),
      signal,
    }, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (c) => {
        size += c.length;
        if (size > 5_000_000) { req.destroy(new Error('Answer too large')); return; }
        chunks.push(c);
      });
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({
          ok: res.statusCode >= 200 && res.statusCode < 300,
          status: res.statusCode,
          headers: res.headers,
          text: async () => text,
          json: async () => JSON.parse(text),
        });
      });
      res.on('error', reject);
    });
    req.on('error', (e) => reject(e.name === 'AbortError' && signal?.reason?.name === 'TimeoutError' ? signal.reason : Object.assign(new TypeError(e.message), { cause: e })));
    if (body) req.write(body);
    req.end();
  });
}
