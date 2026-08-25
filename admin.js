/* ==========================================================================
   5K Tracker — admin.js (Agent Mode, Supabase edition)
   ==========================================================================
   Owner-only admin dashboard.

   How it works:
   1) A tiny, almost-invisible button (#agentTrigger) sits at the very
      bottom of the page. Tapping it opens a PIN prompt.
   2) The PIN is hardcoded in supabase-config.js as `window.AGENT_PIN`
      (default "2026"). On correct PIN, the dashboard overlay opens.
   3) The dashboard SELECTs every row from the `visitor_sessions` table
      in your Supabase Postgres database and renders them as a table.
   4) Sessions are categorized as:
        - "active"        last_active_at within last 10 minutes
        - "closed"        status === "closed" (pagehide/beforeunload fired)
        - "auto-closed"   no heartbeat for > 10 min AND not explicitly closed
   5) Owner can filter / search / export CSV.

   Security note: this is client-side only. The PIN is shipped in the
   JS bundle and is therefore recoverable by anyone who reads the source.
   For real protection, tighten the RLS policies on your Supabase table
   (see README.md). The PIN is a soft gate that keeps casual visitors
   out of the dashboard UI.
   ========================================================================== */

(function () {
  "use strict";

  var AGENT = window.AGENT = window.AGENT || {};

  var el = {};
  function cacheDom() {
    [
      "agentTrigger", "agentPinOverlay", "agentPinInput", "agentPinMsg",
      "agentPinOk", "agentPinCancel",
      "agentDashboardOverlay", "agentClose", "agentDone", "agentRefresh",
      "agentExport", "agentSearch", "agentFilter",
      "agentTabVisitors", "agentTabActivities",
      "agentTestWrite",
      "agentTable", "agentTableBody", "agentStatTotal", "agentStatDevices",
      "agentStatActive", "agentStatAvgGoal"
    ].forEach(function (id) { el[id] = document.getElementById(id); });
  }

  // ---------- PIN prompt ----------
  function openPinPrompt() {
    if (!AGENT.enabled) {
      var reason = AGENT.lastError
        ? "Reason: " + AGENT.lastError
        : "supabase-config.js values are missing or still placeholders.";
      alert(
        "Analytics is not enabled on this device.\n\n" + reason +
        "\n\nIf you just updated the site, this phone may be running an old " +
        "cached copy: reload the page twice (or clear the site data) and try again."
      );
      return;
    }
    el.agentPinOverlay.classList.add("show");
    el.agentPinOverlay.setAttribute("aria-hidden", "false");
    el.agentPinInput.value = "";
    setTimeout(function () { el.agentPinInput.focus(); }, 50);
  }

  function closePinPrompt() {
    el.agentPinOverlay.classList.remove("show");
    el.agentPinOverlay.setAttribute("aria-hidden", "true");
    el.agentPinInput.value = "";
  }

  function checkPin() {
    var pin = window.AGENT_PIN || "2026";
    var entered = el.agentPinInput.value.trim();
    if (entered === pin) {
      closePinPrompt();
      openDashboard();
    } else {
      el.agentPinMsg.textContent = "Incorrect passcode. Try again.";
      el.agentPinInput.value = "";
      el.agentPinInput.focus();
    }
  }

  // ---------- Test Write (diagnostic) ----------
  // Inserts a test row into the Supabase table so the owner can verify
  // that INSERT permissions / RLS policies are working. If this succeeds
  // but the main analytics still shows 0 sessions, the issue is with the
  // analytics module's IP fetch or session_id, not with Supabase.
  function testWrite() {
    if (!AGENT.supabase) {
      alert("Supabase client not initialised.");
      return;
    }
    var testId = "test_" + Date.now().toString(36);
    var row = {
      session_id: testId,
      device_id: "dev_test",
      ip: "0.0.0.0",
      opened_at: Date.now(),
      last_active_at: Date.now(),
      closed_at: null,
      status: "closed",
      goal_progress_pct: 0,
      session_duration_ms: 1000,
      user_agent: "test-write from admin"
    };
    AGENT.supabase
      .from(AGENT.table || "visitor_sessions")
      .insert(row)
      .then(function (resp) {
        if (resp.error) {
          alert("Test write FAILED:\n" + (resp.error.message || JSON.stringify(resp.error)) +
                "\n\nCheck your RLS policies — the anon role needs INSERT permission on visitor_sessions.");
        } else {
          alert("Test write SUCCEEDED!\n\nA test row was inserted. Click Refresh to see it.");
          loadSessions();
        }
      })
      .catch(function (err) {
        alert("Test write threw an error:\n" + (err && err.message ? err.message : String(err)));
      });
  }

  // ---------- Dashboard ----------
  var lastSessions = [];
  var lastActivities = [];
  var agentTab = "activities"; // "activities" | "visitors" — workouts by default

  var VISITOR_HEAD  = "<th>Status</th><th>Opened</th><th>Duration</th><th>Goal %</th><th>IP</th><th>Device</th>";
  var ACTIVITY_HEAD = "<th>Status</th><th>Started</th><th>Elapsed</th><th>Distance</th><th>Steps</th><th>Goal</th>";

  function setAgentTab(tab) {
    agentTab = tab;
    if (el.agentTabVisitors) el.agentTabVisitors.classList.toggle("active", tab === "visitors");
    if (el.agentTabActivities) el.agentTabActivities.classList.toggle("active", tab === "activities");
    if (el.agentFilter) el.agentFilter.classList.toggle("hidden", tab === "activities");
    if (el.agentSearch) el.agentSearch.placeholder = tab === "activities" ? "Search by device…" : "Search by IP or device…";
    if (el.agentTable) {
      var tr = el.agentTable.querySelector("thead tr");
      if (tr) tr.innerHTML = tab === "activities" ? ACTIVITY_HEAD : VISITOR_HEAD;
    }
    if (tab === "activities") loadActivities(); else loadSessions();
  }

  function openDashboard() {
    el.agentDashboardOverlay.classList.add("show");
    el.agentDashboardOverlay.setAttribute("aria-hidden", "false");
    setAgentTab(agentTab);
  }
  function closeDashboard() {
    el.agentDashboardOverlay.classList.remove("show");
    el.agentDashboardOverlay.setAttribute("aria-hidden", "true");
  }

  function loadSessions() {
    if (!AGENT.supabase) {
      showError({
        message: "Analytics client not initialised.",
        hint: "supabase-js failed to load (check your internet connection) or SUPABASE_URL/SUPABASE_ANON_KEY are missing in supabase-config.js."
      });
      return;
    }

    // Show loading state
    el.agentTableBody.innerHTML =
      '<tr><td colspan="6" class="agent-empty">Loading…</td></tr>';

    // Diagnostic info we'll surface if the request fails.
    var table = AGENT.table || "visitor_sessions";
    var url   = AGENT.supabaseUrl || "(unknown)";

    try {
      AGENT.supabase
        .from(table)
        .select("*")
        .order("opened_at", { ascending: false })
        .limit(500)
        .then(function (resp) {
          if (resp.error) {
            showError({
              message: resp.error.message || String(resp.error),
              code: resp.error.code,
              url: url,
              table: table
            });
            return;
          }
          lastSessions = resp.data || [];
          renderTable();
          renderSummary();
        })
        .catch(function (err) {
          showError({
            message: (err && err.message) || String(err),
            url: url,
            table: table
          });
        });
    } catch (e) {
      showError({
        message: e.message || String(e),
        url: url,
        table: table
      });
    }
  }

  // ---------- Friendly error panel ----------
  // Surfaces the raw error AND a targeted hint for the most common
  // Supabase misconfigurations, so the owner doesn't have to dig
  // through PostgREST response bodies.
  function showError(info) {
    var msg = String(info.message || "(no message)");
    var code = info.code ? " <code>[" + escapeHtml(info.code) + "]</code>" : "";
    var url  = info.url  ? escapeHtml(info.url)  : "(unknown)";
    var tbl  = info.table ? escapeHtml(info.table) : "visitor_sessions";

    var html = '<tr><td colspan="6" class="agent-empty agent-error-panel">';

    html += '<div class="agent-error-title">⚠ Could not load sessions</div>';
    html += '<div class="agent-error-msg">' + escapeHtml(msg) + code + '</div>';

    // Diagnostics block
    html += '<div class="agent-error-diag">';
    html += '<div><strong>Endpoint:</strong> <code>' + url + '/rest/v1/' + tbl + '</code></div>';
    if (AGENT.supabaseKeyMasked) {
      html += '<div><strong>Anon key:</strong> <code>' + escapeHtml(AGENT.supabaseKeyMasked) + '</code></div>';
    }
    if (AGENT.lastError) {
      html += '<div><strong>Init warning:</strong> ' + escapeHtml(AGENT.lastError) + '</div>';
    }
    html += '</div>';

    // Targeted hint based on the error message
    var hint = pickHint(msg);
    if (info.table === "activities" && !hint) {
      hint = '<strong>Most likely cause:</strong> the <code>activities</code> table doesn\'t exist yet. ' +
             'Open the Supabase SQL Editor and run <code>supabase-setup.sql</code> from this project, then click <strong>Refresh</strong>.';
    } else if (info.table === "activities" && hint) {
      hint += ' (For the Activities tab, the table is created by <code>supabase-setup.sql</code>.)';
    }
    if (hint) {
      html += '<div class="agent-error-hint">' + hint + '</div>';
    }

    // Always-on generic checklist
    html += '<div class="agent-error-checklist">';
    html += '<strong>Quick checklist:</strong>';
    html += '<ol>';
    html += '<li>Open <code>supabase-config.js</code> — does <code>SUPABASE_URL</code> look like <code>https://xxxxxxxx.supabase.co</code> (no trailing slash, no <code>/rest/v1</code>)?</li>';
    html += '<li>Is <code>SUPABASE_ANON_KEY</code> the <em>anon public</em> key from Supabase → Project Settings → API (NOT the service_role key)?</li>';
    html += '<li>Did you run the SQL schema from <code>README.md</code> §1 step 3 in the Supabase SQL Editor? (Creates the <code>visitor_sessions</code> table + RLS policies.)</li>';
    html += '<li>Is your Supabase project still running? Free-tier projects auto-pause after 7 days of inactivity — restore it from the dashboard.</li>';
    html += '</ol>';
    html += '</div>';

    html += '</td></tr>';
    el.agentTableBody.innerHTML = html;

    // Also reset summary stats since we have no data
    el.agentStatTotal.textContent = "—";
    el.agentStatDevices.textContent = "—";
    el.agentStatActive.textContent = "—";
    el.agentStatAvgGoal.textContent = "—";
  }

  function pickHint(msg) {
    msg = (msg || "").toLowerCase();
    if (msg.indexOf("invalid path") !== -1) {
      return '<strong>Most likely cause:</strong> the SDK is constructing a bad URL. ' +
             'This happens when <code>SUPABASE_URL</code> has a trailing slash or an extra path like <code>/rest/v1</code>. ' +
             'The code now auto-normalises the URL — try clicking <strong>Refresh</strong>. ' +
             'If it still fails, double-check the URL in <code>supabase-config.js</code>.';
    }
    if (msg.indexOf("could not find the table") !== -1 ||
        msg.indexOf("schema cache") !== -1 ||
        msg.indexOf("pgrst205") !== -1) {
      return '<strong>Most likely cause:</strong> the <code>visitor_sessions</code> table doesn\'t exist yet. ' +
             'Open the Supabase SQL Editor and run the schema SQL from <code>README.md</code> §1 step 3, ' +
             'then click <strong>Refresh</strong>.';
    }
    if (msg.indexOf("jwt") !== -1 || msg.indexOf("401") !== -1 ||
        msg.indexOf("unauthorized") !== -1 || msg.indexOf("invalid api key") !== -1) {
      return '<strong>Most likely cause:</strong> the anon key is wrong or expired. ' +
             'Go to Supabase → Project Settings → API and copy the <code>anon public</code> key ' +
             '(it starts with <code>eyJ</code> and is a long JWT). Paste it into <code>supabase-config.js</code>.';
    }
    if (msg.indexOf("fetch") !== -1 || msg.indexOf("network") !== -1 ||
        msg.indexOf("failed to fetch") !== -1) {
      return '<strong>Most likely cause:</strong> the request didn\'t reach Supabase. ' +
             'Either your internet is down, or your Supabase project is paused. ' +
             'Free-tier projects auto-pause after 7 days of inactivity — go to the Supabase dashboard and click <strong>Restore project</strong>.';
    }
    if (msg.indexOf("rate limit") !== -1 || msg.indexOf("429") !== -1) {
      return '<strong>Most likely cause:</strong> Supabase rate-limited the request. ' +
             'Free tier allows ~2 requests/sec. Wait a minute and click <strong>Refresh</strong>.';
    }
    return null;
  }

  // Column names may be camelCase (from analytics.js) or snake_case
  // (from the SQL schema). Helper picks whichever exists.
  function pick(s, camel, snake) {
    if (s[camel] !== undefined) return s[camel];
    if (s[snake] !== undefined) return s[snake];
    return undefined;
  }

  function classifySession(s) {
    var status = pick(s, "status", "status");
    if (status === "closed") return "closed";
    var now = Date.now();
    var inactivityMs = window.AGENT_INACTIVITY_MS || (10 * 60 * 1000);
    var lastActive = pick(s, "lastActiveAt", "last_active_at") ||
                     pick(s, "openedAt", "opened_at") || 0;
    if (now - lastActive > inactivityMs) return "auto";
    return "active";
  }

  function statusLabel(cls) {
    if (cls === "closed") return "Closed";
    if (cls === "auto")   return "Auto-closed";
    return "Active";
  }
  function statusColor(cls) {
    if (cls === "closed") return "#f87171";
    if (cls === "auto")   return "#fbbf24";
    return "#34d399";
  }

  function fmtDate(ms) {
    if (!ms) return "—";
    try {
      var d = new Date(ms);
      return d.toLocaleDateString() + " " +
             d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    } catch (e) { return "—"; }
  }
  function fmtDuration(ms) {
    if (!ms || ms < 0) return "—";
    var s = Math.floor(ms / 1000);
    var h = Math.floor(s / 3600);
    var m = Math.floor((s % 3600) / 60);
    var sec = s % 60;
    if (h > 0) return h + "h " + m + "m";
    if (m > 0) return m + "m " + sec + "s";
    return sec + "s";
  }
  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;" }[c];
    });
  }
  function shortDevice(id) {
    if (!id) return "—";
    return id.length > 12 ? id.slice(0, 8) + "…" : id;
  }

  function renderTable() {
    var filter = el.agentFilter.value;
    var q = (el.agentSearch.value || "").trim().toLowerCase();

    var rows = lastSessions.filter(function (s) {
      var cls = classifySession(s);
      if (filter === "active" && cls !== "active") return false;
      if (filter === "closed" && cls !== "closed") return false;
      if (filter === "auto"   && cls !== "auto")   return false;
      if (q) {
        var ip = pick(s, "ip", "ip") || "";
        var dev = pick(s, "deviceId", "device_id") || "";
        var sid = pick(s, "sessionId", "session_id") || "";
        var hay = (ip + " " + dev + " " + sid).toLowerCase();
        if (hay.indexOf(q) === -1) return false;
      }
      return true;
    });

    if (rows.length === 0) {
      el.agentTableBody.innerHTML =
        '<tr><td colspan="6" class="agent-empty">No sessions match.</td></tr>';
      return;
    }

    var html = "";
    rows.forEach(function (s) {
      var cls = classifySession(s);
      var openedAt = pick(s, "openedAt", "opened_at");
      var closedAt = pick(s, "closedAt", "closed_at");
      var dur = pick(s, "sessionDurationMs", "session_duration_ms") ||
                (closedAt ? (closedAt - openedAt) : (Date.now() - openedAt));
      var pct = pick(s, "goalProgressPct", "goal_progress_pct") || 0;
      var ip  = pick(s, "ip", "ip") || "—";
      var dev = pick(s, "deviceId", "device_id") || "";

      html +=
        '<tr>' +
          '<td><span class="agent-status-dot" style="background:' + statusColor(cls) + '"></span>' + statusLabel(cls) + '</td>' +
          '<td>' + escapeHtml(fmtDate(openedAt)) + '</td>' +
          '<td>' + escapeHtml(fmtDuration(dur)) + '</td>' +
          '<td>' + pct + '%</td>' +
          '<td>' + escapeHtml(ip) + '</td>' +
          '<td title="' + escapeHtml(dev) + '">' + escapeHtml(shortDevice(dev)) + '</td>' +
        '</tr>';
    });
    el.agentTableBody.innerHTML = html;
  }

  function renderSummary() {
    var all = lastSessions;
    var devices = {};
    var activeCount = 0;
    var goalSum = 0;
    var goalCount = 0;

    all.forEach(function (s) {
      var dev = pick(s, "deviceId", "device_id") || "unknown";
      devices[dev] = (devices[dev] || 0) + 1;
      if (classifySession(s) === "active") activeCount++;
      var pct = pick(s, "goalProgressPct", "goal_progress_pct");
      if (typeof pct === "number") {
        goalSum += pct;
        goalCount++;
      }
    });

    el.agentStatTotal.textContent = all.length;
    el.agentStatDevices.textContent = Object.keys(devices).length;
    el.agentStatActive.textContent = activeCount;
    el.agentStatAvgGoal.textContent = goalCount > 0 ? Math.round(goalSum / goalCount) + "%" : "—";
  }

  // ---------- Activities tab (tracked workouts from the `activities` table) ----------
  function loadActivities() {
    if (!AGENT.supabase) {
      showError({
        message: "Analytics client not initialised.",
        hint: "supabase-js failed to load or SUPABASE_URL/SUPABASE_ANON_KEY are missing in supabase-config.js."
      });
      return;
    }
    el.agentTableBody.innerHTML =
      '<tr><td colspan="6" class="agent-empty">Loading…</td></tr>';
    var table = AGENT.activitiesTable || "activities";
    AGENT.supabase
      .from(table)
      .select("*")
      .order("started_at", { ascending: false })
      .limit(500)
      .then(function (resp) {
        if (resp.error) {
          showError({
            message: resp.error.message || String(resp.error),
            code: resp.error.code,
            url: AGENT.supabaseUrl || "(unknown)",
            table: table
          });
          return;
        }
        lastActivities = resp.data || [];
        renderActivities();
        renderActivitySummary();
      }, function (err) {
        showError({
          message: (err && err.message) || String(err),
          url: AGENT.supabaseUrl || "(unknown)",
          table: table
        });
      });
  }

  function activityClass(a) {
    if (a.status === "completed") return "completed";
    var lastSync = a.last_sync_at || a.started_at || 0;
    return (Date.now() - lastSync < (window.AGENT_INACTIVITY_MS || 10 * 60 * 1000)) ? "live" : "stale";
  }

  function fmtKm(m) {
    m = m || 0;
    return (m / 1000).toFixed(2) + " km";
  }

  // mm:ss (or h:mm:ss) elapsed, matching the main app's timer format.
  function fmtElapsed(ms) {
    if (ms == null || isNaN(ms) || ms < 0) return "—";
    var s = Math.floor(ms / 1000);
    var h = Math.floor(s / 3600);
    var m = Math.floor((s % 3600) / 60);
    var sec = s % 60;
    var mm = (m < 10 ? "0" : "") + m;
    var ss = (sec < 10 ? "0" : "") + sec;
    return h > 0 ? h + ":" + mm + ":" + ss : m + ":" + ss;
  }

  function renderActivities() {
    var q = (el.agentSearch.value || "").trim().toLowerCase();
    var rows = lastActivities.filter(function (a) {
      if (!q) return true;
      var hay = ((a.device_id || "") + " " + (a.id || "")).toLowerCase();
      return hay.indexOf(q) !== -1;
    });

    if (rows.length === 0) {
      el.agentTableBody.innerHTML =
        '<tr><td colspan="6" class="agent-empty">No activities yet. Every tracked session appears here — live while open, completed when ended.</td></tr>';
      return;
    }

    var html = "";
    rows.forEach(function (a) {
      var cls = activityClass(a);
      var color = cls === "completed" ? "#f87171" : (cls === "live" ? "#34d399" : "#fbbf24");
      var label = cls === "completed" ? "Completed" : (cls === "live" ? "Live" : "Stale");
      var target = a.target_m || 5000;
      var goalCell = a.goal_completed
        ? "🏆"
        : Math.min(100, Math.round((a.distance_m || 0) / target * 100)) + "%";
      html +=
        '<tr>' +
          '<td><span class="agent-status-dot" style="background:' + color + '"></span>' + label + '</td>' +
          '<td>' + escapeHtml(fmtDate(a.started_at)) + '</td>' +
          '<td title="Stored elapsed_ms: ' + (a.elapsed_ms || 0) + '">' + fmtElapsed(a.elapsed_ms) + '</td>' +
          '<td>' + fmtKm(a.distance_m) + '</td>' +
          '<td>' + (a.steps || 0) + '</td>' +
          '<td>' + goalCell + '</td>' +
        '</tr>';
    });
    el.agentTableBody.innerHTML = html;
  }

  function renderActivitySummary() {
    var devices = {};
    var live = 0;
    var goals = 0;
    lastActivities.forEach(function (a) {
      devices[a.device_id || "unknown"] = true;
      if (activityClass(a) === "live") live++;
      if (a.goal_completed) goals++;
    });
    el.agentStatTotal.textContent = lastActivities.length;
    el.agentStatDevices.textContent = Object.keys(devices).length;
    el.agentStatActive.textContent = live;
    el.agentStatAvgGoal.textContent = lastActivities.length > 0
      ? Math.round(goals / lastActivities.length * 100) + "%"
      : "—";
  }

  function exportActivitiesCsv() {
    if (lastActivities.length === 0) {
      alert("No activities to export.");
      return;
    }
    var header = ["id","device_id","session_id","status","started_at","started_at_iso",
                  "ended_at","ended_at_iso","last_sync_at","distance_m","steps",
                  "elapsed_ms","calories","target_m","goal_completed","pace_sec_per_km"];
    var lines = [header.join(",")];
    lastActivities.forEach(function (a) {
      var startedAt = a.started_at || "";
      var endedAt = a.ended_at || "";
      lines.push([
        a.id || "", a.device_id || "", a.session_id || "",
        a.status || "", startedAt,
        startedAt ? new Date(startedAt).toISOString() : "",
        endedAt, endedAt ? new Date(endedAt).toISOString() : "",
        a.last_sync_at || "", a.distance_m || 0, a.steps || 0,
        a.elapsed_ms || 0, a.calories || 0, a.target_m || 0,
        a.goal_completed ? "true" : "false", a.pace_sec_per_km || ""
      ].join(","));
    });
    var blob = new Blob([lines.join("\n")], { type: "text/csv" });
    var url = URL.createObjectURL(blob);
    var a2 = document.createElement("a");
    a2.href = url;
    a2.download = "agent-activities-" + new Date().toISOString().slice(0, 10) + ".csv";
    document.body.appendChild(a2);
    a2.click();
    document.body.removeChild(a2);
    URL.revokeObjectURL(url);
  }

  // ---------- CSV export ----------
  function exportCsv() {
    if (lastSessions.length === 0) {
      alert("No sessions to export.");
      return;
    }
    var header = ["session_id","device_id","ip","opened_at","opened_at_iso",
                  "last_active_at","last_active_at_iso","closed_at","closed_at_iso",
                  "status","classification","goal_progress_pct","session_duration_ms",
                  "user_agent"];
    var lines = [header.join(",")];
    lastSessions.forEach(function (s) {
      var cls = classifySession(s);
      var openedAt = pick(s, "openedAt", "opened_at") || "";
      var lastActive = pick(s, "lastActiveAt", "last_active_at") || "";
      var closedAt   = pick(s, "closedAt",   "closed_at")   || "";
      var row = [
        pick(s, "sessionId", "session_id") || "",
        pick(s, "deviceId",  "device_id")  || "",
        pick(s, "ip", "ip") || "",
        openedAt,
        openedAt ? new Date(openedAt).toISOString() : "",
        lastActive,
        lastActive ? new Date(lastActive).toISOString() : "",
        closedAt,
        closedAt ? new Date(closedAt).toISOString() : "",
        pick(s, "status", "status") || "",
        cls,
        pick(s, "goalProgressPct", "goal_progress_pct") || 0,
        pick(s, "sessionDurationMs", "session_duration_ms") || 0,
        '"' + String(pick(s, "userAgent", "user_agent") || "").replace(/"/g, '""') + '"'
      ];
      lines.push(row.join(","));
    });
    var csv = lines.join("\n");
    var blob = new Blob([csv], { type: "text/csv" });
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = url;
    a.download = "agent-sessions-" + new Date().toISOString().slice(0,10) + ".csv";
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }

  // ---------- Wire up ----------
  function init() {
    cacheDom();
    if (!el.agentTrigger) return;

    el.agentTrigger.addEventListener("click", openPinPrompt);
    el.agentPinOk.addEventListener("click", checkPin);
    el.agentPinCancel.addEventListener("click", closePinPrompt);
    el.agentPinInput.addEventListener("keydown", function (e) {
      if (e.key === "Enter") checkPin();
      if (e.key === "Escape") closePinPrompt();
    });
    el.agentPinOverlay.addEventListener("click", function (e) {
      if (e.target === el.agentPinOverlay) closePinPrompt();
    });

    el.agentClose.addEventListener("click", closeDashboard);
    el.agentDone.addEventListener("click", closeDashboard);
    el.agentDashboardOverlay.addEventListener("click", function (e) {
      if (e.target === el.agentDashboardOverlay) closeDashboard();
    });
    el.agentRefresh.addEventListener("click", function () { setAgentTab(agentTab); });
    el.agentExport.addEventListener("click", function () {
      if (agentTab === "activities") exportActivitiesCsv(); else exportCsv();
    });
    if (el.agentTestWrite) el.agentTestWrite.addEventListener("click", testWrite);
    if (el.agentTabVisitors) el.agentTabVisitors.addEventListener("click", function () { setAgentTab("visitors"); });
    if (el.agentTabActivities) el.agentTabActivities.addEventListener("click", function () { setAgentTab("activities"); });
    el.agentSearch.addEventListener("input", function () {
      if (agentTab === "activities") renderActivities(); else renderTable();
    });
    el.agentFilter.addEventListener("change", function () {
      if (agentTab !== "activities") renderTable();
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
