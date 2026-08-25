/* ==========================================================================
   5K Tracker — analytics.js  (Supabase edition)
   ==========================================================================
   Visitor analytics for the owner-only Agent dashboard.

   What is tracked per session (written to the `visitor_sessions` table
   in your Supabase Postgres database):
     - session_id          (random UUID per tab, primary key)
     - device_id           (persisted in localStorage — counts unique devices)
     - ip                  (visitor IP, fetched from ipify)
     - opened_at           (epoch ms when the tab was first loaded)
     - last_active_at      (updated every ~45s by heartbeat)
     - closed_at           (set when the user actually closes the tab)
     - status              ("active" | "closed" | "auto-closed")
     - goal_progress_pct   (0–100, updated whenever the main app updates UI)
     - session_duration_ms (computed on close)
     - user_agent          (navigator.userAgent, for debugging)

   Why heartbeat + Page Visibility?
   - `beforeunload` is unreliable on mobile (iOS Safari, Chrome on Android
     often skip it). So we ping Supabase every 45s with a fresh
     `last_active_at` stamp. If the dashboard sees no ping for >10 min,
     the session is treated as "auto-closed (abandoned)".

   Privacy / config:
   - If `window.SUPABASE_URL` is still the placeholder, analytics is
     disabled silently — the rest of the app keeps working.
   - All writes go to the `visitor_sessions` table via the Supabase
     anon-key client (RLS policies allow anon INSERT/UPDATE/SELECT).
   ========================================================================== */

