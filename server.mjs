import http from "node:http";
import { readFile, stat } from "node:fs/promises";
import { extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("./public", import.meta.url)));
const PORT = Number(process.env.PORT || 4173);
const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".wasm": "application/wasm",
  ".swf": "application/x-shockwave-flash",
  ".woff2": "font/woff2",
};

/* ==========================================================================
   Static file server for public/ (run: node server.mjs, then open http://localhost:4173)
   --------------------------------------------------------------------------
   NOTE: the page no longer uses the co-op routes below. Co-op rooms are peer to peer now
   (public/p2p.js + vendor/trystero-torrent.min.js): each browser joins a WebRTC room named
   after the code and the host's own page keeps the room's state. public/ is therefore
   self-contained and works on any static host (Netlify, etc.) over https. The /coop/*
   routes are kept only so older tools and scripts that talk to them directly still work;
   nothing in public/ calls them.

   Co-op rooms (legacy server implementation, unused by the page)
   --------------------------------------------------------------------------
   Everything co-op goes through this same server, so there is no account and
   no outside service: room codes, who is in each room, chat / reactions and
   the room's shared game save are kept here in memory. Browsers keep one
   event stream open (GET /coop/events?peer=<id>) to hear room news, and send
   POSTs to create, join, talk, share a save or leave. Rooms vanish when the
   host leaves or the server restarts.

   The shared save is the original game's own save file (the Ruffle
   SharedObject `gachalifebeta10`, a base64 "TCSO" string of about 80 KB).
   A room has one slot: whoever saves in the game last sets it, the server
   bumps `saveRev`, stores it and sends a `save` event with the data to every
   other member, who write it into their own browser and reload the game.

   Beside the chat, /coop/say also relays the live "playing together" layer:
     presence  { s, text }      what a member is doing (play / menu / typing / edit / away)
     point     { x, y, down }   where their pointer is on the game frame (ghost cursors / taps)
     frame     { img }          a small JPEG of their game screen (shown live to the room)
     edit      { d }            scene / character changes made inside the running game
   Presence is kept on the member and sent with the room state; the latest
   screen frame is kept per room member in room.frames and sent on (re)connect.

   Live edits ("edit"): the game page inside the browser watches the Studio scene and the twenty
   characters and sends only what changed, as "field=encodeURIComponent(value)" pairs joined by
   "&" (xpos1=312&fronthair1=4&...). The server checks every pair, merges it into room.live
   (the room's current scene + characters), and passes the same pairs to everybody else, who
   write them straight into their running game. A member who joins gets room.live as `live` in
   the join reply, and the host is sent an `ask` event so it publishes the whole scene once.
   ========================================================================== */
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O/1/I/L
const CODE_LEN = 5;
const MAX_MEMBERS = 6;
const MAX_ROOMS = 500;
const MAX_LOG = 70;
const MAX_TEXT = 90;
const DROP_GRACE = 8000; // ms a player is kept in their room while their event stream reconnects
const MAX_SAVE = 600 * 1024; // chars of base64 (the real save is ~80 KB)
const MAX_BODY = MAX_SAVE + 16384;
const PEER_RE = /^[A-Za-z0-9_-]{6,48}$/;
const CODE_RE = new RegExp(`^[${CODE_ALPHABET}]{${CODE_LEN}}$`);
const COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const PRESENCE_STATES = new Set(["play", "menu", "typing", "edit", "away"]);
const MAX_FRAME = 48 * 1024; // chars of a screen-preview data URL (a 240×141 JPEG is ~10–16 KB)
const FRAME_GAP = 400; // ms between two screen frames from the same member
const FRAME_RE = /^data:image\/jpeg;base64,[A-Za-z0-9+/]+=*$/;
const MAX_EDIT = 96 * 1024; // chars of one live-edit message (all 2037 fields at once is ~45 KB)
const MAX_LIVE_KEYS = 2300; // most distinct scene/character fields a room can hold
const EDIT_KEY_RE = /^[a-z][a-z0-9]{0,23}$/;
const EDIT_VAL_RE = /^[A-Za-z0-9%_.\-+~!'()*]{0,480}$/; // exactly what encodeURIComponent() can produce (a name of non-Latin letters is 9 chars per letter)

const rooms = new Map(); // code -> { code, host, members: Map(peerId -> member), log: [], createdAt, save, saveRev, saveBy, saveAt, saveLive, frames: Map, live, liveRev, liveBy, liveAt }
const sinks = new Map(); // peerId -> ServerResponse (open event stream)
const dropTimers = new Map(); // peerId -> Timeout (stream dropped, waiting to see if they come back)

const randomCode = () => Array.from({ length: CODE_LEN }, () => CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)]).join("");
const cleanName = (v) => String(v == null ? "" : v).replace(/[\u0000-\u001f\u007f]/g, "").replace(/\s+/g, " ").trim().slice(0, 14) || "Player";
const cleanText = (v) => String(v == null ? "" : v).replace(/[\u0000-\u001f\u007f]/g, "").replace(/\s+/g, " ").trim().slice(0, MAX_TEXT);

