/* Gacha Life Web - co-op rooms, peer to peer (no server of ours)
   --------------------------------------------------------------------------
   Every player's browser joins the same WebRTC room, named after the 5-character room code, and
   ends up with a direct encrypted data channel to every other player (a full web, not a chain).
   Browsers find each other through public WebRTC trackers (the open BitTorrent websocket trackers
   WebTorrent uses); those only swap connection offers - chat, saves, screen previews and live
   edits travel straight between the players.
   The host's page keeps the room's shared bits (who is in it, the chat log, the shared save and
   the live scene state) - the job server.mjs used to do - and answers the others over their data
   channels. If the host closes the page the room closes; if a guest reloads, their place is held
   for a few seconds and they come straight back.
   Loaded after vendor/trystero-torrent.min.js (Trystero, MIT) and before coop.js.
   window.GachaP2P: { available, unsupportedReason, start, request, active, debug, trackers } */
(() => {
  'use strict';

  const APP_ID = 'gacha-life-web.coop.v1';
  const ROOM_PREFIX = 'glw-room-';
  // public WebRTC trackers: only used to introduce browsers that use the same room code
  const TRACKERS = [
    'wss://tracker.webtorrent.dev',
    'wss://tracker.openwebtorrent.com',
    'wss://tracker.novage.com.ua:443/announce',
  ];
  const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const CODE_LEN = 5;
  const MAX_MEMBERS = 6, MAX_LOG = 70, MAX_TEXT = 90;
  const MAX_SAVE = 600 * 1024;
  const MAX_FRAME = 48 * 1024, FRAME_GAP = 400;
  const MAX_EDIT = 96 * 1024, MAX_LIVE_KEYS = 2300;
  const PEER_RE = /^[A-Za-z0-9]{6,48}$/; // trystero peer ids mix upper and lower case letters and digits
  const CODE_RE = new RegExp('^[' + CODE_ALPHABET + ']{' + CODE_LEN + '}$');
  const COLOR_RE = /^#[0-9a-fA-F]{6}$/;
  const PRESENCE_STATES = new Set(['play', 'menu', 'typing', 'edit', 'away']);
  const FRAME_RE = /^data:image\/jpeg;base64,[A-Za-z0-9+/]+=*$/;
  const EDIT_KEY_RE = /^[a-z][a-z0-9]{0,23}$/;
  const EDIT_VAL_RE = /^[A-Za-z0-9%_.\-+~!'()*]{0,480}$/;
  const DROP_GRACE = 8000;   // a guest's connection dropped: hold their place this long
  const JOIN_GRACE = 15000;  // after the host's page reloads: members must check back in by then
  const REQ_TIMEOUT = 8000;
  const SNAP_PREFIX = 'gachaweb.p2pRoom.';

  const T = () => window.TrysteroTorrent || null;
  function unsupportedReason() {
    try {
      if (!window.isSecureContext || !window.crypto || !window.crypto.subtle) return 'insecure';
      if (typeof window.RTCPeerConnection !== 'function') return 'webrtc';
      if (!T()) return 'library';
      return '';
    } catch { return 'webrtc'; }
  }
  const available = () => !unsupportedReason();
  const later = (fn) => setTimeout(fn, 0);

  /* ---------- validation (same rules the co-op server used) ---------- */
  const cleanName = (v) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 14) || 'Player';
  const cleanText = (v) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT);
  function validSave(v) {
    if (typeof v !== 'string' || v.length < 32 || v.length > MAX_SAVE) return false;
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(v)) return false;
    try {
      const raw = atob(v.slice(0, 16));
      return raw.length >= 10 && raw.charCodeAt(0) === 0 && raw.charCodeAt(1) === 0xbf && raw.slice(6, 10) === 'TCSO';
    } catch { return false; }
  }
  function parseEdit(d) {
    if (typeof d !== 'string' || d.length === 0 || d.length > MAX_EDIT) return null;
    const parts = d.split('&');
    if (parts.length > MAX_LIVE_KEYS) return null;
    const out = [];
    for (const part of parts) {
      const eq = part.indexOf('=');
      if (eq <= 0) return null;
      const key = part.slice(0, eq), raw = part.slice(eq + 1);
      if (!EDIT_KEY_RE.test(key) || !EDIT_VAL_RE.test(raw)) return null;
      let value;
      try { value = decodeURIComponent(raw); } catch { return null; }
      if (value.length > 80) return null;
      out.push([key, value]);
    }
    return out;
  }
  const sysEntry = (text) => ({ t: 'sys', text, ts: Date.now() });
  function addLog(room, entry) { room.log.push(entry); if (room.log.length > MAX_LOG) room.log.splice(0, room.log.length - MAX_LOG); }
  const memberList = (room) => [...room.members.values()].map((m) => ({ id: m.id, name: m.name, color: m.color, pres: m.pres || null, host: m.id === room.host }));
  const frameMap = (room) => Object.fromEntries(room.frames);
  const saveFields = (room) => ({ save: room.save, saveRev: room.saveRev, saveAt: room.saveAt, saveLive: !!room.saveLive });
  const liveFields = (room) => ({ live: room.live, liveRev: room.liveRev, liveBy: room.liveBy, liveAt: room.liveAt });
  const roomReply = (room) => ({ ok: true, code: room.code, members: memberList(room), log: room.log.slice(-40), ...saveFields(room), saveBy: room.saveBy, frames: frameMap(room), ...liveFields(room) });

  /* ---------- the host's page remembers its room across a reload (sessionStorage) ---------- */
  const snapKey = (code) => SNAP_PREFIX + code;
  function saveSnap(room) {
    if (!room) return;
    try {
      sessionStorage.setItem(snapKey(room.code), JSON.stringify({
        code: room.code, host: room.host, createdAt: room.createdAt, log: room.log.slice(-MAX_LOG),
        members: [...room.members.values()],
        save: room.save, saveRev: room.saveRev, saveBy: room.saveBy, saveAt: room.saveAt, saveLive: !!room.saveLive,
        live: room.live, liveRev: room.liveRev, liveBy: room.liveBy, liveAt: room.liveAt,
      }));
    } catch { /* no storage or full: the room just can't survive a host reload */ }
  }
  function readSnap(code) {
    try { const v = JSON.parse(sessionStorage.getItem(snapKey(code)) || 'null'); return v && v.code === code && Array.isArray(v.members) ? v : null; } catch { return null; }
  }
  function clearSnap(code) { try { sessionStorage.removeItem(snapKey(code)); } catch { /* ignore */ } }

  const newRoom = (code, hostId, at) => ({
    code, host: hostId, members: new Map(), log: [], createdAt: at || Date.now(),
    save: null, saveRev: 0, saveBy: null, saveAt: 0, saveLive: false,
    frames: new Map(), live: Object.create(null), liveRev: 0, liveBy: null, liveAt: 0,
  });

  /* ---------- the links ---------- */
  let active = null;

  function start(opts) {
    const role = opts.role === 'host' ? 'host' : 'guest';
    const code = String(opts.code || '').toUpperCase();
    const link = {
      role, code, peerId: String(opts.peerId || ''), closed: false, tid: '', room: null, h: null, g: null,
      onEvent: opts.onEvent || null, onReady: opts.onReady || null, onHostUp: opts.onHostUp || null, onDown: opts.onDown || null, onError: opts.onError || null,
      info: null, close: () => {}, request: null,
    };
    if (active) { try { active.close(); } catch { /* ignore */ } }
    active = link;
    if (!available() || !CODE_RE.test(code) || !PEER_RE.test(link.peerId)) {
      later(() => { if (!link.closed && link.onError) link.onError(); });
      return link;
    }
    let room;
    try { room = T().joinRoom({ appId: APP_ID, relayUrls: TRACKERS }, ROOM_PREFIX + code); }
    catch { later(() => { if (!link.closed && link.onError) link.onError(); }); return link; }
    link.room = room;
    link.tid = T().selfId || '';

    const [sendHi, onHi] = room.makeAction('hi');
    const [sendRq, onRq] = room.makeAction('rq');
    const [sendRs, onRs] = room.makeAction('rs');
    const [sendEv, onEv] = room.makeAction('ev');
    const peersNow = () => { try { return room.getPeers() || {}; } catch { return {}; } };
    const to = (send, data, tid) => {
      if (!tid || !peersNow()[tid]) return false;
      try { const p = send(data, tid); if (p && typeof p.catch === 'function') p.catch(() => {}); return true; } catch { return false; }
    };
    link.info = () => ({
      role, code, tid: link.tid,
      peers: Object.keys(peersNow()),
      hostTid: link.g ? link.g.hostTid : link.peerId,
      joined: link.g ? link.g.joined : !!(link.h && link.h.room),
      members: link.h && link.h.room ? [...link.h.room.members.keys()] : [],
    });

    if (role === 'host') {
      /* ================= host: the room lives on this page ================= */
      const h = { room: null, tidOf: new Map(), peerOf: new Map(), drop: new Map(), snapTimer: 0, tell: null, broadcast: null, handle: null };
      link.h = h;
      const emitLocal = (event, data) => later(() => { if (!link.closed && link.onEvent) link.onEvent(event, data); });
      const tell = (pid, event, data) => {
        if (!h.room || !h.room.members.has(pid)) return;
        if (pid === link.peerId) { emitLocal(event, data); return; }
        const tid = h.tidOf.get(pid);
        if (tid) to(sendEv, { event, data }, tid);
      };
      const broadcast = (event, data, except) => { if (!h.room) return; for (const id of h.room.members.keys()) if (id !== except) tell(id, event, data); };
      h.tell = tell; h.broadcast = broadcast;
      const snap = (now) => {
        if (!h.room) return;
        if (now) { clearTimeout(h.snapTimer); h.snapTimer = 0; saveSnap(h.room); return; }
        if (!h.snapTimer) h.snapTimer = setTimeout(() => { h.snapTimer = 0; if (h.room) saveSnap(h.room); }, 700);
      };
      const bind = (pid, tid) => {
        const old = h.tidOf.get(pid);
        if (old && old !== tid) h.peerOf.delete(old);
        h.tidOf.set(pid, tid); h.peerOf.set(tid, pid);
        const t = h.drop.get(pid); if (t) { clearTimeout(t); h.drop.delete(pid); }
      };
      const hostDrop = (pid) => {
        const r = h.room; if (!r) return;
        const m = r.members.get(pid); if (!m) return;
        const tid = h.tidOf.get(pid); if (tid) { h.peerOf.delete(tid); h.tidOf.delete(pid); }
        const t = h.drop.get(pid); if (t) { clearTimeout(t); h.drop.delete(pid); }
        r.members.delete(pid); r.frames.delete(pid);
        const sys = sysEntry(m.name + ' left the room');
        addLog(r, sys);
        broadcast('left', { peer: pid, name: m.name, members: memberList(r), sys }, pid);
        snap(true);
      };

      const handleHost = (pid, path, body) => {
        const name = cleanName(body.name);
        const color = COLOR_RE.test(String(body.color || '')) ? String(body.color) : '#ffd166';
        if (path === '/coop/create') {
          if (pid !== link.peerId) return { ok: false, error: 'bad-peer' };
          if (h.room) return { ok: false, error: 'busy' };
          const r = newRoom(code, pid);
          r.members.set(pid, { id: pid, name, color });
          addLog(r, sysEntry('Room ' + code + ' is open. Waiting for friends\u2026'));
          if (validSave(body.save)) {
            r.save = body.save; r.saveRev = 1; r.saveBy = pid; r.saveAt = Date.now();
            addLog(r, sysEntry('Shared characters started from ' + name + '\u2019s save'));
          }
          h.room = r; snap(true);
          return roomReply(r);
        }
        const r = h.room;
        if (path === '/coop/join') {
          if (!r) return { ok: false, error: 'no-room' };
          if (r.members.has(pid)) return roomReply(r); // knocking again: just the current room
          // A friend whose page just reloaded knocks with a new id: if their old place is still held
          // (connection gone, grace timer running) hand it over quietly instead of adding them twice.
          for (const [oldId, oldM] of [...r.members]) {
            if (oldId === r.host || oldM.name.toLowerCase() !== name.toLowerCase()) continue;
            const oldTid = h.tidOf.get(oldId);
            if (oldTid && peersNow()[oldTid]) continue;
            if (oldTid) { h.peerOf.delete(oldTid); h.tidOf.delete(oldId); }
            const dt = h.drop.get(oldId); if (dt) { clearTimeout(dt); h.drop.delete(oldId); }
            r.members.delete(oldId); r.frames.delete(oldId);
            if (r.saveBy === oldId) r.saveBy = pid;
          }
          if (r.members.size >= MAX_MEMBERS) return { ok: false, error: 'full' };
          const member = { id: pid, name, color };
          r.members.set(pid, member);
          const sys = sysEntry(name + ' joined the room');
          addLog(r, sys);
          broadcast('joined', { member: { ...member, host: false }, members: memberList(r), sys }, pid);
          // ask the host's page to publish the whole scene + characters once, so the newcomer catches up
          tell(r.host, 'ask', { by: pid });
          // an empty room takes the first save that walks in; otherwise the room keeps its save
          if (!r.save && validSave(body.save)) {
            r.save = body.save; r.saveRev += 1; r.saveBy = pid; r.saveAt = Date.now();
            const shared = sysEntry(name + ' shared their characters with the room');
            addLog(r, shared);
            broadcast('save', { rev: r.saveRev, from: pid, by: name, at: r.saveAt, data: r.save, sys: shared }, pid);
          }
          snap(true);
          return roomReply(r);
        }
        if (!r || !r.members.has(pid)) return { ok: false, error: 'not-in-room' };
        const member = r.members.get(pid);
        if (path === '/coop/save') {
          const data = body.data;
          if (typeof data !== 'string') return { ok: false, error: 'bad-save' };
          if (data.length > MAX_SAVE) return { ok: false, error: 'too-big' };
          if (!validSave(data)) return { ok: false, error: 'bad-save' };
          if (data === r.save) return { ok: true, rev: r.saveRev, at: r.saveAt, same: true };
          r.save = data; r.saveRev += 1; r.saveBy = pid; r.saveAt = Date.now(); r.saveLive = body.live === true;
          const sys = sysEntry(member.name + ' updated the shared characters');
          addLog(r, sys);
          broadcast('save', { rev: r.saveRev, from: pid, by: member.name, at: r.saveAt, data, sys, live: r.saveLive }, pid);
          snap(true);
          return { ok: true, rev: r.saveRev, at: r.saveAt };
        }
        if (path === '/coop/leave') { hostDrop(pid); return { ok: true }; }
        if (path === '/coop/say') {
          const msg = body.msg && typeof body.msg === 'object' ? body.msg : {};
          if (msg.t === 'chat') {
            const text = cleanText(msg.text);
            if (!text) return { ok: false, error: 'empty' };
            const entry = { t: 'chat', id: member.id, name: member.name, color: member.color, text, ts: Date.now() };
            addLog(r, entry); broadcast('chat', entry); snap();
            return { ok: true };
          }
          if (msg.t === 'react') {
            const emoji = typeof msg.emoji === 'string' ? msg.emoji.slice(0, 16) : '';
            if (!emoji) return { ok: false, error: 'empty' };
            broadcast('react', { id: member.id, name: member.name, color: member.color, emoji });
            return { ok: true };
          }
          if (msg.t === 'presence') {
            const s = PRESENCE_STATES.has(msg.s) ? msg.s : 'play';
            member.pres = { s, text: cleanText(msg.text).slice(0, 40), ts: Date.now() };
            broadcast('presence', { id: member.id, name: member.name, color: member.color, pres: member.pres }, pid);
            snap();
            return { ok: true };
          }
          if (msg.t === 'point') {
            const x = Number(msg.x), y = Number(msg.y);
            if (!(x >= 0 && x <= 1 && y >= 0 && y <= 1)) return { ok: false, error: 'bad-point' };
            broadcast('point', { id: member.id, name: member.name, color: member.color, x: Math.round(x * 1000) / 1000, y: Math.round(y * 1000) / 1000, d: msg.down ? 1 : 0 }, pid);
            return { ok: true };
          }
          if (msg.t === 'edit') {
            const pairs = parseEdit(msg.d);
            if (!pairs) return { ok: false, error: 'bad-edit' };
            if (Object.keys(r.live).length + pairs.length > MAX_LIVE_KEYS + 64) return { ok: false, error: 'too-many' };
            for (const [k, v] of pairs) r.live[k] = v;
            r.liveRev += 1; r.liveBy = pid; r.liveAt = Date.now();
            broadcast('edit', { from: pid, by: member.name, d: msg.d, ts: r.liveAt }, pid);
            snap();
            return { ok: true, rev: r.liveRev };
          }
          if (msg.t === 'frame') {
            const img = msg.img;
            if (typeof img !== 'string' || img.length > MAX_FRAME || !FRAME_RE.test(img)) return { ok: false, error: 'bad-frame' };
            const now = Date.now();
            if (now - (member.frameAt || 0) < FRAME_GAP) return { ok: true, skipped: true };
            member.frameAt = now;
            r.frames.set(pid, img);
            broadcast('frame', { id: member.id, img }, pid);
            return { ok: true };
          }
          return { ok: false, error: 'bad-msg' };
        }
        return { ok: false, error: 'not-found' };
      };
      h.handle = handleHost;

      onRq((d, tid) => {
        if (link.closed || !d || typeof d !== 'object') return;
        const pid = String(d.peerId || '');
        if (!PEER_RE.test(pid) || pid === link.peerId) return;
        bind(pid, tid);
        const res = handleHost(pid, String(d.path || ''), d.body && typeof d.body === 'object' ? d.body : {});
        to(sendRs, { id: d.id, res }, tid);
      });
      // a guest knocking (it just joined, or came back to a room it was already connected to): say hello again
      onHi((d, tid) => { if (!link.closed && d && d.knock === true) to(sendHi, { host: true, peerId: link.peerId }, tid); });
      room.onPeerJoin((tid) => { if (!link.closed) to(sendHi, { host: true, peerId: link.peerId }, tid); });
      room.onPeerLeave((tid) => {
        const pid = h.peerOf.get(tid);
        if (!pid) return;
        h.peerOf.delete(tid);
        if (h.tidOf.get(pid) === tid) h.tidOf.delete(pid);
        if (!h.room || !h.room.members.has(pid)) return;
        const old = h.drop.get(pid); if (old) clearTimeout(old);
        const t = setTimeout(() => {
          h.drop.delete(pid);
          if (h.room && h.room.members.has(pid) && !h.tidOf.has(pid)) hostDrop(pid);
        }, DROP_GRACE);
        h.drop.set(pid, t);
      });

      link.request = (path, body) => {
        if (link.closed) return Promise.resolve({ ok: true });
        const b = body && typeof body === 'object' ? body : {};
        if (path === '/coop/leave') return Promise.resolve({ ok: true });
        return Promise.resolve(handleHost(String(b.peer || ''), path, b));
      };
      link.close = () => {
        if (link.closed) return; link.closed = true;
        if (active === link) active = null;
        clearTimeout(h.snapTimer); h.snapTimer = 0;
        for (const t of h.drop.values()) clearTimeout(t);
        h.drop.clear();
        const r = h.room;
        if (r) { broadcast('closed', { by: link.peerId }, link.peerId); clearSnap(code); }
        h.room = null;
        // leave a moment later so the "closed" note gets out first - unless a new link already took
        // this same WebRTC room over (trystero hands back the same room for the same code)
        setTimeout(() => {
          if (active && active !== link && active.room === room) return;
          try { const p = room.leave(); if (p && typeof p.catch === 'function') p.catch(() => {}); } catch { /* ignore */ }
        }, r ? 450 : 0);
      };

      /* after a page reload, the host's room comes back from the snapshot */
      const snap0 = readSnap(code);
      let restored = false;
      if (snap0) {
        const r = newRoom(code, link.peerId, snap0.createdAt);
        for (const m of snap0.members) if (m && typeof m.id === 'string' && PEER_RE.test(m.id)) r.members.set(m.id, { id: m.id, name: cleanName(m.name), color: COLOR_RE.test(String(m.color || '')) ? m.color : '#ffd166', pres: m.pres && typeof m.pres === 'object' ? m.pres : null });
        if (!r.members.has(link.peerId)) r.members.set(link.peerId, { id: link.peerId, name: 'Player', color: '#ffd166', pres: null });
        r.host = link.peerId;
        r.log = Array.isArray(snap0.log) ? snap0.log.slice(-MAX_LOG) : [];
        if (validSave(snap0.save)) { r.save = snap0.save; r.saveRev = Number(snap0.saveRev) || 1; r.saveBy = typeof snap0.saveBy === 'string' ? snap0.saveBy : null; r.saveAt = Number(snap0.saveAt) || 0; r.saveLive = !!snap0.saveLive; }
        if (snap0.live && typeof snap0.live === 'object') for (const k of Object.keys(snap0.live)) if (EDIT_KEY_RE.test(k)) r.live[k] = String(snap0.live[k]);
        r.liveRev = Number(snap0.liveRev) || 0; r.liveBy = typeof snap0.liveBy === 'string' ? snap0.liveBy : null; r.liveAt = Number(snap0.liveAt) || 0;
        h.room = r; restored = true;
        for (const id of r.members.keys()) if (id !== link.peerId) {
          const t = setTimeout(() => { h.drop.delete(id); if (h.room === r && r.members.has(id) && !h.tidOf.has(id)) hostDrop(id); }, JOIN_GRACE);
          h.drop.set(id, t);
        }
      }
      later(() => {
        if (link.closed) return;
        if (link.onReady) { try { link.onReady(); } catch { /* ignore */ } }
        if (restored && h.room) {
          const r = h.room;
          emitLocal('state', { code: r.code, members: memberList(r), log: r.log.slice(-40), ...saveFields(r), saveBy: r.saveBy, frames: frameMap(r), ...liveFields(r) });
        }
      });
      return link;
    }

    /* ================= guest: talks to the host's page ================= */
    const g = { hostTid: '', pending: new Map(), seq: 0, joined: false, joinBody: null, rejoinPending: false, rejoinTries: 0 };
    link.g = g;
    const emit = (event, data) => later(() => { if (!link.closed && link.onEvent) link.onEvent(event, data); });
    const request = (path, body) => new Promise((resolve) => {
      if (link.closed) { resolve({ ok: false, error: 'network' }); return; }
      const tid = g.hostTid;
      if (!tid || !peersNow()[tid]) { resolve({ ok: false, error: path === '/coop/join' ? 'no-room' : 'network' }); return; }
      if (path === '/coop/join') g.joinBody = body;
      const id = ++g.seq;
      const timer = setTimeout(() => { if (g.pending.delete(id)) resolve({ ok: false, error: 'network' }); }, REQ_TIMEOUT);
      g.pending.set(id, (res) => {
        clearTimeout(timer);
        if (res && res.ok && path === '/coop/join') g.joined = true;
        resolve(res && typeof res === 'object' ? res : { ok: false, error: 'network' });
      });
      if (!to(sendRq, { id, peerId: link.peerId, path, body }, tid)) {
        clearTimeout(timer); g.pending.delete(id);
        resolve({ ok: false, error: path === '/coop/join' ? 'no-room' : 'network' });
      }
    });
    function rejoin() {
      if (link.closed || !g.joined || !g.joinBody || !g.hostTid || g.rejoinPending) return;
      const tid = g.hostTid;
      g.rejoinPending = true;
      request('/coop/join', g.joinBody).then((r) => {
        g.rejoinPending = false;
        if (link.closed || g.hostTid !== tid || !g.joined) return;
        if (r && r.ok) { g.rejoinTries = 0; emit('state', r); return; }
        if (r && (r.error === 'full' || r.error === 'no-room')) {
          if (r.error === 'no-room') { if (g.rejoinTries++ < 30) setTimeout(rejoin, 600); } // host's room is not up yet
          return;
        }
        if (g.rejoinTries++ < 10) setTimeout(rejoin, 500);
      });
    }
    onRs((d) => { if (link.closed || !d || typeof d !== 'object') return; const cb = g.pending.get(d.id); if (cb) { g.pending.delete(d.id); cb(d.res); } });
    onEv((d, tid) => { if (link.closed || !d || typeof d.event !== 'string' || tid !== g.hostTid) return; emit(d.event, d.data); });
    onHi((d, tid) => {
      if (link.closed || !d || d.host !== true || typeof d.peerId !== 'string') return;
      const first = g.hostTid !== tid;
      g.hostTid = tid;
      if (!g.joined || first) {
        if (!g.joined && link.onHostUp) { try { link.onHostUp(); } catch { /* ignore */ } }
        if (g.joined) rejoin();
      }
    });
    onRq((d) => { if (link.closed || !d || d.knock !== true) return; /* (guests don't answer requests) */ });
    // Knock on every peer we can see: whichever one is the host's page answers with its hello.
    const knock = (tid) => { if (!link.closed) to(sendHi, { knock: true }, tid); };
    for (const tid of Object.keys(peersNow())) knock(tid);
    room.onPeerJoin((tid) => knock(tid));
    room.onPeerLeave((tid) => {
      if (link.closed || tid !== g.hostTid) return;
      g.hostTid = ''; g.rejoinPending = false;
      if (link.onDown) { try { link.onDown(); } catch { /* ignore */ } }
    });

    link.request = (path, body) => request(path, body && typeof body === 'object' ? body : {});
    link.close = () => {
      if (link.closed) return; link.closed = true;
      if (active === link) active = null;
      const wait = [];
      for (const [, cb] of g.pending) wait.push(cb);
      g.pending.clear();
      // tell the host we're going, then leave the WebRTC room a moment later so the note gets out
      const tid = g.hostTid;
      if (tid && peersNow()[tid]) { try { const p = sendRq({ id: 0, peerId: link.peerId, path: '/coop/leave', body: { peer: link.peerId } }, tid); if (p && typeof p.catch === 'function') p.catch(() => {}); } catch { /* ignore */ } }
      for (const cb of wait) { try { cb({ ok: false, error: 'network' }); } catch { /* ignore */ } }
      setTimeout(() => {
        if (active && active !== link && active.room === room) return; // already back in the same room
        try { const p = room.leave(); if (p && typeof p.catch === 'function') p.catch(() => {}); } catch { /* ignore */ }
      }, 260);
    };
    later(() => { if (!link.closed && link.onReady) { try { link.onReady(); } catch { /* ignore */ } } });
    return link;
  }

  /* the host's room is written to sessionStorage right before the page goes away (a reload) */
  window.addEventListener('pagehide', () => {
    try { if (active && active.role === 'host' && active.h && active.h.room) { clearTimeout(active.h.snapTimer); active.h.snapTimer = 0; saveSnap(active.h.room); } } catch { /* ignore */ }
  });

  window.GachaP2P = {
    available,
    unsupportedReason,
    start,
    request(path, body) {
      if (!active || active.closed) return Promise.resolve(path === '/coop/leave' ? { ok: true } : { ok: false, error: 'network' });
      return active.request(path, body);
    },
    get active() { return active; },
    get debug() { return active && active.info ? active.info() : null; },
    trackers: TRACKERS.slice(),
  };
})();
