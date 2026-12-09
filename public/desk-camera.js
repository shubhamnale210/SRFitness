// The check-in desk camera. Starts by itself and keeps scanning: QR cards
// always, and faces when face recognition is on. Results go through desk.js
// (window.srfDesk) so they are shown, spoken and added to the checked-in list.
// Camera pictures stay in this page; for faces only the face code is posted.

import { cameraMessage, loadHuman, look, openCamera } from './face.js';

const $ = (s, el = document) => el.querySelector(s);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const root = $('[data-cam]');

if (root) {
  const video = $('[data-cam-video]', root);
  const screen = $('[data-vf-screen]', root);
  const off = $('[data-cam-off]', root);
  const offMsg = $('[data-cam-message]', root);
  const startBtn = $('[data-cam-start]', root);
  const pauseBtn = $('[data-cam-pause]', root);
  const live = $('[data-cam-live]', root);
  const statusEl = $('[data-cam-status]', root);
  const faceOn = root.dataset.face === 'on';
  const liveCheck = root.dataset.liveCheck === 'on';
  const idleText = statusEl.textContent;
  const desk = () => window.srfDesk;

  let stream = null;
  let running = false;
  let generation = 0;          // bumps on every start/stop so old loops end
  let quietUntil = 0;          // after a result, give the member time to move away
  let faceNote = '';           // why face recognition isn't running, if it isn't

  let lastStatus = '';
  const status = (t) => { if (t !== lastStatus) { statusEl.textContent = t; lastStatus = t; } };

  function showOff(message, { canStart = true } = {}) {
    off.hidden = false;
    offMsg.textContent = message;
    startBtn.hidden = !canStart;
    live.hidden = true;
    pauseBtn.hidden = true;
    statusEl.hidden = true;
  }

  async function start() {
    const gen = ++generation;
    showOff('Starting the camera…', { canStart: false });
    try {
      stream = await openCamera(video, { hd: true });
    } catch (e) {
      stream = null;
      showOff(cameraMessage(e));
      return;
    }
    if (gen !== generation) return;
    running = true;
    off.hidden = true;
    live.hidden = false;
    pauseBtn.hidden = false;
    statusEl.hidden = false;
    status(idleText);
    qrLoop(gen);
    if (faceOn) faceLoop(gen);
  }

  function stop(message) {
    generation++;
    running = false;
    stream?.getTracks().forEach((t) => t.stop());
    stream = null;
    showOff(message);
  }

  const active = (gen) => running && gen === generation;
  const quiet = () => Date.now() < quietUntil || document.hidden || desk()?.busy();

  // ----- QR cards ------------------------------------------------------------------
  async function qrLoop(gen) {
    if (!window.jsQR) return;
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    let lastCode = '', lastAt = 0;
    while (active(gen)) {
      await sleep(180);
      if (!active(gen) || quiet() || video.readyState < 2) continue;
      const scale = Math.min(1, 960 / video.videoWidth);
      const w = Math.round(video.videoWidth * scale), h = Math.round(video.videoHeight * scale);
      canvas.width = w; canvas.height = h;
      ctx.drawImage(video, 0, 0, w, h);
      const found = window.jsQR(ctx.getImageData(0, 0, w, h).data, w, h, { inversionAttempts: 'dontInvert' });
      if (!found?.data) continue;
      const now = Date.now();
      if (found.data === lastCode && now - lastAt < 6000) continue;
      lastCode = found.data; lastAt = now;
      status('QR card read. Checking…');
      await desk()?.submitCode(found.data);
    }
  }

  // ----- Faces ---------------------------------------------------------------------
  async function faceLoop(gen) {
    let human;
    try {
      status('Loading face recognition… QR cards work meanwhile.');
      human = await loadHuman({ liveCheck });
    } catch (e) {
      faceNote = `Face recognition isn’t available: ${cameraMessage(e)} QR cards still work.`;
      status(faceNote);
      return;
    }
    if (!active(gen)) return;
    status(idleText);
    const FRAMES = 3;
    let good = [];
    let waitForEmpty = false, emptySince = 0;
    while (active(gen)) {
      if (document.hidden || desk()?.busy()) { await sleep(400); continue; }
      let r;
      try { r = await look(human, video, liveCheck); } catch { await sleep(500); continue; }
      if (!active(gen)) break;
      if (waitForEmpty || Date.now() < quietUntil) {
        // The same person is usually still in view after a result: wait for them to step away.
        if (r.faces === 0) {
          emptySince ||= Date.now();
          if (Date.now() - emptySince > 700 && Date.now() >= quietUntil) { waitForEmpty = false; status(idleText); }
        } else { emptySince = 0; status('Done. Next member, please step up.'); }
        await sleep(200);
        continue;
      }
      if (!r.ok) { good = []; status(r.faces === 0 ? idleText : r.hint); await sleep(120); continue; }
      good.push(r.descriptor);
      status('Hold still…');
      if (good.length < FRAMES) continue;
      const descriptors = good; good = [];
      try {
        const res = await fetch('/checkin/face', {
          method: 'POST', credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-Requested-With': 'fetch', 'X-CSRF-Token': root.dataset.csrf },
          body: JSON.stringify({ descriptors }),
        });
        if (!(res.headers.get('content-type') || '').includes('application/json')) { window.location.assign('/checkin'); return; }
        const data = await res.json();
        if (data.html) desk()?.show(data);
        else if (data.message) desk()?.showError(data.message);
      } catch {
        desk()?.showError('Couldn’t reach the gym app. Check that it is still running.');
      }
      waitForEmpty = true; emptySince = 0;
      status('Done. Next member, please step up.');
    }
  }

  // ----- Result flash on the viewfinder ---------------------------------------------
  let flashTimer = 0;
  document.addEventListener('srf:result', (e) => {
    const tone = e.detail?.tone;
    if (!tone) return;
    quietUntil = Date.now() + 2500;
    screen.dataset.tone = tone;
    const res = document.querySelector('[data-result]');
    const title = res?.querySelector('.result-title')?.textContent.trim();
    const name = res?.querySelector('.result-name')?.textContent.trim();
    if (title) status(name ? `${title} · ${name}` : title);
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => { screen.dataset.tone = ''; if (running) status(faceNote || idleText); }, 2500);
  });

  startBtn.addEventListener('click', start);
  pauseBtn.addEventListener('click', () => stop('Camera paused. Press Start camera to scan again.'));
  window.addEventListener('pagehide', () => { if (stream) stop(''); });
  start();
}