function json(res, status, body) {
  const data = Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": data.length,
    "Cache-Control": "no-store",
  });
  res.end(data);
}

/* The game's save is a base64 Flash SharedObject: Ruffle only accepts it when it decodes to
   bytes starting 00 BF .... "TCSO". Checking the same thing here keeps junk out of a room. */
function validSave(v) {
  if (typeof v !== "string" || v.length < 32 || v.length > MAX_SAVE) return false;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(v)) return false;
  try {
    const raw = Buffer.from(v, "base64").toString("latin1");
    return raw.length > 20 && raw.charCodeAt(0) === 0 && raw.charCodeAt(1) === 0xbf && raw.slice(6, 10) === "TCSO";
  } catch { return false; }
}
function readJson(req, limit = 32768) {
  return new Promise((resolve) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) { resolve(null); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")); } catch { resolve(null); }
    });
    req.on("error", () => resolve(null));
  });
}

function sseWrite(stream, event, data) {
  try { stream.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); return true; } catch { return false; }
}
function tell(peer, event, data) {
  const stream = sinks.get(peer);
  if (stream) sseWrite(stream, event, data);
}
const memberList = (room) => [...room.members.values()].map((m) => ({ id: m.id, name: m.name, color: m.color, pres: m.pres || null, host: m.id === room.host }));
const frameMap = (room) => Object.fromEntries(room.frames);
const saveFields = (room) => ({ save: room.save, saveRev: room.saveRev, saveAt: room.saveAt, saveLive: !!room.saveLive });
const liveFields = (room) => ({ live: room.live, liveRev: room.liveRev, liveBy: room.liveBy, liveAt: room.liveAt });

/* Check a live-edit payload ("key=encoded&key=encoded..."). Returns [[key, decodedValue], ...] or
   null if anything in it is not a plain scene/character field. */
function parseEdit(d) {
  if (typeof d !== "string" || d.length === 0 || d.length > MAX_EDIT) return null;
  const parts = d.split("&");
  if (parts.length > MAX_LIVE_KEYS) return null;
  const out = [];
  for (const part of parts) {
    const eq = part.indexOf("=");
    if (eq <= 0) return null;
    const key = part.slice(0, eq);
    const raw = part.slice(eq + 1);
    if (!EDIT_KEY_RE.test(key) || !EDIT_VAL_RE.test(raw)) return null;
    let value;
    try { value = decodeURIComponent(raw); } catch { return null; }
    if (value.length > 80) return null;
    out.push([key, value]);
  }
  return out;
}
function sysEntry(text) { return { t: "sys", text, ts: Date.now() }; }
function addLog(room, entry) {
  room.log.push(entry);
  if (room.log.length > MAX_LOG) room.log.splice(0, room.log.length - MAX_LOG);
}
function broadcastRoom(room, event, data, except) {
  for (const id of room.members.keys()) if (id !== except) tell(id, event, data);
}
function roomOf(peer) {
  for (const room of rooms.values()) if (room.members.has(peer)) return room;
  return null;
}

