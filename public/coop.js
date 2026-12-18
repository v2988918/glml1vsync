/* Gacha Life Web — Co-op rooms
   A room is a live shared layer around the single-player game: who's online, room
   chat, quick phrases and emoji reactions on everyone's game screen — and one shared
   save of characters and scenes, so everyone in the room builds on the same world.
   No account and no server of ours: every player's browser joins one WebRTC room (named after the
   room code, see p2p.js) and connects straight to every other player. The host's page keeps the
   room's shared state (members, chat log, shared save, live edits) and answers the others over
   their data channels; every player's save, chat line, screen picture and edit goes direct. */
(() => {
  'use strict';
  /* ---------- hand-over save between page loads ----------
     Ruffle keeps the game's save in memory for the whole life of a page and writes that copy
     back to localStorage while the page unloads. When we reload the page to load the room's new
     shared characters, that old copy would land on top of the new save right before the fresh
     page starts. So the page that reloads leaves the save the fresh page must use in
     sessionStorage (gachaweb.coopBoot), and the fresh page puts it into localStorage first thing
     — before the game starts booting — so the game reads the right characters. */
  const BOOT_KEY = 'gachaweb.coopBoot';
  const $ = (s) => document.querySelector(s);
  const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const CODE_LEN = 5;
  const PEER_CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const COLORS = ['#ffd166', '#ff7cc0', '#4fd6b0', '#6ea8ff', '#c084fc', '#ff9f43', '#3ddc97', '#ff6b8a'];
  const REACTIONS = ['😂', '❤️', '🔥', '👏', '🎉', '😍', '🤯', '👋'];
  const QUICK = ['Hi! 👋', 'Let\u2019s play Games!', 'Look at my character!', 'Wait for me!', 'Nice!', 'Join me in Studio!'];
  const MAX_MEMBERS = 6, MAX_LOG = 70, MAX_TEXT = 90;
  const JOIN_WINDOW = 16000, RETRY_GAP = 1200; // keep looking for a room for ~16 s
  const store = {
    get(k, d) { try { const v = localStorage.getItem('gachaweb.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
    set(k, v) { try { localStorage.setItem('gachaweb.' + k, JSON.stringify(v)); } catch { /* ignore */ } },
  };

  /* ---------- DOM ---------- */
  const dlg = $('#coopDlg'), lobby = $('#coopLobby'), room = $('#coopRoom');
  const nameIn = $('#coopName'), codeIn = $('#coopCodeInput'), lobbyStatus = $('#coopLobbyStatus');
  const btnCreate = $('#btnCoopCreate'), joinForm = $('#coopJoinForm');
  const codeText = $('#coopCodeText'), btnCopy = $('#btnCoopCopy'), copyLabel = $('#coopCopyLabel'), roomStatus = $('#coopRoomStatus');
  const membersEl = $('#coopMembers'), logEl = $('#coopLog'), quickEl = $('#coopQuick'), reactsEl = $('#coopReacts');
  const sendForm = $('#coopSendForm'), msgIn = $('#coopMsg'), showOnGame = $('#coopShowOnGame'), btnLeave = $('#btnCoopLeave');
  const gameFrame = $('#gameFrame'), overlay = $('#coopOverlay'), fx = $('#coopFx');
  const btnStartCoop = $('#btnCoopStart'), startHint = $('#coopStartHint'), btnTopCoop = $('#btnCoop'), topDot = $('#coopDot');
  const syncRow = $('#coopSyncRow'), syncText = $('#coopSyncText'), btnSyncRow = $('#btnCoopSyncRow');
  const syncPill = $('#coopSyncPill'), syncPillText = $('#coopSyncPillText'), btnSyncWait = $('#btnCoopSyncWait'), btnSyncNow = $('#btnCoopSyncNow');
  const btnRestore = $('#btnCoopRestore');
  /* playing together: friends' cursors, party bar, live screens, peek view */
  const appEl = $('#app'), ghostsEl = $('#coopGhosts'), partyEl = $('#coopParty'), partyCode = $('#coopPartyCode'), partyWho = $('#coopPartyWho');
  const btnEmote = $('#btnCoopEmote'), btnPeeks = $('#btnCoopPeeks'), btnChat = $('#btnCoopChat'), unreadEl = $('#coopUnread');
  const emotesEl = $('#coopPartyEmotes'), peeksEl = $('#coopPartyPeeks'), liveBox = $('#coopLive'), liveStrip = $('#coopLiveStrip');
  const peekDlg = $('#coopPeekDlg'), peekCard = peekDlg.querySelector('.coop-peek-card'), peekImg = $('#coopPeekImg'), peekName = $('#coopPeekName'), peekSub = $('#coopPeekSub');
  const btnPeekClose = $('#btnCoopPeekClose'), btnPeekRoom = $('#btnCoopPeekRoom'), shareFrameIn = $('#coopShareFrame');

  /* ---------- state ---------- */
  const S = {
    role: null, code: '', me: null, members: [], log: [],
    peerId: '', link: null, esOpen: false, onStreamReady: null,
    status: 'idle', statusText: '', attempts: 0,
    joinTries: 0, joinDeadline: 0,
    showOnGame: store.get('coopShowOnGame', true) !== false,
    shareFrame: store.get('coopShareFrame', true) !== false, // "Show my screen to the room" (default on)
    peeks: store.get('coopPeeks', true) !== false, // little tiles of friends' screens on the game
    name: store.get('coopName', '') || '',
    lastCode: store.get('coopCode', '') || '',
    server: 'unknown', // 'ok' when the co-op service answers (/coop/ping), 'none' on a static copy of the page
  };
  const isOn = () => !!S.role;
  const isOnline = () => !!S.role && S.status === 'online';
  let joinTimer = 0, reconnectTimer = 0, streamTimer = 0, lookTimer = 0;

  /* ---------- helpers ---------- */
  const cleanName = (v) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 14);
  const cleanText = (v) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT);
  function rand32() {
    try {
      const c = window.crypto || window.msCrypto;
      if (c && c.getRandomValues) { const a = new Uint32Array(1); c.getRandomValues(a); return a[0]; }
    } catch { /* fall through */ }
    return Math.floor(Math.random() * 4294967296);
  }
  function makePeerId() {
    let out = '';
    for (let i = 0; i < 16; i++) out += PEER_CHARS[rand32() % PEER_CHARS.length];
    return out;
  }
  function normCode(v) { return String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, ''); }
  function validCode(c) { return c.length === CODE_LEN && [...c].every((ch) => ALPHABET.includes(ch)); }
  function colorOf(i) { return COLORS[Math.abs(i) % COLORS.length]; }
  function myName(raw) {
    const n = cleanName(raw) || cleanName(S.name) || 'Player' + (10 + Math.floor(Math.random() * 89));
    S.name = n; store.set('coopName', n);
    return n;
  }

  /* ---------- tiny toast (own copy so co-op still works if app.js changes) ---------- */
  let toastTimer = 0;
  const toastEl = $('#toast');
  function toast(msg, ms = 2600) {
    if (!toastEl) return;
    toastEl.textContent = msg; toastEl.classList.add('show');
    clearTimeout(toastTimer); toastTimer = setTimeout(() => toastEl.classList.remove('show'), ms);
  }

  /* ---------- shared characters: the room's save ----------
     The game keeps every character and scene in one Flash SharedObject, which Ruffle stores in
     localStorage under "<host>/game/GachaLife.swf/gachalifebeta10". A room keeps ONE copy of that
     save. The host's save starts it (or the first save that turns up, so a guest with characters
     can seed a fresh room), and whenever any member's game writes a new save, that browser hands
     it to the server. The server versions it and passes it to everyone else, who put it into
     their own localStorage and reload the game so the new characters show up. Your own pre-room
     save is kept aside in "gachaweb.coopOwnSave" and can be brought back from the lobby. */
  const SOL_SUFFIX = '/game/GachaLife.swf/gachalifebeta10';
  const MAX_SAVE = 600 * 1024;
  const POLL_MS = 900, UPLOAD_SETTLE = 700, AUTO_RELOAD_MS = 3000, RELOAD_QUIET = 6000;
  const Y = {
    rev: 0, at: 0, by: '', kind: '', room: null, roomFP: null, // the room's shared save as we last heard of it
    seen: null, pending: null, dirty: false, sending: false, fail: '',
    needReload: false, auto: false, wait: false, backedUp: false,
  };
  let pollTimer = 0, uploadTimer = 0, uploadRetry = 0, reloadTimer = 0, lastReloadAt = 0;

  const ownSaveKey = () => location.hostname + SOL_SUFFIX;
  function readLocal(key) { try { return localStorage.getItem(key || ownSaveKey()); } catch { return null; } }
  /* Same check Ruffle makes before it accepts a save: base64 that decodes to 00 BF .... "TCSO". */
  function looksLikeSave(v) {
    if (typeof v !== 'string' || v.length < 32 || v.length > MAX_SAVE) return false;
    try {
      const b = atob(v);
      return b.length > 20 && b.charCodeAt(0) === 0 && b.charCodeAt(1) === 0xbf && b.slice(6, 10) === 'TCSO';
    } catch { return false; }
  }
  /* Put the save handed over by the page we just reloaded from into localStorage (see the note
     at the top of this file). Runs while this script is first evaluated — the game is still
     starting up in the background, so it reads this save. The note itself is read and removed
     further down (bootNote). */
  (function takeOverBootSave() {
    let note = null;
    try { note = JSON.parse(sessionStorage.getItem(BOOT_KEY) || 'null'); } catch { note = null; }
    if (!note || !looksLikeSave(note.save)) return;
    try { localStorage.setItem(ownSaveKey(), note.save); } catch { /* ignore */ }
  })();
  /* ---------- comparing saves by what they mean, not by their bytes ----------
     The game's save is a Flash SharedObject: base64 of a small header plus an AMF3 list of
     name/value pairs. Ruffle writes that list in a random order every run, and its string
     reference table follows the order, so the same characters saved twice are often DIFFERENT
     bytes. If we compared raw strings, every reload would look like an edit and players would
     keep re-uploading and reloading each other forever. So we decode the pairs and build an
     order-independent fingerprint: sorted "name=value" lines. Values that Ruffle would encode
     differently for the same meaning are normalised (int -1 vs 536870911, +0.0 vs -0.0).
     Returns null if the save does not parse (then the caller falls back to comparing raw strings).
     sameContent() below also looks past Studio pointer / option fields (see UI_ONLY_KEY). */
  /* Recent sync decisions, kept in sessionStorage so they survive a reload of this tab
     (shown by GachaCoop.state.live.trace for tests/debugging). */
  const TRACE_KEY = 'gachaweb.syncTrace';
  let TRACE = [];
  try { const t = JSON.parse(sessionStorage.getItem(TRACE_KEY) || '[]'); if (Array.isArray(t)) TRACE = t.slice(-40); } catch { TRACE = []; }
  function trace(msg) {
    try {
      TRACE.push(new Date().toISOString().slice(14, 23) + ' ' + msg);
      if (TRACE.length > 40) TRACE.shift();
      sessionStorage.setItem(TRACE_KEY, JSON.stringify(TRACE));
    } catch { /* ignore */ }
  }
  const FP_MISS = {};
  function fpOf(v) {
    if (typeof v !== 'string' || !v) return null;
    if (memoRaw === v) return memoFP;
    const fp = fpParse(v);
    memoRaw = v; memoFP = fp;
    return fp;
  }
  let memoRaw = null, memoFP = null;
  function fpParse(v) {
    let b;
    try { const s = atob(v); b = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i); } catch { return null; }
    const n = b.length;
    if (n < 46 || b[0] !== 0 || b[1] !== 0xbf || b[6] !== 0x54 || b[7] !== 0x43 || b[8] !== 0x53 || b[9] !== 0x4f) return null;
    if (b[36] !== 3) return null; // AMF3 only (AMF0 saves, if they ever appear, compare raw)
    let p = 18 + ((b[16] << 8) | b[17]) + 4; // after the name and the 4-byte body length
    if (p < 24 || p >= n) return null;
    const strings = []; // AMF3 string reference table
    let refs = 0;
    const u29 = () => {
      let x = b[p++];
      if (x < 0x80) return x;
      let val = x & 0x7f;
      for (let i = 0; i < 2; i++) { x = b[p++]; if (x < 0x80) return (val << 7) | x; val = (val << 7) | (x & 0x7f); }
      x = b[p++];
      return ((val << 8) | x) >>> 0;
    };
    const str = () => {
      if (p >= n) throw FP_MISS;
      const u = u29();
      if (u & 1) {
        const len = u >>> 1, end = p + len;
        if (end > n) throw FP_MISS;
        let s = '';
        let ascii = true;
        for (let i = p; i < end; i++) if (b[i] >= 0x80) { ascii = false; break; }
        if (ascii) for (let i = p; i < end; i++) s += String.fromCharCode(b[i]);
        else { try { s = new TextDecoder('utf-8').decode(b.subarray(p, end)); } catch { for (let i = p; i < end; i++) s += String.fromCharCode(b[i]); } }
        p = end;
        // Ruffle's encoder does not put empty strings in the reference table.
        if (len) { strings.push(s); refs += len; }
        return s;
      }
      const s = strings[u >>> 1];
      if (s === undefined) throw FP_MISS;
      return s;
    };
    const pairs = [];
    try {
      while (p < n) {
        const key = str();
        if (p >= n) throw FP_MISS;
        const m = b[p++];
        let val;
        if (m === 0x06) val = 's' + str();
        else if (m === 0x04) { const u = u29(); val = 'i' + ((u >>> 1) ^ -(u & 1)); }
        else if (m === 0x05) {
          if (p + 8 > n) throw FP_MISS;
          const dv = new DataView(b.buffer, b.byteOffset + p, 8); p += 8;
          let d = dv.getFloat64(0, false);
          if (d === 0) d = 0; // -0 and +0 are the same number
          val = 'd' + d;
        } else if (m === 0x00) val = 'u'; // undefined (AMF3 marker 0, not a reference here)
        else return null; // boolean / object / array / date …: don't guess, compare raw instead
        if (p >= n || b[p++] !== 0) return null; // each entry ends with one padding byte
        pairs.push(key + '=' + val);
      }
    } catch (e) {
      if (e !== FP_MISS) throw e;
      return null;
    }
    pairs.sort();
    return refs + '#' + pairs.join('\n');
  }
  /* Some fields only say what the Studio screen is pointing at (which character slot is picked,
     which one is on show) or are internal game options (o1…o50). The game rewrites them the
     moment someone taps a character or opens the editor — that is not a change to the characters
     or scenes, so it must not be shared and must not restart anyone's game. Two saves that differ
     only in these fields count as the same shared content. */
  const UI_ONLY_KEY = /^(?:scenechar[1-8]|sceneselectchar|o\d+)$/;
  function coreOf(fp) {
    const i = fp.indexOf('#');
    const keep = [];
    for (const l of fp.slice(i + 1).split('\n')) if (l && !UI_ONLY_KEY.test(l.slice(0, l.indexOf('=')))) keep.push(l);
    return fp.slice(0, i + 1) + keep.join('\n');
  }
  function sameContent(a, b) {
    if (a === b) return true;
    const fa = fpOf(a), fb = fpOf(b);
    if (!fa || !fb) return false;
    return fa === fb || coreOf(fa) === coreOf(fb);
  }
  function setRoomSave(data, rev, by, at) {
    Y.room = data; Y.roomFP = data ? fpOf(data) : null;
    Y.rev = Number(rev) || 0; Y.at = Number(at) || 0; Y.by = by || '';
  }

  function isTyping() { const G = window.GachaWeb; return !!(G && G.typing); }
  function backupOf() { const b = store.get('coopOwnSave', null); return b && typeof b.data === 'string' && looksLikeSave(b.data) ? b : null; }

  function resetSync() {
    clearTimeout(pollTimer); pollTimer = 0;
    clearTimeout(uploadTimer); uploadTimer = 0;
    clearTimeout(uploadRetry); uploadRetry = 0;
    clearTimeout(reloadTimer); reloadTimer = 0;
    Y.rev = 0; Y.at = 0; Y.by = ''; Y.kind = ''; Y.room = null; Y.roomFP = null; Y.seen = null; Y.pending = null;
    Y.dirty = false; Y.sending = false; Y.fail = ''; Y.needReload = false; Y.auto = false; Y.wait = false; Y.backedUp = false;
  }
  /* Watch our own copy of the game save for as long as we are in a room. */
  function startSync() {
    resetSync();
    Y.seen = readLocal(); // whatever is in the browser right now is the starting point
    pollTimer = setInterval(checkLocal, POLL_MS);
  }
  function checkLocal() {
    if (!S.role) return;
    const cur = readLocal();
    if (cur === Y.seen) return;
    if (!looksLikeSave(cur)) return; // not a complete save (yet) — look again next tick
    Y.seen = cur;
    if (Y.room && sameContent(cur, Y.room)) {
      // The game re-saved the same characters (Ruffle may order the keys differently): the room
      // already has this. Remember the new bytes as our copy of the room's save and share nothing.
      Y.room = cur; Y.roomFP = fpOf(cur);
      Y.dirty = false; Y.pending = null; Y.fail = ''; clearTimeout(uploadTimer); uploadTimer = 0; renderSync(); return;
    }
    Y.pending = cur; Y.dirty = true; Y.fail = '';
    renderSync();
    scheduleUpload();
  }
  function scheduleUpload(delay) {
    clearTimeout(uploadTimer); uploadTimer = 0;
    if (!S.role) return;
    uploadTimer = setTimeout(() => { uploadTimer = 0; flushUpload(); }, delay == null ? UPLOAD_SETTLE : delay);
  }
  /* Hand our newest save to the server. The game writes the save in one go, but we still wait a
     moment after seeing it change so we never send a half-written value. */
  async function flushUpload(keepalive) {
    if (!S.role || Y.sending || !Y.dirty || !Y.pending) return;
    const data = Y.pending, peer = S.peerId;
    if (!peer || (!isOnline() && !keepalive)) return;
    if (readLocal() !== data) { scheduleUpload(); return; } // the game wrote again — let the poll settle first
    // A background tab's game is paused and cannot say whether it already shows the edits in
    // this save. Hold the upload until the player is back in front, so the save still goes out
    // flagged "live" and nobody has to reload. (When the page is closing, send it as it is.)
    if (document.hidden && !keepalive && LIVE.bridge) {
      Y.sending = false; renderSync();
      return;
    }
    clearTimeout(uploadRetry); uploadRetry = 0;
    Y.sending = true; renderSync();
    // "live": this save only records scene/character edits that the room already received and
    // shows in real time (see "Live edits"), so nobody has to reload their game for it.
    const check = liveAdoptCheck(Y.room, data);
    const live = check.ok;
    LIVE.lastUpload = { live, why: check.reason, bad: check.bad.slice(0, 6) };
    trace('upload live=' + live + (live ? '' : ' (' + check.reason + ')'));
    const r = await api('/coop/save', { peer, data, live }, keepalive);
    if (peer !== S.peerId || !S.role) return;
    Y.sending = false;
    if (r && r.ok) {
      Y.fail = '';
      const prevRev = Y.rev, rev = Number(r.rev) || 0;
      // (when the server answers "same", the room's rev is ours and the bytes it holds are ours)
      if (rev >= prevRev) setRoomSave(data, rev || prevRev, S.me ? S.me.name : '', Number(r.at) || Date.now());
      // The server sends this line to everyone else; add the same line to our own room log.
      if (!r.same && rev > prevRev) pushLog({ t: 'sys', text: (S.me ? S.me.name : 'Someone') + ' updated the shared characters', ts: Date.now() });
      if (Y.pending === data) { Y.dirty = false; Y.pending = null; }
      renderSync();
      if (Y.dirty) scheduleUpload(300);
      return;
    }
    if (r && r.error === 'not-in-room') { endRoom('Lost connection to the room. Try joining again with the code.'); return; }
    if (r && (r.error === 'bad-save' || r.error === 'too-big')) { Y.dirty = false; Y.fail = r.error; renderSync(); return; }
    Y.fail = 'network'; renderSync();
    uploadRetry = setTimeout(() => { uploadRetry = 0; if (Y.dirty && isOnline()) flushUpload(); }, 2500);
  }
  /* Take a save that came from the room: keep our own aside, write the new one, reload if needed.
     `live` (from the server) says the save only holds edits the room already received in real time;
     if our game really shows them all (canLiveAdopt), the save is adopted without a reload. */
  function applyRemote(data, rev, by, at, kind, live) {
    rev = Number(rev) || 0;
    if (!looksLikeSave(data)) return;
    if (rev && rev <= Y.rev) return; // older than what we already have
    const key = ownSaveKey();
    const local = readLocal(key);
    const changed = local !== data;
    // Same characters, different bytes (e.g. our game re-saved the same thing): take the room's
    // bytes quietly. Nothing to back up, nothing to reload — the player sees no difference.
    const same = changed && sameContent(local, data);
    // The save only records edits that already showed up in our running game: no reload either.
    let liveOk = false;
    if (changed && !same && live === true) {
      const chk = liveAdoptCheck(local, data);
      liveOk = chk.ok;
      LIVE.lastAdopt = { ok: chk.ok, reason: chk.reason, bad: chk.bad.slice(0, 6), at: Date.now(), from: 'remote', hidden: document.hidden };
    }
    trace('save rev ' + rev + ' by ' + (by || '?') + ' live=' + (live === true) + ' changed=' + changed + ' same=' + same + (changed && !same && live === true ? ' liveOk=' + liveOk + ' why=' + (LIVE.lastAdopt && LIVE.lastAdopt.reason) : '') + ' hidden=' + document.hidden + ' bridge=' + LIVE.bridge + ' localLen=' + (local ? local.length : 'null'));
    // Keep the player's own characters aside, once: the first shared save that replaces them is
    // their pre-room save. Later updates (also after a page reload, when Y.backedUp is forgotten)
    // must not overwrite it — the copy stays until they bring their own characters back.
    if (changed && !same && local && looksLikeSave(local) && !Y.backedUp && !backupOf()) {
      Y.backedUp = true;
      store.set('coopOwnSave', { data: local, at: Date.now(), code: S.code });
    }
    if (changed) {
      try { localStorage.setItem(key, data); } catch { Y.fail = 'storage'; renderSync(); return; }
    }
    Y.seen = data; setRoomSave(data, rev || Y.rev, by || '', Number(at) || Date.now());
    Y.pending = null; Y.dirty = false; Y.fail = '';
    clearTimeout(uploadTimer); uploadTimer = 0;
    // The save only records live edits, but this tab is in the background and its paused game
    // cannot be asked yet: keep the save and decide the moment the player comes back (then it is
    // adopted without a reload — or, if the game really is missing something, reloaded as usual).
    if (changed && !same && live === true && !liveOk && document.hidden && LIVE.bridge) {
      LIVE.pendingAdopt = { old: local, data, by: by || '' };
      trace('pending adopt (tab hidden)');
      renderSync();
      return;
    }
    const reload = changed && !same && !liveOk;
    if (liveOk) afterLiveSave(by);
    else if (reload) afterRemoteSave(by, kind || 'update', false);
    else if (kind === 'join') afterRemoteSave(by, 'join', true); // a caption, but the game already shows these characters
    renderSync();
  }
  /* The save on disk is now new, but a running game still shows the old characters: reload it.
     skipReload is for a save with the same characters we already have. */
  function afterRemoteSave(by, kind, skipReload) {
    Y.needReload = false; Y.auto = false; clearTimeout(reloadTimer); reloadTimer = 0;
    const G = window.GachaWeb;
    const color = (S.members.find((m) => m.name === by) || {}).color || '#ffd166';
    if (kind === 'join') showCaption({ name: by || 'Room', color, text: by ? 'shared the room\u2019s characters' : 'loading the room\u2019s characters' });
    if (skipReload || !G) { renderSync(); return; } // (no app yet: the game has not booted, it will read the new save)
    Y.needReload = true; Y.by = by || ''; Y.kind = kind === 'join' ? 'join' : 'update';
    if (kind !== 'join') showCaption({ name: by || 'Room', color, text: 'updated the shared characters' });
    if (!G.started) {
      // The player has not pressed Start yet, but the game already booted in the background (Ruffle
      // keeps the save in memory for the whole page) and would write the old one over the room's.
      // Reload the page right away: it comes back into the room by itself (see reattach above).
      doReload();
      return;
    }
    scheduleReload(true);
  }
  /* Count down to an automatic reload. Not while the player is typing (a reload would eat it),
     not right after another reload, and not after they tapped Wait. */
  function scheduleReload(auto) {
    clearTimeout(reloadTimer); reloadTimer = 0;
    const G = window.GachaWeb;
    const can = !!(auto && !Y.wait && Y.needReload && G && G.started && !G.typing);
    Y.auto = can;
    if (can) {
      const quietLeft = RELOAD_QUIET - (Date.now() - lastReloadAt);
      if (quietLeft > 0) reloadTimer = setTimeout(() => { reloadTimer = 0; scheduleReload(true); }, quietLeft);
      else reloadTimer = setTimeout(() => {
        reloadTimer = 0; Y.auto = false;
        if (isTyping() || Y.wait) { renderSync(); return; } // they started typing during the countdown
        doReload();
      }, AUTO_RELOAD_MS);
    }
    renderSync();
  }
  /* Called by the app when a typing tray closes or the phone keyboard goes away: if a reload was
     put off because the player was typing, the countdown starts now. */
  function typingEnded() {
    if (S.role && Y.needReload && !Y.wait && !isTyping() && !Y.auto) scheduleReload(true);
  }
  /* Load the room's new characters: start the page fresh (Ruffle only reads a replaced save when the
     page loads) and come straight back into the room with the same peer id (see reattach above).
     If the player was playing, the game is started again by itself when it is ready. */
  function doReload() {
    if (!Y.needReload || !S.role) { renderSync(); return false; }
    trace('reload page (by ' + (Y.by || '?') + ', ' + (Y.kind || 'update') + ')');
    Y.needReload = false; Y.auto = false; Y.wait = false; Y.dirty = false; Y.pending = null;
    clearTimeout(reloadTimer); reloadTimer = 0; clearTimeout(uploadTimer); uploadTimer = 0;
    lastReloadAt = Date.now();
    saveSession();
    // Carry the save the fresh page must use (the room's, or the one just restored) across the
    // reload — see takeOverBootSave at the top of this file.
    const intended = Y.room && looksLikeSave(Y.room) ? Y.room : readLocal();
    try { sessionStorage.setItem(BOOT_KEY, JSON.stringify({ save: intended })); } catch { /* ignore */ }
    countReload();
    try { window.location.reload(); } catch { /* ignore */ }
    return true;
  }
  function syncSummary() {
    const me = S.me ? S.me.name : '';
    if (Y.fail === 'network') return { mode: 'error', text: 'Couldn\u2019t share characters \u2014 retrying\u2026' };
    if (Y.fail === 'too-big') return { mode: 'error', text: 'Couldn\u2019t share: the save is too big' };
    if (Y.fail === 'bad-save') return { mode: 'error', text: 'Couldn\u2019t share characters (unreadable save)' };
    if (Y.fail === 'storage') return { mode: 'error', text: 'Couldn\u2019t store the shared characters in this browser' };
    if (Y.sending || Y.dirty) {
      if (!isOnline() && !Y.sending) return { mode: 'busy', text: 'Characters will be shared when you reconnect' };
      return { mode: 'busy', text: 'Sharing characters\u2026' };
    }
    if (Y.needReload) return { mode: 'load', text: (Y.by ? Y.by + (Y.kind === 'join' ? ' shared the room\u2019s characters' : ' updated the shared characters') : 'New shared characters') };
    if (Y.room) return { mode: 'ok', text: Y.by === me ? 'Shared characters saved \u00b7 yours' : 'Shared characters saved \u00b7 by ' + (Y.by || 'the room') };
    return { mode: 'idle', text: 'Shared characters \u00b7 not saved yet' };
  }
  function renderSync() {
    const on = !!S.role;
    const sum = on ? syncSummary() : { mode: 'idle', text: 'Shared characters \u00b7 not saved yet' };
    syncRow.dataset.mode = sum.mode;
    syncText.textContent = sum.text;
    btnSyncRow.hidden = !(on && Y.needReload && !Y.sending);
    // the pill sits on the game frame whenever a reload is pending (or counting down)
    const pill = on && Y.needReload;
    syncPill.hidden = !pill;
    if (pill) {
      const what = Y.by ? (Y.kind === 'join' ? Y.by + ' shared the room\u2019s characters' : Y.by + ' updated the characters') : 'New shared characters in the room';
      syncPillText.textContent = Y.auto ? what + ' \u2014 loading\u2026' : what;
      btnSyncWait.hidden = !Y.auto;
      syncPill.dataset.mode = Y.auto ? 'auto' : 'wait';
    }
  }
  /* Bring back the save the player had before joining a room (kept aside when the room's save replaced it). */
  function renderRestore() {
    const b = !isOn() ? backupOf() : null;
    const ok = !!(b && b.data !== readLocal());
    btnRestore.hidden = !ok;
    if (ok) btnRestore.textContent = 'Bring back my own characters from before the room' + (b.code ? ' (' + b.code + ')' : '');
  }
  function restoreOwn() {
    const b = backupOf();
    if (!b) { renderRestore(); return false; }
    try { localStorage.setItem(ownSaveKey(), b.data); } catch { toast('Could not restore the save in this browser', 2600); return false; }
    try { localStorage.removeItem('gachaweb.coopOwnSave'); } catch { /* ignore */ }
    renderRestore();
    lobbyStatus.textContent = 'Your own characters are back.';
    const G = window.GachaWeb;
    if (G && G.started) {
      // Ruffle only reads a replaced save when the page loads afresh: reload, and start the game
      // again by itself once it is ready (see waitToAutoStart), with a word of confirmation.
      try { sessionStorage.setItem(BOOT_KEY, JSON.stringify({ started: true, toast: 'Your own characters are back', save: b.data })); } catch { /* ignore */ }
      countReload();
      try { window.location.reload(); } catch { /* ignore */ }
      return true;
    }
    toast('Your own characters are back \u2014 they\u2019ll show when you start the game', 2800);
    return true;
  }

  /* ---------- game-screen overlay: captions + reactions ---------- */
  const CAP_MS = 14000;
  function resizeOverlayFont() {
    const w = gameFrame.clientWidth || 850;
    const px = Math.max(11.5, Math.min(21, w * 0.0255)).toFixed(1) + 'px';
    overlay.style.fontSize = px; fx.style.fontSize = px;
    syncPill.style.fontSize = Math.max(10.5, Math.min(13.5, w * 0.0165)).toFixed(1) + 'px';
  }
  if (typeof ResizeObserver === 'function') new ResizeObserver(resizeOverlayFont).observe(gameFrame);
  window.addEventListener('resize', resizeOverlayFont);
  resizeOverlayFont();

  function showCaption(entry) {
    if (!S.showOnGame || !S.role) return;
    while (overlay.children.length >= 3) overlay.firstElementChild.remove();
    const pill = document.createElement('div');
    pill.className = 'coop-cap';
    const b = document.createElement('b');
    b.style.color = entry.color || '#ffd166';
    b.textContent = entry.name;
    const s = document.createElement('span');
    s.textContent = entry.text;
    pill.append(b, s);
    overlay.appendChild(pill);
    setTimeout(() => { pill.classList.add('out'); setTimeout(() => pill.remove(), 450); }, CAP_MS);
    while (overlay.children.length > 3) overlay.firstElementChild.remove();
  }
  function clearCaptions() { overlay.textContent = ''; }
  function showReaction(r) {
    if (!S.showOnGame || !S.role) return;
    const n = 5;
    for (let i = 0; i < n; i++) {
      const e = document.createElement('span');
      e.className = 'coop-react-emoji';
      e.textContent = r.emoji;
      e.style.left = (12 + Math.random() * 76).toFixed(1) + '%';
      e.style.animationDelay = (i * 90) + 'ms';
      e.style.setProperty('--drift', ((Math.random() - 0.5) * 90).toFixed(0) + 'px');
      fx.appendChild(e);
      setTimeout(() => e.remove(), 2100 + i * 90);
    }
    const tag = document.createElement('div');
    tag.className = 'coop-react-tag';
    const b = document.createElement('b'); b.style.color = r.color || '#ffd166'; b.textContent = r.name;
    tag.append(b, document.createTextNode(' ' + r.emoji));
    fx.appendChild(tag);
    setTimeout(() => tag.remove(), 2600);
  }
  function clearFx() { fx.textContent = ''; }

  /* ==========================================================================
     Playing together: what each member is doing (presence), friends' cursors
     and taps on your game, the party bar above the dock, live screen tiles
     (on the game and in the room dialog) and the enlarged view of a friend.
     ========================================================================== */
  const PRES_STATES = ['play', 'menu', 'typing', 'edit', 'away'];
  const PRES_LONG = { play: 'playing', menu: 'at the start screen', typing: 'typing\u2026', edit: 'adding text', away: 'away' };
  const PRES_SHORT = { play: 'playing', menu: 'at menu', typing: 'typing\u2026', edit: 'adding text', away: 'away' };
  const FRAME_RE = /^data:image\/jpeg;base64,[A-Za-z0-9+/]+=*$/;
  const FRAME_STALE = 9000, POINT_GAP = 70, GHOST_HOLD = 5500;
  const GHOST_SVG = '<svg class="coop-ghost-cursor" viewBox="0 0 24 24" aria-hidden="true"><path d="M4.6 2.6l14.8 8.5-6.5 1.5-3.3 5.9z"/></svg>';
  /* "Away" means the tab has been out of sight (or the phone locked) for a little while — a quick
     glance at another tab should not make you vanish from the room. */
  const AWAY_AFTER = 12000;
  const LIVE = {
    frames: new Map(), ghosts: new Map(), liveSig: null, peekId: null, unread: 0, lastPres: '', away: false, hiddenAt: 0,
    // real-time edits (see "Live edits" below)
    bridge: false, keys: null, keyCount: 0, out: new Map(), localAt: new Map(), inQ: [], inLen: 0, flushTimer: 0, applyTimer: 0, sent: 0, applied: 0, adopted: 0, askedFor: new Set(),
    pendingAdopt: null, // a live save that arrived while the tab was hidden (decided once the game answers again)
    lastUpload: null, // how our last save was flagged for the room (diagnostics: { live, why, bad })
    lastAdopt: null, // how the last incoming live save was judged (diagnostics: { ok, reason, bad, at, from })
    visAt: 0, // when the tab last came back in front (see liveTick)
  };
  const safeColor = (c) => (/^#[0-9a-f]{6}$/i.test(String(c || '')) ? String(c) : '#ffd166');
  const initialOf = (n) => { const s = cleanName(n); return (s ? s[0] : '?').toUpperCase(); };
  function presOf(m) { const p = m && m.pres; return p && PRES_STATES.includes(p.s) ? p.s : null; }
  const presLabel = (s) => (s ? PRES_LONG[s] : 'in the room');
  function shortPres(s, has, stale) {
    if (!has) return s === 'menu' ? 'at menu' : s === 'away' ? 'away' : 'connecting\u2026';
    if (stale) return 'not live';
    return s ? PRES_SHORT[s] : '';
  }

  /* ---------- what am I doing right now ---------- */
  function localPresence() {
    if (LIVE.away) return { s: 'away', text: '' };
    if (document.hidden) {
      if (!LIVE.hiddenAt) LIVE.hiddenAt = Date.now();
      if (Date.now() - LIVE.hiddenAt >= AWAY_AFTER) return { s: 'away', text: '' };
    } else LIVE.hiddenAt = 0;
    const G = window.GachaWeb;
    if (appEl && appEl.dataset.sheet === 'text') return { s: 'edit', text: '' }; // Text Studio open: placing text on the game
    if (appEl && appEl.dataset.sheet === 'chars') return { s: G && G.started ? 'play' : 'menu', text: '' }; // Char codes sheet
    if (G && G.typing) return { s: 'typing', text: '' }; // typing tray / phone keyboard
    if (!G || !G.started) return { s: 'menu', text: '' };
    return { s: 'play', text: '' };
  }
  function sendPresence(force) {
    if (!isOnline() || !S.peerId) return;
    const p = localPresence();
    if (!force && p.s === LIVE.lastPres) return;
    LIVE.lastPres = p.s;
    say(S.peerId, { t: 'presence', s: p.s, text: p.text || '' });
    renderPartyWho();
  }
  function applyPresence(id, pres) {
    const m = S.members.find((x) => x.id === id);
    if (!m) return;
    m.pres = pres && PRES_STATES.includes(pres.s) ? { s: pres.s, text: cleanText(pres.text).slice(0, 40), ts: Number(pres.ts) || Date.now() } : null;
    renderPartyWho(); renderMembers(); renderLive();
  }

  /* ---------- friends' cursors and taps on the game frame ---------- */
  let pointTimer = 0, pendingPoint = null, lastPointAt = 0;
  function sendPoint(x, y, down) {
    if (!S.role || !isOnline() || !S.peerId || !S.showOnGame) return;
    say(S.peerId, { t: 'point', x, y, down: !!down });
  }
  function postPoint(x, y, down) {
    const now = Date.now();
    if (down) { clearTimeout(pointTimer); pointTimer = 0; pendingPoint = null; lastPointAt = now; sendPoint(x, y, true); return; }
    if (now - lastPointAt >= POINT_GAP) { clearTimeout(pointTimer); pointTimer = 0; pendingPoint = null; lastPointAt = now; sendPoint(x, y, false); return; }
    pendingPoint = { x, y };
    if (!pointTimer) pointTimer = setTimeout(() => {
      pointTimer = 0; const p = pendingPoint; pendingPoint = null;
      if (p) { lastPointAt = Date.now(); sendPoint(p.x, p.y, false); }
    }, POINT_GAP - (now - lastPointAt));
  }
  function trackPoint(e, down) {
    if (!S.role || !S.showOnGame || !isOnline() || !S.peerId) return;
    const r = gameFrame.getBoundingClientRect();
    if (!r.width || !r.height) return;
    const x = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
    const y = Math.min(1, Math.max(0, (e.clientY - r.top) / r.height));
    postPoint(Math.round(x * 1000) / 1000, Math.round(y * 1000) / 1000, !!down);
  }
  gameFrame.addEventListener('pointermove', (e) => trackPoint(e, false), true);
  gameFrame.addEventListener('pointerdown', (e) => trackPoint(e, true), true);

  function removeGhost(id) {
    const g = LIVE.ghosts.get(id); if (!g) return;
    clearTimeout(g.hideTimer); g.el.remove(); LIVE.ghosts.delete(id);
  }
  function clearGhosts() { [...LIVE.ghosts.keys()].forEach(removeGhost); ghostsEl.textContent = ''; }
  function applyGhost(p) {
    if (!S.role || !p || !S.showOnGame || !S.peerId) return;
    const id = String(p.id || '');
    if (!id || id === S.peerId) return;
    const x = Number(p.x), y = Number(p.y);
    if (!(x >= 0 && x <= 1 && y >= 0 && y <= 1)) return;
    let g = LIVE.ghosts.get(id);
    if (!g) {
      const el = document.createElement('div');
      el.className = 'coop-ghost';
      el.innerHTML = GHOST_SVG + '<span class="coop-ghost-tag"></span><i class="coop-ghost-tap"></i>';
      ghostsEl.appendChild(el);
      g = { el, tag: el.querySelector('.coop-ghost-tag'), at: 0, hideTimer: 0 };
      LIVE.ghosts.set(id, g);
    }
    g.el.style.setProperty('--gc', safeColor(p.color));
    g.tag.textContent = cleanName(p.name) || 'Pal';
    g.el.style.left = (x * 100).toFixed(2) + '%';
    g.el.style.top = (y * 100).toFixed(2) + '%';
    g.el.classList.add('is-on');
    if (p.d) { g.el.classList.remove('is-down'); void g.el.offsetWidth; g.el.classList.add('is-down'); }
    g.at = Date.now();
    clearTimeout(g.hideTimer);
    g.hideTimer = setTimeout(() => { const cur = LIVE.ghosts.get(id); if (cur === g && Date.now() - g.at >= GHOST_HOLD) g.el.classList.remove('is-on'); }, GHOST_HOLD + 150);
  }

  /* ---------- small live pictures of each member's game screen ---------- */
  /* 400 px wide is sharp enough for the enlarged view on a phone and still a small JPEG; if a busy
     screen ever encodes past what the server accepts (48 KB of text), step down until it fits. */
  const FRAME_STEPS = [[400, 0.58], [340, 0.52], [280, 0.5], [240, 0.5]];
  const FRAME_MAX = 46000;
  let frameBusy = false, lastFrameAt = 0;
  async function grabFrameImg(G) {
    try {
      for (const [w, q] of FRAME_STEPS) {
        const out = await G.thumbFrame(w, q);
        if (out && typeof out.img === 'string' && out.img.length <= FRAME_MAX) return out.img;
      }
    } catch { /* ignore */ }
    return null;
  }
  async function frameTick(force) {
    if (!isOnline() || !S.shareFrame || frameBusy || document.hidden || LIVE.away) return;
    const gap = isTouch() ? 2600 : 1800;
    if (!force && Date.now() - lastFrameAt < gap) return;
    const G = window.GachaWeb;
    if (!G || !G.started || typeof G.thumbFrame !== 'function' || G.typing) return;
    const peer = S.peerId;
    frameBusy = true;
    try {
      const img = await grabFrameImg(G);
      if (!img) return;
      lastFrameAt = Date.now();
      if (S.peerId !== peer || !S.role || !S.shareFrame || !isOnline()) return;
      say(peer, { t: 'frame', img });
    } catch { /* ignore */ } finally { frameBusy = false; }
  }
  function applyFrames(obj) {
    const now = Date.now();
    LIVE.frames.clear();
    if (obj && typeof obj === 'object') {
      Object.keys(obj).forEach((id) => {
        const img = obj[id];
        if (typeof img === 'string' && img.length <= 60000 && FRAME_RE.test(img)) LIVE.frames.set(id, { img, at: now - 1800 });
      });
    }
    LIVE.liveSig = null;
    pruneLive();
  }
  function onStreamFrame(d) {
    if (!S.role || !d || typeof d.img !== 'string' || !FRAME_RE.test(d.img)) return;
    const id = String(d.id || '');
    if (!id || id === S.peerId) return;
    if (!S.members.some((m) => m.id === id)) return;
    LIVE.frames.set(id, { img: d.img, at: Date.now() });
    renderLive();
  }
  function pruneLive() {
    const ids = new Set(S.members.map((m) => m.id));
    [...LIVE.frames.keys()].forEach((id) => { if (!ids.has(id)) LIVE.frames.delete(id); });
    [...LIVE.ghosts.keys()].forEach((id) => { if (!ids.has(id)) removeGhost(id); });
    if (LIVE.peekId && !ids.has(LIVE.peekId)) closePeek();
    LIVE.liveSig = null;
  }

  /* ---------- live screen tiles (friends' screens; never your own) ---------- */
  function othersInRoom() { return S.role ? S.members.filter((m) => !(S.me && m.id === S.me.id)) : []; }
  function buildStrip(strip, list) {
    strip.textContent = '';
    list.forEach((m) => {
      const f = LIVE.frames.get(m.id);
      const has = !!(f && f.img);
      const btn = document.createElement('button');
      btn.type = 'button'; btn.className = 'coop-tile' + (has ? '' : ' is-waiting');
      btn.dataset.id = m.id; btn.dataset.ini = initialOf(m.name);
      btn.style.setProperty('--mc', safeColor(m.color));
      btn.title = 'Watch ' + (m.name || 'friend') + '\u2019s screen';
      btn.setAttribute('aria-label', btn.title);
      if (has) {
        const img = document.createElement('img'); img.alt = ''; img.draggable = false; img.decoding = 'async'; img.src = f.img;
        btn.appendChild(img);
      }
      const live = document.createElement('span'); live.className = 'coop-tile-live'; live.innerHTML = '<i></i>Live';
      const nm = document.createElement('span'); nm.className = 'coop-tile-name';
      const b = document.createElement('b'); b.textContent = m.name || 'Pal';
      const sm = document.createElement('small'); sm.textContent = shortPres(presOf(m), has, false);
      nm.append(b, sm);
      btn.append(live, nm);
      btn.addEventListener('click', () => openPeek(m.id));
      strip.appendChild(btn);
    });
  }
  function markStale() {
    const now = Date.now();
    [liveStrip, peeksEl].forEach((strip) => {
      [...strip.children].forEach((tile) => {
        const id = tile.dataset.id;
        const m = S.members.find((x) => x.id === id); if (!m) return;
        const f = LIVE.frames.get(id);
        const stale = !!(f && now - f.at > FRAME_STALE);
        tile.classList.toggle('is-stale', stale);
        const sm = tile.querySelector('.coop-tile-name small'); if (sm) sm.textContent = shortPres(presOf(m), !!f, stale);
        const b = tile.querySelector('.coop-tile-name b'); if (b) b.textContent = m.name || 'Pal';
      });
    });
    if (LIVE.peekId) renderPeek();
  }
  function renderLive() {
    const others = othersInRoom();
    const sig = others.map((m) => m.id + ':' + presOf(m) + ':' + ((LIVE.frames.get(m.id) || {}).img || '').length + ':' + ((LIVE.frames.get(m.id) || {}).img || '').slice(-12)).join('|');
    if (sig !== LIVE.liveSig) {
      LIVE.liveSig = sig;
      buildStrip(liveStrip, others);
      buildStrip(peeksEl, others);
    }
    const any = others.length > 0;
    liveBox.hidden = !any;
    peeksEl.hidden = !(any && S.peeks);
    markStale();
  }

  /* ---------- enlarged view of a friend's screen ---------- */
  function openPeek(id) {
    if (!S.role) return;
    const m = S.members.find((x) => x.id === id); if (!m) return;
    LIVE.peekId = id; peekDlg.hidden = false; closeEmotes();
    renderPeek();
  }
  function closePeek() {
    LIVE.peekId = null; peekDlg.hidden = true;
    try { peekImg.removeAttribute('src'); } catch { /* ignore */ }
    peekImg.dataset.src = ''; peekImg.classList.add('is-waiting');
  }
  function renderPeek() {
    const m = LIVE.peekId && S.members.find((x) => x.id === LIVE.peekId);
    if (!m) { closePeek(); return; }
    const f = LIVE.frames.get(m.id);
    const stale = !!(f && Date.now() - f.at > FRAME_STALE);
    peekName.textContent = m.name || 'Friend';
    peekCard.style.setProperty('--pc', safeColor(m.color));
    peekSub.textContent = '\u00b7 ' + presLabel(presOf(m)) + (stale ? ' \u00b7 screen not live right now' : '');
    if (f && f.img) {
      if (peekImg.dataset.src !== f.img) { peekImg.src = f.img; peekImg.dataset.src = f.img; }
      peekImg.classList.remove('is-waiting');
      peekImg.alt = (m.name || 'Friend') + '\u2019s game screen, live';
    } else {
      if (peekImg.dataset.src !== '') { peekImg.removeAttribute('src'); peekImg.dataset.src = ''; }
      peekImg.classList.add('is-waiting');
      peekImg.alt = 'Waiting for ' + (m.name || 'friend') + '\u2019s screen';
    }
  }
  btnPeekClose.addEventListener('click', closePeek);
  peekDlg.addEventListener('click', (e) => { if (e.target && e.target.hasAttribute && e.target.hasAttribute('data-peek-close')) closePeek(); });
  btnPeekRoom.addEventListener('click', () => { closePeek(); openDialog(); });

  /* ---------- reaction popover on the game ---------- */
  function toggleEmotes(force) {
    const open = force == null ? emotesEl.hidden : !!force;
    emotesEl.hidden = !open;
    btnEmote.setAttribute('aria-expanded', String(open));
  }
  function closeEmotes() { if (!emotesEl.hidden) toggleEmotes(false); }
  btnEmote.addEventListener('click', () => toggleEmotes());
  document.addEventListener('pointerdown', (e) => {
    if (emotesEl.hidden) return;
    const t = e.target;
    if (t && t.closest && (t.closest('#coopPartyEmotes') || t.closest('#btnCoopEmote'))) return;
    closeEmotes();
  }, true);

  /* ---------- the party bar above the dock ---------- */
  function renderUnread() {
    const n = S.role ? LIVE.unread : 0;
    unreadEl.hidden = !(n > 0);
    unreadEl.textContent = n > 99 ? '99+' : String(n);
  }
  function renderPartyWho() {
    partyWho.textContent = '';
    const meId = S.me && S.me.id;
    S.members.forEach((m) => {
      const mine = !!meId && m.id === meId;
      const s = mine ? localPresence().s : presOf(m);
      const chip = document.createElement('span');
      chip.className = 'coop-who' + (mine ? ' is-me' : '');
      chip.dataset.pres = s || 'none';
      chip.style.setProperty('--mc', safeColor(m.color));
      const name = m.name || 'Pal';
      chip.title = name + (mine ? ' (you)' : '') + ' \u2014 ' + presLabel(s);
      const av = document.createElement('i'); av.className = 'coop-who-av'; av.textContent = initialOf(name);
      const nm = document.createElement('b'); nm.className = 'coop-who-name'; nm.textContent = name;
      const st = document.createElement('i'); st.className = 'coop-who-state'; st.textContent = s === 'typing' ? 'typing\u2026' : s === 'edit' ? 'adding text' : '';
      chip.append(av, nm, st);
      partyWho.appendChild(chip);
    });
  }
  function renderParty() {
    const on = !!S.role;
    partyEl.hidden = !on;
    // lets the captions / reactions on the game make room for the bar (see coop.css)
    if (appEl) appEl.classList.toggle('has-party', on);
    if (!on) { closeEmotes(); closePeek(); LIVE.unread = 0; }
    const code = S.code || '-----';
    if (partyCode.textContent !== code) partyCode.textContent = code;
    btnPeeks.setAttribute('aria-pressed', String(!!S.peeks));
    partyEl.classList.toggle('is-offline', on && S.status !== 'online');
    renderPartyWho(); renderLive(); renderUnread();
  }
  btnPeeks.addEventListener('click', () => {
    S.peeks = !S.peeks; store.set('coopPeeks', S.peeks);
    btnPeeks.setAttribute('aria-pressed', String(S.peeks));
    renderLive();
    toast(S.peeks ? 'Showing friends\u2019 screens' : 'Friends\u2019 screens hidden', 1500);
  });
  btnChat.addEventListener('click', () => { closeEmotes(); openDialog(); });

  /* ==========================================================================
     Live edits: scene and character changes made inside the running game show
     up on everyone else's game straight away, without saving or reloading.
     --------------------------------------------------------------------------
     The game page (public/game/GachaLife.swf, patched — see tools/swf-bridge/) watches the
     Studio scene + the twenty characters and calls window.gachawebLivePush with only the fields
     that changed ("xpos1=312&fronthair1=4"). We bundle those into short "edit" messages and
     send them to the room; the server merges them and passes them on, and the other members
     hand them to their own game (GachaWeb.live.apply), which writes the variables and redraws
     the screen the player is on. When someone joins, the host publishes the whole state once
     ("ask"), and the join reply carries the room's merged state for the newcomer. When a save
     follows an edit that everyone already sees, the others adopt the save without reloading.
     With the plain (unpatched) game none of this is available and everything falls back to the
     page-reload sync above (liveAdopt is false, liveTick does nothing).
     ========================================================================== */
  const LIVE_GAP = 70; // ms between two bundles of outgoing edits (about 14 a second while dragging)
  const LOCAL_GRIP = 420; // ms during which a field I changed myself is not overwritten by an incoming edit
  const WAKE_GRACE = 8000; // ms a tab that just came back in front waits for the paused game's bridge to answer again
  // ?live=0 in the page address switches real-time edits off: every shared-save update then goes
  // back to the page-reload way (also what happens with an unpatched game, see liveBridge).
  const LIVE_OFF = /[?&]live=0\b/.test(location.search);
  function liveBridge() {
    if (LIVE_OFF) return null;
    const G = window.GachaWeb;
    if (!G || !G.live || typeof G.live.info !== 'function') return null;
    let info = null;
    try { info = G.live.info(); } catch { info = null; }
    return info ? { G, info } : null;
  }
  function onLivePush(str) {
    if (!S.role || !S.peerId || !str || !isOnline()) return;
    let n = 0;
    const now = performance.now();
    String(str).split('&').forEach((part) => {
      const eq = part.indexOf('=');
      if (eq <= 0) return;
      const k = part.slice(0, eq);
      LIVE.out.set(k, part);
      LIVE.localAt.set(k, now); // fields I just changed myself win over a friend's change for a moment
      n++;
    });
    if (!n || !LIVE.out.size) return;
    if (LIVE.localAt.size > 600) pruneLocalAt(now);
    if (LIVE.out.size > 250) { liveFlushNow(); return; } // e.g. the whole scene after "ask": send at once
    if (!LIVE.flushTimer) LIVE.flushTimer = setTimeout(liveFlushNow, LIVE_GAP);
  }
  function pruneLocalAt(now) {
    for (const [k, t] of LIVE.localAt) if (now - t > LOCAL_GRIP) LIVE.localAt.delete(k);
  }
  function liveFlushNow() {
    clearTimeout(LIVE.flushTimer); LIVE.flushTimer = 0;
    if (!LIVE.out.size) return;
    const peer = S.peerId;
    if (!S.role || !peer || !isOnline()) { LIVE.out.clear(); return; }
    const d = [...LIVE.out.values()].join('&');
    LIVE.out.clear();
    if (!d || d.length > 90000) return;
    LIVE.sent++;
    say(peer, { t: 'edit', d });
  }
  function queueApply(str) {
    if (typeof str !== 'string' || !str) return;
    LIVE.inQ.push(str); LIVE.inLen += str.length;
    if (LIVE.inLen > 300000) { LIVE.inQ = LIVE.inQ.slice(-6); LIVE.inLen = LIVE.inQ.reduce((a, s) => a + s.length, 0); }
    if (LIVE.bridge && !LIVE.applyTimer) LIVE.applyTimer = setTimeout(applyFlush, 45);
  }
  function applyFlush() {
    clearTimeout(LIVE.applyTimer); LIVE.applyTimer = 0;
    if (!LIVE.inQ.length) return;
    const b = liveBridge(); if (!b) return; // game not loaded yet: liveTick tries again
    const d = LIVE.inQ.join('&');
    LIVE.inQ = []; LIVE.inLen = 0;
    // Fields this player changed within the last moment are not overwritten by a friend's change
    // arriving at the same time (two people dragging the same character would otherwise fight);
    // the friend's value is applied a little later, once the local hand has stopped.
    const now = performance.now();
    const keep = [], later = [];
    let skipped = 0;
    d.split('&').forEach((part) => {
      const eq = part.indexOf('=');
      const k = eq > 0 ? part.slice(0, eq) : '';
      const t = k ? LIVE.localAt.get(k) : 0;
      if (t && now - t < LOCAL_GRIP) { later.push(part); skipped++; } else keep.push(part);
    });
    if (keep.length) {
      try {
        b.G.live.apply(keep.join('&')); LIVE.applied++;
        if (now - (LIVE.trAt || 0) > 900) { LIVE.trAt = now; trace('applied ' + keep.length + ' edit field(s)' + (skipped ? ', held back ' + skipped : '') + ' (' + keep.slice(0, 3).join(', ').slice(0, 80) + ')'); }
      } catch { /* ignore */ }
    }
    if (skipped) {
      LIVE.inQ.unshift(later.join('&')); LIVE.inLen += later.join('&').length;
      LIVE.applyTimer = setTimeout(applyFlush, LOCAL_GRIP);
    } else if (LIVE.pendingAdopt) {
      checkPendingAdopt(); // the game just caught up: a deferred save can be adopted now
    }
  }
  /* the room's merged live state (an object of field -> value), e.g. from a join reply or reconnect */
  function queueLiveState(obj) {
    if (!obj || typeof obj !== 'object') return;
    const parts = [];
    Object.keys(obj).forEach((k) => {
      if (!/^[a-z][a-z0-9]{0,23}$/.test(k)) return;
      const v = obj[k];
      parts.push(k + '=' + encodeURIComponent(String(v == null ? '' : v)));
    });
    if (parts.length) queueApply(parts.join('&'));
  }
  function onStreamEdit(d) {
    if (!S.role || !d || typeof d.d !== 'string' || !d.d) return;
    if (d.from && d.from === S.peerId) return;
    queueApply(d.d);
  }
  function onStreamAsk(d) {
    // someone joined: publish every watched field once so their game starts from the real state
    const by = d && d.by ? String(d.by) : '';
    if (by) LIVE.askedFor.add(by);
    if (!S.role || !isOnline()) return;
    liveTick();
    const b = liveBridge();
    if (b && LIVE.bridge) { try { b.G.live.ask(); } catch { /* ignore */ } }
  }
  /* Called several times a second while in a room: wakes the bridge up once the game is loaded
     (and again after the game restarts, which forgets that it was watching), and clears the way
     for edits that arrived while the game was still loading. */
  function liveTick() {
    const b = liveBridge();
    if (!b) {
      // A background tab's game is paused, so the bridge cannot answer there. Remember what we
      // knew (bridge on, watched keys) and pick up again as soon as the tab is back in front;
      // only forget it when the game really has no bridge (unpatched SWF, or live switched off).
      // Right after the tab comes back the paused game can take several seconds to answer again.
      // During that wake-up nothing is forgotten: a live save that arrived in the background
      // waits in pendingAdopt until the game answers (then it is adopted without a reload), and
      // the "no bridge" conclusion is only drawn after the game stayed silent for WAKE_GRACE.
      if (LIVE.bridge && !document.hidden) {
        if (LIVE.pendingAdopt) return; // the game is only waking up; checkPendingAdopt decides once it answers
        if (Date.now() - LIVE.visAt > WAKE_GRACE) { LIVE.bridge = false; LIVE.keys = null; trace('bridge gone (no answer after waking)'); }
      }
      return;
    }
    if (!S.role || !isOnline()) return;
    if (!LIVE.bridge) {
      LIVE.bridge = true;
      trace('live bridge ready (' + b.info + ') hidden=' + document.hidden);
      try {
        b.G.live.onPush(onLivePush);
        const ks = b.G.live.keys();
        if (ks) { LIVE.keys = new Set(ks.split(' ')); LIVE.keyCount = LIVE.keys.size; }
      } catch { /* ignore */ }
    }
    if (!LIVE.bridge) return;
    if (b.info.slice(0, 3) === 'off') { try { b.G.live.on(); } catch { /* ignore */ } } // (re)started game: watch again
    if (LIVE.inQ.length && !LIVE.applyTimer) LIVE.applyTimer = setTimeout(applyFlush, 45);
    else if (LIVE.pendingAdopt && !LIVE.inQ.length && !LIVE.applyTimer) checkPendingAdopt();
  }
  /* A save that only records live edits arrived while the tab was in the background, where the
     paused game cannot be asked what it shows. Once the game answers again, adopt the save if
     the game already has it all — otherwise fall back to the reload as usual. */
  function checkPendingAdopt() {
    const p = LIVE.pendingAdopt; if (!p) return;
    if (document.hidden) return; // still in the background: decide once the tab is back in front
    const b = liveBridge(); if (!b) return;
    LIVE.pendingAdopt = null;
    const chk = liveAdoptCheck(p.old, p.data);
    LIVE.lastAdopt = { ok: chk.ok, reason: chk.reason, bad: chk.bad.slice(0, 6), at: Date.now(), from: 'pending' };
    trace('pending adopt decided: ' + (chk.ok ? 'adopt live' : 'reload (' + chk.reason + ')'));
    if (chk.ok) afterLiveSave(p.by);
    else afterRemoteSave(p.by, 'update', false);
  }
  function resetLiveEdit() {
    const G = window.GachaWeb;
    if (G && G.live) { try { G.live.off(); G.live.onPush(null); } catch { /* ignore */ } }
    clearTimeout(LIVE.flushTimer); LIVE.flushTimer = 0;
    clearTimeout(LIVE.applyTimer); LIVE.applyTimer = 0;
    LIVE.out.clear(); LIVE.localAt.clear(); LIVE.inQ = []; LIVE.inLen = 0; LIVE.bridge = false; LIVE.askedFor.clear(); LIVE.pendingAdopt = null; LIVE.lastAdopt = null;
  }
  /* Does the running game already show everything in `newSave`, given that the room's previous
     save was `oldSave`? True when every field that differs between the two saves is a live field
     AND the game's current value equals the new save's value (so the save only records edits
     that were already applied here in real time). Then there is nothing to reload for. */
  function saveMap(v) {
    const fp = fpOf(v); if (!fp) return null;
    const body = fp.slice(fp.indexOf('#') + 1);
    const out = new Map();
    if (!body) return out;
    for (const line of body.split('\n')) {
      const eq = line.indexOf('='); if (eq <= 0) continue;
      const tv = line.slice(eq + 1);
      out.set(line.slice(0, eq), tv[0] === 's' || tv[0] === 'i' || tv[0] === 'd' ? tv.slice(1) : '');
    }
    return out;
  }
  // fields in the save that only say what the Studio screen is pointing at, or are internal game
  // options: not shared content, so they never stand in the way of adopting a save live
  const POINTER_KEY = /^(?:sceneselectchar|slot|scenechar[1-8]|o\d+)$/;
  /* The game keeps most of its numbers in a doubled form inside the running game and writes the
     plain number to its save: the editor shows fronthair1 = 289, the save holds -145; live 0 is
     save 0, live 1 is save -1, live 2 is save 1 ... (zigzag). So when asking "does the game
     already show what is in this save?", a number can match the game's value either as it is
     (plain fields) or half-unpacked (the fields below). */
  const PACKED_KEY = /^(?:accessory|ahoge|backhair|backweapon|belt|bg|blush|cape|chin|elementx|eyebrows|eyecam|eyehigh|eyes|eyewink|fronthair|gender|glasses|gloves|hat|head|heightx|job|mouth|other|pants|ponytail|pupil|rarityx|rearhair|relationship|scarf|shadow|shield|shirt|shoes|sleeves|stance|tail|trait|weapon|wings|xpos|ypos|propflip|propheight|propxpos|propypos|scenebg|scenebubble|scenebubblecolor|scenechar|sceneemote|sceneflip|sceneheight|scenehidechat|scenerotation|scenetextcolor)(?:\d+)?$/;
  const unzig = (n) => (n % 2 === 0 ? n / 2 : -(n + 1) / 2);
  function sameLiveValue(k, cur, v) {
    if (cur === v) return true;
    if (!PACKED_KEY.test(k)) return false;
    const a = Number(cur), b = Number(v);
    return cur !== '' && v !== '' && Number.isInteger(a) && Number.isFinite(b) && b === unzig(a);
  }
  function canLiveAdopt(oldSave, newSave) { return liveAdoptCheck(oldSave, newSave).ok; }
  /* Same question as canLiveAdopt, with the reasons spelled out (for `GachaCoop.liveCheck` and
     the "last upload" line in GachaCoop.state.live): which differing fields the running game
     does not show yet, or are not live fields at all. */
  function liveAdoptCheck(oldSave, newSave) {
    const out = { ok: false, reason: '', bad: [] };
    if (!LIVE.bridge) { out.reason = 'live edits are off'; return out; }
    if (LIVE.inQ.length) { out.reason = 'edits still waiting to be applied'; return out; }
    if (!LIVE.keys || !LIVE.keys.size) { out.reason = 'watched fields unknown'; return out; }
    if (document.hidden) { out.reason = 'tab in the background'; return out; } // (applyRemote defers the decision instead: see pendingAdopt)
    const b = liveBridge(); if (!b) { out.reason = 'game not answering'; return out; }
    const a = saveMap(oldSave), n = saveMap(newSave);
    if (!oldSave || typeof oldSave !== 'string' || !a || !n) { out.reason = 'save unreadable'; return out; }
    for (const [k, v] of n) {
      const had = a.has(k), was = a.get(k);
      if (had && was === v) continue;
      if (!had && v === '') continue;
      if (POINTER_KEY.test(k)) continue;
      if (!LIVE.keys.has(k)) { out.bad.push(k + ' (not shared live)'); continue; }
      let cur = null;
      try { cur = b.G.live.get(k); } catch { cur = null; }
      if (cur === null || !sameLiveValue(k, cur, v)) out.bad.push(k + ' (game ' + JSON.stringify(cur === null ? '' : cur).slice(0, 20) + ', save ' + JSON.stringify(v).slice(0, 20) + ')');
    }
    for (const k of a.keys()) if (!n.has(k) && LIVE.keys.has(k) && !POINTER_KEY.test(k)) out.bad.push(k + ' (gone from the save)');
    out.ok = out.bad.length === 0;
    if (!out.ok) out.reason = out.bad.length + ' field(s) differ: ' + out.bad.slice(0, 4).join(', ');
    return out;
  }
  function afterLiveSave(by) {
    Y.needReload = false; Y.auto = false; clearTimeout(reloadTimer); reloadTimer = 0;
    LIVE.adopted++;
    trace('adopted live save by ' + (by || '?'));
    const color = (S.members.find((m) => m.name === by) || {}).color || '#ffd166';
    showCaption({ name: by || 'Room', color, text: 'saved the shared characters' });
    renderSync();
  }

  /* ---------- keeping it all ticking while in a room ---------- */
  function resetLive() {
    clearGhosts(); closePeek(); closeEmotes();
    clearTimeout(pointTimer); pointTimer = 0; pendingPoint = null;
    LIVE.frames.clear(); LIVE.liveSig = null; LIVE.unread = 0; LIVE.lastPres = ''; LIVE.away = false; LIVE.hiddenAt = 0;
    peekImg.dataset.src = '';
    resetLiveEdit();
  }
  window.addEventListener('gachaweb:start', () => { if (S.role) liveTick(); });
  let liveTicks = 0;
  setInterval(() => {
    if (!S.role) return;
    sendPresence(false);
    frameTick(false);
    liveTick();
    liveTicks++;
    if (liveTicks % 2 === 0) markStale();
  }, 500);
  document.addEventListener('visibilitychange', () => {
    trace(document.hidden ? 'tab hidden' : 'tab visible');
    if (!document.hidden) { LIVE.hiddenAt = 0; LIVE.visAt = Date.now(); } else if (!LIVE.hiddenAt) LIVE.hiddenAt = Date.now();
    if (!S.role) return;
    if (document.hidden) sendPresence(false); // (only becomes "away" after AWAY_AFTER, handled by the tick)
    else {
      sendPresence(true); frameTick(false); liveTick(); // back in front: the game answers again, apply what waited
      if (Y.dirty && !Y.sending) scheduleUpload(0); // ...and a save whose upload was held
    }
  });
  /* Typing tray / Text Studio / Char codes: tell the room what we are doing, and lift the party bar above the open sheet. */
  const sheetEls = [$('#typeTray'), $('#textPanel'), $('#charPanel')].filter(Boolean);
  function updateLift() {
    let lift = 0;
    sheetEls.forEach((sh) => { if (!sh.hidden) lift = Math.max(lift, sh.offsetHeight + 8); });
    document.documentElement.style.setProperty('--coop-lift', lift > 0 ? lift + 'px' : '0px');
  }
  if (typeof ResizeObserver === 'function') { const ro = new ResizeObserver(updateLift); sheetEls.forEach((sh) => ro.observe(sh)); }
  sheetEls.forEach((sh) => { if (typeof MutationObserver === 'function') new MutationObserver(updateLift).observe(sh, { attributes: true, attributeFilter: ['hidden'] }); });
  if (appEl && typeof MutationObserver === 'function') {
    new MutationObserver(() => { updateLift(); if (S.role) sendPresence(false); }).observe(appEl, { attributes: true, attributeFilter: ['data-sheet'] });
  }
  window.addEventListener('resize', updateLift);
  updateLift();

  /* ---------- rendering ---------- */
  function setStatus(status, text) {
    S.status = status; S.statusText = text || '';
    if (!S.role) lobbyStatus.textContent = text || lobbyStatus.dataset.rest || lobbyStatus.textContent;
    renderRoomHeader();
  }
  function renderLobby() {
    const on = isOn();
    lobby.hidden = on; room.hidden = !on;
    const off = S.server === 'none';
    // no co-op service behind this page (static copy): say so, and leave the room controls unusable
    btnCreate.disabled = off;
    codeIn.disabled = off;
    joinForm.classList.toggle('is-off', off);
    lobby.classList.toggle('is-offline', off);
    if (off && !on) lobbyStatus.textContent = serverNote();
    if (!on) {
      if (nameIn.value !== S.name) nameIn.value = S.name;
      if (S.lastCode && !codeIn.value) codeIn.value = S.lastCode;
    }
  }
  function renderRoomHeader() {
    codeText.textContent = S.code || '-----';
    const st = S.status;
    codeText.parentElement.classList.toggle('is-pending', S.role === 'host' && st !== 'online');
    roomStatus.textContent = S.statusText || (st === 'online' ? 'Connected' : st === 'connecting' ? 'Connecting…' : st === 'reconnecting' ? 'Reconnecting…' : st === 'error' ? 'Something went wrong' : '');
    roomStatus.classList.toggle('is-online', st === 'online');
    roomStatus.classList.toggle('is-warn', st === 'connecting' || st === 'reconnecting');
    roomStatus.classList.toggle('is-error', st === 'error');
  }
  function renderMembers() {
    membersEl.textContent = '';
    S.members.forEach((m) => {
      const mine = !!(S.me && m.id === S.me.id);
      const chip = document.createElement('span');
      chip.className = 'coop-member' + (mine ? ' is-me' : '');
      chip.title = (m.name || 'Pal') + ' \u2014 ' + presLabel(mine ? localPresence().s : presOf(m));
      const dot = document.createElement('i'); dot.style.background = m.color || '#ffd166';
      const nm = document.createElement('span'); nm.textContent = m.name + (m.host ? ' \u2605' : '') + (mine ? ' (you)' : '');
      chip.append(dot, nm);
      membersEl.appendChild(chip);
    });
  }
  function appendLogLine(entry) {
    const line = document.createElement('div');
    line.className = 'coop-line' + (entry.t === 'sys' ? ' coop-line--sys' : '');
    if (entry.t === 'sys') {
      line.textContent = entry.text;
    } else {
      const b = document.createElement('b'); b.style.color = entry.color || '#ffd166'; b.textContent = entry.name;
      const s = document.createElement('span'); s.textContent = entry.text;
      line.append(b, s);
    }
    const nearBottom = logEl.scrollHeight - logEl.scrollTop - logEl.clientHeight < 60;
    logEl.appendChild(line);
    while (logEl.children.length > MAX_LOG) logEl.firstElementChild.remove();
    if (nearBottom || entry.t !== 'sys') logEl.scrollTop = logEl.scrollHeight;
  }
  function renderLog() { logEl.textContent = ''; S.log.forEach(appendLogLine); }
  function renderLaunchers() {
    const on = isOn();
    btnTopCoop.classList.toggle('is-on', on);
    topDot.hidden = !on;
    topDot.classList.toggle('is-warn', on && S.status !== 'online');
    if (on) startHint.textContent = 'In room ' + S.code + ' as ' + (S.me ? S.me.name : '') + ' — tap to open room chat';
    else if (S.server === 'none') startHint.textContent = shortNote();
    else startHint.textContent = 'Create or join a room with a code';
    btnStartCoop.classList.toggle('is-on', on);
    btnStartCoop.classList.toggle('is-off', !on && S.server === 'none');
  }
  function renderAll() { renderLobby(); renderRoomHeader(); renderMembers(); renderLaunchers(); renderSync(); renderRestore(); renderParty(); }

  function pushLog(entry) {
    S.log.push(entry);
    if (S.log.length > MAX_LOG) S.log.splice(0, S.log.length - MAX_LOG);
    appendLogLine(entry);
  }

  /* ---------- dialog ---------- */
  const isTouch = () => { try { return window.matchMedia('(pointer: coarse)').matches; } catch { return false; } };
  function openDialog() {
    dlg.hidden = false;
    LIVE.unread = 0; renderUnread();
    renderLobby(); renderRoomHeader(); renderMembers(); renderSync(); renderRestore(); renderLive();
    // On a phone, don't pop the soft keyboard just for opening the room — only when the player taps a text box.
    if (isTouch()) return;
    setTimeout(() => {
      if (isOn()) { try { msgIn.focus({ preventScroll: true }); } catch { /* ignore */ } }
      else { try { nameIn.focus({ preventScroll: true }); } catch { /* ignore */ } }
    }, 60);
  }
  function closeDialog() { dlg.hidden = true; }
  btnStartCoop.addEventListener('click', openDialog);
  btnTopCoop.addEventListener('click', openDialog);
  $('#btnCoopClose').addEventListener('click', closeDialog);
  dlg.addEventListener('click', (e) => { if (e.target && e.target.hasAttribute && e.target.hasAttribute('data-coop-close')) closeDialog(); });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (!peekDlg.hidden) { e.stopPropagation(); closePeek(); return; }
    if (!emotesEl.hidden) { e.stopPropagation(); closeEmotes(); return; }
    if (!dlg.hidden) { e.stopPropagation(); closeDialog(); }
  }, true);

  /* ---------- transport: direct browser-to-browser (see p2p.js) ----------
     api() has the same shape the old co-op server had: it answers { ok, ... } or { ok:false, error }.
     On the host's page the room logic runs right here (GachaP2P answers from memory); on a guest's
     page the request travels over the WebRTC data channel to the host's page and the reply comes back. */
  function api(path, body) {
    const P = window.GachaP2P;
    if (!P || !P.active) return Promise.resolve(path === '/coop/leave' ? { ok: true } : { ok: false, error: 'network' });
    try { return P.request(path, body).catch(() => ({ ok: false, error: 'network' })); }
    catch { return Promise.resolve({ ok: false, error: 'network' }); }
  }
  const trysteroId = () => {
    const T = window.TrysteroTorrent;
    return T && typeof T.selfId === 'string' && T.selfId ? T.selfId : makePeerId();
  };
  function makeCode() {
    let c = '';
    for (let i = 0; i < CODE_LEN; i++) c += ALPHABET[rand32() % ALPHABET.length];
    return c;
  }

  function closeStream() {
    clearTimeout(joinTimer); joinTimer = 0;
    clearTimeout(reconnectTimer); reconnectTimer = 0;
    clearTimeout(streamTimer); streamTimer = 0;
    clearTimeout(lookTimer); lookTimer = 0;
    const link = S.link; S.link = null; S.esOpen = false; S.onStreamReady = null;
    if (link) { try { link.close(); } catch { /* ignore */ } }
    S.peerId = '';
  }

  /* Events the host's page sends over the data channels, by name. */
  function dispatchEvent(ev, d) {
    switch (ev) {
      case 'state': onStreamState(d); break;
      case 'joined': onStreamJoined(d); break;
      case 'left': onStreamLeft(d); break;
      case 'closed': onStreamClosed(); break;
      case 'chat': onStreamChat(d); break;
      case 'react': onStreamReact(d); break;
      case 'save': onStreamSave(d); break;
      case 'presence': if (S.role && d && d.id) applyPresence(String(d.id), d.pres); break;
      case 'point': applyGhost(d); break;
      case 'frame': onStreamFrame(d); break;
      case 'edit': onStreamEdit(d); break;
      case 'ask': onStreamAsk(d); break;
    }
  }

  /* The guest's WebRTC link to the host dropped (host's page reloading or closing, or the connection
     itself broke). Trystero keeps looking for the host's page; a reloaded host says hello again and
     p2p.js puts us back in the room by itself. If nothing happens for a while, say so. */
  function hostGone(link) {
    if (S.link !== link) return;
    S.esOpen = false;
    if (S.role !== 'guest' || S.status !== 'online') return;
    setStatus('reconnecting', 'Connection hiccup \u2014 reconnecting\u2026');
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = 0;
      if (S.link !== link || S.role !== 'guest' || S.status !== 'reconnecting') return;
      endRoom('Lost connection to the room. Try joining again with the code.');
    }, 25000);
  }

  function openStream(peerId, onReady) {
    closeStream();
    const P = window.GachaP2P;
    if (!P || !P.available()) { endRoom(serverNote()); return; }
    S.peerId = peerId;
    S.onStreamReady = onReady || null;
    let link = null;
    try {
      link = P.start({
        role: S.role, code: S.code, peerId,
        onEvent: (ev, d) => { if (link && S.link === link) dispatchEvent(ev, d); },
        onReady: () => {
          if (!link || S.link !== link) return;
          S.esOpen = true;
          clearTimeout(streamTimer); streamTimer = 0;
          const ready = S.onStreamReady; S.onStreamReady = null;
          if (ready) ready();
        },
        // the host's page said hello (we are in its WebRTC room now): ask to join
        onHostUp: () => {
          if (!link || S.link !== link || S.role !== 'guest' || S.status === 'online') return;
          attemptJoin(peerId);
        },
        onDown: () => { if (link) hostGone(link); },
        onError: () => {
          if (!link || S.link !== link) return;
          if (S.role === 'host') endRoom('Could not open a room. Check the internet connection and try again.');
          else endRoom('Could not join the room. Check the internet connection and try again.');
        },
      });
    } catch { endRoom('Could not start co-op in this browser. Reload the page and try again.'); return; }
    S.link = link;
  }

  /* the host's (or, on the host's page, our own) view of the room, sent when the link comes up again
     while we are a member */
  function onStreamState(data) {
    if (!S.role || !data || !data.code || data.code !== S.code) return;
    clearTimeout(reconnectTimer); reconnectTimer = 0;
    const was = S.status;
    if (S.me) S.me.id = S.peerId;
    if (Array.isArray(data.members)) S.members = data.members;
    if (Array.isArray(data.log)) { S.log = data.log.slice(-MAX_LOG); renderLog(); }
    if (data.frames && typeof data.frames === 'object') applyFrames(data.frames);
    pruneLive();
    if (was !== 'online') setStatus('online', S.role === 'host' ? 'Room is open \u2014 share the code so friends can join' : 'Connected \u2014 say hi to the room!');
    saveSession();
    // Scene/character edits we missed while the connection was down: apply the room's merged state.
    if (data.live && typeof data.live === 'object' && was !== 'online') queueLiveState(data.live);
    // We may have missed save updates while the connection was down.
    if (typeof data.save === 'string' && data.save) {
      const writer = S.members.find((m) => m.id === data.saveBy);
      applyRemote(data.save, data.saveRev, writer ? writer.name : '', data.saveAt, 'update', data.saveLive === true);
    }
    renderAll();
    // After a (re)connect, tell the room what we are doing and send a fresh screen picture.
    sendPresence(true); frameTick(false);
    if (Y.dirty) flushUpload(); // a save of ours that could not be shared while offline
  }
  function onStreamSave(d) {
    if (!S.role || !d || typeof d.data !== 'string') return;
    if (d.sys && d.sys.text) pushLog({ t: 'sys', text: String(d.sys.text).slice(0, 120), ts: Number(d.sys.ts) || Date.now() });
    applyRemote(d.data, d.rev, cleanName(d.by) || '', d.at, 'update', d.live === true);
  }
  function onStreamJoined(data) {
    if (!S.role || !data) return;
    if (Array.isArray(data.members)) S.members = data.members;
    if (data.sys && data.sys.text) pushLog({ t: 'sys', text: String(data.sys.text).slice(0, 120), ts: Number(data.sys.ts) || Date.now() });
    pruneLive();
    renderMembers(); renderLaunchers(); renderPartyWho(); renderLive();
    if (S.role === 'host' && data.member) toast((cleanName(data.member.name) || 'A friend') + ' joined the room', 2200);
    // Someone new is here: if the server did not already ask us (e.g. our stream dropped during the
    // join), publish the whole scene + characters now so their game catches up in real time.
    const id = data.member && data.member.id;
    if (S.role === 'host' && id && id !== S.peerId && !LIVE.askedFor.has(id)) onStreamAsk();
  }
  function onStreamLeft(data) {
    if (!S.role || !data) return;
    if (Array.isArray(data.members)) S.members = data.members;
    if (data.sys && data.sys.text) pushLog({ t: 'sys', text: String(data.sys.text).slice(0, 120), ts: Number(data.sys.ts) || Date.now() });
    pruneLive();
    renderMembers(); renderLaunchers(); renderPartyWho(); renderLive();
  }
  function onStreamClosed() {
    if (S.role !== 'guest') return;
    endRoom('The host closed the room.');
  }
  function onStreamChat(entry) {
    if (!S.role || !entry || !entry.text) return;
    const e = { t: 'chat', id: String(entry.id || ''), name: cleanName(entry.name) || 'Pal', color: /^#[0-9a-f]{6}$/i.test(entry.color || '') ? entry.color : '#ffd166', text: cleanText(entry.text), ts: Number(entry.ts) || Date.now() };
    if (!e.text) return;
    pushLog(e); showCaption(e);
    // Unread badge on the party bar while the room dialog is closed (our own messages don't count).
    if (dlg.hidden && !(S.me && e.id && e.id === S.me.id)) { LIVE.unread = Math.min(99, LIVE.unread + 1); renderUnread(); }
  }
  function onStreamReact(r) {
    if (!S.role || !r || !REACTIONS.includes(r.emoji)) return;
    showReaction({ emoji: r.emoji, name: cleanName(r.name) || 'Pal', color: /^#[0-9a-f]{6}$/i.test(r.color || '') ? r.color : '#ffd166' });
  }

  /* ---------- coming back after a page reload ----------
     Ruffle keeps the game's save in memory for as long as the page is open, so when the room's
     shared characters change, the only way to make the game load them is to start the page fresh.
     The room membership is therefore kept in sessionStorage (per tab): after the reload we open our
     event stream again with the same peer id straight away, inside the server's 8-second grace
     period, and the room simply carries on. If the player was already playing, the game is started
     again by itself once the fresh copy is ready, so it feels like the game restarting. */
  const SESSION_KEY = 'gachaweb.coopSession', RELOADS_KEY = 'gachaweb.coopReloads';
  let reattached = false, autoStartPending = false, autoStartTimer = 0;
  function saveSession() {
    if (!S.role || !S.peerId || !S.code) return;
    try {
      sessionStorage.setItem(SESSION_KEY, JSON.stringify({
        role: S.role, code: S.code, peerId: S.peerId,
        name: S.me ? S.me.name : '', color: S.me ? S.me.color : '',
        started: autoStartPending || !!(window.GachaWeb && window.GachaWeb.started),
      }));
    } catch { /* ignore */ }
  }
  function clearSession() {
    autoStartPending = false; clearTimeout(autoStartTimer); autoStartTimer = 0;
    try { sessionStorage.removeItem(SESSION_KEY); } catch { /* ignore */ }
  }
  function readSession() {
    try {
      const v = JSON.parse(sessionStorage.getItem(SESSION_KEY) || 'null');
      if (!v || (v.role !== 'host' && v.role !== 'guest')) return null;
      if (!validCode(String(v.code || '')) || !/^[A-Za-z0-9]{6,48}$/.test(String(v.peerId || ''))) return null;
      return v;
    } catch { return null; }
  }
  function countReload() {
    try { const n = (Number(sessionStorage.getItem(RELOADS_KEY)) || 0) + 1; sessionStorage.setItem(RELOADS_KEY, String(n)); return n; } catch { return 0; }
  }
  /* The game is started for the player once it is ready (they were playing before the reload). */
  function waitToAutoStart() {
    clearTimeout(autoStartTimer); autoStartTimer = 0;
    const tick = () => {
      autoStartTimer = 0;
      if (!autoStartPending) return;
      const G = window.GachaWeb, btn = $('#btnStart');
      if (!G || !btn) { autoStartTimer = setTimeout(tick, 150); return; }
      if (G.started) { autoStartPending = false; saveSession(); return; }
      if (btn.classList.contains('is-error')) { autoStartPending = false; saveSession(); return; } // loading failed: let the player press Try again
      if (btn.disabled) { autoStartTimer = setTimeout(tick, 150); return; }
      autoStartPending = false;
      try { btn.click(); } catch { /* ignore */ }
      saveSession();
    };
    autoStartTimer = setTimeout(tick, 150);
  }
  function reattach(sess) {
    S.role = sess.role; S.code = sess.code; S.peerId = sess.peerId;
    const nm = cleanName(sess.name) || myName(S.name);
    S.me = { id: sess.peerId, name: nm, color: /^#[0-9a-f]{6}$/i.test(String(sess.color || '')) ? sess.color : (sess.role === 'host' ? COLORS[0] : colorOf(1)), host: sess.role === 'host' };
    S.name = nm; S.members = [S.me]; S.log = []; S.joinTries = 0; S.joinDeadline = 0;
    reattached = true; autoStartPending = !!sess.started;
    startSync();
    setStatus('reconnecting', 'Reconnecting to room ' + S.code + '\u2026');
    openStream(sess.peerId, null);
    if (autoStartPending) waitToAutoStart();
  }

  function teardown() {
    const peerId = S.peerId, wasInRoom = !!S.role;
    resetSync();
    clearSession();
    closeStream();
    if (wasInRoom && peerId) api('/coop/leave', { peer: peerId }, true);
    clearCaptions(); clearFx(); resetLive();
    S.role = null; S.code = ''; S.me = null; S.members = []; S.log = []; S.statusText = '';
    S.joinTries = 0; S.joinDeadline = 0;
  }
  function leaveRoom(silent) {
    if (!S.role) { closeDialog(); return; }
    if (S.code) { S.lastCode = S.code; store.set('coopCode', S.lastCode); }
    teardown();
    setStatus('idle', 'You left the room. Create or join another one any time.');
    renderAll();
    if (!silent) toast('Left the co-op room');
  }
  function endRoom(message) {
    teardown();
    setStatus('idle', message);
    renderAll();
    toast(message, 3400);
  }

  /* ---------- host ---------- */
  function host() {
    teardown();
    S.role = 'host';
    S.attempts = (S.attempts || 0) + 1;
    S.me = { id: null, name: myName(S.name), color: COLORS[0], host: true };
    S.members = [S.me]; S.log = [];
    // The room code is picked here (there is no server to hand one out): it also names the WebRTC
    // room every player's browser joins, so friends find each other and connect straight to us.
    S.code = makeCode();
    setStatus('connecting', 'Opening a room\u2026');
    renderAll();
    const peerId = trysteroId();
    openStream(peerId, () => {
      if (S.peerId !== peerId || S.role !== 'host' || S.status === 'online') return;
      // Our own characters start the room's shared save (if we have any yet).
      const own = readLocal();
      api('/coop/create', { peer: peerId, name: S.me.name, color: S.me.color, save: looksLikeSave(own) ? own : null }).then((r) => {
        if (S.peerId !== peerId || S.role !== 'host' || S.status === 'online') return;
        if (!r || !r.ok) {
          if (r && r.error === 'busy' && S.attempts < 4) { host(); return; }
          endRoom('Could not open a room. Check the internet connection and try again.');
          return;
        }
        S.attempts = 0;
        if (r.code) S.code = r.code;
        S.me.id = peerId;
        S.members = Array.isArray(r.members) && r.members.length ? r.members : [S.me];
        S.log = Array.isArray(r.log) ? r.log.slice(-MAX_LOG) : [];
        store.set('coopCode', S.code);
        startSync();
        const seeded = typeof r.save === 'string' && r.save ? r.save : null;
        setRoomSave(seeded, Number(r.saveRev) || 0, seeded ? S.me.name : '', Number(r.saveAt) || 0);
        Y.seen = readLocal();
        // If the game wrote something new while the room was opening, share that straight away.
        if (looksLikeSave(Y.seen) && !sameContent(Y.seen, Y.room)) { Y.pending = Y.seen; Y.dirty = true; scheduleUpload(); }
        applyFrames(r.frames);
        queueLiveState(r.live);
        setStatus('online', 'Room is open \u2014 share the code so friends can join');
        saveSession();
        renderAll(); renderLog();
        sendPresence(true); frameTick(false);
      });
    });
  }

  /* ---------- guest ---------- */
  function join(code) {
    teardown();
    S.role = 'guest'; S.code = code; S.joinDeadline = Date.now() + JOIN_WINDOW;
    S.me = { id: null, name: myName(S.name), color: colorOf(1 + Math.floor(Math.random() * (COLORS.length - 1))), host: false };
    S.members = [S.me]; S.log = [];
    setStatus('connecting', 'Setting things up to join ' + code + '\u2026');
    renderAll();
    const peerId = trysteroId();
    openStream(peerId, () => {
      if (S.peerId !== peerId || S.role !== 'guest') return;
      // Now we listen in the room's WebRTC room. The host's page says hello when it finds us (then
      // attemptJoin asks to be let in). If no host shows up at all, say so after the join window.
      clearTimeout(lookTimer);
      lookTimer = setTimeout(() => {
        lookTimer = 0;
        if (S.peerId !== peerId || S.role !== 'guest' || S.status === 'online') return;
        endRoom('No room found with code ' + S.code + '. Check the code, and make sure the host still has the room open.');
      }, JOIN_WINDOW);
    });
  }

  /* Ask the host's page to let us in. If the host said hello before their room was ready ("no-room")
     or the reply was lost, look again a little later; after a number of tries we give up and say so. */
  function attemptJoin(peerId) {
    if (S.peerId !== peerId || S.role !== 'guest' || S.status === 'online') return;
    clearTimeout(joinTimer); joinTimer = 0;
    if (S.joinTries > 16) { endRoom('No room found with code ' + S.code + '. Check the code, and make sure the host still has the room open.'); return; }
    S.joinTries++;
    setStatus('connecting', S.joinTries <= 2 ? 'Looking for room ' + S.code + '\u2026'
      : 'Still looking for room ' + S.code + '\u2026 ask the host to keep the room open');
    // Carry our own save along: the room keeps its save if it already has one, and takes ours if it
    // is brand new (a host who hasn't played yet), so characters come along either way.
    const mine = readLocal();
    api('/coop/join', { peer: peerId, code: S.code, name: S.me.name, color: S.me.color, save: looksLikeSave(mine) ? mine : null }).then((r) => {
      if (S.peerId !== peerId || S.role !== 'guest' || S.status === 'online') return;
      if (r && r.ok) {
        S.me.id = peerId;
        if (r.code) S.code = r.code;
        S.members = Array.isArray(r.members) && r.members.length ? r.members : S.members;
        S.log = Array.isArray(r.log) ? r.log.slice(-MAX_LOG) : [];
        store.set('coopCode', S.code);
        startSync();
        applyJoinSave(r);
        applyFrames(r.frames);
        queueLiveState(r.live); // the room's latest scene + character edits (applied once the game is ready)
        clearTimeout(lookTimer); lookTimer = 0;
        clearTimeout(reconnectTimer); reconnectTimer = 0;
        S.esOpen = true;
        setStatus('online', 'Connected \u2014 say hi to the room!');
        saveSession();
        renderAll(); renderLog();
        sendPresence(true); frameTick(false);
        return;
      }
      const err = r && r.error;
      if (err === 'full') { endRoom('That room is full (' + MAX_MEMBERS + ' players max).'); return; }
      if (err === 'bad-code') { endRoom('A room code is ' + CODE_LEN + ' characters, like K7Q2M.'); return; }
      // "no-room" (not open yet / gone) or a network blip: try again shortly, until the window closes.
      scheduleRetry(peerId, err === 'no-room' ? RETRY_GAP : 1600);
    });
  }
  function scheduleRetry(peerId, delay) {
    clearTimeout(joinTimer);
    if (S.peerId !== peerId || S.role !== 'guest' || S.status === 'online') return;
    joinTimer = setTimeout(() => { joinTimer = 0; attemptJoin(peerId); }, delay == null ? RETRY_GAP : delay);
  }
  /* The join reply carries the room's save. If it's not ours, switch to it (keeping ours aside). */
  function applyJoinSave(r) {
    const local = readLocal();
    const shared = typeof r.save === 'string' && r.save ? r.save : null;
    Y.room = null; Y.roomFP = null; Y.rev = 0; Y.at = 0; Y.by = ''; Y.seen = local;
    if (!shared || !looksLikeSave(shared)) return; // nobody has saved in this room yet
    if (shared === local) {
      // The room holds our own bytes: either the room started from our save, or we are coming back
      // after a reload and already have the room's save. Name whoever saved it in the room.
      const saver = (S.me && r.saveBy === S.me.id) ? S.me : S.members.find((m) => m.id === r.saveBy);
      setRoomSave(shared, Number(r.saveRev) || 1, saver ? saver.name : (S.me ? S.me.name : ''), Number(r.saveAt) || Date.now());
      return;
    }
    const host = S.members.find((m) => m.host);
    applyRemote(shared, Number(r.saveRev) || 1, host ? host.name : '', Number(r.saveAt) || 0, 'join');
  }

  /* ---------- actions ---------- */
  /* Co-op needs no server of ours, but browsers only allow direct peer-to-peer links (WebRTC) on a
     secure page (https:// or localhost) in a browser that has WebRTC. When this copy of the page
     can't do that (e.g. opened over plain http on a phone via a LAN address), say so plainly. */
  function serverNote() {
    const P = window.GachaP2P;
    const why = P && typeof P.unsupportedReason === 'function' ? P.unsupportedReason() : 'library';
    if (why === 'insecure') return 'Co-op rooms connect players straight to each other, and browsers only allow that on a secure page. Open this page over https:// (for example the Netlify address) or on localhost to play together. The game, Typing, Text Studio, Save PNG and Char codes all work here already.';
    if (why === 'webrtc') return 'This browser cannot make direct player-to-player connections (WebRTC), so co-op rooms are off here. The game, Typing, Text Studio, Save PNG and Char codes all work \u2014 for co-op, use an up-to-date Chrome, Edge, Firefox or Safari.';
    return 'The co-op script (p2p.js) did not load, so rooms are off on this copy of the page. The game, Typing, Text Studio, Save PNG and Char codes all work here.';
  }
  function shortNote() {
    const P = window.GachaP2P;
    const why = P && typeof P.unsupportedReason === 'function' ? P.unsupportedReason() : 'library';
    return why === 'insecure' ? 'Co-op needs an https:// page (or localhost) \u2014 tap to learn more' : 'Co-op is not available in this browser';
  }
  function noServer() {
    if (S.server !== 'none') return false;
    lobbyStatus.textContent = serverNote();
    return true;
  }
  function createRoom() {
    if (noServer()) return;
    S.attempts = 0;
    myName(nameIn.value);
    host();
  }
  function joinRoom(raw) {
    if (noServer()) return;
    const code = normCode(raw).slice(0, CODE_LEN);
    codeIn.value = code;
    if (!validCode(code)) { lobbyStatus.textContent = 'A room code is ' + CODE_LEN + ' characters, like K7Q2M (letters and numbers 2\u20139, no 0, 1, I, L or O).'; return; }
    myName(nameIn.value);
    join(code);
  }
  function say(peerId, msg) {
    api('/coop/say', { peer: peerId, msg }).then((r) => {
      if (!r || r.ok || S.peerId !== peerId || !S.role) return;
      // The server no longer has us in a room (e.g. we were away too long): say so instead of losing messages.
      if (r.error === 'not-in-room') endRoom('Lost connection to the room. Try joining again with the code.');
    });
  }
  function sendChat(raw) {
    const text = cleanText(raw);
    if (!text || !isOnline() || !S.peerId) return false;
    say(S.peerId, { t: 'chat', text });
    return true;
  }
  function react(emoji) {
    if (!REACTIONS.includes(emoji) || !isOnline() || !S.peerId) return;
    say(S.peerId, { t: 'react', emoji });
    // The server passes reactions to everyone else; show ours right away too so it feels instant.
    if (S.me) showReaction({ emoji, name: S.me.name, color: S.me.color });
  }
  function selectCode() {
    try {
      const range = document.createRange(); range.selectNodeContents(codeText);
      const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(range);
    } catch { /* ignore */ }
  }
  async function copyCode() {
    const code = S.code; if (!code) return false;
    let ok = false;
    try { if (navigator.clipboard && navigator.clipboard.writeText) { await navigator.clipboard.writeText(code); ok = true; } } catch { /* fall through */ }
    if (!ok) {
      try {
        const ta = document.createElement('textarea'); ta.value = code; ta.setAttribute('readonly', '');
        ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
        document.body.appendChild(ta); ta.focus(); ta.select(); ta.setSelectionRange(0, code.length);
        ok = document.execCommand('copy'); ta.remove();
      } catch { ok = false; }
    }
    if (ok) {
      copyLabel.textContent = 'Copied!';
      toast('Room code ' + code + ' copied', 1600);
      setTimeout(() => { copyLabel.textContent = 'Copy code'; }, 1700);
    } else {
      // Plain-http pages on a phone have no clipboard API: select the code so it can be copied by hand.
      selectCode();
      copyLabel.textContent = 'Code selected';
      toast('This browser blocks auto-copy — the code is selected, so press Ctrl+C or long-press it to copy.', 3800);
      setTimeout(() => { copyLabel.textContent = 'Copy code'; }, 3600);
    }
    return ok;
  }

  /* ---------- UI wiring ---------- */
  btnCreate.addEventListener('click', createRoom);
  joinForm.addEventListener('submit', (e) => { e.preventDefault(); joinRoom(codeIn.value); });
  /* Don't rewrite the field while the player is typing: Android keyboards compose text as you
     type, and changing the value mid-composition drops or doubles letters. Uppercase is shown by
     CSS, and the code is tidied up (spaces removed, case fixed, capped at 5) when they finish. */
  codeIn.addEventListener('blur', () => { const c = normCode(codeIn.value).slice(0, CODE_LEN); if (codeIn.value !== c) codeIn.value = c; });
  sendForm.addEventListener('submit', (e) => { e.preventDefault(); if (sendChat(msgIn.value)) msgIn.value = ''; msgIn.focus({ preventScroll: true }); });
  btnCopy.addEventListener('click', copyCode);
  btnLeave.addEventListener('click', () => leaveRoom());
  btnSyncRow.addEventListener('click', () => doReload());
  btnSyncNow.addEventListener('click', () => doReload());
  btnSyncWait.addEventListener('click', () => { Y.wait = true; Y.auto = false; clearTimeout(reloadTimer); reloadTimer = 0; renderSync(); });
  btnRestore.addEventListener('click', () => restoreOwn());
  showOnGame.checked = S.showOnGame;
  showOnGame.addEventListener('change', () => { S.showOnGame = showOnGame.checked; store.set('coopShowOnGame', S.showOnGame); if (!S.showOnGame) { clearCaptions(); clearFx(); clearGhosts(); } });
  shareFrameIn.checked = S.shareFrame;
  shareFrameIn.addEventListener('change', () => {
    S.shareFrame = shareFrameIn.checked; store.set('coopShareFrame', S.shareFrame);
    if (S.shareFrame) frameTick(true);
    renderLive();
    toast(S.shareFrame ? 'Friends can see your screen again' : 'Your screen is now private', 1700);
  });
  REACTIONS.forEach((em) => {
    const b = document.createElement('button'); b.type = 'button'; b.className = 'coop-react-btn'; b.textContent = em;
    b.setAttribute('aria-label', 'React with ' + em); b.addEventListener('click', () => react(em));
    reactsEl.appendChild(b);
    const e = document.createElement('button'); e.type = 'button'; e.className = 'coop-emote-btn'; e.textContent = em;
    e.setAttribute('aria-label', 'React with ' + em); e.title = 'React with ' + em;
    e.addEventListener('click', () => { closeEmotes(); react(em); });
    emotesEl.appendChild(e);
  });
  QUICK.forEach((q) => {
    const b = document.createElement('button'); b.type = 'button'; b.className = 'coop-quick-btn'; b.textContent = q;
    b.addEventListener('click', () => { if (sendChat(q)) toast('Sent: ' + q, 1200); else if (!isOnline()) toast('Still connecting…', 1200); });
    quickEl.appendChild(b);
  });
  /* Leaving the page: if the game wrote a save we haven't shared yet, send it on the way out.
     We do NOT leave the room here: the event stream closing already tells the server, which keeps
     our place for a few seconds — long enough for a page reload (shared characters changed) or a
     short network blip to bring us straight back into the same room. */
  window.addEventListener('beforeunload', () => { try { if (S.role && Y.dirty) flushUpload(true); } catch { /* ignore */ } });
  window.addEventListener('pagehide', () => { try { if (S.role && Y.dirty) flushUpload(true); } catch { /* ignore */ } });

  if (S.name) nameIn.value = S.name;
  if (S.lastCode) codeIn.value = S.lastCode;
  // After a page reload: the room we were in (shared characters changed) and any one-off note left
  // for the fresh page (restoring your own characters).
  let bootNote = null;
  try { bootNote = JSON.parse(sessionStorage.getItem(BOOT_KEY) || 'null'); sessionStorage.removeItem(BOOT_KEY); } catch { bootNote = null; }
  if (bootNote && bootNote.started) { autoStartPending = true; waitToAutoStart(); }
  if (bootNote && bootNote.toast) setTimeout(() => toast(String(bootNote.toast), 2800), 700);
  { const sess = readSession(); if (sess) reattach(sess); }
  renderAll();
  /* Can this page do co-op at all? Co-op is peer to peer, so there is nothing to ask a server: it
     needs a secure page (https:// or localhost), WebRTC and the bundled scripts. When that is not
     the case, the room dialog says so plainly instead of offering controls that cannot work. */
  function pingServer() {
    const P = window.GachaP2P;
    const ok = !!(P && P.available());
    const next = ok ? 'ok' : 'none';
    if (S.server === next) return;
    S.server = next;
    if (S.role) return; // already in a room: nothing to change
    renderAll(); renderLobby();
  }
  pingServer();

  /* ---------- public API (used by tests / debugging) ---------- */
  window.GachaCoop = {
    openDialog, closeDialog, createRoom, joinRoom, leaveRoom, sendChat, react, copyCode,
    restoreOwn, reloadNow: doReload, typingEnded,
    fingerprint: fpOf, sameContent, liveCheck: liveAdoptCheck,
    // character codes: tell the room about fields the page itself changed in the game (an import)
    announceLive: (pairs) => onLivePush(pairs),
    pingServer,
    openPeek, closePeek, toggleEmotes,
    get state() {
      return {
        role: S.role, code: S.code, me: S.me, members: S.members.slice(), status: S.status, statusText: S.statusText, log: S.log.slice(), connected: isOnline(), showOnGame: S.showOnGame, tries: S.joinTries, server: S.server,
        reattached, reloads: (() => { try { return Number(sessionStorage.getItem(RELOADS_KEY)) || 0; } catch { return 0; } })(),
        sync: { rev: Y.rev, has: !!Y.room, by: Y.by, at: Y.at, dirty: Y.dirty, sending: Y.sending, fail: Y.fail, needReload: Y.needReload, auto: Y.auto, wait: Y.wait, backedUp: Y.backedUp || !!backupOf(), text: syncSummary().text, mode: syncSummary().mode },
        live: {
          pres: localPresence().s, shareFrame: S.shareFrame, peeks: S.peeks, unread: S.role ? LIVE.unread : 0,
          frames: [...LIVE.frames.keys()], ghosts: [...LIVE.ghosts.entries()].filter(([, g]) => g.el.classList.contains('is-on')).map(([id]) => id),
          peek: LIVE.peekId, emotesOpen: !emotesEl.hidden,
          // real-time edits (scene + characters inside the running game)
          bridge: LIVE.bridge && !!S.role, keys: LIVE.keyCount, sent: LIVE.sent, applied: LIVE.applied, adopted: LIVE.adopted, queued: LIVE.inQ.length,
          lastUpload: LIVE.lastUpload, pendingAdopt: !!LIVE.pendingAdopt, lastAdopt: LIVE.lastAdopt, trace: TRACE.slice(-30),
        },
      };
    },
    reactions: REACTIONS.slice(), quick: QUICK.slice(),
  };
})();