(function () {
  "use strict";

  var AGENT = window.AGENT || {};
  AGENT.sessionId = "sess_" + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
  AGENT.supabase = null;
  AGENT.enabled = false;
  AGENT.heartbeatTimer = null;
  AGENT.openedAt = Date.now();
  AGENT.lastActiveAt = AGENT.openedAt;
  AGENT.lastGoalPct = 0;
  AGENT.deviceId = null;
  AGENT.ip = null;
  AGENT.table = "visitor_sessions";

  // Expose for admin.js
  window.AGENT = AGENT;

  // ---------- Device ID (persistent across sessions) ----------
  function getOrCreateDeviceId() {
    try {
      var k = "steptracker_device_id";
      var id = localStorage.getItem(k);
      if (!id) {
        id = "dev_" +
             Math.random().toString(36).slice(2, 10) +
             Math.random().toString(36).slice(2, 6);
        localStorage.setItem(k, id);
      }
      return id;
    } catch (e) {
      return "dev_unknown";
    }
  }

  // ---------- IP lookup ----------
  // Uses the free ipify service (no API key, CORS-enabled).
  // Failure is non-fatal — we just record "unknown".
  function fetchIp(cb) {
    try {
      var xhr = new XMLHttpRequest();
      xhr.open("GET", "https://api.ipify.org?format=json", true);
      xhr.timeout = 4000;
      xhr.onload = function () {
        if (xhr.status === 200) {
          try {
            var data = JSON.parse(xhr.responseText);
            cb(data.ip || "unknown");
            return;
          } catch (e) {}
        }
        cb("unknown");
      };
      xhr.onerror = function () { cb("unknown"); };
      xhr.ontimeout = function () { cb("unknown"); };
      xhr.send();
    } catch (e) {
      cb("unknown");
    }
  }

  // ---------- Supabase init ----------
  // Normalises the URL the user pasted so the SDK never sees a malformed
  // endpoint. Common copy-paste issues we fix automatically:
  //   - Trailing slash:   "https://xxx.supabase.co/"   →  "https://xxx.supabase.co"
  //   - Extra path:       "https://xxx.supabase.co/rest/v1"  →  "https://xxx.supabase.co"
  //   - Missing protocol: "xxx.supabase.co"            →  "https://xxx.supabase.co"
  //   - Connection string: "postgres://...@xxx.supabase.co:5432/postgres"
  //                        → rejected (we want the *project URL*, not the DB URL)
  function normalizeSupabaseUrl(raw) {
    if (!raw || typeof raw !== "string") return null;
    raw = raw.trim();
    if (!raw) return null;
    if (raw.indexOf("://") === -1) raw = "https://" + raw;
    try {
      var u = new URL(raw);
      // Keep only origin (scheme + host + port). Drops any path/query/hash.
      return u.origin;
    } catch (e) {
      return null;
    }
  }

  function initSupabase() {
    var rawUrl = window.SUPABASE_URL;
    var key = window.SUPABASE_ANON_KEY;
    if (!rawUrl || !key ||
        rawUrl.indexOf("YOUR_PROJECT") !== -1 ||
        key.indexOf("YOUR_") !== -1) {
      return false;
    }
    var url = normalizeSupabaseUrl(rawUrl);
    if (!url) {
      console.warn("[analytics] Invalid SUPABASE_URL:", rawUrl);
      AGENT.lastError = "Invalid SUPABASE_URL: " + rawUrl;
      return false;
    }
    // Sanity-check the host looks like a Supabase project.
    if (url.indexOf(".supabase.co") === -1 && url.indexOf(".supabase.in") === -1) {
      console.warn("[analytics] URL doesn't look like a Supabase project:", url);
      AGENT.lastError = "URL doesn't look like a Supabase project: " + url;
      // Continue anyway — self-hosted Supabase is a valid use case.
    }
    try {
      if (!window.supabase || !window.supabase.createClient) {
        AGENT.lastError = "supabase-js SDK did not load (window.supabase is undefined)";
        return false;
      }
      AGENT.supabase = window.supabase.createClient(url, key);
      AGENT.table = window.SUPABASE_TABLE || "visitor_sessions";
      AGENT.activitiesTable = window.SUPABASE_ACTIVITIES_TABLE || "activities";
      AGENT.supabaseUrl = url;          // exposed for diagnostics in admin.js
      AGENT.supabaseKeyMasked = key.slice(0, 8) + "…" + key.slice(-4);
      AGENT.lastError = null;
      return true;
    } catch (e) {
      console.warn("[analytics] Supabase init failed:", e);
      AGENT.lastError = "Init failed: " + (e.message || e);
      return false;
    }
  }

  // ---------- Write helpers (all fire-and-forget) ----------
  function upsertSession(row) {
    if (!AGENT.enabled || !AGENT.supabase) return;
    try {
      row.session_id = AGENT.sessionId;
      AGENT.supabase
        .from(AGENT.table)
        .upsert(row, { onConflict: "session_id" })
        .then(function (result) {
          if (result.error) {
            console.warn("[analytics] upsert error:", result.error);
            AGENT.lastWriteError = result.error.message || String(result.error);
          } else {
            AGENT.lastWriteError = null;
            AGENT.lastWriteOk = Date.now();
          }
        },
        function (err) {
          console.warn("[analytics] upsert exception:", err);
          AGENT.lastWriteError = (err && err.message) || String(err);
        });
    } catch (e) {
      console.warn("[analytics] upsert throw:", e);
      AGENT.lastWriteError = e.message || String(e);
    }
  }

  function heartbeat() {
    AGENT.lastActiveAt = Date.now();
    upsertSession({
      last_active_at: AGENT.lastActiveAt,
      session_duration_ms: AGENT.lastActiveAt - AGENT.openedAt
    });
  }

  function markClosed(status) {
    if (!AGENT.enabled) return;
    var now = Date.now();
    upsertSession({
      status: status,                       // "closed" | "auto-closed"
      closed_at: now,
      session_duration_ms: now - AGENT.openedAt,
      last_active_at: AGENT.lastActiveAt
    });
    stopHeartbeat();
  }

  function startHeartbeat() {
    if (AGENT.heartbeatTimer) return;
    var interval = window.AGENT_HEARTBEAT_MS || 45000;
    AGENT.heartbeatTimer = setInterval(heartbeat, interval);
  }
  function stopHeartbeat() {
    if (AGENT.heartbeatTimer) {
      clearInterval(AGENT.heartbeatTimer);
      AGENT.heartbeatTimer = null;
    }
  }

  // ---------- Page Visibility + auto-close ----------
  function setupVisibility() {
    document.addEventListener("visibilitychange", function () {
      if (document.hidden) {
        upsertSession({ backgrounded_at: Date.now() });
      } else {
        // Tab came back. Mark active again.
        heartbeat();
        upsertSession({ status: "active", backgrounded_at: null });
      }
    });

    // Best-effort close handlers. Both fire-and-forget upserts via
    // fetch() to maximize the chance the request leaves the page before
    // the tab is torn down.
    window.addEventListener("pagehide", function () {
      markClosed("closed");
    });
    window.addEventListener("beforeunload", function () {
      markClosed("closed");
    });
  }

  // ---------- Public hook for main app ----------
  AGENT.setGoalProgress = function (pct) {
    pct = Math.max(0, Math.min(100, Math.round(pct || 0)));
    if (pct === AGENT.lastGoalPct) return;
    AGENT.lastGoalPct = pct;
    upsertSession({ goal_progress_pct: pct });
  };

  // ---------- Activity cloud sync (workout sessions → `activities` table) ----------
  // The main app calls:
  //   AGENT.startActivity(stats)  when the user presses Start
  //   AGENT.updateActivity(stats) every 3 minutes while the session is open
  //   AGENT.endActivity(stats)    when the user presses End (even 0 distance)
  // stats = { distance_m, steps, elapsed_ms, calories, target_m,
  //           goal_completed, pace_sec_per_km, route_points, splits }
  //
  // If a final write fails (offline / table missing), the row is queued in
  // localStorage and flushed on the next visit, so no completed session
  // is ever lost.
  var PENDING_ACTIVITIES_KEY = "steptracker_pending_activities";
  var currentActivity = null;   // { id, started_at } while a session is open

  function readPendingActivities() {
    try {
      var v = JSON.parse(localStorage.getItem(PENDING_ACTIVITIES_KEY));
      return Array.isArray(v) ? v : [];
    } catch (e) { return []; }
  }
  function writePendingActivities(list) {
    try { localStorage.setItem(PENDING_ACTIVITIES_KEY, JSON.stringify(list.slice(-100))); } catch (e) {}
  }

  function buildActivityRow(stats, status) {
    var s = stats || {};
    return {
      id: currentActivity.id,
      device_id: AGENT.deviceId,
      session_id: AGENT.sessionId,
      status: status,
      started_at: currentActivity.started_at,
      ended_at: status === "completed" ? Date.now() : null,
      last_sync_at: Date.now(),
      distance_m: Math.round(s.distance_m || 0),
      steps: s.steps || 0,
      elapsed_ms: Math.round(s.elapsed_ms || 0),
      calories: Math.round((s.calories || 0) * 10) / 10,
      target_m: Math.round(s.target_m || 0),
      goal_completed: !!s.goal_completed,
      pace_sec_per_km: s.pace_sec_per_km || null,
      route_points: s.route_points || [],
      splits: s.splits || [],
      user_agent: navigator.userAgent
    };
  }

  function upsertActivity(row, isFinal) {
    if (!AGENT.enabled || !AGENT.supabase) {
      if (isFinal) { var q = readPendingActivities(); q.push(row); writePendingActivities(q); }
      return;
    }
    AGENT.supabase
      .from(AGENT.activitiesTable)
      .upsert(row, { onConflict: "id" })
      .then(function (result) {
        if (result.error) {
          console.warn("[analytics] activity upsert error:", result.error);
          AGENT.lastActivityWriteError = result.error.message || String(result.error);
          if (isFinal) { var q = readPendingActivities(); q.push(row); writePendingActivities(q); }
        } else {
          AGENT.lastActivityWriteError = null;
        }
      }, function (err) {
        console.warn("[analytics] activity upsert failed (offline?):", err);
        AGENT.lastActivityWriteError = (err && err.message) || String(err);
        if (isFinal) { var q2 = readPendingActivities(); q2.push(row); writePendingActivities(q2); }
      });
  }

  // Re-send anything that was queued while offline.
  function flushPendingActivities() {
    if (!AGENT.enabled || !AGENT.supabase) return;
    var queue = readPendingActivities();
    if (!queue.length) return;
    writePendingActivities([]);
    queue.forEach(function (row) {
      AGENT.supabase
        .from(AGENT.activitiesTable)
        .upsert(row, { onConflict: "id" })
        .then(function (result) {
          if (result.error) {
            var q = readPendingActivities(); q.push(row); writePendingActivities(q);
          }
        }, function () {
          var q2 = readPendingActivities(); q2.push(row); writePendingActivities(q2);
        });
    });
  }

  AGENT.startActivity = function (stats) {
    currentActivity = {
      id: "act_" + Math.random().toString(36).slice(2, 10) + Date.now().toString(36),
      started_at: Date.now()
    };
    upsertActivity(buildActivityRow(stats, "live"), false);
  };

  AGENT.updateActivity = function (stats) {
    if (!currentActivity) return;
    upsertActivity(buildActivityRow(stats, "live"), false);
  };

  AGENT.endActivity = function (stats) {
    if (!currentActivity) return;
    upsertActivity(buildActivityRow(stats, "completed"), true);
    currentActivity = null;
  };

  // User closed the tab mid-session without pressing End: best-effort final
  // save via fetch keepalive, with a localStorage fallback for next visit.
  window.addEventListener("pagehide", function () {
    if (!currentActivity || !AGENT.enabled || !AGENT.supabaseUrl) return;
    var stats = (typeof AGENT.getActivityStats === "function") ? AGENT.getActivityStats() : null;
    if (!stats) return;
    var row = buildActivityRow(stats, "completed");
    currentActivity = null;
    var queue = readPendingActivities();
    queue.push(row);
    writePendingActivities(queue);
    try {
      fetch(AGENT.supabaseUrl + "/rest/v1/" + AGENT.activitiesTable + "?on_conflict=id", {
        method: "POST",
        headers: {
          "apikey": window.SUPABASE_ANON_KEY,
          "Authorization": "Bearer " + window.SUPABASE_ANON_KEY,
          "Content-Type": "application/json",
          "Prefer": "resolution=merge-duplicates"
        },
        body: JSON.stringify(row),
        keepalive: true
      }).then(function () {
        // Sent OK — drop it from the retry queue.
        var q = readPendingActivities().filter(function (r) { return r.id !== row.id; });
        writePendingActivities(q);
      }, function () { /* stays queued for next visit */ });
    } catch (e) { /* stays queued for next visit */ }
  });

  window.addEventListener("online", flushPendingActivities);

  // ---------- SDK fallback loader ----------
  // The SDK ships with the app (supabase.min.js). If it still isn't present
  // at boot (blocked request, missing file on the host), try public CDNs in
  // order with a timeout — some mobile carriers block jsdelivr.
  var SDK_FALLBACK_URLS = [
    "./supabase.min.js",
    "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.45.4/dist/umd/supabase.min.js",
    "https://unpkg.com/@supabase/supabase-js@2.45.4/dist/umd/supabase.min.js"
  ];
  var sdkFallbackTried = false;

  function loadSdkFrom(urls, done) {
    if (!urls.length) { done(false); return; }
    var s = document.createElement("script");
    s.src = urls[0];
    s.async = true;
    var settled = false;
    var timer = setTimeout(function () {
      if (settled) return;
      settled = true;
      cleanup();
      loadSdkFrom(urls.slice(1), done);
    }, 8000);
    function cleanup() { clearTimeout(timer); s.remove(); }
    s.onload = function () {
      if (settled) return;
      settled = true;
      cleanup();
      if (window.supabase && window.supabase.createClient) done(true);
      else loadSdkFrom(urls.slice(1), done);
    };
    s.onerror = function () {
      if (settled) return;
      settled = true;
      cleanup();
      loadSdkFrom(urls.slice(1), done);
    };
    document.head.appendChild(s);
  }

  function configLooksValid() {
    var rawUrl = window.SUPABASE_URL;
    var key = window.SUPABASE_ANON_KEY;
    return !!(rawUrl && key &&
              rawUrl.indexOf("YOUR_PROJECT") === -1 &&
              key.indexOf("YOUR_") === -1);
  }

  // ---------- Bootstrap ----------
  var booted = false;

  function start() {
    AGENT.deviceId = getOrCreateDeviceId();

    if (!configLooksValid()) {
      AGENT.lastError = "Supabase URL / anon key missing in supabase-config.js";
      return;
    }

    AGENT.enabled = initSupabase();
    if (!AGENT.enabled) {
      // SDK missing? Try loading it from our fallback sources, then boot.
      if (!window.supabase && !sdkFallbackTried) {
        sdkFallbackTried = true;
        loadSdkFrom(SDK_FALLBACK_URLS.slice(1), function (ok) {
          if (ok) start();
          else AGENT.lastError = "supabase-js SDK failed to load from all sources";
        });
      }
      return;
    }
    if (booted) return;
    booted = true;

    var baseRow = {
      device_id: AGENT.deviceId,
      ip: "pending",
      opened_at: AGENT.openedAt,
      last_active_at: AGENT.lastActiveAt,
      status: "active",
      goal_progress_pct: 0,
      session_duration_ms: 0,
      user_agent: navigator.userAgent
    };

    // Write a preliminary row immediately so the dashboard sees the
    // session even before the IP fetch resolves.
    upsertSession(baseRow);

    // Then fetch the real IP and patch it into the SAME row (one row per
    // visit — no duplicate "pending" rows).
    fetchIp(function (ip) {
      AGENT.ip = ip;
      upsertSession({
        ip: ip,
        last_active_at: Date.now()
      });
    });

    startHeartbeat();
    setupVisibility();
    flushPendingActivities();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start);
  } else {
    start();
  }
})();