/* Take a player out of their room and tell the others. If they were the host, the room closes. */
function dropFromRooms(peer) {
  for (const [code, room] of [...rooms]) {
    const member = room.members.get(peer);
    if (!member) continue;
    if (room.host === peer) {
      rooms.delete(code);
      broadcastRoom(room, "closed", { by: peer }, peer);
    } else {
      room.members.delete(peer);
      room.frames.delete(peer);
      const sys = sysEntry(member.name + " left the room");
      addLog(room, sys);
      broadcastRoom(room, "left", { peer, name: member.name, members: memberList(room), sys }, peer);
    }
  }
}

/* Open the one-way event stream a browser listens on for room news. Sending "hello" tells the
   browser the stream is ready to be used; if the player is already in a room (a reconnect) the
   current room is sent straight away too. */
function openStream(req, res, url) {
  const peer = String(url.searchParams.get("peer") || "");
  if (!PEER_RE.test(peer)) { json(res, 400, { ok: false, error: "bad-peer" }); return; }

  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-store, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  res.write("retry: 1200\n\n");

  // Install the new stream *before* closing the old one, so the old one's close handler sees it has
  // been superseded and does not schedule a leave for the player who just reconnected.
  const previous = sinks.get(peer);
  sinks.set(peer, res);
  if (previous && previous !== res) { try { previous.end(); } catch { /* ignore */ } }
  const pending = dropTimers.get(peer);
  if (pending) { clearTimeout(pending); dropTimers.delete(peer); }

  sseWrite(res, "hello", { peer });
  const room = roomOf(peer);
  if (room) sseWrite(res, "state", { code: room.code, members: memberList(room), log: room.log.slice(-40), ...saveFields(room), saveBy: room.saveBy, frames: frameMap(room), ...liveFields(room) });

  const keepAlive = setInterval(() => { try { res.write(": keepalive\n\n"); } catch { /* ignore */ } }, 20000);
  let closed = false;
  const done = () => {
    if (closed) return;
    closed = true;
    clearInterval(keepAlive);
    if (sinks.get(peer) !== res) return;
    sinks.delete(peer);
    // Keep the player in their room for a few seconds so a reconnecting phone or a flaky
    // Wi-Fi blip doesn't kick them out. A real leave closes the stream *and* POSTs /coop/leave.
    if (roomOf(peer)) {
      const t = setTimeout(() => {
        dropTimers.delete(peer);
        if (!sinks.has(peer)) dropFromRooms(peer);
      }, DROP_GRACE);
      if (t.unref) t.unref();
      dropTimers.set(peer, t);
    }
  };
  req.on("close", done);
  req.on("error", done);
  res.on("close", done);
}

/* The game page can live on another site (for example Netlify) and use this server only for
   co-op rooms, so the /coop/* routes allow calls from any origin (they carry no cookies or
   login, so a wildcard is safe here). OPTIONS answers the browser's CORS preflight. */
function coopCors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Access-Control-Max-Age", "600");
}

