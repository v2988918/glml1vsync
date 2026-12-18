/* Gacha Life Web — character codes ("Char codes" in the bottom bar).
   Share one of the twenty characters as a short text code, or paste a friend's code to put their
   character in one of your slots. The original game has no code export/import of its own, so this
   is the web page's own format: GLW1-<data>-<check>, built from the same 94 fields the game saves
   for each character (looks, colours, name, stats).

   Importing writes the fields straight into the running game through the live bridge
   (GachaWeb.live.apply) and asks the game to save (GachaWeb.live.save -> savechar() inside the
   SWF), so the character shows up at once, stays after a reload, and — in a Co-op room — every
   other member gets it in real time (GachaCoop.announceLive tells the room about the change). */
(() => {
  'use strict';
  const VERSION = 1, TAG = 'GLW1', MAX_SLOT = 20;
  // The 94 character fields the game stores per slot (taken from savechar() in the game's script).
  const PREFIXES = ('accessory accessorycolor accessorycoloralt ahoge answer1x answer2x answer3x answer4x answer5x answer6x answer7x answer8x ' +
    'backhair backweapon backweaponcolor backweaponcoloralt belt beltcolor beltcoloralt bg blush cape capecolor capecoloralt chin elementx ' +
    'eye1color eye2color eyebrows eyecam eyehigh eyes eyewink fronthair gender glasses glassescolor glassescoloralt gloves glovescolor glovescoloralt ' +
    'haircolor haircoloracc haircoloralt haircolorfade hat hatcolor hatcoloralt head heightx job mouth namex other othercolor othercoloralt ' +
    'pants pantscolor pantscoloralt ponytail pupil pupil1color pupil2color rarityx rearhair relationship scarf scarfcolor scarfcoloralt shadow ' +
    'shield shieldcolor shieldcoloralt shirt shirtcolor shirtcoloralt shoes shoescolor shoescoloralt skincolor sleeves sleevescolor sleevescoloralt ' +
    'stance tail tailcolor tailcoloralt trait weapon weaponcolor weaponcoloralt wings wingscolor wingscoloralt').split(' ');
  const KIND = {};
  for (const p of PREFIXES) {
    KIND[p] = p === 'namex' ? 'name' : /^answer[1-8]x$/.test(p) ? 'ans' : /color(?:alt|acc|fade)?$/.test(p) ? 'color' : 'num';
  }
  const NUM_MIN = -100000, NUM_MAX = 100000;
  /* The game keeps most of its numbers in a doubled form inside the running game and writes the
     plain number to its save (the editor shows fronthair1 = 289, the save holds -145; live 0 is
     save 0, live 1 is save -1, live 2 is save 1 ...). Codes always carry the game's own (live)
     numbers, so a value read from the save is doubled back for these fields. */
  const PACKED = /^(?:accessory|ahoge|backhair|backweapon|belt|bg|blush|cape|chin|elementx|eyebrows|eyecam|eyehigh|eyes|eyewink|fronthair|gender|glasses|gloves|hat|head|heightx|job|mouth|other|pants|ponytail|pupil|rarityx|rearhair|relationship|scarf|shadow|shield|shirt|shoes|sleeves|stance|tail|trait|weapon|wings)$/;
  const fromSaveValue = (p, v) => {
    const s = String(v);
    if (!PACKED.test(p)) return s;
    const n = Number(s);
    if (s === '' || !Number.isFinite(n)) return s;
    return String(n >= 0 ? 2 * n : -2 * n - 1);
  };

  const $ = (sel, root = document) => root.querySelector(sel);
  const store = {
    get(key, fallback) { try { const raw = localStorage.getItem('gachaweb.' + key); return raw == null ? fallback : JSON.parse(raw); } catch { return fallback; } },
    set(key, value) { try { localStorage.setItem('gachaweb.' + key, JSON.stringify(value)); } catch { /* ignore */ } },
  };
  const clampSlot = (n) => { n = Math.round(Number(n)); return n >= 1 && n <= MAX_SLOT ? n : 1; };

  /* ---------- bytes <-> text ---------- */
  function utf8(s) {
    s = String(s == null ? '' : s);
    if (typeof TextEncoder === 'function') { try { return Array.from(new TextEncoder().encode(s)); } catch { /* fall through */ } }
    const out = [];
    const enc = unescape(encodeURIComponent(s));
    for (let i = 0; i < enc.length; i++) out.push(enc.charCodeAt(i));
    return out;
  }
  function fromUtf8(bytes) {
    if (typeof TextDecoder === 'function') { try { return new TextDecoder('utf-8').decode(new Uint8Array(bytes)); } catch { /* fall through */ } }
    let s = ''; for (const b of bytes) s += String.fromCharCode(b);
    try { return decodeURIComponent(escape(s)); } catch { return s; }
  }
  const B64U = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  function b64uEncode(bytes) {
    let out = '';
    for (let i = 0; i < bytes.length; i += 3) {
      const a = bytes[i], b = bytes[i + 1], c = bytes[i + 2];
      out += B64U[a >> 2] + B64U[((a & 3) << 4) | (b === undefined ? 0 : b >> 4)];
      if (b !== undefined) out += B64U[((b & 15) << 2) | (c === undefined ? 0 : c >> 6)];
      if (c !== undefined) out += B64U[c & 63];
    }
    return out;
  }
  function b64uDecode(str) {
    if (typeof str !== 'string' || !str || !/^[A-Za-z0-9_-]+$/.test(str) || str.length % 4 === 1) return null;
    const out = [];
    let buf = 0, bits = 0;
    for (let i = 0; i < str.length; i++) {
      const v = B64U.indexOf(str[i]);
      if (v < 0) return null;
      buf = (buf << 6) | v; bits += 6;
      if (bits >= 8) { bits -= 8; out.push((buf >> bits) & 255); }
    }
    return out;
  }
  /* 24-bit check of the data bytes: catches a code that was cut short or mistyped. */
  function checkOf(bytes) {
    let h = 0x811c9dc5;
    for (const b of bytes) { h ^= b; h = Math.imul(h, 0x01000193) >>> 0; }
    return [h & 255, (h >>> 8) & 255, (h >>> 16) & 255];
  }
  const hex2 = (n) => (n < 16 ? '0' : '') + n.toString(16).toUpperCase();
  function parseColor(v) {
    const s = String(v == null ? '' : v).trim();
    const m = /^(?:0x|#)?([0-9a-fA-F]{6})$/.exec(s);
    if (!m) return null;
    const n = parseInt(m[1], 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }
  function varint(out, n) {
    n = n >>> 0;
    while (n > 0x7f) { out.push((n & 0x7f) | 0x80); n >>>= 7; }
    out.push(n);
  }

  /* ---------- encode / decode ---------- */
  function buildCode(values) {
    const out = [VERSION];
    for (const p of PREFIXES) {
      const k = KIND[p], raw = values[p];
      if (k === 'name' || k === 'ans') {
        const b = utf8(String(raw == null ? '' : raw).slice(0, 60));
        const cut = b.length > 120 ? b.slice(0, 120) : b;
        out.push(cut.length); for (const x of cut) out.push(x);
      } else if (k === 'color') {
        const c = parseColor(raw);
        if (!c) throw new Error('colour ' + p);
        out.push(c[0], c[1], c[2]);
      } else {
        const v = Math.round(Number(raw));
        if (!Number.isFinite(v) || v < NUM_MIN || v > NUM_MAX) throw new Error('number ' + p);
        varint(out, ((v << 1) ^ (v >> 31)) >>> 0);
      }
    }
    return TAG + '-' + b64uEncode(out) + '-' + b64uEncode(checkOf(out));
  }
  const BAD_LOOK = "That doesn't look like a Gacha Life character code. Codes start with GLW1- and are about 300 characters long.";
  const BAD_TYPO = 'That code is incomplete or has a typo in it. Copy the whole code again and try once more.';
  function decode(code) {
    const s = String(code == null ? '' : code).replace(/\s+/g, '');
    if (!s) return { ok: false, error: 'Paste a character code first.' };
    const parts = s.split('-');
    if (parts.length !== 3 || parts[0].toUpperCase() !== TAG) {
      // starts like a code but is missing its tail (cut off when copied): that's an incomplete code
      if ((parts.length === 2 || parts.length === 1) && parts[0].toUpperCase() === TAG && s.length > TAG.length) return { ok: false, error: BAD_TYPO };
      return { ok: false, error: BAD_LOOK };
    }
    const bytes = b64uDecode(parts[1]), chk = b64uDecode(parts[2]);
    if (!bytes || !bytes.length || !chk || chk.length !== 3) return { ok: false, error: BAD_TYPO };
    const mine = checkOf(bytes);
    if (mine[0] !== chk[0] || mine[1] !== chk[1] || mine[2] !== chk[2]) return { ok: false, error: BAD_TYPO };
    if (bytes[0] !== VERSION) return { ok: false, error: 'That code was made by a newer version of this page. Reload the page and try again.' };
    // parse
    const fields = {};
    let pos = 1;
    const need = (n) => { if (pos + n > bytes.length) throw 0; };
    try {
      for (const p of PREFIXES) {
        const k = KIND[p];
        if (k === 'name' || k === 'ans') {
          need(1); const len = bytes[pos++]; need(len);
          fields[p] = fromUtf8(bytes.slice(pos, pos + len)); pos += len;
        } else if (k === 'color') {
          need(3);
          fields[p] = '0x' + hex2(bytes[pos]) + hex2(bytes[pos + 1]) + hex2(bytes[pos + 2]); pos += 3;
        } else {
          let n = 0, shift = 0, x;
          do { need(1); x = bytes[pos++]; n = (n | ((x & 0x7f) << shift)) >>> 0; shift += 7; if (shift > 35) throw 0; } while (x & 0x80);
          const v = (n >>> 1) ^ -(n & 1);
          if (v < NUM_MIN || v > NUM_MAX) throw 0;
          fields[p] = v;
        }
      }
    } catch (e) { return { ok: false, error: BAD_TYPO }; }
    if (pos !== bytes.length) return { ok: false, error: BAD_TYPO };
    const name = String(fields.namex || '').trim();
    return { ok: true, name, fields };
  }

  /* ---------- reading characters out of the game ---------- */
  const SOL_RE = /\/game\/GachaLife\.swf\/gachalifebeta10$/;
  function localSaveRaw() {
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && SOL_RE.test(k)) return localStorage.getItem(k);
      }
    } catch { /* ignore */ }
    return null;
  }
  /* Ruffle's save: base64 of a small header + an AMF3 list of name/value pairs. */
  function readSavePairs(raw) {
    let b;
    try { const s = atob(raw); b = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i); } catch { return null; }
    const n = b.length;
    if (n < 46 || b[0] !== 0 || b[1] !== 0xbf || b[6] !== 0x54 || b[7] !== 0x43 || b[8] !== 0x53 || b[9] !== 0x4f || b[36] !== 3) return null;
    let p = 18 + ((b[16] << 8) | b[17]) + 4;
    if (p < 24 || p >= n) return null;
    const strings = []; let refs = 0;
    const u29 = () => {
      let x = b[p++];
      if (x < 0x80) return x;
      let val = x & 0x7f;
      for (let i = 0; i < 2; i++) { x = b[p++]; if (x < 0x80) return (val << 7) | x; val = (val << 7) | (x & 0x7f); }
      x = b[p++];
      return ((val << 8) | x) >>> 0;
    };
    const str = () => {
      const u = u29();
      if (u & 1) {
        const len = u >>> 1, end = p + len;
        if (end > n) throw new Error('save');
        const bytes = b.subarray(p, end); p = end;
        let t;
        if (typeof TextDecoder === 'function') { try { t = new TextDecoder('utf-8').decode(bytes); } catch { t = ''; } }
        if (t === undefined) { t = ''; for (let i = 0; i < bytes.length; i++) t += String.fromCharCode(bytes[i]); }
        if (len) { strings.push(t); refs += len; }
        return t;
      }
      const t = strings[u >>> 1];
      if (t === undefined) throw new Error('save');
      return t;
    };
    const map = new Map();
    try {
      while (p < n) {
        const key = str();
        if (p >= n) return null;
        const m = b[p++];
        let val;
        if (m === 0x06) val = str();
        else if (m === 0x04) { const u = u29(); val = (u >>> 1) ^ -(u & 1); }
        else if (m === 0x05) { if (p + 8 > n) return null; const dv = new DataView(b.buffer, b.byteOffset + p, 8); p += 8; val = dv.getFloat64(0, false); }
        else if (m === 0x00) val = undefined;
        else return null;
        if (p >= n || b[p++] !== 0) return null;
        map.set(key, val);
      }
    } catch { return null; }
    return map;
  }
  function bridgeUsable() {
    const G = window.GachaWeb;
    if (!G || !G.live) return false;
    try { return typeof G.live.get === 'function' && G.live.info() !== null; } catch { return false; }
  }
  function fieldsFromBridge(slot) {
    const G = window.GachaWeb, vals = {};
    let any = false;
    for (const p of PREFIXES) {
      let v = null;
      try { v = G.live.get(p + slot); } catch { v = null; }
      if (v === null) return null;
      if (v !== '') any = true;
      vals[p] = v;
    }
    return any ? vals : null;
  }
  function fieldsFromSave(slot) {
    const raw = localSaveRaw(); if (!raw) return null;
    const map = readSavePairs(raw); if (!map) return null;
    const vals = {}; let any = false;
    for (const p of PREFIXES) {
      const v = map.get(p + slot);
      if (v === undefined || v === null) return null;
      vals[p] = fromSaveValue(p, v);
      if (vals[p] !== '') any = true;
    }
    return any ? vals : null;
  }
  /* Where do a slot's current values come from: 'game' (the live bridge), 'save', or null. */
  function readSlot(slot) {
    slot = clampSlot(slot);
    let vals = null, from = null;
    if (bridgeUsable()) { vals = fieldsFromBridge(slot); if (vals) from = 'game'; }
    if (!vals) { vals = fieldsFromSave(slot); if (vals) from = 'save'; }
    if (!vals) return null;
    return { slot, name: String(vals.namex || '').trim(), fields: vals, from };
  }
  /* Names of all twenty slots (for the chips), best effort. */
  function slotNames() {
    const out = new Array(MAX_SLOT + 1).fill('');
    let vals = null;
    if (bridgeUsable()) {
      const G = window.GachaWeb;
      for (let i = 1; i <= MAX_SLOT; i++) { try { const v = G.live.get('namex' + i); if (v !== null && v !== '') out[i] = v.trim(); } catch { /* ignore */ } }
    }
    if (!out.some(Boolean)) {
      const raw = localSaveRaw(); const map = raw ? readSavePairs(raw) : null;
      if (map) for (let i = 1; i <= MAX_SLOT; i++) { const v = map.get('namex' + i); if (v != null) out[i] = String(v).trim(); }
    }
    return out;
  }

  /* ---------- making and importing codes ---------- */
  function encodeSlot(slot) {
    slot = clampSlot(slot);
    const cur = readSlot(slot);
    if (!cur) return { ok: false, error: "Couldn't read that character yet. Start the game first, then try again." };
    try {
      const code = buildCode(cur.fields);
      return { ok: true, code, name: cur.name, slot, from: cur.from };
    } catch (e) {
      return { ok: false, error: "That character can't be made into a code right now. Try picking another character." };
    }
  }
  /* Tells the co-op room about fields we changed outside the game's own screens (an import). */
  function tellRoom(pairs) {
    try { const C = window.GachaCoop; if (C && typeof C.announceLive === 'function') C.announceLive(pairs); } catch { /* ignore */ }
  }
  function importCode(code, slot) {
    slot = clampSlot(slot);
    const dec = decode(code);
    if (!dec.ok) return dec;
    const G = window.GachaWeb;
    if (!G || !G.started) return { ok: false, error: 'Open the game first (tap Start), then import the code.' };
    if (!bridgeUsable() || typeof G.live.apply !== 'function') return { ok: false, error: "The game isn't answering right now. Bring this tab to the front and try again." };
    const pairs = PREFIXES.map((p) => p + slot + '=' + encodeURIComponent(String(dec.fields[p]))).join('&');
    G.live.apply(pairs);
    let saved = null;
    try { if (typeof G.live.save === 'function') saved = G.live.save(); } catch { saved = null; }
    tellRoom(pairs);
    return { ok: true, name: dec.name, slot, saved, fields: dec.fields };
  }

  window.GachaChars = {
    PREFIXES: PREFIXES.slice(), decode, buildCode, readSlot, slotNames, encodeSlot, importCode,
    saveSlot: fieldsFromSave, // a slot's fields as stored in this browser's game save, in the running game's number form (null if absent)
    get picked() { return picked; },
    setTab: (name) => setTab(name),
  };

  /* ---------- panel wiring ---------- */
  const panel = $('#charPanel');
  if (!panel) return;
  const tabShare = $('#ccTabShare'), tabImport = $('#ccTabImport'), viewShare = $('#ccShare'), viewImport = $('#ccImport');
  const slotsEl = $('#ccSlots'), btnExport = $('#btnCcExport'), exportOut = $('#ccExportOut'), exportText = $('#ccExportText');
  const btnCopy = $('#btnCcCopy'), exportName = $('#ccExportName'), exportHint = $('#ccExportHint');
  const codeIn = $('#ccCodeIn'), slotIn = $('#ccSlotIn'), btnImport = $('#btnCcImport'), preview = $('#ccPreview'), msg = $('#ccMsg');

  let picked = clampSlot(store.get('ccSlot', 1));
  let lastCode = '';

  function toast(text) {
    try { const G = window.GachaWeb; if (G && typeof G.toast === 'function') { G.toast(text, 2200); return; } } catch { /* ignore */ }
    const el = $('#toast'); if (el) { el.textContent = text; el.classList.add('show'); setTimeout(() => el.classList.remove('show'), 2200); }
  }
  function setTab(name) {
    const share = name !== 'import';
    tabShare.classList.toggle('is-on', share); tabImport.classList.toggle('is-on', !share);
    tabShare.setAttribute('aria-selected', String(share)); tabImport.setAttribute('aria-selected', String(!share));
    viewShare.hidden = !share; viewImport.hidden = share;
    if (!share) setTimeout(() => { try { codeIn.focus(); } catch { /* ignore */ } }, 30);
  }
  function setMsg(text, bad) { msg.textContent = text || ''; msg.classList.toggle('is-bad', !!bad); }
  function renderChips() {
    const names = slotNames();
    slotsEl.textContent = '';
    for (let i = 1; i <= MAX_SLOT; i++) {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'cc-chip'; b.dataset.slot = String(i);
      b.setAttribute('aria-pressed', String(i === picked));
      const n = names[i] || '';
      b.innerHTML = '<b>' + i + '</b>' + (n ? '<span></span>' : '');
      if (n) b.lastChild.textContent = n;
      b.title = n ? 'Character ' + i + ': ' + n : 'Character ' + i;
      b.addEventListener('click', () => {
        picked = i; store.set('ccSlot', picked);
        slotsEl.querySelectorAll('.cc-chip').forEach((c) => c.setAttribute('aria-pressed', String(Number(c.dataset.slot) === picked)));
        exportOut.hidden = true; lastCode = ''; setMsg('', false);
      });
      slotsEl.appendChild(b);
    }
    const cur = readSlot(picked);
    if (cur) exportHint.textContent = 'Character ' + picked + (cur.name ? ' (' + cur.name + ')' : '') + ' — tap Make code, then Copy.';
  }
  function renderImportSlots() {
    const names = slotNames();
    slotIn.textContent = '';
    for (let i = 1; i <= MAX_SLOT; i++) {
      const o = document.createElement('option');
      o.value = String(i);
      o.textContent = 'Character ' + i + (names[i] ? ' — ' + names[i] : '') + (i === picked ? ' (shown above)' : '');
      slotIn.appendChild(o);
    }
    slotIn.value = String(picked);
  }
  function refresh() {
    renderChips(); renderImportSlots();
    setMsg('', false);
    if (preview) preview.hidden = !preview.dataset.name;
  }
  function showPreview(dec) {
    if (!dec || !dec.ok) { preview.hidden = true; return; }
    preview.dataset.name = dec.name || 'character';
    preview.hidden = false;
    preview.innerHTML = '<b></b><span></span>';
    preview.firstChild.textContent = dec.name || 'Unnamed character';
    preview.lastChild.textContent = ' is ready to import — pick a slot below.';
  }
  async function copyCode() {
    if (!lastCode) return;
    let ok = false;
    try { if (navigator.clipboard && navigator.clipboard.writeText) { await navigator.clipboard.writeText(lastCode); ok = true; } } catch { ok = false; }
    if (!ok) {
      try { exportText.focus(); exportText.select(); exportText.setSelectionRange(0, lastCode.length); ok = document.execCommand('copy'); } catch { ok = false; }
    }
    toast(ok ? 'Code copied' : 'Select the code above and copy it');
  }

  tabShare.addEventListener('click', () => setTab('share'));
  tabImport.addEventListener('click', () => setTab('import'));
  btnExport.addEventListener('click', () => {
    const r = encodeSlot(picked);
    if (!r.ok) { exportOut.hidden = true; lastCode = ''; setMsg(r.error, true); return; }
    lastCode = r.code; exportText.value = r.code; exportOut.hidden = false;
    exportName.textContent = (r.name ? r.name + ' — ' : '') + 'character ' + r.slot + ' · ' + r.code.length + ' characters';
    setMsg('', false);
    try { exportText.focus(); exportText.select(); } catch { /* ignore */ }
  });
  btnCopy.addEventListener('click', copyCode);
  exportText.addEventListener('focus', () => { try { exportText.select(); } catch { /* ignore */ } });
  codeIn.addEventListener('input', () => {
    const dec = decode(codeIn.value);
    showPreview(dec);
    setMsg(dec.ok ? '' : (codeIn.value.trim() ? dec.error : ''), !dec.ok);
  });
  btnImport.addEventListener('click', () => {
    const slot = clampSlot(slotIn.value);
    const dec = decode(codeIn.value);
    if (!dec.ok) { showPreview(null); setMsg(dec.error, true); return; }
    showPreview(dec);
    const r = importCode(codeIn.value, slot);
    if (!r.ok) { setMsg(r.error, true); return; }
    toast((r.name || 'Character') + ' is now in character ' + r.slot + (r.saved === 'ok' ? '' : ' — open the editor and close it once to save'));
    setMsg('Imported ' + (r.name || 'the character') + ' into character ' + r.slot + '. It is in your game now' + (r.saved === 'ok' ? ' and saved.' : '.'), false);
    renderImportSlots();
    slotsEl.querySelectorAll('.cc-chip').forEach((c) => { const n = slotNames()[Number(c.dataset.slot)]; const sp = c.querySelector('span'); if (n && !sp) { const s = document.createElement('span'); s.textContent = n; c.appendChild(s); } else if (sp) sp.textContent = n; });
  });

  window.addEventListener('gachaweb:sheet', (e) => {
    if (!e.detail || e.detail.sheet !== 'chars') return;
    setTab('share'); exportOut.hidden = true; lastCode = ''; setMsg('', false);
    codeIn.value = ''; showPreview(null); delete preview.dataset.name;
    refresh();
  });
})();
