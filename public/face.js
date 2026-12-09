// Face recognition in the browser: enrolment (member profile → Face), plus
// helpers used by the check-in desk camera (desk-camera.js). The camera
// picture never leaves this page: only the face code (1,024 numbers) is posted. Models are served by the gym app itself, so
// nothing is fetched from the internet.

const $ = (sel, root = document) => root.querySelector(sel);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const MIN_FACE_SHARE = 0.16;  // face width as a share of the picture: closer than this
const MAX_TURN = 0.35;        // radians of head turn or tilt allowed
const LIVE_MIN = 0.5;         // photo/screen check scores (0–1)

let humanPromise = null;
export function loadHuman({ liveCheck }) {
  humanPromise ??= (async () => {
    const { Human } = await import('/static/vendor/human/human.esm.js');
    const skip = { skipFrames: 0, skipTime: 0 };
    const human = new Human({
      modelBasePath: '/static/vendor/human/models/', backend: 'webgl', warmup: 'none', debug: false, cacheSensitivity: 0,
      face: {
        enabled: true, detector: { rotation: false, maxDetected: 3, return: false, ...skip }, mesh: { enabled: true },
        iris: { enabled: false }, emotion: { enabled: false }, description: { enabled: true, ...skip },
        antispoof: { enabled: liveCheck, ...skip }, liveness: { enabled: liveCheck, ...skip },
      },
      body: { enabled: false }, hand: { enabled: false }, object: { enabled: false }, gesture: { enabled: false }, segmentation: { enabled: false },
    });
    await human.load();
    if (human.tf.getBackend() !== 'webgl') throw new Error('no_webgl');
    return human;
  })();
  humanPromise.catch(() => { humanPromise = null; });
  return humanPromise;
}

export async function openCamera(video, { hd = false } = {}) {
  if (!navigator.mediaDevices?.getUserMedia) throw new Error('no_camera_api');
  const size = hd ? { width: { ideal: 1280 }, height: { ideal: 720 } } : { width: { ideal: 640 }, height: { ideal: 480 } };
  const stream = await navigator.mediaDevices.getUserMedia({ video: { ...size, facingMode: 'user' }, audio: false });
  video.srcObject = stream;
  await video.play();
  return stream;
}

export function cameraMessage(e) {
  if (e?.message === 'no_webgl') return 'This browser can’t run face recognition (graphics acceleration is off). Use Chrome or Edge with hardware acceleration on, or use QR and search.';
  if (e?.message === 'no_camera_api') return 'The camera can only be used when the app is opened as http://localhost or http://127.0.0.1 on this PC. Use QR and search.';
  if (e?.name === 'NotAllowedError') return 'The browser was not allowed to use the camera. Allow the camera for this site (padlock icon in the address bar), then try again.';
  if (e?.name === 'NotFoundError' || e?.name === 'OverconstrainedError') return 'No camera found. Check the webcam is plugged in.';
  if (e?.name === 'NotReadableError') return 'The camera is in use by another program. Close it, then try again.';
  return 'The camera or face models couldn’t start. Reload the page and try again; use QR and search meanwhile.';
}

/** Look at one frame. Returns { ok, descriptor } or { ok: false, hint, faces }. */
export async function look(human, video, liveCheck) {
  const r = await human.detect(video);
  const faces = r.face.filter((f) => (f.score ?? 0) >= 0.6);
  if (!faces.length) return { ok: false, faces: 0, hint: 'Look at the camera.' };
  if (faces.length > 1) return { ok: false, faces: faces.length, hint: 'One person at a time, please.' };
  const f = faces[0];
  const width = video.videoWidth || 640;
  if (f.box[2] < width * MIN_FACE_SHARE) return { ok: false, faces: 1, hint: 'Come a little closer to the camera.' };
  const a = f.rotation?.angle;
  if (a && (Math.abs(a.yaw) > MAX_TURN || Math.abs(a.pitch) > MAX_TURN)) return { ok: false, faces: 1, hint: 'Look straight at the camera.' };
  if (liveCheck && ((f.real ?? 0) < LIVE_MIN || (f.live ?? 0) < LIVE_MIN)) return { ok: false, faces: 1, hint: 'Couldn’t confirm a live face. Face the light and keep still. Photos and phone screens are not accepted.' };
  if (!f.embedding || f.embedding.length !== 1024) return { ok: false, faces: 1, hint: 'Keep still for a moment.' };
  return { ok: true, faces: 1, descriptor: Array.from(f.embedding, (x) => Math.round(x * 1e5) / 1e5) };
}

function statusWriter(el) {
  let last = '';
  return (text) => { if (text !== last) { el.textContent = text; last = text; } };
}

// ----- Enrolment ---------------------------------------------------------------------
function enrolment(root) {
  const video = $('[data-face-video]', root), stage = $('[data-face-stage]', root);
  const start = $('[data-face-start]', root), stopBtn = $('[data-face-stop]', root);
  const consent = $('[data-face-consent]', root), consentErr = $('[data-face-consent-error]', root);
  const say = statusWriter($('[data-face-status]', root));
  const liveCheck = root.dataset.liveCheck === 'on';
  const need = Number(root.dataset.samples) || 5;
  let stream = null, running = false;

  const stop = () => {
    running = false;
    stream?.getTracks().forEach((t) => t.stop());
    stream = null;
    stage.hidden = true; stopBtn.hidden = true; start.hidden = false;
  };

  start.addEventListener('click', async () => {
    if (!consent.checked) {
      consentErr.hidden = false;
      consent.setAttribute('aria-invalid', 'true');
      consent.setAttribute('aria-describedby', 'face-consent-text');
      consent.focus();
      return;
    }
    consentErr.hidden = true;
    consent.removeAttribute('aria-invalid');
    start.hidden = true; stopBtn.hidden = false; stage.hidden = false;
    running = true;
    try {
      say('Loading face recognition… the first time can take up to a minute.');
      const human = await loadHuman({ liveCheck });
      stream = await openCamera(video);
      const samples = [];
      const deadline = Date.now() + 45_000;
      while (running && samples.length < need) {
        if (Date.now() > deadline) throw Object.assign(new Error('timeout'), { hint: true });
        const r = await look(human, video, liveCheck);
        if (r.ok) {
          samples.push(r.descriptor);
          say(`Reading ${samples.length} of ${need}. Keep looking at the camera.`);
          await sleep(350);
        } else say(r.hint);
      }
      if (!running) return;
      say('Saving…');
      const res = await fetch(`/members/${encodeURIComponent(root.dataset.member)}/face/enrol`, {
        method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-CSRF-Token': root.dataset.csrf },
        body: JSON.stringify({ consent: true, descriptors: samples }),
      });
      const data = await res.json().catch(() => ({ ok: false, message: 'The app answered unexpectedly. Reload the page.' }));
      stop();
      if (data.ok) { window.location.assign(data.redirect); return; }
      say(data.message);
    } catch (e) {
      stop();
      say(e.hint ? 'Couldn’t get a clear reading in 45 seconds. Check the light is on the member’s face, then try again.' : cameraMessage(e));
    }
  });
  stopBtn.addEventListener('click', () => { stop(); say('Camera stopped. Nothing was saved.'); });
  window.addEventListener('pagehide', stop);
}

const enrolRoot = $('[data-face-enrol]');
if (enrolRoot) enrolment(enrolRoot);