async function coopRequest(req, res, url) {
  const isCoop = url.pathname === "/coop/ping" || url.pathname.startsWith("/coop/");
  if (isCoop) {
    coopCors(res);
    if (req.method === "OPTIONS") { res.writeHead(204); res.end(); return true; }
  }
  if (req.method === "GET" && url.pathname === "/coop/events") { openStream(req, res, url); return true; }
  // "Is the co-op service here?" — the page asks this when it loads. A static copy of the game
  // (no server.mjs) answers with 404, and the page then says so instead of waiting on a room.
  if ((req.method === "GET" || req.method === "POST") && url.pathname === "/coop/ping") {
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify({ ok: true, service: "gacha-coop", rooms: rooms.size }));
    return true;
  }
  if (!url.pathname.startsWith("/coop/")) return false;
  if (req.method !== "POST") { json(res, 405, { ok: false, error: "method" }); return true; }

  const body = await readJson(req, MAX_BODY);
  if (!body) { json(res, 400, { ok: false, error: "bad-request" }); return true; }
  const peer = String(body.peer || "");
  if (!PEER_RE.test(peer)) { json(res, 400, { ok: false, error: "bad-peer" }); return true; }
  const name = cleanName(body.name);
  const color = COLOR_RE.test(String(body.color || "")) ? String(body.color) : "#ffd166";

  if (url.pathname === "/coop/create") {
    if (!roomOf(peer) && rooms.size >= MAX_ROOMS) { json(res, 503, { ok: false, error: "busy" }); return true; }
    dropFromRooms(peer);
    let code = randomCode();
    for (let i = 0; i < 200 && rooms.has(code); i++) code = randomCode();
    if (rooms.has(code)) { json(res, 503, { ok: false, error: "busy" }); return true; }
    const room = { code, host: peer, members: new Map(), log: [], createdAt: Date.now(), save: null, saveRev: 0, saveBy: null, saveAt: 0, saveLive: false, frames: new Map(), live: Object.create(null), liveRev: 0, liveBy: null, liveAt: 0 };
    room.members.set(peer, { id: peer, name, color });
    addLog(room, sysEntry("Room " + code + " is open. Waiting for friends\u2026"));
    // The host's own characters start the room's shared save (if they have any yet).
    if (validSave(body.save)) {
      room.save = body.save; room.saveRev = 1; room.saveBy = peer; room.saveAt = Date.now();
      addLog(room, sysEntry("Shared characters started from " + name + "\u2019s save"));
    }
    rooms.set(code, room);
    json(res, 200, { ok: true, code, members: memberList(room), log: room.log.slice(-40), ...saveFields(room), frames: frameMap(room), ...liveFields(room) });
    return true;
  }

  if (url.pathname === "/coop/join") {
    const code = String(body.code || "").toUpperCase();
    if (!CODE_RE.test(code)) { json(res, 400, { ok: false, error: "bad-code" }); return true; }
    const room = rooms.get(code);
    if (!room) { json(res, 404, { ok: false, error: "no-room" }); return true; }
    // Knocking twice (e.g. a retry after a lost reply) just gets the current room back.
    if (room.members.has(peer)) { json(res, 200, { ok: true, code, members: memberList(room), log: room.log.slice(-40), ...saveFields(room), frames: frameMap(room), ...liveFields(room) }); return true; }
    if (room.members.size >= MAX_MEMBERS) { json(res, 409, { ok: false, error: "full" }); return true; }
    dropFromRooms(peer);
    const member = { id: peer, name, color };
    room.members.set(peer, member);
    const sys = sysEntry(name + " joined the room");
    addLog(room, sys);
    broadcastRoom(room, "joined", { member: { ...member, host: false }, members: memberList(room), sys }, peer);
    // Ask the host (or, if the host is the one who just (re)joined, anyone else) to publish the whole
    // scene + characters once, so the newcomer's game starts from the room's real current state.
    const asker = room.host !== peer ? room.host : [...room.members.keys()].find((id) => id !== peer);
    if (asker) tell(asker, "ask", { by: peer });
    // An empty room takes the first save that walks in, so a guest who already has characters can
    // seed a room whose host hasn't played yet. Otherwise the room keeps its save and the guest adopts it.
    if (!room.save && validSave(body.save)) {
      room.save = body.save; room.saveRev += 1; room.saveBy = peer; room.saveAt = Date.now();
      const shared = sysEntry(name + " shared their characters with the room");
      addLog(room, shared);
      broadcastRoom(room, "save", { rev: room.saveRev, from: peer, by: name, at: room.saveAt, data: room.save, sys: shared }, peer);
    }
    json(res, 200, { ok: true, code, members: memberList(room), log: room.log.slice(-40), ...saveFields(room), frames: frameMap(room), ...liveFields(room) });
    return true;
  }

  /* Shared characters: a member hands over the game save their browser just wrote. The room keeps
     the newest one, and everyone else gets it on their event stream. `live: true` means the edit
     that led to this save was already shown to the room in real time, so the others can adopt the
     new save without reloading their game (they already see the same characters and scene). */
  if (url.pathname === "/coop/save") {
    const room = roomOf(peer);
    if (!room) { json(res, 409, { ok: false, error: "not-in-room" }); return true; }
    const data = body.data;
    if (typeof data !== "string") { json(res, 400, { ok: false, error: "bad-save" }); return true; }
    if (data.length > MAX_SAVE) { json(res, 413, { ok: false, error: "too-big" }); return true; }
    if (!validSave(data)) { json(res, 400, { ok: false, error: "bad-save" }); return true; }
    const member = room.members.get(peer);
    if (data === room.save) { json(res, 200, { ok: true, rev: room.saveRev, at: room.saveAt, same: true }); return true; }
    room.save = data; room.saveRev += 1; room.saveBy = peer; room.saveAt = Date.now(); room.saveLive = body.live === true;
    const sys = sysEntry(member.name + " updated the shared characters");
    addLog(room, sys);
    broadcastRoom(room, "save", { rev: room.saveRev, from: peer, by: member.name, at: room.saveAt, data, sys, live: room.saveLive }, peer);
    json(res, 200, { ok: true, rev: room.saveRev, at: room.saveAt });
    return true;
  }

  if (url.pathname === "/coop/leave") {
    dropFromRooms(peer);
    json(res, 200, { ok: true });
    return true;
  }

  /* Room chat and reactions: the server stamps who said it and passes it to everyone in the room, sender included. */
  if (url.pathname === "/coop/say") {
    const room = roomOf(peer);
    if (!room) { json(res, 409, { ok: false, error: "not-in-room" }); return true; }
    const member = room.members.get(peer);
    const msg = body.msg && typeof body.msg === "object" ? body.msg : {};
    if (msg.t === "chat") {
      const text = cleanText(msg.text);
      if (!text) { json(res, 400, { ok: false, error: "empty" }); return true; }
      const entry = { t: "chat", id: member.id, name: member.name, color: member.color, text, ts: Date.now() };
      addLog(room, entry);
      broadcastRoom(room, "chat", entry);
      json(res, 200, { ok: true });
      return true;
    }
    if (msg.t === "react") {
      const emoji = typeof msg.emoji === "string" ? msg.emoji.slice(0, 16) : "";
      if (!emoji) { json(res, 400, { ok: false, error: "empty" }); return true; }
      broadcastRoom(room, "react", { id: member.id, name: member.name, color: member.color, emoji });
      json(res, 200, { ok: true });
      return true;
    }
    /* What the member is doing right now (playing, typing, editing characters, at the start screen, away). */
    if (msg.t === "presence") {
      const s = PRESENCE_STATES.has(msg.s) ? msg.s : "play";
      member.pres = { s, text: cleanText(msg.text).slice(0, 40), ts: Date.now() };
      broadcastRoom(room, "presence", { id: member.id, name: member.name, color: member.color, pres: member.pres }, peer);
      json(res, 200, { ok: true });
      return true;
    }
    /* Where their pointer is on the game frame (0..1 across the 850 × 500 stage): ghost cursors and taps. */
    if (msg.t === "point") {
      const x = Number(msg.x), y = Number(msg.y);
      if (!(x >= 0 && x <= 1 && y >= 0 && y <= 1)) { json(res, 400, { ok: false, error: "bad-point" }); return true; }
      broadcastRoom(room, "point", { id: member.id, name: member.name, color: member.color, x: Math.round(x * 1000) / 1000, y: Math.round(y * 1000) / 1000, d: msg.down ? 1 : 0 }, peer);
      json(res, 200, { ok: true });
      return true;
    }
    /* Live scene / character edits from inside the game: "key=encoded&..." pairs. The room keeps
       the merged state and everybody else's game applies the same pairs straight away. */
    if (msg.t === "edit") {
      const pairs = parseEdit(msg.d);
      if (!pairs) { json(res, 400, { ok: false, error: "bad-edit" }); return true; }
      // only keys the room does not know yet count towards the limit (a scene snapshot repeats keys)
      let fresh = 0;
      for (const [k] of pairs) if (!(k in room.live)) fresh++;
      if (Object.keys(room.live).length + fresh > MAX_LIVE_KEYS + 64) { json(res, 413, { ok: false, error: "too-many" }); return true; }
      for (const [k, v] of pairs) room.live[k] = v;
      room.liveRev += 1; room.liveBy = peer; room.liveAt = Date.now();
      broadcastRoom(room, "edit", { from: peer, by: member.name, d: msg.d, ts: room.liveAt }, peer);
      json(res, 200, { ok: true, rev: room.liveRev });
      return true;
    }
    /* A small JPEG of their game screen, shown live to the rest of the room. */
    if (msg.t === "frame") {
      const img = msg.img;
      if (typeof img !== "string" || img.length > MAX_FRAME || !FRAME_RE.test(img)) { json(res, 400, { ok: false, error: "bad-frame" }); return true; }
      const now = Date.now();
      if (now - (member.frameAt || 0) < FRAME_GAP) { json(res, 200, { ok: true, skipped: true }); return true; }
      member.frameAt = now;
      room.frames.set(peer, img);
      broadcastRoom(room, "frame", { id: member.id, img }, peer);
      json(res, 200, { ok: true });
      return true;
    }
    json(res, 400, { ok: false, error: "bad-msg" });
    return true;
  }

  json(res, 404, { ok: false, error: "not-found" });
  return true;
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");
    if (await coopRequest(req, res, url)) return;

    let pathname = decodeURIComponent(url.pathname);
    if (pathname === "/") pathname = "/index.html";
    const file = normalize(join(ROOT, pathname));
    if (!file.startsWith(ROOT)) {
      res.writeHead(403).end("Forbidden");
      return;
    }
    const info = await stat(file).catch(() => null);
    if (!info || !info.isFile()) {
      // Hosted alone (no public/ folder next to it) this is still a working co-op server: say so on "/"
      if (pathname === "/index.html") {
        res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Gacha Life co-op server is running. The game itself is on the website; this address only runs co-op rooms.\n");
        return;
      }
      res.writeHead(404, { "Content-Type": "text/plain" }).end("Not found");
      return;
    }
    const type = TYPES[extname(file).toLowerCase()] || "application/octet-stream";
    // Same caching idea as public/_headers: Ruffle never changes under its versioned names,
    // the big game file and other assets may be cached, page code must be revalidated.
    const cacheControl = pathname.startsWith("/ruffle/") ? "public, max-age=31536000, immutable"
      : pathname.startsWith("/game/") || pathname.startsWith("/vendor/") || pathname.startsWith("/assets/") ? "public, max-age=86400"
      : "no-cache";
    const range = req.headers.range;
    if (range) {
      const m = /bytes=(\d*)-(\d*)/.exec(range);
      let start = m && m[1] ? Number(m[1]) : 0;
      let end = m && m[2] ? Number(m[2]) : info.size - 1;
      if (!m || Number.isNaN(start) || Number.isNaN(end) || start > end || end >= info.size) {
        res.writeHead(416, { "Content-Range": `bytes */${info.size}` }).end();
        return;
      }
      const data = await readFile(file);
      res.writeHead(206, {
        "Content-Type": type,
        "Content-Range": `bytes ${start}-${end}/${info.size}`,
        "Accept-Ranges": "bytes",
        "Content-Length": end - start + 1,
        "Cache-Control": cacheControl,
      });
      res.end(data.subarray(start, end + 1));
      return;
    }
    const data = await readFile(file);
    res.writeHead(200, {
      "Content-Type": type,
      "Content-Length": data.length,
      "Accept-Ranges": "bytes",
      "Cache-Control": cacheControl,
    });
    res.end(data);
  } catch (err) {
    if (!res.headersSent) res.writeHead(500, { "Content-Type": "text/plain" });
    res.end(String(err));
  }
});

/* Housekeeping: forget rooms nobody is in for a long time. */
setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms) {
    if (room.members.size === 0 && now - room.createdAt > 5 * 60 * 1000) rooms.delete(code);
  }
}, 60000).unref();

server.listen(PORT, "0.0.0.0", () => {
  console.log(`http://localhost:${PORT}`);
});
