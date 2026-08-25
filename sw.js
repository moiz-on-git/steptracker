/* ==========================================================================
   5K Tracker — Service Worker
   Caches app shell for offline use (GitHub Pages friendly).

   Strategy: NETWORK-FIRST for every same-origin GET (HTML, JS, CSS).
   Cache-first here previously served stale JS forever after a GitHub Pages
   deploy — visitors got fresh HTML + old analytics/config scripts, which
   broke the Agent dashboard. Now the network copy always wins when
   reachable, and the cache is only an offline fallback.

   Cross-origin requests (Supabase REST, ipify, CDNs) are NOT intercepted —
   fabricating empty 504 responses for them silently broke script loading
   on carriers that block certain CDNs.
   ========================================================================== */

var CACHE_NAME = "5k-tracker-v8";
var ASSETS = [
  "./",
  "./index.html",
  "./style.css",
  "./script.js",
  "./analytics.js",
  "./admin.js",
  "./supabase-config.js",
  "./supabase.min.js",
  "./manifest.json"
];

self.addEventListener("install", function (e) {
  e.waitUntil(
    caches.open(CACHE_NAME).then(function (cache) {
      return cache.addAll(ASSETS).catch(function () {
        // If any asset fails, continue (still cache what we can)
        return Promise.resolve();
      });
    }).then(function () {
      return self.skipWaiting();
    })
  );
});

self.addEventListener("activate", function (e) {
  e.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(
        keys.map(function (k) {
          if (k !== CACHE_NAME) return caches.delete(k);
        })
      );
    }).then(function () {
      return self.clients.claim();
    })
  );
});

self.addEventListener("fetch", function (e) {
  var req = e.request;
  // Only handle same-origin GETs; everything else goes to the browser.
  if (req.method !== "GET") return;
  if (new URL(req.url).origin !== self.location.origin) return;

  // Network-first with cache fallback — deploys show up on next reload.
  e.respondWith(
    fetch(req).then(function (res) {
      if (res && res.status === 200) {
        var clone = res.clone();
        caches.open(CACHE_NAME).then(function (cache) {
          cache.put(req, clone);
        });
      }
      return res;
    }).catch(function () {
      return caches.match(req).then(function (cached) {
        if (cached) return cached;
        if (req.mode === "navigate") return caches.match("./index.html");
        return new Response("", { status: 504, statusText: "Offline" });
      });
    })
  );
});
