// Check-in desk enhancements. Without this file every form still works by
// posting the page normally; this adds background posting, spoken
// announcements, the live checked-in list and an always-listening fingerprint mode.
(() => {
  'use strict';
  const $ = (s, el = document) => el.querySelector(s);
  const result = $('[data-result]');
  const scanInput = $('[data-scan-input]');
  if (!result) return;
  // Ready for a USB QR scanner without scrolling the camera out of view.
  if (scanInput && !document.querySelector('[aria-invalid="true"]')) scanInput.focus({ preventScroll: true });

  // ----- Sound ------------------------------------------------------------------------
  const soundBtn = $('[data-sound-on]');
  const soundStatus = $('[data-sound-status]');
  let soundOn = localStorage.getItem('srf-desk-sound') !== 'off';
  let audio = null;
  const panel = $('[data-sound-panel]');
  if (panel) panel.hidden = false;

  function setSound(on) {
    soundOn = on;
    localStorage.setItem('srf-desk-sound', on ? 'on' : 'off');
    if (soundBtn) {
      soundBtn.setAttribute('aria-pressed', String(on));
      soundBtn.textContent = on ? 'Sound is on (turn off)' : 'Turn on sound';
    }
    if (soundStatus) soundStatus.textContent = on ? 'Results are spoken aloud through this PC’s speakers.' : 'Sound is off. Results are shown on screen only.';
  }
  if (soundBtn) {
    setSound(soundOn);
    soundBtn.addEventListener('click', () => {
      const on = soundBtn.getAttribute('aria-pressed') !== 'true';
      setSound(on);
      if (on) { unlockAudio(); speak('Sound on', null); }
    });
  }
  function unlockAudio() {
    try {
      audio = audio || new (window.AudioContext || window.webkitAudioContext)();
      if (audio.state === 'suspended') audio.resume();
    } catch { audio = null; }
  }
  // Any key or click on the page counts as using it, which lets the browser play sound.
  ['keydown', 'pointerdown'].forEach((t) => document.addEventListener(t, unlockAudio, { once: true }));

  function beep(tone) {
    if (!audio || !tone) return;
    const notes = { ok: [660, 880], warn: [520, 390], bad: [220, 220] }[tone];
    if (!notes) return;
    notes.forEach((f, i) => {
      const o = audio.createOscillator();
      const g = audio.createGain();
      o.type = tone === 'bad' ? 'square' : 'sine';
      o.frequency.value = f;
      const t0 = audio.currentTime + i * 0.18;
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.exponentialRampToValueAtTime(0.25, t0 + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.16);
      o.connect(g).connect(audio.destination);
      o.start(t0);
      o.stop(t0 + 0.17);
    });
  }

  function pickVoice() {
    const voices = window.speechSynthesis ? speechSynthesis.getVoices() : [];
    return voices.find((v) => v.lang === 'en-IN') || voices.find((v) => /^en/i.test(v.lang)) || null;
  }
  function speak(text, tone) {
    if (!soundOn) return;
    beep(tone);
    if (!text || !window.speechSynthesis) return;
    speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    const v = pickVoice();
    if (v) u.voice = v;
    u.lang = v ? v.lang : 'en-IN';
    u.rate = 1;
    setTimeout(() => speechSynthesis.speak(u), tone ? 350 : 0);
  }
  if (window.speechSynthesis) speechSynthesis.getVoices();

  // ----- Background posting -----------------------------------------------------------
  let pending = false;
  async function post(form) {
    const res = await fetch(form.action, {
      method: 'POST',
      headers: { 'X-Requested-With': 'fetch', Accept: 'application/json' },
      body: new URLSearchParams(new FormData(form)),
      credentials: 'same-origin',
    });
    const type = res.headers.get('content-type') || '';
    if (!type.includes('application/json')) {
      // Signed out, or an unexpected page: let the browser show it.
      window.location.assign(res.redirected ? res.url : '/checkin');
      throw new Error('navigated');
    }
    return res.json();
  }

  function show(data, { focusScan = true } = {}) {
    result.innerHTML = data.html;
    if (data.outcome) refreshList();
    document.dispatchEvent(new CustomEvent('srf:result', { detail: { tone: data.tone, outcome: data.outcome } }));
    if (data.outcome && data.outcome !== 'idle') speak(data.say, data.tone);
    const err = $('[aria-invalid="true"]', result);
    const pick = $('[data-pick] button', result);
    if (err) err.focus();
    else if (pick) pick.focus();
    // preventScroll: keep the camera in view; the USB QR scanner still types into the box.
    else if (focusScan && scanInput) scanInput.focus({ preventScroll: true });
  }

  document.addEventListener('submit', async (e) => {
    const form = e.target.closest('form[data-desk]');
    if (!form || form.hasAttribute('data-fp-form')) return;
    e.preventDefault();
    if (pending) return;
    pending = true;
    try {
      const data = await post(form);
      if (form.hasAttribute('data-scan-form')) scanInput.value = '';
      show(data);
    } catch (err) {
      if (err.message !== 'navigated') showError('Couldn’t reach the gym app. Check that it is still running, then try again.');
    } finally {
      pending = false;
    }
  });

  function showError(text) {
    result.innerHTML = '';
    const box = document.createElement('div');
    box.className = 'notice notice-error';
    box.setAttribute('role', 'alert');
    box.textContent = text;
    result.appendChild(box);
  }

  // ----- Fingerprint ------------------------------------------------------------------
  const fpForm = $('[data-fp-form]');
  const fpStatus = $('[data-fp-status]');
  const fpButton = $('[data-fp-button]');
  const autoWrap = $('[data-fp-auto-wrap]');
  const auto = $('[data-fp-auto]');
  let listening = false;

  if (fpForm) {
    if (autoWrap) autoWrap.hidden = false;
    fetch('/checkin/fingerprint/status', { headers: { Accept: 'application/json' } })
      .then((r) => r.json()).then((s) => { if (fpStatus && s.message) fpStatus.textContent = s.message; })
      .catch(() => {});

    const scanOnce = async () => {
      fpButton.disabled = true;
      fpStatus.textContent = 'Place a finger on the scanner…';
      try {
        const data = await post(fpForm);
        if (data.outcome === 'idle') {
          fpStatus.textContent = listening ? 'Listening for a finger…' : 'No finger was placed. Press “Scan finger” to try again.';
          return 'idle';
        }
        show(data, { focusScan: false });
        if (data.outcome === 'error') {
          fpStatus.textContent = data.message || 'Scanner problem.';
          return 'error';
        }
        fpStatus.textContent = listening ? 'Listening for a finger…' : 'Done. Press “Scan finger” for the next member.';
        return 'done';
      } catch (err) {
        if (err.message !== 'navigated') showError('Couldn’t reach the gym app. Check that it is still running, then try again.');
        return 'error';
      } finally {
        fpButton.disabled = false;
      }
    };

    fpForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!listening) await scanOnce();
    });

    if (auto) {
      auto.addEventListener('change', async () => {
        listening = auto.checked;
        fpButton.hidden = listening;
        while (listening) {
          const r = await scanOnce();
          if (r === 'error') { listening = false; auto.checked = false; fpButton.hidden = false; break; }
          // Give the member time to lift their finger before listening again.
          await new Promise((ok) => setTimeout(ok, r === 'done' ? 2500 : 300));
        }
        if (!auto.checked) fpStatus.textContent = 'Press the button, then place a finger on the scanner.';
      });
    }
  }

  // ----- Checked-in list (right side) ------------------------------------------------
  const ci = $('[data-ci]');
  let ciRange = ci ? ci.dataset.range : 'today';
  async function refreshList() {
    if (!ci) return;
    try {
      const res = await fetch(`/checkin/list?range=${encodeURIComponent(ciRange)}`, { headers: { Accept: 'application/json' }, credentials: 'same-origin' });
      if (!(res.headers.get('content-type') || '').includes('application/json')) return;
      const data = await res.json();
      $('[data-ci-list]', ci).innerHTML = data.html;
      $('[data-ci-count]', ci).textContent = data.count;
    } catch { /* try again on the next tick */ }
  }
  if (ci) {
    ci.addEventListener('click', (e) => {
      const a = e.target.closest('[data-ci-range]');
      if (!a) return;
      e.preventDefault();
      ciRange = a.dataset.ciRange;
      ci.querySelectorAll('[data-ci-range]').forEach((x) => (x === a ? x.setAttribute('aria-current', 'true') : x.removeAttribute('aria-current')));
      history.replaceState(null, '', `/checkin?range=${ciRange}`);
      refreshList();
    });
    // Other desks and phones check people in too: keep the list current.
    setInterval(() => { if (!document.hidden) refreshList(); }, 15000);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshList(); });
  }

  /** Check a code read by the camera (QR card). */
  async function submitCode(code) {
    const form = $('[data-scan-form]');
    if (pending || !form) return false;
    pending = true;
    try {
      const fd = new FormData(form);
      fd.set('code', code);
      const res = await fetch(form.action, { method: 'POST', headers: { 'X-Requested-With': 'fetch', Accept: 'application/json' }, body: new URLSearchParams(fd), credentials: 'same-origin' });
      if (!(res.headers.get('content-type') || '').includes('application/json')) { window.location.assign('/checkin'); return false; }
      show(await res.json());
      return true;
    } catch {
      showError('Couldn’t reach the gym app. Check that it is still running, then try again.');
      return false;
    } finally { pending = false; }
  }

  // ----- Shared with desk-camera.js ----------------------------------------------------------
  // "Search by name instead" after a face isn't recognised: the manual fallback.
  document.addEventListener('click', (e) => {
    const a = e.target.closest('[data-focus-search]');
    if (!a || !scanInput) return;
    e.preventDefault();
    scanInput.focus();
    scanInput.select();
  });
  window.srfDesk = { show, showError, submitCode, refreshList, busy: () => pending };
})();
