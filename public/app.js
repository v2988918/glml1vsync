/* Gacha Life Web — app shell: boots the original SWF in Ruffle, then wires
   the toolbars, phone-friendly typing tray, Text Studio and PNG export. */
(() => {
  'use strict';

  /* ---------- tiny helpers ---------- */
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const pad2 = (n) => String(n).padStart(2, '0');
  const STORE_PREFIX = 'gachaweb.';
  const store = {
    get(key, fallback) {
      try { const raw = localStorage.getItem(STORE_PREFIX + key); return raw == null ? fallback : JSON.parse(raw); }
      catch { return fallback; }
    },
    set(key, value) { try { localStorage.setItem(STORE_PREFIX + key, JSON.stringify(value)); } catch { /* private mode / full */ } },
  };
  const isCoarse = () => { try { return window.matchMedia('(pointer: coarse)').matches; } catch { return false; } };

  /* ---------- elements ---------- */
  const app = $('#app'), stage = $('#stage'), gameFrame = $('#gameFrame'), playerHost = $('#playerHost'), overlay = $('#overlay');
  const startOverlay = $('#startOverlay'), progressFill = $('#progressFill'), startStatus = $('#startStatus'), btnStart = $('#btnStart'), btnStartLabel = $('#btnStartLabel');
  const statusDot = $('#statusDot'), statusLabel = $('#statusLabel');
  const btnSound = $('#btnSound'), soundUse = $('#soundUse'), btnFocus = $('#btnFocus'), btnFocusExit = $('#btnFocusExit');
  const btnHelp = $('#btnHelp'), helpDlg = $('#helpDlg'), btnHelpClose = $('#btnHelpClose');
  const btnType = $('#btnType'), btnText = $('#btnText'), btnShot = $('#btnShot'), btnFull = $('#btnFull'), fullLabel = $('#fullLabel');
  const typeTray = $('#typeTray'), textPanel = $('#textPanel'), toastEl = $('#toast');
  const btnChars = $('#btnChars'), charPanel = $('#charPanel');
  const rotateHint = $('#rotateHint'), btnRotateDismiss = $('#btnRotateDismiss');

  /* ---------- state shared with later sections ---------- */
  const state = { muted: store.get('muted', false) === true };
  let player = null, inst = null, ready = false, started = false, failed = false;
  let pollTimer = 0, metaAt = 0, dataLoaded = false;
  let sheet = '';
  let onFrameResize = null, onSheetChange = null, onStart = null;
  const SW = 850, SH = 500;
  let frameW = 850, frameH = 500;

  /* ---------- status + toast ---------- */
  let toastTimer = 0;
  function toast(msg, ms = 2400) {
    toastEl.textContent = msg;
    toastEl.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove('show'), ms);
  }
  function setStatus(label, mode) {
    statusLabel.textContent = label;
    statusDot.classList.toggle('ready', mode === 'ready');
    statusDot.classList.toggle('error', mode === 'error');
  }
  function setProgress(ratio) {
    progressFill.style.width = Math.round(clamp(ratio, 0, 1) * 100) + '%';
  }

  /* ---------- game focus helper ---------- */
  function focusGame() {
    if (!player) return;
    try { player.focus({ preventScroll: true }); } catch { /* ignore */ }
  }

  /* ---------- sound ---------- */
  function applySound() {
    if (inst) { try { inst.volume = state.muted ? 0 : 1; } catch { /* ignore */ } }
    btnSound.setAttribute('aria-pressed', String(state.muted));
    const label = state.muted ? 'Unmute sound' : 'Mute sound';
    btnSound.setAttribute('aria-label', label);
    btnSound.title = label;
    soundUse.setAttribute('href', state.muted ? '#i-mute' : '#i-sound');
  }

  /* ---------- Ruffle boot ---------- */
  function fail(msg, err) {
    if (failed) return;
    failed = true;
    clearInterval(pollTimer);
    if (err) console.error('[GachaLifeWeb]', err);
    setStatus('Could not start', 'error');
    startStatus.textContent = msg;
    btnStart.disabled = false;
    btnStart.classList.remove('is-ready');
    btnStart.classList.add('is-error');
    btnStartLabel.textContent = 'Try again';
    setProgress(1);
  }

  function markReady() {
    if (ready || failed) return;
    ready = true;
    clearInterval(pollTimer);
    setProgress(1);
    startStatus.textContent = 'Ready! Tap Start to play.';
    btnStart.disabled = false;
    btnStart.classList.add('is-ready');
    btnStartLabel.textContent = 'Start playing';
    setStatus('Ready — tap Start', 'ready');
  }

  function poll() {
    if (!player || !inst || ready || failed) return;
    let hasMeta = false, pct = 0;
    try { hasMeta = !!player.metadata; } catch { /* ignore */ }
    try { const v = player.PercentLoaded ? player.PercentLoaded() : 0; if (Number.isFinite(v)) pct = v; } catch { /* ignore */ }
    if (hasMeta) {
      if (!metaAt) metaAt = Date.now();
      const shown = pct >= 100 ? 1 : clamp(pct / 100, 0.55, 0.97);
      setProgress(shown);
      startStatus.textContent = pct < 100 ? 'Unpacking the game… ' + Math.round(pct) + '%' : 'Starting the game…';
      setStatus('Unpacking the game…', '');
      if (pct >= 100 || dataLoaded || Date.now() - metaAt > 2500) markReady();
    } else {
      setProgress(0.12 + Math.min(0.35, (pct / 100) * 0.4));
      startStatus.textContent = 'Downloading the game (about 92 MB, one time)…';
      setStatus('Loading the game…', '');
    }
  }

  /* ---------- keep the 92 MB game file on the device ----------
     sw.js stores game/GachaLife.swf in the browser's Cache Storage the first time it is downloaded
     and serves every later visit from there, so the big download really only happens once. It has
     to be in charge before Ruffle loads the SWF, so wait (briefly) for it to control this page.
     Without service workers (plain http, some embedded browsers) the game just loads as before. */
  function ensureGameCache() {
    try {
      if (!('serviceWorker' in navigator) || !window.isSecureContext) return Promise.resolve(false);
    } catch { return Promise.resolve(false); }
    const sw = navigator.serviceWorker;
    if (sw.controller) return Promise.resolve(true);
    return new Promise((resolve) => {
      let settled = false;
      const finish = (ok) => { if (!settled) { settled = true; clearTimeout(timer); resolve(ok); } };
      const timer = setTimeout(() => finish(!!sw.controller), 4000);
      sw.addEventListener('controllerchange', () => finish(true), { once: true });
      sw.register('sw.js').catch(() => finish(false));
    });
  }

  function boot() {
    const R = window.RufflePlayer;
    if (!R || typeof R.newest !== 'function' || !R.newest()) {
      fail('This browser could not start the Flash player. Please open this page in a current Chrome, Edge, Firefox or Safari.');
      return;
    }
    R.config = {
      publicPath: 'ruffle/',
      autoplay: 'auto',
      unmuteOverlay: 'hidden',
      contextMenu: 'off',
      showSwfDownload: false,
      fullscreenEnabled: true,
      letterbox: 'on',
      quality: 'high',
      warnOnUnsupportedContent: false,
      splashScreen: false,
      logLevel: 'error',
    };
    let p = null;
    try {
      p = R.newest().createPlayer();
      p.id = 'game';
      p.setAttribute('aria-label', 'Gacha Life game screen');
      playerHost.appendChild(p);
      player = p;
      inst = p.ruffle();
      installIosSoftKeyboard(p);
    } catch (e) { fail('The game player could not be created in this browser.', e); return; }
    p.addEventListener('loadedmetadata', poll);
    p.addEventListener('loadeddata', () => { dataLoaded = true; poll(); });
    Promise.resolve()
      .then(ensureGameCache)
      // second argument true = allowScriptAccess "samedomain" (this page's own origin only): needed for
      // the live co-op bridge inside the SWF (ExternalInterface) and nothing else can use it.
      // ?v=2 only busts the old 1-day browser cache for the SWF; Ruffle's save key uses the path, not the query.
      .then(() => inst.load({ url: 'game/GachaLife.swf?v=2' }, true))
      .then(poll)
      .catch((e) => fail('The game file could not be loaded. Check your connection, then try again.', e));
    pollTimer = setInterval(poll, 200);
    applySound();
  }

  function hideStart() {
    startOverlay.classList.add('hide');
    setTimeout(() => { startOverlay.hidden = true; }, 520);
  }

  function startGame() {
    if (failed) { location.reload(); return; }
    if (!ready || started) return;
    started = true;
    try { inst.volume = state.muted ? 0 : 1; } catch { /* ignore */ }
    try { player.play(); } catch { /* ignore */ }
    hideStart();
    setStatus(state.muted ? 'Playing — sound muted' : 'Playing', 'ready');
    window.dispatchEvent(new CustomEvent('gachaweb:start'));
    setTimeout(() => { focusGame(); syncPhoneBtn(); }, 80);
    if (onStart) onStart();
    maybeShowRotateHint();
  }
  btnStart.addEventListener('click', startGame);

  /* ---------- restarting the game in place ----------
     Note: Ruffle keeps the game's save in memory for the whole life of the page, so restarting the
     player alone does NOT make the game read a save that was replaced underneath it (co-op therefore
     reloads the whole page for that — see coop.js). This only restarts the game from its intro. */
  let reloadCount = 0;
  function reloadGame() {
    if (!inst || !started || failed) return Promise.resolve(false);
    reloadCount++;
    try { inst.volume = state.muted ? 0 : 1; } catch { /* ignore */ }
    return Promise.resolve()
      .then(() => inst.reload())
      .then(() => {
        try { inst.volume = state.muted ? 0 : 1; } catch { /* ignore */ }
        try { player.play(); } catch { /* ignore */ }
        setTimeout(() => { focusGame(); syncPhoneBtn(); }, 80);
        return true;
      })
      .catch((e) => { console.error('[GachaLifeWeb] reload failed', e); return false; });
  }

  /* ---------- layout: 850 × 500 stage fitted into the stage area ---------- */
  function fitFrame() {
    const cs = getComputedStyle(stage);
    const availW = stage.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
    const availH = stage.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
    if (availW <= 0 || availH <= 0) return;
    const s = Math.min(availW / SW, availH / SH);
    const w = Math.max(160, Math.floor(SW * s)), h = Math.max(94, Math.round(SH * s));
    if (w === frameW && h === frameH) return;
    frameW = w; frameH = h;
    if (isFullscreenOnFrame()) return; // fullscreen CSS takes over
    gameFrame.style.width = w + 'px';
    gameFrame.style.height = h + 'px';
    if (onFrameResize) onFrameResize();
  }
  function refreshFrameSize() {
    if (isFullscreenOnFrame()) {
      const w = Math.max(160, Math.round(gameFrame.clientWidth)), h = Math.max(94, Math.round(gameFrame.clientHeight));
      frameW = w; frameH = h;
    } else {
      frameW = 0; frameH = 0; // force fitFrame to write sizes
      fitFrame();
      return;
    }
    if (onFrameResize) onFrameResize();
  }

  /* ---------- sheets (typing tray / Text Studio) ---------- */
  function setSheet(next) {
    if (next === sheet) next = '';
    const prev = sheet;
    sheet = next;
    app.dataset.sheet = sheet;
    typeTray.hidden = sheet !== 'type';
    textPanel.hidden = sheet !== 'text';
    if (charPanel) charPanel.hidden = sheet !== 'chars';
    btnType.setAttribute('aria-expanded', String(sheet === 'type'));
    btnText.setAttribute('aria-expanded', String(sheet === 'text'));
    btnText.classList.toggle('is-on', sheet === 'text');
    if (btnChars) { btnChars.setAttribute('aria-expanded', String(sheet === 'chars')); btnChars.classList.toggle('is-on', sheet === 'chars'); }
    if (onSheetChange) onSheetChange(sheet, prev);
    window.dispatchEvent(new CustomEvent('gachaweb:sheet', { detail: { sheet, prev } }));
    if (!sheet) setTimeout(focusGame, 40);
  }
  btnType.addEventListener('click', () => { if (typeof isPointerEcho === 'function' && isPointerEcho()) return; setSheet('type'); });
  /* Opening the tray must not blur the game either (the phone keyboard may be up). */
  btnType.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    e.preventDefault();
    if (typeof markPointer === 'function') markPointer();
    setSheet(sheet === 'type' ? '' : 'type');
    fitFrame();
  }, true);
  btnText.addEventListener('click', () => setSheet('text'));
  if (btnChars) btnChars.addEventListener('click', () => setSheet('chars'));
  $$('[data-close-sheet]').forEach((b) => b.addEventListener('click', () => setSheet('')));

  /* ---------- top bar ---------- */
  btnSound.addEventListener('click', () => {
    state.muted = !state.muted;
    store.set('muted', state.muted);
    applySound();
    setStatus(started ? (state.muted ? 'Playing — sound muted' : 'Playing') : statusLabel.textContent, ready ? 'ready' : '');
    toast(state.muted ? 'Sound off' : 'Sound on', 1300);
  });
  btnFocus.addEventListener('click', () => { app.dataset.focus = 'on'; toast('Focus mode — tap Tools to bring the bars back', 2000); });
  btnFocusExit.addEventListener('click', () => { app.dataset.focus = 'off'; });
  function openHelp() { if (typeof helpDlg.showModal === 'function') { try { helpDlg.showModal(); return; } catch { /* ignore */ } } helpDlg.setAttribute('open', ''); }
  function closeHelp() { if (typeof helpDlg.close === 'function') { try { helpDlg.close(); return; } catch { /* ignore */ } } helpDlg.removeAttribute('open'); }
  btnHelp.addEventListener('click', openHelp);
  btnHelpClose.addEventListener('click', closeHelp);
  helpDlg.addEventListener('click', (e) => { if (e.target === helpDlg) closeHelp(); });

  /* ---------- fullscreen (the whole game frame, so overlay text stays visible) ---------- */
  function fsElement() { return document.fullscreenElement || document.webkitFullscreenElement || null; }
  function isFullscreenOnFrame() { return fsElement() === gameFrame; }
  function syncFullscreen() {
    const f = isFullscreenOnFrame();
    fullLabel.textContent = f ? 'Exit full' : 'Fullscreen';
    btnFull.classList.toggle('is-on', f);
    refreshFrameSize();
  }
  document.addEventListener('fullscreenchange', syncFullscreen);
  document.addEventListener('webkitfullscreenchange', syncFullscreen);
  async function toggleFullscreen() {
    try {
      const cur = fsElement();
      if (cur) {
        if (document.exitFullscreen) await document.exitFullscreen();
        else if (document.webkitExitFullscreen) document.webkitExitFullscreen();
        return;
      }
      const req = gameFrame.requestFullscreen || gameFrame.webkitRequestFullscreen;
      if (req) await req.call(gameFrame);
      else if (inst && inst.setFullscreen) await inst.setFullscreen(true);
    } catch (e) {
      try { if (inst && inst.setFullscreen) await inst.setFullscreen(!inst.isFullscreen); else toast('Fullscreen is not available here'); }
      catch { toast('Fullscreen is not available here'); }
    }
  }
  btnFull.addEventListener('click', toggleFullscreen);
  btnShot.addEventListener('click', () => { if (typeof exportPng === 'function') exportPng(); });

  /* ---------- rotate hint (small touch screens in portrait) ---------- */
  function maybeShowRotateHint() {
    if (!isCoarse() || !started) { rotateHint.hidden = true; return; }
    let dismissed = false;
    try { dismissed = sessionStorage.getItem('gachaweb.rotateDismissed') === '1'; } catch { /* ignore */ }
    const portrait = window.innerHeight > window.innerWidth;
    rotateHint.hidden = dismissed || !portrait || window.innerWidth > 700;
  }
  btnRotateDismiss.addEventListener('click', () => {
    rotateHint.hidden = true;
    try { sessionStorage.setItem('gachaweb.rotateDismissed', '1'); } catch { /* ignore */ }
  });
  window.addEventListener('resize', maybeShowRotateHint);
  window.addEventListener('orientationchange', () => setTimeout(maybeShowRotateHint, 150));

  /* ---------- soft keyboard offset + viewport resizing ---------- */
  function updateKbOffset() {
    const vv = window.visualViewport;
    const kb = vv ? Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop)) : 0;
    document.documentElement.style.setProperty('--kb', kb + 'px');
  }
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', updateKbOffset);
    window.visualViewport.addEventListener('scroll', updateKbOffset);
  }
  window.addEventListener('resize', () => { updateKbOffset(); fitFrame(); });
  window.addEventListener('orientationchange', () => setTimeout(() => { updateKbOffset(); fitFrame(); }, 200));
  if (typeof ResizeObserver === 'function') {
    const ro = new ResizeObserver(() => fitFrame());
    ro.observe(stage);
    const ro2 = new ResizeObserver(() => { if (isFullscreenOnFrame()) refreshFrameSize(); });
    ro2.observe(gameFrame);
  }

  /* ================= Typing tray (game chat + phone keyboard) ================= */
  const btnPhoneKeys = $('#btnPhoneKeys'), btnKbToggle = $('#btnKbToggle'), kb = $('#kb'), kbRows = $('#kbRows'), kbModeBtn = $('#kbMode'), kbEnterBtn = $('#kbEnter'), typeNote = $('#typeNote');
  const DEFAULT_TYPE_NOTE = typeNote.innerHTML;

  /* Ruffle keeps its keyboard focus on two elements inside its shadow root:
     #container (normal play) and #virtual-keyboard (an invisible text input that
     Ruffle focuses when the game wants the phone's keyboard — that is what opens the
     soft keyboard on a real phone). If DOM focus leaves BOTH, the game drops its
     text-field focus, so tray buttons must never steal focus from them. */
  function ruffleVk() { const sr = player && player.shadowRoot; return sr ? sr.getElementById('virtual-keyboard') : null; }
  function insideRuffle() {
    const sr = player && player.shadowRoot;
    if (!sr) return false;
    const a = sr.activeElement;
    return a === sr.getElementById('container') || a === ruffleVk() || document.activeElement === player;
  }
  function isPhoneKeysOn() { const sr = player && player.shadowRoot; const vk = ruffleVk(); return !!(sr && vk && sr.activeElement === vk); }

  /* ---- iOS: the phone keyboard only stays up when an input is focused from the end of a tap ----
     Ruffle opens the phone keyboard by focusing its hidden input (#virtual-keyboard) inside its
     pointerdown handler. iOS Safari only keeps the keyboard up when focus() runs from a touchend /
     click handler, so on iOS it flashes up and drops again (Ruffle issues #23509, #23680).
     Ruffle's player object is private inside its bundle, so hook the one DOM call it makes to open the
     keyboard: focus() on that hidden input. Outside the end of a tap we only remember the request and
     focus the input for real when the finger lifts; the game keeps its own text-field focus meanwhile. */
  const IS_IOS = /iP(hone|ad|od)/.test(navigator.platform || '') || (/Mac/i.test(navigator.platform || '') && navigator.maxTouchPoints > 1);
  const softKeys = { ios: IS_IOS, want: false, pending: false };
  function installIosSoftKeyboard(p) {
    if (!IS_IOS) return;
    const realFocus = HTMLElement.prototype.focus;
    let inGesture = false;
    // 16px keeps iOS Safari from zooming the page in when the hidden input takes focus
    try {
      const sr = p.shadowRoot;
      if (sr) { const st = document.createElement('style'); st.textContent = '#virtual-keyboard{font-size:16px !important;}'; sr.appendChild(st); }
    } catch { /* ignore */ }
    const doFocus = (el, opts) => { try { realFocus.call(el, opts); } catch { realFocus.call(el); } };
    HTMLElement.prototype.focus = function (opts) {
      const sr = p.shadowRoot;
      let mine = false;
      if (!inGesture && sr) { try { mine = this.getRootNode && this.getRootNode() === sr; } catch { /* ignore */ } }
      if (mine) {
        if (this.id === 'virtual-keyboard') {
          // not the end of a tap yet: remember and wait for touchend / click
          softKeys.want = true; softKeys.pending = true;
          return;
        }
        // Ruffle moved focus elsewhere inside the player (field closed): drop any waiting request
        softKeys.want = false; softKeys.pending = false;
      }
      return doFocus(this, opts);
    };
    const flush = () => {
      if (inGesture) return;
      inGesture = true;
      try {
        const sr = p.shadowRoot, el = ruffleVk(), box = sr && sr.getElementById('container');
        if (el && sr && softKeys.pending && softKeys.want) {
          softKeys.pending = false; softKeys.want = false;
          // iOS ignores focus() on the input that already has focus; park focus on Ruffle's container first
          // (Ruffle treats focus moving inside its own player as "still focused", so the game's caret stays)
          if (sr.activeElement === el && box) doFocus(box, { preventScroll: true });
          doFocus(el, { preventScroll: true });
        }
      } finally { inGesture = false; }
    };
    window.addEventListener('touchend', flush, true);
    window.addEventListener('touchcancel', flush, true);
    window.addEventListener('click', flush, true);
  }

  /* Dispatch a key to the Ruffle player the same way Ruffle's own virtual keyboard does. */
  function sendKey(key) {
    if (!player || !started) { toast('Tap Start to open the game first', 1600); return; }
    if (!insideRuffle()) focusGame();
    const code = key === ' ' ? 'Space' : key;
    const keyCode = key === 'Enter' ? 13 : key === 'Backspace' ? 8 : key === 'Tab' ? 9 : key === 'Escape' ? 27
      : key === 'ArrowLeft' ? 37 : key === 'ArrowUp' ? 38 : key === 'ArrowRight' ? 39 : key === 'ArrowDown' ? 40 : key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0;
    const init = { key, code, keyCode, which: keyCode, bubbles: true, cancelable: true, composed: true };
    try {
      player.dispatchEvent(new KeyboardEvent('keydown', init));
      player.dispatchEvent(new KeyboardEvent('keyup', init));
    } catch (e) {
      player.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
      player.dispatchEvent(new KeyboardEvent('keyup', { key, bubbles: true }));
    }
  }

  /* ---- the phone's own keyboard, through Ruffle's built-in invisible input ---- */
  const NOTE_PHONE_ON = 'Your phone keyboard is open \u2014 just type on it. <strong>Enter</strong> saves in the game. Tap <strong>Phone keyboard</strong> again to close it.';
  const NOTE_PHONE_OFF = 'Tap the game\u2019s white text box first \u2014 your phone keyboard opens by itself. If it doesn\u2019t, tap <strong>Phone keyboard</strong>; or use the keys below. <strong>Enter</strong> saves in the game.';
  function syncPhoneBtn() {
    const on = isPhoneKeysOn();
    btnPhoneKeys.setAttribute('aria-pressed', String(on));
    typeNote.innerHTML = on ? NOTE_PHONE_ON : (started ? NOTE_PHONE_OFF : DEFAULT_TYPE_NOTE);
    // co-op: a shared-save reload that was held back while typing can go ahead now
    if (!on) { try { const C = window.GachaCoop; if (C && C.typingEnded) C.typingEnded(); } catch { /* ignore */ } }
  }
  function togglePhoneKeys() {
    if (!player || !started) { toast('Tap Start to open the game first', 1600); return; }
    const sr = player.shadowRoot, vk = ruffleVk();
    if (!vk) { toast('The phone keyboard is not available here', 1600); return; }
    try {
      if (isPhoneKeysOn()) sr.getElementById('container').focus({ preventScroll: true });
      else vk.focus({ preventScroll: true }); // opens the soft keyboard if the game's text box has the cursor
    } catch { /* ignore */ }
    setTimeout(syncPhoneBtn, 30);
  }
  document.addEventListener('focusin', syncPhoneBtn, true);
  document.addEventListener('focusout', () => setTimeout(syncPhoneBtn, 0), true);

  /* ---- built-in on-screen keyboard ---- */
  const KB_ROWS = {
    abc: [
      ['q', 'w', 'e', 'r', 't', 'y', 'u', 'i', 'o', 'p'],
      ['a', 's', 'd', 'f', 'g', 'h', 'j', 'k', 'l'],
      ['shift', 'z', 'x', 'c', 'v', 'b', 'n', 'm', 'back'],
    ],
    sym: [
      ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0'],
      ['-', '_', '/', ':', ';', '(', ')', '$', '&', '@'],
      ['!', "'", '#', '%', '+', '=', '*', 'back'],
    ],
  };
  let kbModeName = 'abc', kbShift = false;
  const isLetter = (k) => k.length === 1 && k >= 'a' && k <= 'z';

  function buildKeyboard() {
    kbRows.innerHTML = '';
    KB_ROWS[kbModeName].forEach((row) => {
      const r = document.createElement('div');
      r.className = 'kb-row';
      row.forEach((k) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'kbtn';
        b.tabIndex = -1;
        b.dataset.k = k;
        if (k === 'shift') {
          b.classList.add('kbtn--fn');
          b.innerHTML = '<svg class="ico"><use href="#i-shift"></use></svg>';
          b.setAttribute('aria-label', 'Shift');
          b.setAttribute('aria-pressed', String(kbShift));
          b.classList.toggle('pressed', kbShift);
        } else if (k === 'back') {
          b.classList.add('kbtn--fn');
          b.innerHTML = '<svg class="ico"><use href="#i-backspace"></use></svg>';
          b.setAttribute('aria-label', 'Backspace');
        } else {
          b.textContent = kbShift && isLetter(k) ? k.toUpperCase() : k;
        }
        r.appendChild(b);
      });
      kbRows.appendChild(r);
    });
  }
  function applyShift() {
    $$('.kbtn', kbRows).forEach((b) => {
      const k = b.dataset.k;
      if (k === 'shift') { b.setAttribute('aria-pressed', String(kbShift)); b.classList.toggle('pressed', kbShift); }
      else if (isLetter(k)) b.textContent = kbShift ? k.toUpperCase() : k;
    });
  }
  function setKbOpen(open) {
    kb.hidden = !open;
    btnKbToggle.setAttribute('aria-expanded', String(open));
    btnKbToggle.textContent = open ? 'Hide on-screen keys' : 'Show on-screen keys';
  }
  function pressKbKey(b) {
    const k = b.dataset.k;
    if (k === 'shift') { kbShift = !kbShift; applyShift(); return; }
    if (k === 'back') { sendKey('Backspace'); }
    else {
      sendKey(kbShift && isLetter(k) ? k.toUpperCase() : k);
      if (kbShift && isLetter(k)) { kbShift = false; applyShift(); }
    }
    b.classList.add('pressed');
    setTimeout(() => b.classList.remove('pressed'), 110);
    try { if (navigator.vibrate) navigator.vibrate(6); } catch { /* ignore */ }
  }
  function activateTrayControl(b) {
    if (!b) return;
    if (b === btnPhoneKeys) { togglePhoneKeys(); return; }
    if (b === btnKbToggle) { setKbOpen(kb.hidden); return; }
    if (b === kbModeBtn) {
      kbModeName = kbModeName === 'abc' ? 'sym' : 'abc';
      kbShift = false;
      kbModeBtn.textContent = kbModeName === 'abc' ? '?123' : 'ABC';
      buildKeyboard();
      return;
    }
    if (b === kbEnterBtn) { sendKey('Enter'); b.classList.add('pressed'); setTimeout(() => b.classList.remove('pressed'), 110); return; }
    if (b.classList.contains('kbtn')) { pressKbKey(b); return; }
    const dk = b.getAttribute('data-key');
    if (dk !== null) { sendKey(dk); b.classList.add('pressed'); setTimeout(() => b.classList.remove('pressed'), 110); }
  }

  /* Taps are handled on pointerdown and the default is cancelled, so the browser never
     moves focus to the button — the game keeps the cursor and the phone keyboard stays up.
     Keyboard / assistive clicks (which have no pointerdown) still go through `click`. */
  let trayPointerTs = -1e9;
  function isPointerEcho() { return performance.now() - trayPointerTs < 700; }
  function markPointer() { trayPointerTs = performance.now(); }
  typeTray.addEventListener('pointerdown', (e) => {
    const t = e.target instanceof Element ? e.target : null;
    if (!t) return;
    if (t.closest('[data-close-sheet]')) return; // Done: allowed to close the tray and the keyboard
    if (e.pointerType === 'mouse' && e.button !== 0) return; // let right/middle click behave normally
    e.preventDefault();
    const b = t.closest('button');
    if (b) { trayPointerTs = performance.now(); activateTrayControl(b); }
  }, true);
  const onTrayClick = (fn) => (e) => { if (!isPointerEcho()) fn(e); };
  kbRows.addEventListener('click', onTrayClick((e) => activateTrayControl(e.target.closest('.kbtn'))));
  kbModeBtn.addEventListener('click', onTrayClick(() => activateTrayControl(kbModeBtn)));
  kbEnterBtn.addEventListener('click', onTrayClick(() => activateTrayControl(kbEnterBtn)));
  btnPhoneKeys.addEventListener('click', onTrayClick(() => activateTrayControl(btnPhoneKeys)));
  btnKbToggle.addEventListener('click', onTrayClick(() => activateTrayControl(btnKbToggle)));
  /* quick keys: Enter/Save, Delete, Space, arrows, Tab, Esc */
  $$('[data-key]', typeTray).forEach((b) => b.addEventListener('click', onTrayClick(() => activateTrayControl(b))));
  buildKeyboard();

  let kbAutoShown = false;
  function typingOnSheet(open) {
    if (open) {
      if (isCoarse() && !kbAutoShown) { kbAutoShown = true; setKbOpen(true); }
    }
    syncPhoneBtn();
  }
  /* ================= Text Studio (overlay text on the game) ================= */
  const FONT_STACKS = {
    rounded: '"Arial Rounded MT Bold", "Baloo 2", "Varela Round", "Hiragino Maru Gothic ProN", "Trebuchet MS", "Segoe UI", system-ui, sans-serif',
    cute: '"Comic Sans MS", "Chalkboard SE", "Comic Neue", "Segoe Print", "Marker Felt", cursive',
    impact: 'Impact, Haettenschweiler, "Arial Black", "Franklin Gothic Heavy", Anton, sans-serif',
    clean: '"Segoe UI", Roboto, "Helvetica Neue", Arial, "Noto Sans", sans-serif',
    serif: 'Georgia, "Times New Roman", "Book Antiqua", "Noto Serif", serif',
    marker: '"Marker Felt", "Segoe Print", "Comic Sans MS", "Bradley Hand", "Chalkboard SE", cursive',
    mono: '"Cascadia Mono", "Courier New", Consolas, "Roboto Mono", "Liberation Mono", monospace',
  };
  const SWATCHES = ['#ffffff', '#ffe08a', '#ffd166', '#ff9f43', '#ff7cc0', '#ff5d8f', '#ff6b8a', '#c084fc', '#9b7bff', '#6ea8ff', '#4fd6b0', '#3ddc97', '#f4e6c8', '#c9b8ff', '#2a1a5e', '#111111'];
  const STUDIO_KEY = 'textItems';
  const snap = (v, list) => (list.includes(v) ? v : list[0]);
  const num = (v, d, a, b) => { const n = Number(v); return Number.isFinite(n) ? clamp(n, a, b) : d; };
  const normHex = (c, d = '#ffffff') => (typeof c === 'string' && /^#[0-9a-fA-F]{6}$/.test(c) ? c.toLowerCase() : d);
  const hexToRgba = (hex, a) => {
    const h = normHex(hex).slice(1);
    return `rgba(${parseInt(h.slice(0, 2), 16)},${parseInt(h.slice(2, 4), 16)},${parseInt(h.slice(4, 6), 16)},${clamp(a, 0, 1)})`;
  };

  function makeItem(o = {}) {
    return {
      id: o.id && typeof o.id === 'string' ? o.id : 'tx' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      text: typeof o.text === 'string' ? o.text.slice(0, 240) : 'Your text here',
      font: snap(o.font, Object.keys(FONT_STACKS)),
      size: num(o.size, 40, 14, 110),
      color: normHex(o.color, '#ffffff'),
      align: ['left', 'center', 'right'].includes(o.align) ? o.align : 'center',
      bold: o.bold !== false,
      italic: o.italic === true,
      opacity: num(o.opacity, 100, 20, 100),
      strokeOn: o.strokeOn !== false,
      strokeColor: normHex(o.strokeColor, '#24164d'),
      strokeWidth: num(o.strokeWidth, 3, 1, 8),
      shadow: o.shadow !== false,
      bgOn: o.bgOn === true,
      bgColor: normHex(o.bgColor, '#ffffff'),
      bgOpacity: num(o.bgOpacity, 92, 20, 100),
      rot: num(o.rot, 0, -45, 45),
      x: num(o.x, 0.5, 0.02, 0.98),
      y: num(o.y, 0.3, 0.04, 0.96),
      hidden: o.hidden === true,
    };
  }
  function loadItems() {
    const raw = store.get(STUDIO_KEY, []);
    return Array.isArray(raw) ? raw.filter((r) => r && typeof r === 'object').map(makeItem) : [];
  }
  let items = loadItems();
  let selectedId = items.length ? items[items.length - 1].id : null;
  function save() { store.set(STUDIO_KEY, items); }
  const sel = () => items.find((i) => i.id === selectedId) || null;

  const tiText = $('#tiText'), tiFont = $('#tiFont'), tiSize = $('#tiSize'), tiSizeOut = $('#tiSizeOut');
  const tiSwatches = $('#tiSwatches'), tiAlign = $('#tiAlign'), tiBold = $('#tiBold'), tiItalic = $('#tiItalic');
  const tiOpacity = $('#tiOpacity'), tiOpacityOut = $('#tiOpacityOut');
  const tiStrokeOn = $('#tiStrokeOn'), tiStrokeColor = $('#tiStrokeColor'), tiStrokeWidth = $('#tiStrokeWidth'), tiStrokeWidthOut = $('#tiStrokeWidthOut'), tiShadow = $('#tiShadow');
  const tiBgOn = $('#tiBgOn'), tiBgColor = $('#tiBgColor'), tiBgOpacity = $('#tiBgOpacity'), tiBgOpacityOut = $('#tiBgOpacityOut');
  const tiRot = $('#tiRot'), tiRotOut = $('#tiRotOut');
  const tiDuplicate = $('#tiDuplicate'), tiCenter = $('#tiCenter'), tiDelete = $('#tiDelete'), btnAddText = $('#btnAddText');
  const tsLayers = $('#tsLayers'), tsEmpty = $('#tsEmpty'), tsEditor = $('#tsEditor'), tsBody = textPanel.querySelector('.sheet-body');

  /* ---- overlay rendering ---- */
  function renderOverlay() {
    overlay.innerHTML = '';
    const k = frameW / SW; // CSS px per stage unit (stage is 850 × 500)
    items.forEach((it) => {
      const node = document.createElement('div');
      node.className = 'text-item' + (it.id === selectedId && sheet === 'text' ? ' selected' : '');
      node.dataset.id = it.id;
      if (it.hidden) node.style.display = 'none';
      node.style.left = (it.x * 100).toFixed(3) + '%';
      node.style.top = (it.y * 100).toFixed(3) + '%';
      node.style.opacity = String(it.opacity / 100);
      node.style.transform = 'translate(-50%, -50%)';
      const fontPx = Math.max(8, it.size * k);
      const box = document.createElement('span');
      box.className = 'ti-box';
      const tx = document.createElement('span');
      tx.className = 'ti-text';
      tx.textContent = it.text.trim().length ? it.text : ' ';
      tx.style.fontFamily = FONT_STACKS[it.font] || FONT_STACKS.rounded;
      tx.style.fontSize = fontPx.toFixed(2) + 'px';
      tx.style.fontWeight = it.bold ? '800' : '600';
      tx.style.fontStyle = it.italic ? 'italic' : 'normal';
      tx.style.color = it.color;
      tx.style.textAlign = it.align;
      tx.style.lineHeight = '1.22';
      tx.style.filter = it.shadow ? `drop-shadow(0 ${(fontPx * 0.07).toFixed(2)}px ${(fontPx * 0.12).toFixed(2)}px rgba(0,0,0,.55))` : 'none';
      if (it.strokeOn && it.strokeWidth > 0) {
        tx.style.webkitTextStrokeWidth = Math.max(0.5, it.strokeWidth * k).toFixed(2) + 'px';
        tx.style.webkitTextStrokeColor = it.strokeColor;
        tx.style.paintOrder = 'stroke fill';
      } else {
        tx.style.webkitTextStrokeWidth = '0px';
        tx.style.webkitTextStrokeColor = 'transparent';
      }
      box.appendChild(tx);
      if (it.bgOn) {
        box.style.background = hexToRgba(it.bgColor, it.bgOpacity / 100);
        box.style.padding = `${(fontPx * 0.3).toFixed(2)}px ${(fontPx * 0.7).toFixed(2)}px`;
        box.style.borderRadius = `${(fontPx * 0.95).toFixed(2)}px`;
      } else {
        box.style.background = 'transparent';
        box.style.padding = `${(fontPx * 0.1).toFixed(2)}px`;
        box.style.borderRadius = '0';
      }
      box.style.transform = `rotate(${it.rot}deg)`;
      node.appendChild(box);
      overlay.appendChild(node);
    });
  }

  /* ---- layers list ---- */
  function renderLayers() {
    tsLayers.hidden = items.length === 0;
    tsLayers.innerHTML = '';
    items.slice().reverse().forEach((it) => {
      const chip = document.createElement('div');
      chip.className = 'layer';
      chip.setAttribute('aria-pressed', String(it.id === selectedId));
      const nameBtn = document.createElement('button');
      nameBtn.type = 'button';
      nameBtn.className = 'layer-name';
      const label = (it.text || '').replace(/\s+/g, ' ').trim() || 'Empty text';
      nameBtn.textContent = label.length > 20 ? label.slice(0, 19) + '…' : label;
      nameBtn.title = 'Select "' + label + '"';
      nameBtn.addEventListener('click', () => select(it.id));
      const eye = document.createElement('button');
      eye.type = 'button';
      eye.className = 'layer-eye';
      eye.setAttribute('aria-pressed', String(!!it.hidden));
      eye.setAttribute('aria-label', (it.hidden ? 'Show text: ' : 'Hide text: ') + label);
      eye.title = it.hidden ? 'Show' : 'Hide';
      eye.innerHTML = `<svg class="ico"><use href="${it.hidden ? '#i-eye-off' : '#i-eye'}"></use></svg>`;
      eye.addEventListener('click', () => { it.hidden = !it.hidden; save(); renderLayers(); renderOverlay(); });
      chip.append(nameBtn, eye);
      tsLayers.appendChild(chip);
    });
  }

  /* ---- swatches ---- */
  SWATCHES.forEach((c) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'swatch';
    b.style.background = c;
    b.dataset.color = c;
    b.setAttribute('aria-label', 'Colour ' + c);
    b.setAttribute('aria-pressed', 'false');
    b.addEventListener('click', () => {
      const it = sel(); if (!it) return;
      it.color = c; save(); renderOverlay(); renderSwatches();
    });
    tiSwatches.appendChild(b);
  });
  function renderSwatches() {
    const it = sel();
    $$('.swatch', tiSwatches).forEach((b) => b.setAttribute('aria-pressed', String(!!it && b.dataset.color === it.color)));
  }

  /* ---- editor <-> model sync ---- */
  function select(id) {
    if (id && items.some((i) => i.id === id)) selectedId = id;
    else if (!items.some((i) => i.id === selectedId)) selectedId = items.length ? items[items.length - 1].id : null;
    renderOverlay(); renderLayers(); syncEditor();
  }
  function syncEditor() {
    const it = sel();
    tsEmpty.hidden = items.length > 0;
    tsEditor.hidden = !it;
    if (!it) return;
    tiText.value = it.text;
    tiFont.value = it.font;
    tiSize.value = String(it.size); tiSizeOut.textContent = String(it.size);
    tiOpacity.value = String(it.opacity); tiOpacityOut.textContent = it.opacity + '%';
    tiBold.setAttribute('aria-pressed', String(it.bold));
    tiItalic.setAttribute('aria-pressed', String(it.italic));
    $$('button', tiAlign).forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.align === it.align)));
    tiStrokeOn.checked = it.strokeOn;
    tiStrokeColor.value = it.strokeColor;
    tiStrokeWidth.value = String(it.strokeWidth); tiStrokeWidthOut.textContent = String(it.strokeWidth);
    tiShadow.checked = it.shadow;
    tiBgOn.checked = it.bgOn;
    tiBgColor.value = it.bgColor;
    tiBgOpacity.value = String(it.bgOpacity); tiBgOpacityOut.textContent = it.bgOpacity + '%';
    tiRot.value = String(it.rot); tiRotOut.textContent = it.rot + '°';
    renderSwatches();
  }
  function update(mut, opts = {}) {
    const it = sel(); if (!it) return;
    mut(it);
    save(); renderOverlay();
    if (opts.layers) renderLayers();
    if (opts.swatches) renderSwatches();
  }

  tiText.addEventListener('input', () => update((it) => { it.text = tiText.value; }, { layers: true }));
  tiFont.addEventListener('change', () => update((it) => { it.font = tiFont.value; }));
  tiSize.addEventListener('input', () => { tiSizeOut.textContent = tiSize.value; update((it) => { it.size = num(tiSize.value, 40, 14, 110); }); });
  tiOpacity.addEventListener('input', () => { tiOpacityOut.textContent = tiOpacity.value + '%'; update((it) => { it.opacity = num(tiOpacity.value, 100, 20, 100); }); });
  tiBold.addEventListener('click', () => { const it = sel(); if (!it) return; update((cur) => { cur.bold = !cur.bold; }); tiBold.setAttribute('aria-pressed', String(it.bold)); });
  tiItalic.addEventListener('click', () => { const it = sel(); if (!it) return; update((cur) => { cur.italic = !cur.italic; }); tiItalic.setAttribute('aria-pressed', String(it.italic)); });
  $$('button', tiAlign).forEach((b) => b.addEventListener('click', () => {
    update((it) => { it.align = b.dataset.align; });
    $$('button', tiAlign).forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
  }));
  tiStrokeOn.addEventListener('change', () => update((it) => { it.strokeOn = tiStrokeOn.checked; }));
  tiStrokeColor.addEventListener('input', () => update((it) => { it.strokeColor = normHex(tiStrokeColor.value, '#24164d'); }));
  tiStrokeWidth.addEventListener('input', () => { tiStrokeWidthOut.textContent = tiStrokeWidth.value; update((it) => { it.strokeWidth = num(tiStrokeWidth.value, 3, 1, 8); }); });
  tiShadow.addEventListener('change', () => update((it) => { it.shadow = tiShadow.checked; }));
  tiBgOn.addEventListener('change', () => update((it) => { it.bgOn = tiBgOn.checked; }));
  tiBgColor.addEventListener('input', () => update((it) => { it.bgColor = normHex(tiBgColor.value, '#ffffff'); }));
  tiBgOpacity.addEventListener('input', () => { tiBgOpacityOut.textContent = tiBgOpacity.value + '%'; update((it) => { it.bgOpacity = num(tiBgOpacity.value, 92, 20, 100); }); });
  tiRot.addEventListener('input', () => { tiRotOut.textContent = tiRot.value + '°'; update((it) => { it.rot = num(tiRot.value, 0, -45, 45); }); });
  $$('[data-snap]', textPanel).forEach((b) => b.addEventListener('click', () => {
    update((it) => { it.x = 0.5; it.y = { top: 0.12, middle: 0.5, bottom: 0.86 }[b.dataset.snap] ?? 0.5; });
  }));
  tiCenter.addEventListener('click', () => update((it) => { it.x = 0.5; }));

  function addItem(overrides = {}, focus = true) {
    const it = makeItem(overrides);
    items.push(it);
    selectedId = it.id;
    save(); renderOverlay(); renderLayers(); syncEditor();
    if (focus) {
      try { tiText.focus({ preventScroll: true }); tiText.select(); } catch { /* ignore */ }
      if (tsBody) tsBody.scrollTop = 0;
    }
    return it;
  }
  const PRESETS = {
    caption: { text: 'When the whole squad shows up!', font: 'rounded', size: 34, color: '#ffffff', bold: true, strokeOn: true, strokeColor: '#1c1245', strokeWidth: 3.5, shadow: true, bgOn: false, x: 0.5, y: 0.87, rot: 0 },
    bubble: { text: 'Hey bestie!', font: 'rounded', size: 32, color: '#3a2266', bold: true, strokeOn: false, shadow: true, bgOn: true, bgColor: '#ffffff', bgOpacity: 96, x: 0.24, y: 0.2, rot: -2 },
    title: { text: 'EPISODE 1', font: 'impact', size: 64, color: '#ffd166', bold: true, strokeOn: true, strokeColor: '#3a1d6e', strokeWidth: 5, shadow: true, bgOn: false, x: 0.5, y: 0.16, rot: 0 },
    note: { text: "don't forget!", font: 'marker', size: 28, color: '#4a3212', bold: true, strokeOn: false, shadow: true, bgOn: true, bgColor: '#ffe9a8', bgOpacity: 100, x: 0.78, y: 0.76, rot: -4 },
  };
  btnAddText.addEventListener('click', () => {
    const n = items.length;
    addItem({ text: 'Your text here', x: 0.5, y: n % 2 ? 0.62 : 0.34 });
  });
  $$('[data-preset]', textPanel).forEach((b) => b.addEventListener('click', () => {
    const p = PRESETS[b.dataset.preset]; if (p) addItem(Object.assign({}, p));
  }));
  tiDuplicate.addEventListener('click', () => {
    const it = sel(); if (!it) return;
    const copy = makeItem(Object.assign({}, it, { id: undefined, x: clamp(it.x + 0.05, 0.02, 0.98), y: clamp(it.y + 0.07, 0.04, 0.96) }));
    items.push(copy);
    selectedId = copy.id;
    save(); renderOverlay(); renderLayers(); syncEditor();
  });
  tiDelete.addEventListener('click', () => {
    const it = sel(); if (!it) return;
    items = items.filter((x) => x.id !== it.id);
    selectedId = items.length ? items[items.length - 1].id : null;
    save(); renderOverlay(); renderLayers(); syncEditor();
    toast('Text removed', 1300);
  });

  /* ---- dragging text on the game ---- */
  let drag = null;
  overlay.addEventListener('pointerdown', (e) => {
    if (sheet !== 'text') return;
    const node = e.target.closest ? e.target.closest('.text-item') : null;
    if (!node) return;
    const id = node.dataset.id;
    const it = items.find((i) => i.id === id);
    if (!it) return;
    e.preventDefault();
    if (selectedId !== id) select(id);
    const fresh = overlay.querySelector(`.text-item[data-id="${id}"]`);
    if (!fresh) return;
    const rect = gameFrame.getBoundingClientRect();
    drag = { id, node: fresh, it, rect, startX: e.clientX, startY: e.clientY, ox: it.x, oy: it.y, pid: e.pointerId };
    fresh.classList.add('dragging');
    try { fresh.setPointerCapture(e.pointerId); } catch { /* ignore */ }
  });
  overlay.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.pid) return;
    const dx = (e.clientX - drag.startX) / drag.rect.width;
    const dy = (e.clientY - drag.startY) / drag.rect.height;
    drag.it.x = clamp(drag.ox + dx, 0.02, 0.98);
    drag.it.y = clamp(drag.oy + dy, 0.04, 0.96);
    drag.node.style.left = (drag.it.x * 100).toFixed(3) + '%';
    drag.node.style.top = (drag.it.y * 100).toFixed(3) + '%';
  });
  function endDrag(e) {
    if (!drag || (e && e.pointerId !== undefined && e.pointerId !== drag.pid)) return;
    try { drag.node.releasePointerCapture(drag.pid); } catch { /* ignore */ }
    drag.node.classList.remove('dragging');
    drag = null;
    save();
  }
  overlay.addEventListener('pointerup', endDrag);
  overlay.addEventListener('pointercancel', endDrag);

  /* ================= PNG export (game frame + overlay text) ================= */
  let exporting = false, lastExport = null;
  const shotLabel = btnShot.querySelector('.dock-label');

  async function grabGameFrame() {
    const canvas = player && player.shadowRoot && player.shadowRoot.querySelector('canvas');
    if (!canvas) throw new Error('Game canvas not found');
    let track = null;
    try {
      const stream = canvas.captureStream();
      track = stream.getVideoTracks()[0];
      if (!track) throw new Error('No video track');
      if (typeof window.ImageCapture === 'function') {
        const bmp = await new ImageCapture(track).grabFrame();
        try { track.stop(); } catch { /* ignore */ }
        return { src: bmp, cleanup: () => { try { bmp.close(); } catch { /* ignore */ } } };
      }
      const video = document.createElement('video');
      video.muted = true; video.playsInline = true; video.srcObject = stream;
      await video.play().catch(() => {});
      for (let i = 0; i < 40 && !video.videoWidth; i++) await new Promise((r) => setTimeout(r, 50));
      if (!video.videoWidth) throw new Error('No frame from video');
      return { src: video, cleanup: () => { try { track.stop(); video.srcObject = null; } catch { /* ignore */ } } };
    } catch (e) { try { if (track) track.stop(); } catch { /* ignore */ } throw e; }
  }

  function roundRectPath(ctx, x, y, w, h, r) {
    const rr = Math.max(0, Math.min(r, w / 2, h / 2));
    ctx.beginPath();
    ctx.moveTo(x + rr, y);
    ctx.arcTo(x + w, y, x + w, y + h, rr);
    ctx.arcTo(x + w, y + h, x, y + h, rr);
    ctx.arcTo(x, y + h, x, y, rr);
    ctx.arcTo(x, y, x + w, y, rr);
    ctx.closePath();
  }

  function drawTextItem(ctx, it, k) {
    const W = ctx.canvas.width, H = ctx.canvas.height;
    const fontPx = Math.max(8, it.size * k);
    const lines = it.text.replace(/\r\n?/g, '\n').split('\n');
    const lineH = fontPx * 1.22;
    const weight = it.bold ? 800 : 600;
    const stack = FONT_STACKS[it.font] || FONT_STACKS.rounded;
    ctx.save();
    ctx.font = `${it.italic ? 'italic ' : ''}${weight} ${fontPx}px ${stack}`;
    ctx.textBaseline = 'middle';
    const widths = lines.map((l) => ctx.measureText(l).width);
    const maxW = Math.max(fontPx * 0.6, ...widths);
    const textH = lineH * lines.length;
    const padX = it.bgOn ? fontPx * 0.7 : 0, padY = it.bgOn ? fontPx * 0.3 : 0;
    ctx.translate(it.x * W, it.y * H);
    ctx.rotate((it.rot * Math.PI) / 180);
    ctx.globalAlpha = clamp(it.opacity, 0, 100) / 100;
    if (it.bgOn) {
      ctx.save();
      ctx.shadowColor = 'rgba(0,0,0,.35)';
      ctx.shadowBlur = fontPx * 0.25;
      ctx.shadowOffsetY = fontPx * 0.1;
      ctx.fillStyle = hexToRgba(it.bgColor, it.bgOpacity / 100);
      roundRectPath(ctx, -maxW / 2 - padX, -textH / 2 - padY, maxW + padX * 2, textH + padY * 2, fontPx * 0.95);
      ctx.fill();
      ctx.restore();
    }
    const align = it.align === 'left' ? 'left' : it.align === 'right' ? 'right' : 'center';
    const xFor = () => (align === 'left' ? -maxW / 2 : align === 'right' ? maxW / 2 : 0);
    ctx.textAlign = align;
    const setShadow = () => { ctx.shadowColor = 'rgba(0,0,0,.55)'; ctx.shadowBlur = fontPx * 0.12; ctx.shadowOffsetY = fontPx * 0.07; ctx.shadowOffsetX = 0; };
    const noShadow = () => { ctx.shadowColor = 'transparent'; ctx.shadowBlur = 0; ctx.shadowOffsetY = 0; ctx.shadowOffsetX = 0; };
    const strokeOn = it.strokeOn && it.strokeWidth > 0;
    const x = xFor();
    const yFor = (i) => -textH / 2 + lineH * (i + 0.5);
    if (strokeOn) {
      ctx.lineJoin = 'round'; ctx.lineCap = 'round'; ctx.miterLimit = 2;
      ctx.lineWidth = Math.max(0.5, it.strokeWidth * k);
      ctx.strokeStyle = it.strokeColor;
      if (it.shadow) setShadow(); else noShadow();
      lines.forEach((l, i) => ctx.strokeText(l, x, yFor(i)));
    }
    ctx.fillStyle = it.color;
    if (!strokeOn && it.shadow) setShadow(); else noShadow();
    lines.forEach((l, i) => ctx.fillText(l, x, yFor(i)));
    ctx.restore();
  }

  async function exportPng() {
    if (exporting) return;
    if (!started) { toast('Tap Start to open the game first', 1600); return; }
    exporting = true;
    const prevText = shotLabel.textContent;
    shotLabel.textContent = 'Saving…';
    btnShot.disabled = true;
    try {
      const frame = await grabGameFrame();
      const W = 1700, H = 1000;
      const out = document.createElement('canvas');
      out.width = W; out.height = H;
      const ctx = out.getContext('2d');
      ctx.fillStyle = '#000'; ctx.fillRect(0, 0, W, H);
      ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
      try { ctx.drawImage(frame.src, 0, 0, W, H); } finally { if (frame.cleanup) frame.cleanup(); }
      const k = W / SW;
      items.filter((it) => !it.hidden && it.text.trim().length).forEach((it) => drawTextItem(ctx, it, k));
      const blob = await new Promise((res, rej) => out.toBlob((b) => (b ? res(b) : rej(new Error('Could not encode PNG'))), 'image/png'));
      const now = new Date();
      const stamp = `${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}-${pad2(now.getHours())}${pad2(now.getMinutes())}${pad2(now.getSeconds())}`;
      const name = `gacha-life-${stamp}.png`;
      const href = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = href; a.download = name; a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(href), 5000);
      lastExport = { name, size: blob.size, w: W, h: H };
      toast('Saved ' + name, 2400);
    } catch (e) {
      console.error('[GachaLifeWeb] PNG export failed', e);
      toast('Could not capture the game picture. Make sure the game is playing, then try again.', 3200);
    } finally {
      exporting = false; btnShot.disabled = false; shotLabel.textContent = prevText;
    }
  }

  /* ================= small live picture of the game screen (co-op room previews) =================
     Grabs one frame of the running game and shrinks it to a small JPEG data URL. Used by coop.js to
     show each member's screen to the rest of the room; returns null when the game is not running
     or a grab is already in progress (so two grabs never fight over the canvas stream). */
  let thumbBusy = false;
  async function thumbFrame(maxW = 240, quality = 0.55) {
    if (thumbBusy || !started || failed) return null;
    thumbBusy = true;
    try {
      const frame = await grabGameFrame();
      try {
        const sw = frame.src.videoWidth || frame.src.width || SW, sh = frame.src.videoHeight || frame.src.height || SH;
        if (!sw || !sh) return null;
        const w = Math.max(64, Math.min(maxW, Math.round(sw)));
        const h = Math.max(38, Math.round(w * SH / SW));
        const c = document.createElement('canvas'); c.width = w; c.height = h;
        const ctx = c.getContext('2d');
        ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'medium';
        try { ctx.drawImage(frame.src, 0, 0, w, h); } catch { /* not ready yet */ }
        const img = c.toDataURL('image/jpeg', quality);
        return img && img.length > 64 ? { img, w, h } : null;
      } finally { if (frame.cleanup) frame.cleanup(); }
    } catch { return null; } finally { thumbBusy = false; }
  }

  /* ================= live co-op bridge (inside the patched game) =================
     public/game/GachaLife.swf (built by tools/swf-bridge/build.mjs) has a small addition to the
     game's main script (see tools/swf-bridge/patch_as.py): it watches the Studio scene and the
     characters, tells this page what changed through window.gachawebLivePush(pairs), and accepts
     changes for the running game through the callbacks below. Only this page's own origin can
     call them (allowScriptAccess "samedomain", set in boot()). coop.js uses this to sync edits in
     real time; with the plain game every call returns null and co-op falls back to page reloads. */
  let livePushCb = null;
  window.gachawebLivePush = function (payload) {
    if (!livePushCb) return;
    try { livePushCb(String(payload)); } catch (e) { console.error('[GachaLifeWeb] live push', e); }
  };
  function liveCall(name, arg) {
    if (!inst || typeof inst.callExternalInterface !== 'function') return null;
    try {
      const r = arg === undefined ? inst.callExternalInterface(name) : inst.callExternalInterface(name, String(arg));
      return r === undefined ? null : r;
    } catch (e) { return null; }
  }
  const live = {
    info() { const s = liveCall('gxInfo'); return typeof s === 'string' ? s : null; }, // "on|off|mapx|pushes|applies|fields"
    get(k) { const s = liveCall('gxGet', String(k || '')); return typeof s === 'string' ? s : null; },
    keys() { const s = liveCall('gxKeys'); return typeof s === 'string' ? s : null; },
    on() { liveCall('gxOn'); },
    off() { liveCall('gxOff'); },
    ask() { liveCall('gxAsk'); }, // send every watched field on the next tick (for someone who just joined)
    apply(pairs) { if (typeof pairs === 'string' && pairs) liveCall('gxApply', pairs); },
    save() { const r = liveCall('gxSave'); return typeof r === 'string' ? r : null; }, // write the characters to the game's save now
    onPush(cb) { livePushCb = typeof cb === 'function' ? cb : null; },
  };

  /* ================= hooks between sections ================= */
  onFrameResize = () => { renderOverlay(); };
  onSheetChange = (next) => {
    typingOnSheet(next === 'type');
    if (next === 'text') { renderLayers(); syncEditor(); }
    renderOverlay();
    fitFrame(); // the stage padding changes when the Text Studio sidebar opens
  };
  window.GachaWeb = {
    exportPng, sendKey, reloadGame, thumbFrame, live, toast, openSheet: setSheet,
    get items() { return items; },
    get sheet() { return sheet; },
    get lastExport() { return lastExport; },
    get started() { return started; },
    /* true while the player is entering text (typing tray, phone keyboard, Text Studio) — a reload would lose it */
    get typing() { return sheet !== '' || isPhoneKeysOn(); },
    get softKeys() { return { ios: softKeys.ios, want: softKeys.want, pending: softKeys.pending }; },
    get reloads() { return reloadCount; },
  };

  renderOverlay();
  renderLayers();
  syncEditor();


  /* ---------- go ---------- */
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && helpDlg.hasAttribute('open') && typeof helpDlg.close !== 'function') closeHelp(); });
  fitFrame();
  boot();
})();
