/* sw.js — keeps the big game file on the device so it is downloaded only once.

   The page registers this worker before Ruffle asks for game/GachaLife.swf. The first request
   goes to the network and the finished response is stored in the browser's Cache Storage; every
   later visit is answered from there, instantly and without using data. (A 92 MB file does not
   survive reliably in the normal HTTP cache on phones, so the page does not rely on that.)

   Only the game SWF is handled: every other request is left alone. The URL (including its ?v=
   cache-busting query) is the cache key, so shipping a new game build with a new ?v= simply
   downloads and stores the new file and drops the old copy. */
"use strict";

const CACHE = "gacha-game-file-v1";
const SWF_PATH = /\/game\/GachaLife\.swf$/;

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      // drop caches from older versions of this worker
      for (const name of await caches.keys()) {
        if (name !== CACHE) await caches.delete(name);
      }
      // start controlling the page that registered us right away (no reload needed)
      await self.clients.claim();
    })()
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  let url;
  try { url = new URL(req.url); } catch { return; }
  if (url.origin !== self.location.origin || !SWF_PATH.test(url.pathname)) return;

  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE);
      const hit = await cache.match(req, { ignoreSearch: false });
      if (hit) return hit;

      // Not stored yet: fetch from the network and keep a copy once the whole file has arrived.
      const res = await fetch(req);
      if (res.status !== 200) return res;

      const copy = res.clone();
      event.waitUntil(
        (async () => {
          try {
            // only one game file is kept: remove copies of other builds (?v=...) first
            for (const key of await cache.keys()) {
              if (key.url !== url.href) await cache.delete(key);
            }
            await cache.put(req, copy);
          } catch (err) {
            // e.g. not enough storage: the game still runs, it just will not be kept
            try { copy.body && copy.body.cancel(); } catch { /* ignore */ }
          }
        })()
      );
      return res;
    })()
  );
});
