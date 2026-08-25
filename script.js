/* ==========================================================================
   5K Tracker — script.js
   Vanilla JS. No dependencies. Works on GitHub Pages.

   Features:
   - GPS tracking via watchPosition + Haversine + multi-stage drift filter
   - Accelerometer step counter (cross-validates GPS distance)
   - localStorage persistence + resume
   - Circular SVG ring + linear bar + milestone chips
   - Live pace, elapsed timer, GPS accuracy/speed
   - Route mini-map on canvas
   - Session history
   - Milestone toasts + beep
   - Unit toggle (km / mi)
   - Goal distance selector (1K / 5K / 10K)
   - Wake Lock (keep screen on) OR Background Mode (screen off, phone in bag)
   - Background Mode: silent looping audio keeps the page alive when the
     screen is off (mobile browsers freeze silent hidden pages), plus
     GPS catch-up reconciliation for fixes missed during suspension
   - Custom confirm modal (no native confirm)
   - Share results (Web Share API with clipboard fallback)
   - Goal-reached celebration (confetti + overlay + bg)
   ========================================================================== */

(function () {
  "use strict";

  // ---- Configuration ----
  var DEFAULT_TARGET = 5000;        // meters
  // --- GPS filter thresholds (multi-stage) ---
  // Old code used a single 3m drift filter, which let GPS noise accumulate
  // even when the phone was stationary, causing the false "goal reached"
  // message after only a few noisy fixes.
  var GPS_MIN_ACCURACY = 30;        // m — reject fixes worse than this
  var GPS_DRIFT_THRESHOLD = 5;      // m — ignore sub-5m moves (typical GPS jitter)
  var GPS_MAX_STEP_METERS = 50;     // m — reject impossible jumps (>50m in one tick)
  var GPS_MAX_SPEED_MPS = 8;        // m/s — reject faster-than-sprint fixes (~28.8 km/h)
  var GPS_MIN_SPEED_MPS = 0.4;      // m/s — below this we consider the user stationary
  var GPS_STATIONARY_WINDOW_MS = 8000; // if no movement for this long, freeze accumulation
  var GPS_MIN_DT_MS = 1000;         // ignore fixes closer than 1s apart
  // --- Step counter (accelerometer) ---
  var STEP_STRIDE_M = 0.75;         // m per detected step (average adult)
  var STEP_MIN_PEAK_GAP_MS = 250;   // min gap between steps (max ~240 spm)
  var STEP_PEAK_THRESHOLD = 1.18;   // acceleration magnitude (g) above baseline
  var STEP_BASELINE_ALPHA = 0.85;   // EMA smoothing factor for gravity baseline
  // --- Back-and-forth / indoor walking ---
  // The step counter catches steps even when GPS filters them out (small
  // back-and-forth movements in a room or hallway). We use max(GPS, steps)
  // so both outdoor linear walks AND indoor back-and-forth count.
  // The step counter needs a few steps to "warm up" before we trust it.
  var STEP_WARMUP = 5;              // ignore step distance until this many steps detected

  var STATE_KEY = "fiveKTrackerState";
  var HISTORY_KEY = "fiveKTrackerHistory";
  var SETTINGS_KEY = "fiveKTrackerSettings";
  var ONBOARDING_KEY = "fiveKTrackerOnboarded";
  var HIGH_ACCURACY_OPTS = {
    enableHighAccuracy: true,
    maximumAge: 1000,
    timeout: 15000
  };

  // ---- State ----
  var targetDistance = DEFAULT_TARGET;
  var totalDistance = 0;          // GPS-derived distance, after filtering
  var stepDistance = 0;           // Accelerometer-derived distance (cross-check)
  var stepCount = 0;              // Number of steps detected
  var lastPosition = null;        // Last accepted GPS fix
  var lastAcceptedAt = 0;         // Timestamp of last accepted fix (ms)
  var lastMovementAt = 0;         // Timestamp of last "real movement" (ms)
  var watchId = null;
  var isTracking = false;
  var cloudSyncTimer = null;   // 3-min Supabase refresh while a session is open
  var pointCount = 0;
  var startTime = null;
  var elapsedMs = 0;
  var timerInterval = null;
  var unit = "km";             // "km" | "mi"
  var milestonesOn = true;
  var wakeLockOn = true;
  var bgModeOn = true;         // Background Mode: track with screen off
  var voiceOn = false;
  var theme = "dark";          // "dark" | "light"
  var bodyWeight = 70;         // kg
  var goalType = "dist";       // "dist" | "cal" | "time"
  var calorieGoal = 300;       // kcal target when goalType === "cal"
  var timeGoal = 30;           // minutes target when goalType === "time"
  var weeklyGoalKm = 10;       // weekly distance goal in km
  var activeWorkout = null;    // workout id or null
  var workoutState = null;     // {def, phaseIdx, phaseStart, timer}
  var routePoints = [];        // [{lat,lng}] accepted points for map
  var speedSamples = [];       // [{t, speed}] for speed graph (m/s)
  var splits = [];             // [ms] elapsed time at each km milestone
  var reachedKmSet = {};       // which km milestones already toasted
  var wakeLock = null;
  var pendingConfirm = null;   // {msg, onOk}
  // --- Background Mode: silent-audio keep-alive ---
  // Mobile browsers freeze/suspend pages that are hidden and silent
  // (screen off, phone in a bag). A page that is "playing audio" is
  // exempt from freezing on Android/Chrome, so while tracking we play an
  // inaudible looping WAV. This keeps watchPosition callbacks firing with
  // the screen off. On iOS the OS still suspends the page on lock — the
  // catch-up logic in onGpsSuccess recovers the distance on unlock.
  var silentAudio = null;      // HTMLAudioElement (looping near-silent WAV)
  var silentAudioUrl = null;   // object URL for the generated WAV blob
  var keepAliveCtx = null;     // AudioContext for the zero-gain oscillator
  var keepAliveOsc = null;     // oscillator (belt-and-suspenders keep-alive)
  // --- GPS fix bookkeeping ---
  var lastFix = null;          // last PROCESSED fix (anchor vs. raw fix)
  // --- Accelerometer step detection state ---
  var accelBaseline = 1.0;     // rolling baseline of |a| (≈ gravity, 1g)
  var lastStepAt = 0;          // ms timestamp of last detected step
  var motionListener = null;   // DeviceMotionEvent handler ref
  var deviceMotionGranted = false;
  // --- Vibration ---
  var celebrateVibrateTimer = null;   // interval handle for goal-complete vibration
  var celebrateVibrateTimeout = null; // 1-min auto-stop handle for the same

  // ---- DOM cache ----
  var el = {};
  function cacheDom() {
    [
      "app", "distanceCovered", "distanceRemaining", "percentLabel",
      "ringProgress", "ringTicks", "progressBar", "progressFill", "barLeft", "barRight",
      "status", "statusDot", "statusText", "statusDetail",
      "startBtn", "stopBtn", "endBtn", "resetBtn", "unitToggle", "unitLabel",
      "themeBtn", "themeIconMoon", "themeIconSun",
      "settingsBtn", "settingsOverlay", "settingsClose",
      "paceValue", "timeValue", "gpsAccuracy", "gpsSpeed", "gpsPoints",
      "ringUnit", "remainingSuffix", "paceSuffix",
      "modeHint", "milestones",
      "routeMap", "mapEmpty", "mapMeta", "exportGpxBtn",
      "historyList", "clearHistoryBtn",
      "calorieValue", "speedGraph", "graphMeta",
      "weightValue", "weightUnit",
      "goalOverlay", "finalDistance", "finalTime", "goalStats", "goalClose", "goalShare", "goalGpx",
      "confirmOverlay", "confirmTitle", "confirmMsg", "confirmOk", "confirmCancel",
      "detailOverlay", "detailTitle", "detailSummary", "detailMap", "splitsList", "detailClose", "detailShare", "detailDelete", "detailReplay", "detailName",
      "sumDistance", "sumCalories", "sumTime", "sumSessions", "summaryPeriod",
      "goalModeBadge", "goalDistanceRow", "goalCaloriesRow", "goalTimeRow", "calGoalValue", "timeGoalValue",
      "exportJsonBtn", "exportCsvBtn", "importJsonBtn", "importFileInput",
      "achievementsGrid", "achievementsCount",
      "pbFastest5k", "pbLongest", "pbCalories", "pbStreak", "pbMeta",
      "monthlyChart", "chartMeta",
      "streakCurrent", "streakBest",
      "predictorBase", "predict10k", "predictHalf", "predictFull",
      "paceChart", "paceLegend",
      "detailImage",
      "workoutGrid", "workoutClearBtn", "workoutStatus", "workoutPhase", "workoutTime",
      "customWorkoutBtn", "customWorkouts",
      "workoutBuilderOverlay", "builderName", "builderPhases", "builderClose", "builderCancel", "builderSave",
      "weeklyGoalValue", "weeklyGoalFill", "weeklyGoalTarget",
      "historyFilters", "historySearch", "historySort", "favFilterBtn",
      "detailFav",
      "onboardingOverlay", "onboardingSlides", "onboardingDots", "onboardPrev", "onboardNext", "onboardSkip",
      "toasts", "confetti",
      "milestoneToggle", "wakeLockToggle", "bgModeToggle", "voiceToggle"
    ].forEach(function (id) {
      el[id] = document.getElementById(id);
    });
  }

  // ---------- Math helpers ----------
  function haversine(lat1, lng1, lat2, lng2) {
    var R = 6371000;
    var toRad = function (d) { return d * Math.PI / 180; };
    var dLat = toRad(lat2 - lat1);
    var dLng = toRad(lng2 - lng1);
    var a =
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) *
      Math.sin(dLng / 2) * Math.sin(dLng / 2);
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  var RING_CIRCUMFERENCE = 2 * Math.PI * 98;

  // ---------- Unit conversion ----------
  var M_PER_MI = 1609.344;
  function toDisplay(meters) {
    if (unit === "mi") return meters / M_PER_MI;
    return meters / 1000;
  }
  function unitLabelLong() { return unit === "mi" ? "mi" : "km"; }
  function fmtDist(meters, dp) {
    dp = dp == null ? 2 : dp;
    return toDisplay(meters).toFixed(dp);
  }

  // ---------- Status ----------
  function setStatus(state, text, detail) {
    el.status.setAttribute("data-state", state);
    el.statusText.textContent = text;
    if (detail !== undefined) el.statusDetail.textContent = detail;
  }

  // ---------- Toasts ----------
  function toast(title, msg, icon) {
    var t = document.createElement("div");
    t.className = "toast";
    t.innerHTML =
      '<span class="toast-icon">' + (icon || "✅") + "</span>" +
      '<div class="toast-body">' +
      '<span class="toast-title"></span>' +
      '<span class="toast-msg"></span>' +
      "</div>";
    t.querySelector(".toast-title").textContent = title;
    t.querySelector(".toast-msg").textContent = msg || "";
    el.toasts.appendChild(t);
    setTimeout(function () {
      if (t.parentNode) t.parentNode.removeChild(t);
    }, 3200);
  }

  // ---------- Beep (Web Audio) ----------
  var audioCtx = null;
  function beep(freq, dur, vol) {
    try {
      if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      var o = audioCtx.createOscillator();
      var g = audioCtx.createGain();
      o.type = "sine";
      o.frequency.value = freq || 880;
      g.gain.value = vol || 0.08;
      o.connect(g); g.connect(audioCtx.destination);
      o.start();
      var t = audioCtx.currentTime;
      g.gain.setValueAtTime(g.gain.value, t);
      g.gain.exponentialRampToValueAtTime(0.0001, t + (dur || 0.15));
      o.stop(t + (dur || 0.15));
    } catch (e) { /* ignore */ }
  }
  function milestoneFanfare() {
    beep(784, 0.12, 0.07);
    setTimeout(function () { beep(1047, 0.18, 0.07); }, 130);
  }
  function goalFanfare() {
    var notes = [523, 659, 784, 1047];
    notes.forEach(function (f, i) {
      setTimeout(function () { beep(f, 0.18, 0.09); }, i * 150);
    });
  }

  // ---------- Voice (SpeechSynthesis) ----------
  function speak(text) {
    if (!voiceOn) return;
    try {
      if (!("speechSynthesis" in window)) return;
      window.speechSynthesis.cancel();
      var u = new SpeechSynthesisUtterance(text);
      u.rate = 1.0;
      u.pitch = 1.0;
      u.volume = 1.0;
      window.speechSynthesis.speak(u);
    } catch (e) {}
  }

  // ---------- Calorie estimation ----------
  // Simplified: calories per km ≈ weight(kg) * 0.00075 * distance(m)
  // (walking/running MET-based approximation). Returns kcal (integer).
  function calcCalories() {
    var kg = bodyWeight;
    // distance in km
    var km = totalDistance / 1000;
    // ~0.75 kcal per kg per km (blends walking ~0.5 and running ~1.0)
    var kcal = kg * 0.75 * km;
    return Math.round(kcal);
  }

  // ---------- Goal helpers ----------
  // Returns the current progress value (0-1) based on goal type
  function goalProgress() {
    if (goalType === "cal") {
      var cal = calcCalories();
      return calorieGoal > 0 ? Math.min(1, cal / calorieGoal) : 0;
    }
    if (goalType === "time") {
      var targetMs = timeGoal * 60000;
      return targetMs > 0 ? Math.min(1, totalElapsed() / targetMs) : 0;
    }
    return targetDistance > 0 ? Math.min(1, totalDistance / targetDistance) : 0;
  }
  // Returns true if the current goal is met
  function goalMet() {
    if (goalType === "cal") return calcCalories() >= calorieGoal;
    if (goalType === "time") return totalElapsed() >= timeGoal * 60000;
    return totalDistance >= targetDistance;
  }
  // Display label for the goal-mode badge
  function goalModeLabel() {
    if (goalType === "cal") return "Calorie goal • " + calorieGoal + " kcal";
    if (goalType === "time") return "Time goal • " + timeGoal + " min";
    return "Distance goal";
  }

  // ---------- Guided workouts ----------
  // Each workout is a sequence of phases: {type: "run"|"walk", min: minutes}
  var WORKOUTS = {
    c25k: {
      name: "Couch to 5K",
      phases: [
        { type: "walk", min: 5 },
        { type: "run", min: 1 }, { type: "walk", min: 2 },
        { type: "run", min: 1 }, { type: "walk", min: 2 },
        { type: "run", min: 1 }, { type: "walk", min: 2 },
        { type: "run", min: 1 }, { type: "walk", min: 2 },
        { type: "run", min: 1 }, { type: "walk", min: 5 }
      ]
    },
    tempo: {
      name: "Tempo Run",
      phases: [
        { type: "walk", min: 5 },
        { type: "run", min: 20 },
        { type: "walk", min: 5 }
      ]
    },
    intervals: {
      name: "Intervals",
      phases: [
        { type: "walk", min: 5 },
        { type: "run", min: 1 }, { type: "walk", min: 1 },
        { type: "run", min: 1 }, { type: "walk", min: 1 },
        { type: "run", min: 1 }, { type: "walk", min: 1 },
        { type: "run", min: 1 }, { type: "walk", min: 1 },
        { type: "run", min: 1 }, { type: "walk", min: 5 }
      ]
    }
  };
  function selectWorkout(id) {
    if (isTracking) { toast("Tracking active", "Pause before selecting a workout.", "⏸️"); return; }
    var w = getWorkoutDef ? getWorkoutDef(id) : WORKOUTS[id];
    if (!w) return;
    activeWorkout = id;
    document.querySelectorAll(".workout-card").forEach(function (c) {
      c.classList.toggle("active", c.getAttribute("data-workout") === id);
    });
    toast("Workout selected", w.name + " — " + w.phases.length + " phases.", "🏃");
    el.workoutStatus.classList.remove("hidden");
    el.workoutPhase.textContent = "Ready: " + w.name;
    el.workoutPhase.className = "workout-phase";
    el.workoutTime.textContent = "00:00";
  }
  function clearWorkout() {
    activeWorkout = null;
    if (workoutState && workoutState.timer) { clearInterval(workoutState.timer); }
    workoutState = null;
    document.querySelectorAll(".workout-card").forEach(function (c) { c.classList.remove("active"); });
    el.workoutStatus.classList.add("hidden");
  }
  function startWorkout() {
    if (!activeWorkout) return;
    var def = getWorkoutDef ? getWorkoutDef(activeWorkout) : WORKOUTS[activeWorkout];
    if (!def) return;
    workoutState = { def: def, phaseIdx: 0, phaseStart: Date.now(), timer: null };
    announcePhase();
    workoutState.timer = setInterval(tickWorkout, 1000);
  }
  function announcePhase() {
    if (!workoutState) return;
    var phase = workoutState.def.phases[workoutState.phaseIdx];
    if (!phase) return;
    var label = phase.type === "run" ? "RUN" : "WALK";
    el.workoutPhase.textContent = label + " • " + phase.min + " min";
    el.workoutPhase.className = "workout-phase" + (phase.type === "walk" ? " walk" : "");
    if (voiceOn) speak(phase.type === "run" ? "Run for " + phase.min + " minutes" : "Walk for " + phase.min + " minutes");
    beep(phase.type === "run" ? 880 : 587, 0.2, 0.09);
  }
  function tickWorkout() {
    if (!workoutState || !isTracking) return;
    var phase = workoutState.def.phases[workoutState.phaseIdx];
    if (!phase) return;
    var elapsed = (Date.now() - workoutState.phaseStart) / 1000;
    var remaining = phase.min * 60 - elapsed;
    if (remaining <= 0) {
      workoutState.phaseIdx += 1;
      if (workoutState.phaseIdx >= workoutState.def.phases.length) {
        // workout complete
        toast("Workout complete!", "All phases finished. Great job!", "🎉");
        if (voiceOn) speak("Workout complete. Great job!");
        clearInterval(workoutState.timer);
        el.workoutPhase.textContent = "Complete";
        el.workoutTime.textContent = "00:00";
        return;
      }
      workoutState.phaseStart = Date.now();
      announcePhase();
      remaining = workoutState.def.phases[workoutState.phaseIdx].min * 60;
    }
    var m = Math.floor(remaining / 60);
    var s = Math.floor(remaining % 60);
    el.workoutTime.textContent = (m < 10 ? "0" : "") + m + ":" + (s < 10 ? "0" : "") + s;
  }
  function stopWorkout() {
    if (workoutState && workoutState.timer) { clearInterval(workoutState.timer); }
    workoutState = null;
    if (activeWorkout) {
      el.workoutPhase.textContent = "Paused";
      el.workoutTime.textContent = "00:00";
    }
  }

  // ---------- Weekly distance goal ----------
  function renderWeeklyGoal() {
    var list = loadHistory();
    var weekStart = startOfWeek(Date.now()).getTime();
    var weekEnd = weekStart + 7 * 86400000;
    var weekDist = 0;
    for (var i = 0; i < list.length; i++) {
      if (list[i].ts >= weekStart && list[i].ts < weekEnd) weekDist += list[i].distance || 0;
    }
    var weekKm = weekDist / 1000;
    var pct = Math.min(100, (weekKm / weeklyGoalKm) * 100);
    el.weeklyGoalFill.style.width = pct + "%";
    var done = unit === "mi" ? (weekKm / 1.609).toFixed(1) : weekKm.toFixed(1);
    var target = unit === "mi" ? (weeklyGoalKm / 1.609).toFixed(0) : weeklyGoalKm;
    el.weeklyGoalValue.textContent = done + " / " + target + " " + unitLabelLong();
    el.weeklyGoalTarget.textContent = target + " " + unitLabelLong();
    if (pct >= 100) {
      el.weeklyGoalFill.style.background = "linear-gradient(90deg, var(--accent), var(--gold))";
    } else {
      el.weeklyGoalFill.style.background = "linear-gradient(90deg, var(--accent-2), var(--accent), var(--gold))";
    }
  }
  function setWeeklyGoal(delta) {
    weeklyGoalKm = Math.max(5, Math.min(100, weeklyGoalKm + delta));
    saveSettings();
    renderWeeklyGoal();
  }

  // ---------- Speed graph (canvas) ----------
  function drawSpeedGraph() {
    var canvas = el.speedGraph;
    if (!canvas) return;
    var ctx = canvas.getContext("2d");
    var w = canvas.width, h = canvas.height;
    ctx.clearRect(0, 0, w, h);

    var samples = speedSamples;
    if (!samples.length) {
      el.graphMeta.textContent = "—";
      // Draw subtle baseline grid so the card doesn't look empty
      ctx.strokeStyle = (theme === "light") ? "rgba(0,0,0,0.06)" : "rgba(255,255,255,0.05)";
      ctx.lineWidth = 1;
      for (var ge = 1; ge < 4; ge++) {
        var gy = (h / 4) * ge;
        ctx.beginPath();
        ctx.moveTo(0, gy);
        ctx.lineTo(w, gy);
        ctx.stroke();
      }
      // Hint text
      ctx.fillStyle = (theme === "light") ? "rgba(0,0,0,0.25)" : "rgba(255,255,255,0.22)";
      ctx.font = "11px -apple-system, sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText("Awaiting movement", w / 2, h / 2);
      return;
    }
    // Determine max speed for scaling
    var maxSpeed = 0;
    for (var i = 0; i < samples.length; i++) {
      if (samples[i].speed > maxSpeed) maxSpeed = samples[i].speed;
    }
    if (maxSpeed < 1) maxSpeed = 1;
    // Convert to display unit
    var maxDisp = (unit === "mi") ? (maxSpeed * 2.23694) : (maxSpeed * 3.6);
    el.graphMeta.textContent = maxDisp.toFixed(1) + " " + (unit === "mi" ? "mph" : "km/h") + " max";

    // Draw baseline grid
    ctx.strokeStyle = "rgba(255,255,255,0.06)";
    if (theme === "light") ctx.strokeStyle = "rgba(0,0,0,0.08)";
    ctx.lineWidth = 1;
    for (var g = 1; g < 4; g++) {
      var y = (h / 4) * g;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
      ctx.stroke();
    }

    // Draw filled area + line
    var n = samples.length;
    var xStep = w / Math.max(1, n - 1);
    var accent = getComputedStyle(document.documentElement).getPropertyValue("--accent").trim() || "#34d399";

    // fill
    ctx.beginPath();
    ctx.moveTo(0, h);
    for (var j = 0; j < n; j++) {
      var xv = j * xStep;
      var sv = (unit === "mi") ? (samples[j].speed * 2.23694) : (samples[j].speed * 3.6);
      var yv = h - (sv / maxDisp) * (h - 4) - 2;
      if (j === 0) ctx.lineTo(xv, yv);
      else ctx.lineTo(xv, yv);
    }
    ctx.lineTo(w, h);
    ctx.closePath();
    var grad = ctx.createLinearGradient(0, 0, 0, h);
    grad.addColorStop(0, hexA(accent, 0.35));
    grad.addColorStop(1, hexA(accent, 0.02));
    ctx.fillStyle = grad;
    ctx.fill();

    // line
    ctx.beginPath();
    for (var k = 0; k < n; k++) {
      var x2 = k * xStep;
      var s2 = (unit === "mi") ? (samples[k].speed * 2.23694) : (samples[k].speed * 3.6);
      var y2 = h - (s2 / maxDisp) * (h - 4) - 2;
      if (k === 0) ctx.moveTo(x2, y2);
      else ctx.lineTo(x2, y2);
    }
    ctx.strokeStyle = accent;
    ctx.lineWidth = 2;
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    ctx.stroke();
  }
  function hexA(hex, a) {
    // hex like #34d399
    hex = hex.replace("#", "");
    if (hex.length === 3) hex = hex[0]+hex[0]+hex[1]+hex[1]+hex[2]+hex[2];
    var r = parseInt(hex.substr(0,2),16), g = parseInt(hex.substr(2,2),16), b = parseInt(hex.substr(4,2),16);
    return "rgba(" + r + "," + g + "," + b + "," + a + ")";
  }

  // ---------- Theme ----------
  function applyTheme() {
    document.documentElement.setAttribute("data-theme", theme);
    if (theme === "light") {
      el.themeIconMoon.classList.remove("hidden");
      el.themeIconSun.classList.add("hidden");
    } else {
      el.themeIconMoon.classList.add("hidden");
      el.themeIconSun.classList.remove("hidden");
    }
    drawSpeedGraph();
    drawMap();
    drawMonthlyChart();
  }
  function toggleTheme() {
    theme = (theme === "dark") ? "light" : "dark";
    saveSettings();
    applyTheme();
  }

  // ---------- GPX export ----------
  function buildGpx() {
    var pts = routePoints;
    if (!pts.length) return null;
    var dt = function (d) {
      return d.toISOString().replace(/\.\d+Z$/, "Z");
    };
    var base = new Date(Date.now() - totalElapsed());
    var xml = '<?xml version="1.0" encoding="UTF-8"?>\n';
    xml += '<gpx version="1.1" creator="5K Tracker" xmlns="http://www.topografix.com/GPX/1/1">\n';
    xml += '  <metadata><name>5K Tracker Route</name><time>' + dt(base) + '</time></metadata>\n';
    xml += '  <trk><name>5K route</name><trkseg>\n';
    for (var i = 0; i < pts.length; i++) {
      xml += '    <trkpt lat="' + pts[i].lat.toFixed(6) + '" lon="' + pts[i].lng.toFixed(6) + '">\n';
      xml += '      <time>' + dt(new Date(base.getTime() + (i * 1000))) + '</time>\n';
      xml += '    </trkpt>\n';
    }
    xml += '  </trkseg></trk>\n</gpx>';
    return xml;
  }
  function exportGpx() {
    var xml = buildGpx();
    if (!xml) {
      toast("No route", "Start tracking first to export a route.", "ℹ️");
      return;
    }
    var blob = new Blob([xml], { type: "application/gpx+xml" });
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = url;
    a.download = "5k-route-" + new Date().toISOString().slice(0,10) + ".gpx";
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
    toast("GPX exported", "Route file downloaded.", "⬇️");
  }

  // ---------- Export all sessions (JSON / CSV) ----------
  function downloadBlob(content, filename, mime) {
    var blob = new Blob([content], { type: mime });
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }
  function exportJson() {
    var list = loadHistory();
    if (!list.length) { toast("No sessions", "Complete a session first.", "ℹ️"); return; }
    var data = JSON.stringify(list, null, 2);
    downloadBlob(data, "5k-sessions-" + new Date().toISOString().slice(0,10) + ".json", "application/json");
    toast("JSON exported", list.length + " sessions downloaded.", "⬇️");
  }
  function exportCsv() {
    var list = loadHistory();
    if (!list.length) { toast("No sessions", "Complete a session first.", "ℹ️"); return; }
    var rows = [["date", "distance_m", "distance_" + unit, "elapsed_ms", "pace", "calories", "goal_met", "unit", "target_m", "name"]];
    for (var i = 0; i < list.length; i++) {
      var e = list[i];
      var distDisp = e.unit === "mi" ? (e.distance / M_PER_MI).toFixed(2) : (e.distance / 1000).toFixed(2);
      rows.push([
        new Date(e.ts).toISOString(),
        e.distance,
        distDisp,
        e.elapsedMs,
        (e.pace || "").replace(/"/g, ""),
        (e.calories || 0),
        e.goalMet ? "yes" : "no",
        e.unit,
        e.target,
        (e.name || "").replace(/"/g, "")
      ]);
    }
    var csv = rows.map(function (r) {
      return r.map(function (c) { return '"' + c + '"'; }).join(",");
    }).join("\n");
    downloadBlob(csv, "5k-sessions-" + new Date().toISOString().slice(0,10) + ".csv", "text/csv");
    toast("CSV exported", list.length + " sessions downloaded.", "⬇️");
  }

  // ---------- Persistence ----------
  function saveState() {
    try {
      localStorage.setItem(STATE_KEY, JSON.stringify({
        totalDistance: totalDistance,
        stepDistance: stepDistance,
        stepCount: stepCount,
        elapsedMs: elapsedMs + (startTime ? (Date.now() - startTime) : 0),
        pointCount: pointCount,
        routePoints: routePoints.slice(-400),
        reachedKm: reachedKmSet,
        target: targetDistance,
        ts: Date.now()
      }));
    } catch (e) {}
  }
  function loadState() {
    try {
      var raw = localStorage.getItem(STATE_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch (e) { return null; }
  }
  function clearState() { try { localStorage.removeItem(STATE_KEY); } catch (e) {} }

  function loadSettings() {
    try {
      var raw = localStorage.getItem(SETTINGS_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch (e) { return null; }
  }
  function saveSettings() {
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify({
        unit: unit,
        target: targetDistance,
        milestones: milestonesOn,
        wakeLock: wakeLockOn,
        bgMode: bgModeOn,
        voice: voiceOn,
        theme: theme,
        weight: bodyWeight,
        goalType: goalType,
        calorieGoal: calorieGoal,
        timeGoal: timeGoal,
        weeklyGoalKm: weeklyGoalKm
      }));
    } catch (e) {}
  }

  // ---------- History ----------
  function loadHistory() {
    try {
      var raw = localStorage.getItem(HISTORY_KEY);
      return raw ? JSON.parse(raw) : [];
    } catch (e) { return []; }
  }
  function saveHistory(list) {
    try { localStorage.setItem(HISTORY_KEY, JSON.stringify(list)); } catch (e) {}
  }
  function addHistory(entry) {
    var list = loadHistory();
    list.unshift(entry);
    if (list.length > 20) list = list.slice(0, 20);
    saveHistory(list);
    renderHistory();
    refreshStats();
  }
  function clearHistory() {
    saveHistory([]);
    renderHistory();
    refreshStats();
  }

  // ---------- Weekly summary ----------
  function startOfWeek(d) {
    var date = new Date(d);
    var day = date.getDay() || 7; // 0=Sun -> 7
    date.setHours(0, 0, 0, 0);
    date.setDate(date.getDate() - (day - 1)); // Monday
    return date;
  }
  function renderSummary() {
    var list = loadHistory();
    var weekStart = startOfWeek(Date.now()).getTime();
    var weekEnd = weekStart + 7 * 86400000;
    var totalDist = 0, totalCal = 0, totalTime = 0, sessions = 0;
    for (var i = 0; i < list.length; i++) {
      if (list[i].ts >= weekStart && list[i].ts < weekEnd) {
        totalDist += list[i].distance;
        totalCal += (list[i].calories || 0);
        totalTime += (list[i].elapsedMs || 0);
        sessions += 1;
      }
    }
    var distDisp = unit === "mi" ? (totalDist / M_PER_MI).toFixed(2) : (totalDist / 1000).toFixed(2);
    el.sumDistance.textContent = distDisp;
    el.sumCalories.textContent = Math.round(totalCal);
    el.sumTime.textContent = fmtTime(totalTime);
    el.sumSessions.textContent = sessions;
    var d0 = new Date(weekStart);
    var d1 = new Date(weekEnd - 86400000);
    el.summaryPeriod.textContent =
      (d0.getMonth() + 1) + "/" + d0.getDate() + " – " + (d1.getMonth() + 1) + "/" + d1.getDate();
  }
  // Refresh all stats views (call after history changes)
  function refreshStats() {
    renderSummary();
    renderPB();
    renderStreak();
    renderPredictor();
    renderWeeklyGoal();
    drawMonthlyChart();
  }
  function fmtAgo(ts) {
    var diff = Date.now() - ts;
    var min = Math.floor(diff / 60000);
    if (min < 1) return "just now";
    if (min < 60) return min + "m ago";
    var hr = Math.floor(min / 60);
    if (hr < 24) return hr + "h ago";
    var day = Math.floor(hr / 24);
    if (day < 7) return day + "d ago";
    var d = new Date(ts);
    return (d.getMonth() + 1) + "/" + d.getDate();
  }
  function renderHistory() {
    var list = loadHistory();
    if (!list.length) {
      el.historyList.innerHTML = '<p class="history-empty">No completed sessions yet. Finish a ' +
        (goalType === "cal" ? calorieGoal + " kcal goal" : (targetDistance >= 1000 ? (targetDistance / 1000) + "K" : targetDistance + "m")) +
        " to see it here.</p>";
      el.clearHistoryBtn.classList.add("hidden");
      el.exportJsonBtn.classList.add("hidden");
      el.exportCsvBtn.classList.add("hidden");
      el.historyFilters.classList.add("hidden");
      return;
    }
    el.clearHistoryBtn.classList.remove("hidden");
    el.exportJsonBtn.classList.remove("hidden");
    el.exportCsvBtn.classList.remove("hidden");
    el.historyFilters.classList.remove("hidden");

    // Build display list with original indices
    var display = list.map(function (e, i) { return { e: e, idx: i }; });
    // Favorite filter
    if (favFilterOn) {
      display = display.filter(function (item) { return !!item.e.favorite; });
    }
    // Search filter
    var q = el.historySearch.value.trim().toLowerCase();
    if (q) {
      display = display.filter(function (item) {
        var e = item.e;
        var name = (e.name || "").toLowerCase();
        var dist = (e.distance / 1000).toFixed(2);
        var date = new Date(e.ts).toLocaleDateString().toLowerCase();
        return name.indexOf(q) >= 0 || dist.indexOf(q) >= 0 || date.indexOf(q) >= 0;
      });
    }
    // Sort
    var sortVal = el.historySort.value;
    display.sort(function (a, b) {
      var ea = a.e, eb = b.e;
      if (sortVal === "oldest") return ea.ts - eb.ts;
      if (sortVal === "longest") return eb.distance - ea.distance;
      if (sortVal === "shortest") return ea.distance - eb.distance;
      if (sortVal === "fastest") {
        var pa = ea.elapsedMs / (ea.distance || 1);
        var pb = eb.elapsedMs / (eb.distance || 1);
        return pa - pb;
      }
      return eb.ts - ea.ts; // recent (default)
    });

    if (!display.length) {
      el.historyList.innerHTML = '<p class="history-empty">No sessions match your search.</p>';
      return;
    }

    var html = "";
    for (var i = 0; i < display.length; i++) {
      var e = display[i].e;
      var origIdx = display[i].idx;
      var dist = e.unit === "mi" ? (e.distance / M_PER_MI).toFixed(2) + " mi" : (e.distance / 1000).toFixed(2) + " km";
      var calLabel = e.calories ? " • " + e.calories + " kcal" : "";
      var nameHtml = e.name ? '<span class="history-name">' + escapeHtml(e.name) + "</span>" : "";
      var favHtml = e.favorite ? '<span class="history-fav" aria-hidden="true">⭐</span>' : "";
      html +=
        '<div class="history-item" data-idx="' + origIdx + '" role="button" tabindex="0" aria-label="View session ' + dist + '">' +
          '<div class="history-badge">' + (e.goalMet ? "🏆" : "🏃") + "</div>" +
          '<div class="history-info">' +
            '<span class="history-title">' + dist + favHtml + "</span>" +
            '<span class="history-sub">' + fmtTime(e.elapsedMs) + " • " + (e.pace || "—") + calLabel + "</span>" +
            nameHtml +
          "</div>" +
          '<div class="history-time">' + fmtAgo(e.ts) + "</div>" +
        "</div>";
    }
    el.historyList.innerHTML = html;
    // Make items clickable
    el.historyList.querySelectorAll(".history-item").forEach(function (item) {
      item.addEventListener("click", function () {
        var idx = parseInt(item.getAttribute("data-idx"), 10);
        openSessionDetail(idx);
      });
    });
  }
  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  // ---------- Session detail ----------
  var currentDetailIdx = null;
  function openSessionDetail(idx) {
    var list = loadHistory();
    if (idx < 0 || idx >= list.length) return;
    var e = list[idx];
    currentDetailIdx = idx;

    var dist = e.unit === "mi" ? (e.distance / M_PER_MI).toFixed(2) + " mi" : (e.distance / 1000).toFixed(2) + " km";
    var d = new Date(e.ts);
    var dateStr = d.toLocaleDateString(undefined, { month: "short", day: "numeric" }) + " " +
      d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
    var cal = e.calories || 0;
    var unitShort = e.unit === "mi" ? "mi" : "km";

    el.detailTitle.textContent = "Session • " + dateStr;
    el.detailName.value = e.name || "";
    updateDetailFavBtn(!!e.favorite);
    el.detailSummary.innerHTML =
      '<div class="detail-stat"><span class="detail-stat-v">' + dist + '</span><span class="detail-stat-l">Distance</span></div>' +
      '<div class="detail-stat"><span class="detail-stat-v">' + fmtTime(e.elapsedMs) + '</span><span class="detail-stat-l">Time</span></div>' +
      '<div class="detail-stat"><span class="detail-stat-v">' + (e.pace || "—") + '</span><span class="detail-stat-l">Pace</span></div>' +
      '<div class="detail-stat"><span class="detail-stat-v">' + cal + '</span><span class="detail-stat-l">Calories</span></div>';

    // Splits
    var splits = e.splits || [];
    var splitsHtml = "";
    if (splits.length) {
      // find best (fastest) split
      var bestIdx = 0;
      for (var s = 1; s < splits.length; s++) {
        if (splits[s] < splits[bestIdx]) bestIdx = s;
      }
      for (var k = 0; k < splits.length; k++) {
        var cls = (k === bestIdx && splits.length > 1) ? "split-row best" : "split-row";
        splitsHtml += '<div class="' + cls + '"><span class="split-km">' + (k+1) + " " + unitShort + '</span><span class="split-time">' + fmtTime(splits[k]) + "</span></div>";
      }
    } else {
      splitsHtml = '<p class="history-empty">No split data for this session.</p>';
    }
    el.splitsList.innerHTML = splitsHtml;

    // Draw route on detail map
    drawDetailMap(e.routePoints || []);
    // Draw pace consistency chart
    drawPaceChart(e.splits || []);

    el.detailOverlay.classList.add("show");
    el.detailOverlay.setAttribute("aria-hidden", "false");
  }
  function closeSessionDetail() {
    if (replayTimer) { clearInterval(replayTimer); replayTimer = null; }
    if (el.detailReplay) el.detailReplay.classList.remove("playing");
    el.detailOverlay.classList.remove("show");
    el.detailOverlay.setAttribute("aria-hidden", "true");
    currentDetailIdx = null;
  }
  function drawDetailMap(pts) {
    var canvas = el.detailMap;
    var ctx = canvas.getContext("2d");
    var w = canvas.width, h = canvas.height;
    ctx.clearRect(0, 0, w, h);
    if (!pts || pts.length < 2) {
      ctx.fillStyle = (theme === "light") ? "rgba(0,0,0,0.3)" : "rgba(255,255,255,0.3)";
      ctx.font = "13px -apple-system, sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText("No route data", w / 2, h / 2);
      return;
    }
    var minLat = Infinity, maxLat = -Infinity, minLng = Infinity, maxLng = -Infinity;
    for (var i = 0; i < pts.length; i++) {
      if (pts[i].lat < minLat) minLat = pts[i].lat;
      if (pts[i].lat > maxLat) maxLat = pts[i].lat;
      if (pts[i].lng < minLng) minLng = pts[i].lng;
      if (pts[i].lng > maxLng) maxLng = pts[i].lng;
    }
    var span = Math.max(maxLat - minLat, maxLng - minLng) || 1e-6;
    var cx = (minLng + maxLng) / 2, cy = (minLat + maxLat) / 2;
    var half = span / 2;
    var sLat = half * 2 || 1e-6, sLng = half * 2 || 1e-6;
    var pad = 16;
    function project(p) {
      var x = pad + ((p.lng - (cx - half)) / sLng) * (w - pad * 2);
      var y = pad + (((cy + half) - p.lat) / sLat) * (h - pad * 2);
      return { x: x, y: y };
    }
    ctx.lineJoin = "round"; ctx.lineCap = "round";
    // glow
    ctx.strokeStyle = (theme === "light") ? "rgba(5,150,105,0.22)" : "rgba(52,211,153,0.25)";
    ctx.lineWidth = 8;
    ctx.beginPath();
    for (var j = 0; j < pts.length; j++) {
      var pj = project(pts[j]);
      if (j === 0) ctx.moveTo(pj.x, pj.y); else ctx.lineTo(pj.x, pj.y);
    }
    ctx.stroke();
    // main line
    var lg = ctx.createLinearGradient(0, 0, w, 0);
    if (theme === "light") { lg.addColorStop(0, "#0d9488"); lg.addColorStop(1, "#65a30d"); }
    else { lg.addColorStop(0, "#2dd4bf"); lg.addColorStop(1, "#a3e635"); }
    ctx.strokeStyle = lg;
    ctx.lineWidth = 3;
    ctx.beginPath();
    for (var k = 0; k < pts.length; k++) {
      var pk = project(pts[k]);
      if (k === 0) ctx.moveTo(pk.x, pk.y); else ctx.lineTo(pk.x, pk.y);
    }
    ctx.stroke();
    // markers
    var p0 = project(pts[0]);
    ctx.fillStyle = "#fbbf24";
    ctx.beginPath(); ctx.arc(p0.x, p0.y, 5, 0, Math.PI*2); ctx.fill();
    var pc = project(pts[pts.length - 1]);
    ctx.fillStyle = (theme === "light") ? "#059669" : "#34d399";
    ctx.beginPath(); ctx.arc(pc.x, pc.y, 6, 0, Math.PI*2); ctx.fill();
    ctx.strokeStyle = "#ecfdf5"; ctx.lineWidth = 2; ctx.stroke();
  }
  function deleteSession(idx) {
    var list = loadHistory();
    if (idx < 0 || idx >= list.length) return;
    list.splice(idx, 1);
    saveHistory(list);
    renderHistory();
    refreshStats();
  }
  function saveSessionName(idx, name) {
    var list = loadHistory();
    if (idx < 0 || idx >= list.length) return;
    list[idx].name = name;
    saveHistory(list);
    renderHistory();
  }

  // ---------- Route replay animation ----------
  var replayTimer = null;
  function replayRoute(pts) {
    if (replayTimer) { clearInterval(replayTimer); replayTimer = null; }
    if (!pts || pts.length < 2) return;
    var canvas = el.detailMap;
    var ctx = canvas.getContext("2d");
    var w = canvas.width, h = canvas.height;
    el.detailReplay.classList.add("playing");

    // Precompute projection (same as drawDetailMap)
    var minLat = Infinity, maxLat = -Infinity, minLng = Infinity, maxLng = -Infinity;
    for (var i = 0; i < pts.length; i++) {
      if (pts[i].lat < minLat) minLat = pts[i].lat;
      if (pts[i].lat > maxLat) maxLat = pts[i].lat;
      if (pts[i].lng < minLng) minLng = pts[i].lng;
      if (pts[i].lng > maxLng) maxLng = pts[i].lng;
    }
    var span = Math.max(maxLat - minLat, maxLng - minLng) || 1e-6;
    var cx = (minLng + maxLng) / 2, cy = (minLat + maxLat) / 2;
    var half = span / 2;
    var sLat = half * 2 || 1e-6, sLng = half * 2 || 1e-6;
    var pad = 16;
    function project(p) {
      var x = pad + ((p.lng - (cx - half)) / sLng) * (w - pad * 2);
      var y = pad + (((cy + half) - p.lat) / sLat) * (h - pad * 2);
      return { x: x, y: y };
    }
    var lg = ctx.createLinearGradient(0, 0, w, 0);
    if (theme === "light") { lg.addColorStop(0, "#0d9488"); lg.addColorStop(1, "#65a30d"); }
    else { lg.addColorStop(0, "#2dd4bf"); lg.addColorStop(1, "#a3e635"); }

    var total = pts.length;
    var frame = 0;
    var framesPerPoint = 2; // draw speed
    var totalFrames = total * framesPerPoint;
    var drawn = []; // projected points up to current frame

    replayTimer = setInterval(function () {
      ctx.clearRect(0, 0, w, h);
      var upTo = Math.min(total, Math.floor(frame / framesPerPoint) + 1);
      // redraw trail
      ctx.lineJoin = "round"; ctx.lineCap = "round";
      ctx.strokeStyle = (theme === "light") ? "rgba(5,150,105,0.22)" : "rgba(52,211,153,0.25)";
      ctx.lineWidth = 8;
      ctx.beginPath();
      for (var j = 0; j < upTo; j++) {
        var pj = project(pts[j]);
        if (j === 0) ctx.moveTo(pj.x, pj.y); else ctx.lineTo(pj.x, pj.y);
      }
      ctx.stroke();
      ctx.strokeStyle = lg;
      ctx.lineWidth = 3;
      ctx.beginPath();
      for (var k = 0; k < upTo; k++) {
        var pk = project(pts[k]);
        if (k === 0) ctx.moveTo(pk.x, pk.y); else ctx.lineTo(pk.x, pk.y);
      }
      ctx.stroke();
      // start marker
      var p0 = project(pts[0]);
      ctx.fillStyle = "#fbbf24";
      ctx.beginPath(); ctx.arc(p0.x, p0.y, 5, 0, Math.PI*2); ctx.fill();
      // current moving marker
      var cur = project(pts[Math.min(upTo - 1, total - 1)]);
      ctx.fillStyle = (theme === "light") ? "#059669" : "#34d399";
      ctx.beginPath(); ctx.arc(cur.x, cur.y, 7, 0, Math.PI*2); ctx.fill();
      ctx.strokeStyle = "#ecfdf5"; ctx.lineWidth = 2; ctx.stroke();
      // pulse
      ctx.strokeStyle = (theme === "light") ? "rgba(5,150,105,0.5)" : "rgba(52,211,153,0.5)";
      ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.arc(cur.x, cur.y, 11 + Math.sin(frame * 0.3) * 2, 0, Math.PI*2); ctx.stroke();

      frame += 1;
      if (frame > totalFrames) {
        clearInterval(replayTimer);
        replayTimer = null;
        el.detailReplay.classList.remove("playing");
        // restore final full route
        drawDetailMap(pts);
      }
    }, 30);
  }
  function shareSession(idx) {
    var list = loadHistory();
    if (idx < 0 || idx >= list.length) return;
    var e = list[idx];
    var dist = e.unit === "mi" ? (e.distance / M_PER_MI).toFixed(2) + " mi" : (e.distance / 1000).toFixed(2) + " km";
    var text = "I completed " + dist + " in " + fmtTime(e.elapsedMs) + " with 5K Tracker! 🏃";
    if (navigator.share) {
      navigator.share({ title: "5K Tracker", text: text }).catch(function () {});
    } else if (navigator.clipboard) {
      navigator.clipboard.writeText(text).then(function () { toast("Copied!", "Result copied to clipboard.", "📋"); });
    } else {
      toast("Share", text, "📋");
    }
  }

  // ---------- Onboarding ----------
  var onboardStep = 1;
  var ONBOARD_STEPS = 4;
  function buildOnboardDots() {
    var html = "";
    for (var i = 1; i <= ONBOARD_STEPS; i++) {
      html += '<span class="onb-dot' + (i === 1 ? " active" : "") + '" data-step="' + i + '"></span>';
    }
    el.onboardingDots.innerHTML = html;
  }
  function showOnboardStep(n) {
    onboardStep = Math.max(1, Math.min(ONBOARD_STEPS, n));
    el.onboardingSlides.querySelectorAll(".onboard-slide").forEach(function (s) {
      s.classList.toggle("active", parseInt(s.getAttribute("data-step"), 10) === onboardStep);
    });
    el.onboardingDots.querySelectorAll(".onb-dot").forEach(function (d) {
      d.classList.toggle("active", parseInt(d.getAttribute("data-step"), 10) === onboardStep);
    });
    el.onboardPrev.style.visibility = (onboardStep === 1) ? "hidden" : "visible";
    el.onboardNext.textContent = (onboardStep === ONBOARD_STEPS) ? "Get started" : "Next";
  }
  function openOnboarding() {
    buildOnboardDots();
    showOnboardStep(1);
    el.onboardingOverlay.classList.add("show");
    el.onboardingOverlay.setAttribute("aria-hidden", "false");
  }
  function closeOnboarding() {
    el.onboardingOverlay.classList.remove("show");
    el.onboardingOverlay.setAttribute("aria-hidden", "true");
    try { localStorage.setItem(ONBOARDING_KEY, "1"); } catch (e) {}
  }
  function hasOnboarded() {
    try { return localStorage.getItem(ONBOARDING_KEY) === "1"; } catch (e) { return false; }
  }

  // ---------- Achievements ----------
  var ACHIEVEMENTS = [
    { id: "first_run",   icon: "🏃", name: "First Run",    desc: "Complete your first session" },
    { id: "five_k",      icon: "🎯", name: "5K Club",      desc: "Complete a 5K distance goal" },
    { id: "ten_k",       icon: "💯", name: "10K Hero",     desc: "Reach 10km total across sessions" },
    { id: "calorie_500", icon: "🔥", name: "Calorie Crusher", desc: "Burn 500+ kcal in one session" },
    { id: "streak_3",    icon: "⚡", name: "3-Streak",     desc: "3 sessions in one week" },
    { id: "early_bird",  icon: "🌅", name: "Early Bird",   desc: "Run before 7 AM" },
    { id: "night_owl",   icon: "🌙", name: "Night Owl",    desc: "Run after 9 PM" },
    { id: "speedster",   icon: "🚀", name: "Speedster",    desc: "Pace under 5:00 min/km" }
  ];
  function loadUnlocked() {
    try {
      var raw = localStorage.getItem("fiveKTrackerAchievements");
      return raw ? JSON.parse(raw) : {};
    } catch (e) { return {}; }
  }
  function saveUnlocked(obj) {
    try { localStorage.setItem("fiveKTrackerAchievements", JSON.stringify(obj)); } catch (e) {}
  }
  function unlockAchievement(id) {
    var unlocked = loadUnlocked();
    if (unlocked[id]) return; // already unlocked
    var ach = null;
    for (var i = 0; i < ACHIEVEMENTS.length; i++) {
      if (ACHIEVEMENTS[i].id === id) { ach = ACHIEVEMENTS[i]; break; }
    }
    if (!ach) return;
    unlocked[id] = Date.now();
    saveUnlocked(unlocked);
    toast("Achievement unlocked!", ach.name + " — " + ach.desc, ach.icon);
    if (voiceOn) speak("Achievement unlocked: " + ach.name);
    renderAchievements();
  }
  function checkAchievements(sessionEntry) {
    var list = loadHistory();
    // first_run
    unlockAchievement("first_run");
    // five_k (distance goal completed with >= 5km)
    if (sessionEntry.distance >= 5000) unlockAchievement("five_k");
    // ten_k (total across all sessions)
    var totalAll = 0;
    for (var i = 0; i < list.length; i++) totalAll += (list[i].distance || 0);
    if (totalAll >= 10000) unlockAchievement("ten_k");
    // calorie_500
    if ((sessionEntry.calories || 0) >= 500) unlockAchievement("calorie_500");
    // streak_3 (3+ sessions this week)
    var weekStart = startOfWeek(Date.now()).getTime();
    var weekCount = 0;
    for (var j = 0; j < list.length; j++) {
      if (list[j].ts >= weekStart && list[j].ts < weekStart + 7 * 86400000) weekCount++;
    }
    if (weekCount >= 3) unlockAchievement("streak_3");
    // early_bird / night_owl
    var h = new Date(sessionEntry.ts).getHours();
    if (h < 7) unlockAchievement("early_bird");
    if (h >= 21) unlockAchievement("night_owl");
    // speedster (pace under 5:00 min/km = 3.33 m/s)
    if (sessionEntry.elapsedMs > 0 && sessionEntry.distance > 0) {
      var mps = sessionEntry.distance / (sessionEntry.elapsedMs / 1000);
      var paceMinPerKm = (sessionEntry.elapsedMs / 60000) / (sessionEntry.distance / 1000);
      if (paceMinPerKm > 0 && paceMinPerKm < 5) unlockAchievement("speedster");
    }
  }
  function renderAchievements() {
    var unlocked = loadUnlocked();
    var html = "";
    var count = 0;
    for (var i = 0; i < ACHIEVEMENTS.length; i++) {
      var a = ACHIEVEMENTS[i];
      var isUnlocked = !!unlocked[a.id];
      if (isUnlocked) count++;
      html +=
        '<div class="achievement' + (isUnlocked ? " unlocked" : "") + '" title="' + a.desc + '">' +
          '<span class="achievement-check"></span>' +
          '<span class="achievement-icon">' + a.icon + "</span>" +
          '<span class="achievement-name">' + a.name + "</span>" +
        "</div>";
    }
    el.achievementsGrid.innerHTML = html;
    el.achievementsCount.textContent = count + " / " + ACHIEVEMENTS.length;
  }

  // ---------- Personal Bests ----------
  function renderPB() {
    var list = loadHistory();
    if (!list.length) {
      el.pbFastest5k.textContent = "—";
      el.pbLongest.textContent = "—";
      el.pbCalories.textContent = "—";
      el.pbStreak.textContent = "—";
      el.pbMeta.textContent = "No records yet";
      return;
    }
    // Fastest 5K: among sessions with distance >= 5000, find min elapsedMs
    var fastest5k = null;
    var longest = 0;
    var mostCal = 0;
    for (var i = 0; i < list.length; i++) {
      var e = list[i];
      if (e.distance >= 5000 && e.elapsedMs > 0) {
        if (fastest5k === null || e.elapsedMs < fastest5k) fastest5k = e.elapsedMs;
      }
      if (e.distance > longest) longest = e.distance;
      if ((e.calories || 0) > mostCal) mostCal = e.calories || 0;
    }
    // Best week: group sessions by week, find max total distance
    var weekMap = {};
    for (var j = 0; j < list.length; j++) {
      var ws = startOfWeek(list[j].ts).getTime();
      if (!weekMap[ws]) weekMap[ws] = 0;
      weekMap[ws] += list[j].distance || 0;
    }
    var bestWeek = 0;
    for (var k in weekMap) { if (weekMap[k] > bestWeek) bestWeek = weekMap[k]; }

    el.pbFastest5k.textContent = fastest5k ? fmtTime(fastest5k) : "—";
    el.pbLongest.textContent = unit === "mi" ? (longest / M_PER_MI).toFixed(2) + " mi" : (longest / 1000).toFixed(2) + " km";
    el.pbCalories.textContent = mostCal + " kcal";
    el.pbStreak.textContent = unit === "mi" ? (bestWeek / M_PER_MI).toFixed(1) + " mi" : (bestWeek / 1000).toFixed(1) + " km";
    el.pbMeta.textContent = list.length + " session" + (list.length === 1 ? "" : "s") + " recorded";
  }

  // ---------- Streak counter ----------
  function renderStreak() {
    var list = loadHistory();
    if (!list.length) {
      el.streakCurrent.textContent = "0";
      el.streakBest.textContent = "0";
      return;
    }
    // Group sessions by week (Monday-start), mark which weeks have >=1 session
    var weekSet = {};
    for (var i = 0; i < list.length; i++) {
      var ws = startOfWeek(list[i].ts).getTime();
      weekSet[ws] = true;
    }
    // Current streak: count consecutive weeks ending at this week with sessions
    var thisWeek = startOfWeek(Date.now()).getTime();
    var current = 0;
    var w = thisWeek;
    while (weekSet[w]) { current++; w -= 7 * 86400000; }
    // Best streak: scan all weeks in sorted order, count longest run
    var weekKeys = Object.keys(weekSet).map(Number).sort(function (a, b) { return a - b; });
    var best = 0, run = 0, prev = null;
    for (var k = 0; k < weekKeys.length; k++) {
      if (prev !== null && weekKeys[k] === prev + 7 * 86400000) {
        run++;
      } else {
        run = 1;
      }
      if (run > best) best = run;
      prev = weekKeys[k];
    }
    el.streakCurrent.textContent = current;
    el.streakBest.textContent = best;
  }

  // ---------- Race predictor ----------
  // Uses Riegel's formula: T2 = T1 * (D2/D1)^1.06
  function renderPredictor() {
    var list = loadHistory();
    // Find the best (fastest pace) session with distance >= 1000m as the base
    var base = null;
    for (var i = 0; i < list.length; i++) {
      var e = list[i];
      if (e.distance >= 1000 && e.elapsedMs > 0) {
        if (!base || e.elapsedMs / e.distance < base.elapsedMs / base.distance) base = e;
      }
    }
    if (!base) {
      el.predict10k.textContent = "—";
      el.predictHalf.textContent = "—";
      el.predictFull.textContent = "—";
      el.predictorBase.textContent = "Complete a run to predict";
      return;
    }
    var baseDist = base.distance; // meters
    var baseTime = base.elapsedMs; // ms
    function predict(distM) {
      var t = baseTime * Math.pow(distM / baseDist, 1.06);
      return Math.round(t);
    }
    var t10k = predict(10000);
    var tHalf = predict(21097); // half marathon
    var tFull = predict(42195); // full marathon
    el.predict10k.textContent = fmtTime(t10k);
    el.predictHalf.textContent = fmtTime(tHalf);
    el.predictFull.textContent = fmtTime(tFull);
    var baseDisp = unit === "mi" ? (baseDist / M_PER_MI).toFixed(2) + " mi" : (baseDist / 1000).toFixed(2) + " km";
    el.predictorBase.textContent = "Based on " + baseDisp + " in " + fmtTime(baseTime);
  }

  // ---------- Pace consistency chart (detail modal) ----------
  function drawPaceChart(splits) {
    var canvas = el.paceChart;
    if (!canvas) return;
    var ctx = canvas.getContext("2d");
    var w = canvas.width, h = canvas.height;
    ctx.clearRect(0, 0, w, h);
    if (!splits || splits.length < 2) {
      ctx.fillStyle = (theme === "light") ? "rgba(0,0,0,0.3)" : "rgba(255,255,255,0.3)";
      ctx.font = "12px -apple-system, sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText("Need at least 2 splits", w / 2, h / 2);
      el.paceLegend.textContent = "—";
      return;
    }
    // Convert cumulative splits to per-km paces (ms per km)
    var paces = [];
    for (var i = 0; i < splits.length; i++) {
      var prev = i > 0 ? splits[i - 1] : 0;
      var lapMs = splits[i] - prev;
      paces.push(lapMs);
    }
    var minP = Math.min.apply(null, paces);
    var maxP = Math.max.apply(null, paces);
    var avg = paces.reduce(function (a, b) { return a + b; }, 0) / paces.length;
    // Variance
    var variance = 0;
    for (var v = 0; v < paces.length; v++) variance += Math.pow(paces[v] - avg, 2);
    variance = Math.sqrt(variance / paces.length);
    var avgMinPerKm = avg / 60000;
    var varSec = Math.round(variance / 1000);
    var avgStr = Math.floor(avgMinPerKm) + ":" + (Math.round((avgMinPerKm - Math.floor(avgMinPerKm)) * 60)).toString().padStart(2, "0");
    el.paceLegend.textContent = "Avg " + avgStr + " min/km • ±" + varSec + "s variance";

    var range = maxP - minP || 1;
    var pad = 10;
    var chartH = h - pad * 2;
    var barW = (w - pad * 2) / paces.length;
    var accent = (theme === "light") ? "#059669" : "#34d399";
    var gold = "#fbbf24";

    // Avg line
    var avgY = pad + chartH - ((avg - minP) / range) * chartH;
    ctx.strokeStyle = (theme === "light") ? "rgba(0,0,0,0.2)" : "rgba(255,255,255,0.2)";
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(pad, avgY);
    ctx.lineTo(w - pad, avgY);
    ctx.stroke();
    ctx.setLineDash([]);

    // Bars
    for (var b = 0; b < paces.length; b++) {
      var x = pad + b * barW + 2;
      var bw = barW - 4;
      var bh = ((paces[b] - minP) / range) * chartH;
      var y = pad + chartH - bh;
      var isBest = paces[b] === minP;
      var grad = ctx.createLinearGradient(0, y, 0, y + bh);
      if (isBest) { grad.addColorStop(0, gold); grad.addColorStop(1, "rgba(251,191,36,0.3)"); }
      else { grad.addColorStop(0, accent); grad.addColorStop(1, "rgba(52,211,153,0.3)"); }
      ctx.fillStyle = grad;
      roundRect(ctx, x, y, bw, bh, 3);
      ctx.fill();
      // km label
      ctx.fillStyle = (theme === "light") ? "rgba(0,0,0,0.5)" : "rgba(255,255,255,0.4)";
      ctx.font = "9px -apple-system, sans-serif";
      ctx.textAlign = "center";
      ctx.fillText((b + 1) + "k", x + bw / 2, h - 2);
    }
  }

  // ---------- Monthly activity chart ----------
  function drawMonthlyChart() {
    var canvas = el.monthlyChart;
    if (!canvas) return;
    var ctx = canvas.getContext("2d");
    var w = canvas.width, h = canvas.height;
    ctx.clearRect(0, 0, w, h);

    var list = loadHistory();
    // Build last 30 days of distance
    var days = 30;
    var today = new Date();
    today.setHours(0, 0, 0, 0);
    var dayBuckets = [];
    for (var d = days - 1; d >= 0; d--) {
      var dayStart = new Date(today.getTime() - d * 86400000);
      dayBuckets.push({ date: dayStart, dist: 0 });
    }
    for (var i = 0; i < list.length; i++) {
      var sTs = new Date(list[i].ts);
      sTs.setHours(0, 0, 0, 0);
      for (var b = 0; b < dayBuckets.length; b++) {
        if (dayBuckets[b].date.getTime() === sTs.getTime()) {
          dayBuckets[b].dist += list[i].distance || 0;
          break;
        }
      }
    }
    var maxDist = 0;
    var totalDist = 0;
    for (var m = 0; m < dayBuckets.length; m++) {
      if (dayBuckets[m].dist > maxDist) maxDist = dayBuckets[m].dist;
      totalDist += dayBuckets[m].dist;
    }
    if (maxDist < 1) maxDist = 1;
    var distDisp = unit === "mi" ? (totalDist / M_PER_MI).toFixed(1) + " mi" : (totalDist / 1000).toFixed(1) + " km";
    el.chartMeta.textContent = distDisp;

    var padL = 8, padR = 8, padT = 10, padB = 18;
    var chartW = w - padL - padR;
    var chartH = h - padT - padB;
    var barW = chartW / days;
    var accent = (theme === "light") ? "#059669" : "#34d399";
    var accentDim = (theme === "light") ? "rgba(5,150,105,0.3)" : "rgba(52,211,153,0.3)";

    // Baseline
    ctx.strokeStyle = (theme === "light") ? "rgba(0,0,0,0.08)" : "rgba(255,255,255,0.06)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(padL, h - padB);
    ctx.lineTo(w - padR, h - padB);
    ctx.stroke();

    // Bars
    for (var b2 = 0; b2 < dayBuckets.length; b2++) {
      var x = padL + b2 * barW + 1;
      var bw = barW - 2;
      var dist = dayBuckets[b2].dist;
      var bh = (dist / maxDist) * chartH;
      var y = h - padB - bh;
      if (dist > 0) {
        var grad = ctx.createLinearGradient(0, y, 0, h - padB);
        grad.addColorStop(0, accent);
        grad.addColorStop(1, accentDim);
        ctx.fillStyle = grad;
        roundRect(ctx, x, y, bw, bh, 2);
        ctx.fill();
      } else {
        // empty day dot
        ctx.fillStyle = (theme === "light") ? "rgba(0,0,0,0.06)" : "rgba(255,255,255,0.05)";
        ctx.fillRect(x, h - padB - 2, bw, 2);
      }
    }

    // X-axis labels (every 7 days)
    ctx.fillStyle = (theme === "light") ? "rgba(0,0,0,0.4)" : "rgba(255,255,255,0.35)";
    ctx.font = "9px -apple-system, sans-serif";
    ctx.textAlign = "center";
    for (var lb = 0; lb < dayBuckets.length; lb += 7) {
      var lx = padL + lb * barW + barW / 2;
      var ld = dayBuckets[lb].date;
      ctx.fillText((ld.getMonth() + 1) + "/" + ld.getDate(), lx, h - 4);
    }
  }
  function roundRect(ctx, x, y, w, h, r) {
    if (h < 1) h = 1;
    if (r > h / 2) r = h / 2;
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + w - r, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + r);
    ctx.lineTo(x + w, y + h);
    ctx.lineTo(x, y + h);
    ctx.lineTo(x, y + r);
    ctx.quadraticCurveTo(x, y, x + r, y);
    ctx.closePath();
  }

  // ---------- Route image export ----------
  function exportRouteImage(idx) {
    var list = loadHistory();
    if (idx < 0 || idx >= list.length) return;
    var e = list[idx];
    var pts = e.routePoints || [];
    if (pts.length < 2) { toast("No route", "This session has no route to export.", "ℹ️"); return; }
    // Create an offscreen canvas with stats + route
    var canvas = document.createElement("canvas");
    canvas.width = 1080; canvas.height = 1080;
    var ctx = canvas.getContext("2d");
    var w = canvas.width, h = canvas.height;
    // Background gradient
    var bg = ctx.createLinearGradient(0, 0, w, h);
    bg.addColorStop(0, "#03201e");
    bg.addColorStop(1, "#073d39");
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, w, h);
    // Title
    ctx.fillStyle = "#ecfdf5";
    ctx.font = "bold 56px -apple-system, sans-serif";
    ctx.textAlign = "left";
    ctx.fillText("5K Tracker", 60, 100);
    ctx.fillStyle = "#9bd5c8";
    ctx.font = "28px -apple-system, sans-serif";
    var d = new Date(e.ts);
    ctx.fillText(d.toLocaleDateString(undefined, { month: "long", day: "numeric", year: "numeric" }), 60, 140);
    // Stats row
    var dist = e.unit === "mi" ? (e.distance / M_PER_MI).toFixed(2) + " mi" : (e.distance / 1000).toFixed(2) + " km";
    var stats = [
      { label: "DISTANCE", value: dist },
      { label: "TIME", value: fmtTime(e.elapsedMs) },
      { label: "PACE", value: e.pace || "—" },
      { label: "CALORIES", value: (e.calories || 0) + " kcal" }
    ];
    var statY = 200;
    var statW = (w - 120) / 4;
    for (var si = 0; si < stats.length; si++) {
      var sx = 60 + si * statW;
      ctx.fillStyle = "rgba(255,255,255,0.06)";
      roundRect(ctx, sx, statY, statW - 15, 110, 16); ctx.fill();
      ctx.fillStyle = "#34d399";
      ctx.font = "bold 36px -apple-system, sans-serif";
      ctx.fillText(stats[si].value, sx + 20, statY + 60);
      ctx.fillStyle = "#6fa397";
      ctx.font = "16px -apple-system, sans-serif";
      ctx.fillText(stats[si].label, sx + 20, statY + 90);
    }
    // Route map area
    var mapX = 60, mapY = 360, mapW = w - 120, mapH = 580;
    ctx.fillStyle = "rgba(255,255,255,0.03)";
    roundRect(ctx, mapX, mapY, mapW, mapH, 24); ctx.fill();
    // Draw route
    var minLat = Infinity, maxLat = -Infinity, minLng = Infinity, maxLng = -Infinity;
    for (var i = 0; i < pts.length; i++) {
      if (pts[i].lat < minLat) minLat = pts[i].lat;
      if (pts[i].lat > maxLat) maxLat = pts[i].lat;
      if (pts[i].lng < minLng) minLng = pts[i].lng;
      if (pts[i].lng > maxLng) maxLng = pts[i].lng;
    }
    var span = Math.max(maxLat - minLat, maxLng - minLng) || 1e-6;
    var cx = (minLng + maxLng) / 2, cy = (minLat + maxLat) / 2;
    var half = span / 2;
    var pad = 60;
    function project(p) {
      var x = mapX + pad + ((p.lng - (cx - half)) / (half * 2)) * (mapW - pad * 2);
      var y = mapY + pad + (((cy + half) - p.lat) / (half * 2)) * (mapH - pad * 2);
      return { x: x, y: y };
    }
    ctx.lineJoin = "round"; ctx.lineCap = "round";
    // glow
    ctx.strokeStyle = "rgba(52,211,153,0.3)";
    ctx.lineWidth = 18;
    ctx.beginPath();
    for (var j = 0; j < pts.length; j++) {
      var pj = project(pts[j]);
      if (j === 0) ctx.moveTo(pj.x, pj.y); else ctx.lineTo(pj.x, pj.y);
    }
    ctx.stroke();
    // main line
    var lg = ctx.createLinearGradient(mapX, mapY, mapX + mapW, mapY + mapH);
    lg.addColorStop(0, "#2dd4bf"); lg.addColorStop(1, "#a3e635");
    ctx.strokeStyle = lg;
    ctx.lineWidth = 6;
    ctx.beginPath();
    for (var k = 0; k < pts.length; k++) {
      var pk = project(pts[k]);
      if (k === 0) ctx.moveTo(pk.x, pk.y); else ctx.lineTo(pk.x, pk.y);
    }
    ctx.stroke();
    // markers
    var p0 = project(pts[0]);
    ctx.fillStyle = "#fbbf24";
    ctx.beginPath(); ctx.arc(p0.x, p0.y, 12, 0, Math.PI * 2); ctx.fill();
    var pc = project(pts[pts.length - 1]);
    ctx.fillStyle = "#34d399";
    ctx.beginPath(); ctx.arc(pc.x, pc.y, 14, 0, Math.PI * 2); ctx.fill();
    ctx.strokeStyle = "#ecfdf5"; ctx.lineWidth = 4; ctx.stroke();
    // Footer
    ctx.fillStyle = "#6fa397";
    ctx.font = "22px -apple-system, sans-serif";
    ctx.textAlign = "center";
    if (e.name) ctx.fillText('"' + e.name + '"', w / 2, h - 50);
    ctx.fillStyle = "#34d399";
    ctx.font = "bold 24px -apple-system, sans-serif";
    ctx.fillText("Tracked with 5K Tracker", w / 2, h - 20);

    // Download
    canvas.toBlob(function (blob) {
      var url = URL.createObjectURL(blob);
      var a = document.createElement("a");
      a.href = url;
      a.download = "5k-route-" + new Date(e.ts).toISOString().slice(0, 10) + ".png";
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
      toast("Image exported", "Route image downloaded.", "🖼️");
    }, "image/png");
  }

  // ---------- Import sessions from JSON ----------
  function importJson(file) {
    var reader = new FileReader();
    reader.onload = function (e) {
      try {
        var data = JSON.parse(e.target.result);
        if (!Array.isArray(data)) { toast("Import failed", "File is not a valid session array.", "⚠️"); return; }
        var existing = loadHistory();
        // Merge: add only entries with valid ts + distance, dedupe by ts
        var existingTs = {};
        existing.forEach(function (s) { existingTs[s.ts] = true; });
        var added = 0;
        for (var i = 0; i < data.length; i++) {
          var s = data[i];
          if (s && typeof s.ts === "number" && typeof s.distance === "number" && !existingTs[s.ts]) {
            existing.push(s);
            existingTs[s.ts] = true;
            added++;
          }
        }
        existing.sort(function (a, b) { return b.ts - a.ts; });
        if (existing.length > 50) existing = existing.slice(0, 50);
        saveHistory(existing);
        renderHistory();
        refreshStats();
        renderAchievements();
        // Re-check achievements against imported data
        if (existing.length) checkAchievements(existing[0]);
        toast("Imported", added + " sessions added.", "📥");
      } catch (err) {
        toast("Import failed", "Could not parse JSON file.", "⚠️");
      }
    };
    reader.readAsText(file);
  }

  // ---------- Favorites ----------
  var favFilterOn = false;
  function toggleFavorite(idx) {
    var list = loadHistory();
    if (idx < 0 || idx >= list.length) return;
    list[idx].favorite = !list[idx].favorite;
    saveHistory(list);
    renderHistory();
    updateDetailFavBtn(list[idx].favorite);
    toast(list[idx].favorite ? "Favorited" : "Unfavorited", "", list[idx].favorite ? "⭐" : "☆");
  }
  function updateDetailFavBtn(isFav) {
    el.detailFav.classList.toggle("favorited", isFav);
    el.detailFav.querySelector("span").textContent = isFav ? "Favorited" : "Favorite";
  }

  // ---------- Custom workouts ----------
  function loadCustomWorkouts() {
    try {
      var raw = localStorage.getItem("fiveKTrackerCustomWorkouts");
      return raw ? JSON.parse(raw) : {};
    } catch (e) { return {}; }
  }
  function saveCustomWorkouts(obj) {
    try { localStorage.setItem("fiveKTrackerCustomWorkouts", JSON.stringify(obj)); } catch (e) {}
  }
  function renderCustomWorkouts() {
    var customs = loadCustomWorkouts();
    var html = "";
    Object.keys(customs).forEach(function (id) {
      var w = customs[id];
      html +=
        '<button class="workout-card" data-workout="' + id + '" type="button">' +
          '<span class="workout-icon" aria-hidden="true">⭐</span>' +
          '<span class="workout-name">' + escapeHtml(w.name) + "</span>" +
          '<span class="workout-desc">' + w.phases.length + ' phases</span>' +
        '</button>';
    });
    el.customWorkouts.innerHTML = html;
    el.customWorkouts.querySelectorAll(".workout-card").forEach(function (card) {
      card.addEventListener("click", function () { selectWorkout(card.getAttribute("data-workout")); });
    });
  }
  // Merge custom workouts into WORKOUTS at runtime
  function getWorkoutDef(id) {
    if (WORKOUTS[id]) return WORKOUTS[id];
    var customs = loadCustomWorkouts();
    return customs[id] || null;
  }
  // Override selectWorkout + startWorkout to use getWorkoutDef
  function selectWorkoutEx(id) {
    if (isTracking) { toast("Tracking active", "Pause before selecting a workout.", "⏸️"); return; }
    var def = getWorkoutDef(id);
    if (!def) return;
    activeWorkout = id;
    document.querySelectorAll(".workout-card").forEach(function (c) {
      c.classList.toggle("active", c.getAttribute("data-workout") === id);
    });
    toast("Workout selected", def.name + " — " + def.phases.length + " phases.", "🏃");
    el.workoutStatus.classList.remove("hidden");
    el.workoutPhase.textContent = "Ready: " + def.name;
    el.workoutPhase.className = "workout-phase";
    el.workoutTime.textContent = "00:00";
  }

  // ---------- Custom workout builder ----------
  var builderPhases = [];
  function openWorkoutBuilder() {
    builderPhases = [{ type: "walk", min: 5 }, { type: "run", min: 10 }, { type: "walk", min: 5 }];
    el.builderName.value = "";
    renderBuilderPhases();
    el.workoutBuilderOverlay.classList.add("show");
    el.workoutBuilderOverlay.setAttribute("aria-hidden", "false");
  }
  function closeWorkoutBuilder() {
    el.workoutBuilderOverlay.classList.remove("show");
    el.workoutBuilderOverlay.setAttribute("aria-hidden", "true");
  }
  function renderBuilderPhases() {
    var html = "";
    for (var i = 0; i < builderPhases.length; i++) {
      var p = builderPhases[i];
      html +=
        '<div class="builder-phase">' +
          '<span class="builder-phase-type ' + p.type + '">' + p.type + '</span>' +
          '<input type="number" min="1" max="60" value="' + p.min + '" data-phase-idx="' + i + '" />' +
          '<span class="builder-phase-min">min</span>' +
          '<button class="builder-phase-del" data-del-idx="' + i + '" type="button" aria-label="Delete phase">×</button>' +
        '</div>';
    }
    el.builderPhases.innerHTML = html;
    el.builderPhases.querySelectorAll("input[data-phase-idx]").forEach(function (inp) {
      inp.addEventListener("input", function () {
        var idx = parseInt(inp.getAttribute("data-phase-idx"), 10);
        var v = parseInt(inp.value, 10);
        if (!isNaN(v) && v >= 1) builderPhases[idx].min = v;
      });
    });
    el.builderPhases.querySelectorAll("[data-del-idx]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var idx = parseInt(btn.getAttribute("data-del-idx"), 10);
        builderPhases.splice(idx, 1);
        renderBuilderPhases();
      });
    });
  }
  function addBuilderPhase(type) {
    builderPhases.push({ type: type, min: 5 });
    renderBuilderPhases();
  }
  function saveCustomWorkout() {
    var name = el.builderName.value.trim();
    if (!name) { toast("Name required", "Give your workout a name.", "⚠️"); return; }
    if (builderPhases.length < 1) { toast("Add phases", "Add at least 1 phase.", "⚠️"); return; }
    var customs = loadCustomWorkouts();
    var id = "custom_" + Date.now();
    customs[id] = { name: name, phases: builderPhases.slice() };
    saveCustomWorkouts(customs);
    renderCustomWorkouts();
    closeWorkoutBuilder();
    toast("Workout saved", name + " — " + builderPhases.length + " phases.", "⭐");
  }

  // ---------- Social share card (ring + stats image) ----------
  function exportShareCard() {
    var canvas = document.createElement("canvas");
    canvas.width = 1080; canvas.height = 1080;
    var ctx = canvas.getContext("2d");
    var w = canvas.width, h = canvas.height;
    // Background
    var bg = ctx.createLinearGradient(0, 0, w, h);
    bg.addColorStop(0, "#03201e"); bg.addColorStop(1, "#073d39");
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, w, h);
    // Glow accents
    var glow1 = ctx.createRadialGradient(w * 0.8, h * 0.1, 0, w * 0.8, h * 0.1, 500);
    glow1.addColorStop(0, "rgba(45,212,191,0.2)"); glow1.addColorStop(1, "transparent");
    ctx.fillStyle = glow1; ctx.fillRect(0, 0, w, h);
    var glow2 = ctx.createRadialGradient(w * 0.1, h * 0.9, 0, w * 0.1, h * 0.9, 500);
    glow2.addColorStop(0, "rgba(52,211,153,0.2)"); glow2.addColorStop(1, "transparent");
    ctx.fillStyle = glow2; ctx.fillRect(0, 0, w, h);

    // Progress ring
    var cx = w / 2, cy = 430, R = 200;
    var pct = Math.min(100, goalProgress() * 100);
    // Ring track
    ctx.strokeStyle = "rgba(255,255,255,0.1)";
    ctx.lineWidth = 26; ctx.lineCap = "round";
    ctx.beginPath();
    ctx.arc(cx, cy, R, 0, Math.PI * 2);
    ctx.stroke();
    // Ring progress
    var grad = ctx.createLinearGradient(cx - R, cy - R, cx + R, cy + R);
    grad.addColorStop(0, "#2dd4bf"); grad.addColorStop(0.5, "#34d399"); grad.addColorStop(1, "#a3e635");
    ctx.strokeStyle = grad;
    ctx.shadowColor = "rgba(52,211,153,0.5)"; ctx.shadowBlur = 30;
    ctx.beginPath();
    ctx.arc(cx, cy, R, -Math.PI / 2, -Math.PI / 2 + (pct / 100) * Math.PI * 2);
    ctx.stroke();
    ctx.shadowBlur = 0;
    // Center distance
    ctx.fillStyle = "#ecfdf5";
    ctx.font = "bold 90px -apple-system, sans-serif";
    ctx.textAlign = "center"; ctx.textBaseline = "middle";
    var coveredKm = toDisplay(totalDistance).toFixed(2);
    ctx.fillText(coveredKm, cx, cy - 10);
    ctx.fillStyle = "#9bd5c8";
    ctx.font = "24px -apple-system, sans-serif";
    ctx.fillText(unitLabelLong().toUpperCase() + " COVERED • " + Math.round(pct) + "%", cx, cy + 50);

    // Stats row
    var stats = [
      { label: "TIME", value: fmtTime(totalElapsed()) },
      { label: "PACE", value: (function () { var d = toDisplay(totalDistance); if (d < 0.05) return "—"; var p = (totalElapsed() / 60000) / d; var m = Math.floor(p); var s = Math.round((p - m) * 60); if (s === 60) { m++; s = 0; } return m + ":" + (s < 10 ? "0" + s : s); })() },
      { label: "CALORIES", value: calcCalories() + "" }
    ];
    var statY = 720, statW = (w - 120) / 3;
    for (var i = 0; i < stats.length; i++) {
      var sx = 60 + i * statW;
      ctx.fillStyle = "rgba(255,255,255,0.06)";
      roundRect(ctx, sx, statY, statW - 15, 130, 16); ctx.fill();
      ctx.fillStyle = "#34d399";
      ctx.font = "bold 44px -apple-system, sans-serif";
      ctx.fillText(stats[i].value, sx + statW / 2 - 7, statY + 60);
      ctx.fillStyle = "#6fa397";
      ctx.font = "18px -apple-system, sans-serif";
      ctx.fillText(stats[i].label, sx + statW / 2 - 7, statY + 95);
    }

    // Title + footer
    ctx.fillStyle = "#ecfdf5";
    ctx.font = "bold 48px -apple-system, sans-serif";
    ctx.textAlign = "left";
    ctx.fillText("5K Tracker", 60, 90);
    ctx.fillStyle = "#9bd5c8";
    ctx.font = "24px -apple-system, sans-serif";
    ctx.fillText(new Date().toLocaleDateString(undefined, { month: "long", day: "numeric", year: "numeric" }), 60, 130);
    ctx.fillStyle = "#34d399";
    ctx.font = "bold 26px -apple-system, sans-serif";
    ctx.textAlign = "center";
    ctx.fillText("Tracked with 5K Tracker", w / 2, h - 30);

    canvas.toBlob(function (blob) {
      var url = URL.createObjectURL(blob);
      var a = document.createElement("a");
      a.href = url;
      a.download = "5k-share-" + new Date().toISOString().slice(0, 10) + ".png";
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
      toast("Share card exported", "Summary image downloaded.", "🖼️");
    }, "image/png");
  }

  // ---------- Ring ticks (milestone markers) ----------
  function buildRingTicks() {
    // Place small dots at each km milestone around the ring
    var cx = 110, cy = 110, rOuter = 112, rInner = 84;
    var total = Math.round(targetDistance / 1000); // number of km marks
    if (total < 1) total = 1;
    var svgNS = "http://www.w3.org/2000/svg";
    el.ringTicks.innerHTML = "";
    for (var k = 0; k <= total; k++) {
      var frac = k / total;
      var angle = frac * 2 * Math.PI - Math.PI / 2;
      var x = cx + Math.cos(angle) * rOuter;
      var y = cy + Math.sin(angle) * rOuter;
      var c = document.createElementNS(svgNS, "circle");
      c.setAttribute("cx", x.toFixed(2));
      c.setAttribute("cy", y.toFixed(2));
      c.setAttribute("r", 3);
      c.setAttribute("fill", "rgba(255,255,255,0.45)");
      el.ringTicks.appendChild(c);
    }
  }

  // ---------- UI updates ----------
  function updateUI() {
    var coveredKm = toDisplay(totalDistance);
    var pct = Math.min(100, goalProgress() * 100);

    el.distanceCovered.textContent = coveredKm.toFixed(2);
    el.percentLabel.textContent = Math.round(pct) + "%";

    el.barLeft.textContent = coveredKm.toFixed(2) + " " + unitLabelLong();
    el.barRight.textContent = toDisplay(targetDistance).toFixed(2) + " " + unitLabelLong();

    el.progressFill.style.width = pct + "%";
    el.progressBar.setAttribute("aria-valuenow", Math.round(pct));

    var offset = RING_CIRCUMFERENCE * (1 - pct / 100);
    el.ringProgress.style.strokeDashoffset = offset;
    if (pct >= 100) {
      el.ringProgress.style.stroke = "url(#ringGradientGold)";
    } else {
      el.ringProgress.style.stroke = "url(#ringGradient)";
    }

    el.gpsPoints.textContent = pointCount;

    // Push goal-progress to analytics (if enabled)
    if (window.AGENT && typeof window.AGENT.setGoalProgress === "function") {
      window.AGENT.setGoalProgress(pct);
    }

    // Goal-mode badge + remaining label adapt to goal type
    if (el.goalModeBadge) {
      el.goalModeBadge.setAttribute("data-mode", goalType);
      el.goalModeBadge.textContent = goalModeLabel();
    }
    if (goalType === "cal") {
      var cal = calcCalories();
      var calRemain = Math.max(0, calorieGoal - cal);
      el.distanceRemaining.textContent = calRemain;
      el.ringUnit.textContent = "kcal covered";
      el.remainingSuffix.textContent = "kcal left";
    } else if (goalType === "time") {
      var targetMs = timeGoal * 60000;
      var timeRemain = Math.max(0, targetMs - totalElapsed());
      el.distanceRemaining.textContent = fmtTime(timeRemain);
      el.ringUnit.textContent = "elapsed";
      el.remainingSuffix.textContent = "time left";
    } else {
      var remainingKm = toDisplay(Math.max(0, targetDistance - totalDistance));
      el.distanceRemaining.textContent = remainingKm.toFixed(2);
      el.ringUnit.textContent = unitLabelLong() + " covered";
      el.remainingSuffix.textContent = unitLabelLong() + " left";
    }
    el.paceSuffix.textContent = "min/" + unitLabelLong();
    el.unitLabel.textContent = unitLabelLong();

    // Milestone chips
    var chips = el.milestones.querySelectorAll(".milestone");
    var reachedCount = Math.floor(totalDistance / 1000);
    chips.forEach(function (chip) {
      var km = parseInt(chip.getAttribute("data-km"), 10);
      if (km <= reachedCount) chip.classList.add("reached");
      else chip.classList.remove("reached");
    });

    // Calories
    if (el.calorieValue) el.calorieValue.textContent = calcCalories();

    // GPX export button visibility
    if (el.exportGpxBtn) {
      if (routePoints.length > 1) el.exportGpxBtn.classList.remove("hidden");
      else el.exportGpxBtn.classList.add("hidden");
    }

    drawMap();
    drawSpeedGraph();
  }

  // ---------- Timer / pace ----------
  function fmtTime(ms) {
    var s = Math.floor(ms / 1000);
    var h = Math.floor(s / 3600);
    var m = Math.floor((s % 3600) / 60);
    var sec = s % 60;
    var p = function (n) { return n < 10 ? "0" + n : "" + n; };
    if (h > 0) return p(h) + ":" + p(m) + ":" + p(sec);
    return p(m) + ":" + p(sec);
  }
  function totalElapsed() {
    return elapsedMs + (startTime ? (Date.now() - startTime) : 0);
  }
  function updateTimer() {
    el.timeValue.textContent = fmtTime(totalElapsed());
    updatePace();
    // For time goal mode, update progress + check goal each tick
    if (goalType === "time" && isTracking) {
      updateUI();
      if (goalMet()) onGoalReached();
    }
  }
  function updatePace() {
    var ms = totalElapsed();
    var dist = toDisplay(totalDistance);
    if (dist >= 0.05 && ms > 0) {
      var pace = (ms / 60000) / dist;
      var mins = Math.floor(pace);
      var secs = Math.round((pace - mins) * 60);
      if (secs === 60) { mins += 1; secs = 0; }
      el.paceValue.textContent = mins + ":" + (secs < 10 ? "0" + secs : secs);
    } else {
      el.paceValue.textContent = "—";
    }
  }
  function updateGpsReadout(accuracy, speed) {
    if (accuracy !== undefined && accuracy !== null) {
      el.gpsAccuracy.textContent = accuracy > 0 ? "±" + Math.round(accuracy) + " m" : "—";
    }
    if (speed !== undefined && speed !== null && !isNaN(speed) && speed >= 0) {
      el.gpsSpeed.textContent = speed > 0.3 ? (speed * 3.6).toFixed(1) + " km/h" : "0 km/h";
    }
  }

  // ---------- Route map (canvas) ----------
  function drawMap() {
    var canvas = el.routeMap;
    var ctx = canvas.getContext("2d");
    var w = canvas.width, h = canvas.height;
    ctx.clearRect(0, 0, w, h);

    if (!routePoints.length) {
      el.mapEmpty.classList.remove("hidden");
      el.mapMeta.textContent = "No route yet";
      return;
    }
    el.mapEmpty.classList.add("hidden");

    var pts = routePoints;
    var minLat = Infinity, maxLat = -Infinity, minLng = Infinity, maxLng = -Infinity;
    for (var i = 0; i < pts.length; i++) {
      if (pts[i].lat < minLat) minLat = pts[i].lat;
      if (pts[i].lat > maxLat) maxLat = pts[i].lat;
      if (pts[i].lng < minLng) minLng = pts[i].lng;
      if (pts[i].lng > maxLng) maxLng = pts[i].lng;
    }
    var dLat = maxLat - minLat || 1e-6;
    var dLng = maxLng - minLng || 1e-6;
    var pad = 18;
    var span = Math.max(dLat, dLng);
    // square aspect based on larger span
    var cx = (minLng + maxLng) / 2;
    var cy = (minLat + maxLat) / 2;
    var half = span / 2;
    var minL2 = cy - half, maxL2 = cy + half;
    var minG2 = cx - half, maxG2 = cx + half;
    var sLat = maxL2 - minL2 || 1e-6;
    var sLng = maxG2 - minG2 || 1e-6;

    function project(p) {
      var x = pad + ((p.lng - minG2) / sLng) * (w - pad * 2);
      var y = pad + ((maxL2 - p.lat) / sLat) * (h - pad * 2);
      return { x: x, y: y };
    }

    // Route line with glow
    ctx.lineJoin = "round";
    ctx.lineCap = "round";

    var accentCol = (theme === "light") ? "rgba(5,150,105,0.22)" : "rgba(52,211,153,0.25)";
    var lineGrad = ctx.createLinearGradient(0, 0, w, 0);
    if (theme === "light") {
      lineGrad.addColorStop(0, "#0d9488");
      lineGrad.addColorStop(0.5, "#059669");
      lineGrad.addColorStop(1, "#65a30d");
    } else {
      lineGrad.addColorStop(0, "#2dd4bf");
      lineGrad.addColorStop(0.5, "#34d399");
      lineGrad.addColorStop(1, "#a3e635");
    }

    // glow
    ctx.strokeStyle = accentCol;
    ctx.lineWidth = 8;
    ctx.beginPath();
    for (var j = 0; j < pts.length; j++) {
      var pj = project(pts[j]);
      if (j === 0) ctx.moveTo(pj.x, pj.y);
      else ctx.lineTo(pj.x, pj.y);
    }
    ctx.stroke();

    // main line gradient
    ctx.strokeStyle = lineGrad;
    ctx.lineWidth = 3.5;
    ctx.beginPath();
    for (var k = 0; k < pts.length; k++) {
      var pk = project(pts[k]);
      if (k === 0) ctx.moveTo(pk.x, pk.y);
      else ctx.lineTo(pk.x, pk.y);
    }
    ctx.stroke();

    // start marker
    var p0 = project(pts[0]);
    ctx.fillStyle = "#fbbf24";
    ctx.beginPath();
    ctx.arc(p0.x, p0.y, 5, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = "rgba(0,0,0,0.4)";
    ctx.lineWidth = 1.5;
    ctx.stroke();

    // current marker
    var pc = project(pts[pts.length - 1]);
    ctx.fillStyle = "#34d399";
    ctx.beginPath();
    ctx.arc(pc.x, pc.y, 6, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = "#ecfdf5";
    ctx.lineWidth = 2;
    ctx.stroke();
    // pulse ring
    ctx.strokeStyle = "rgba(52,211,153,0.5)";
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(pc.x, pc.y, 11, 0, Math.PI * 2);
    ctx.stroke();

    el.mapMeta.textContent = pts.length + " points • " + fmtDist(totalDistance) + " " + unitLabelLong();
  }

  // ---------- Background Mode: silent-audio keep-alive ----------
  // Builds a 2-second 16-bit WAV of -58 dB, 100 Hz audio (inaudible on any
  // phone speaker) at runtime and loops it while tracking. Pages that are
  // playing audio are exempt from Chrome/Android's background tab freezer,
  // so watchPosition keeps firing with the screen off and the phone in a
  // bag. A zero-gain WebAudio oscillator runs in parallel as a second
  // keep-alive signal for browsers that track AudioContext activity.
  function makeSilentWavUrl() {
    try {
      var sampleRate = 4000;      // Hz — plenty for a 100 Hz tone
      var seconds = 2;
      var amp = 40;               // of 32768 → ≈ -58 dB, inaudible
      var freq = 100;             // Hz — low tones are inaudible on phone speakers
      var n = sampleRate * seconds;
      var buf = new ArrayBuffer(44 + n * 2);
      var view = new DataView(buf);
      var writeStr = function (off, s) { for (var i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i)); };
      writeStr(0, "RIFF");
      view.setUint32(4, 36 + n * 2, true);
      writeStr(8, "WAVE");
      writeStr(12, "fmt ");
      view.setUint32(16, 16, true);          // PCM chunk size
      view.setUint16(20, 1, true);           // PCM format
      view.setUint16(22, 1, true);           // mono
      view.setUint32(24, sampleRate, true);
      view.setUint32(28, sampleRate * 2, true); // byte rate
      view.setUint16(32, 2, true);           // block align
      view.setUint16(34, 16, true);          // bits per sample
      writeStr(36, "data");
      view.setUint32(40, n * 2, true);
      for (var i = 0; i < n; i++) {
        var v = Math.round(amp * Math.sin(2 * Math.PI * freq * (i / sampleRate)));
        view.setInt16(44 + i * 2, v, true);
      }
      return URL.createObjectURL(new Blob([buf], { type: "audio/wav" }));
    } catch (e) { return null; }
  }

  function startSilentAudio() {
    if (silentAudio) return; // already running
    try {
      silentAudioUrl = makeSilentWavUrl();
      if (silentAudioUrl) {
        silentAudio = new Audio(silentAudioUrl);
        silentAudio.loop = true;
        silentAudio.volume = 1;
        var p = silentAudio.play();
        if (p && p.catch) p.catch(function () { silentAudio = null; });
      }
    } catch (e) { silentAudio = null; }
    // Second keep-alive: a running AudioContext with a zero-gain oscillator.
    try {
      var AC = window.AudioContext || window.webkitAudioContext;
      if (AC && !keepAliveCtx) {
        keepAliveCtx = new AC();
        if (keepAliveCtx.state === "suspended" && keepAliveCtx.resume) {
          keepAliveCtx.resume().catch(function () {});
        }
        keepAliveOsc = keepAliveCtx.createOscillator();
        var gain = keepAliveCtx.createGain();
        gain.gain.value = 0;          // fully muted
        keepAliveOsc.frequency.value = 1; // subsonic
        keepAliveOsc.connect(gain);
        gain.connect(keepAliveCtx.destination);
        keepAliveOsc.start();
      }
    } catch (e) {}
    // MediaSession: makes the keep-alive visible as "5K Tracker is
    // tracking" on the lock screen, and marks the page as a media player
    // which further discourages the browser from freezing it.
    try {
      if ("mediaSession" in navigator) {
        navigator.mediaSession.metadata = new MediaMetadata({
          title: "Tracking in background",
          artist: "5K Tracker",
          album: "Workout in progress"
        });
        if (navigator.mediaSession.playbackState !== undefined) {
          navigator.mediaSession.playbackState = "playing";
        }
        // Neutralize OS media controls so an accidental tap doesn't matter.
        ["play", "pause", "stop", "seekbackward", "seekforward"].forEach(function (a) {
          try {
            navigator.mediaSession.setActionHandler(a, function () {
              if (navigator.mediaSession.playbackState !== undefined) {
                navigator.mediaSession.playbackState = "playing";
              }
            });
          } catch (e) {}
        });
      }
    } catch (e) {}
  }

  function stopSilentAudio() {
    try {
      if (silentAudio) {
        silentAudio.pause();
        silentAudio.src = "";
        silentAudio = null;
      }
      if (silentAudioUrl) {
        URL.revokeObjectURL(silentAudioUrl);
        silentAudioUrl = null;
      }
      if (keepAliveOsc) { try { keepAliveOsc.stop(); } catch (e) {} keepAliveOsc = null; }
      if (keepAliveCtx) { try { keepAliveCtx.close(); } catch (e) {} keepAliveCtx = null; }
      if ("mediaSession" in navigator) {
        try {
          navigator.mediaSession.metadata = null;
          if (navigator.mediaSession.playbackState !== undefined) {
            navigator.mediaSession.playbackState = "none";
          }
          ["play", "pause", "stop", "seekbackward", "seekforward"].forEach(function (a) {
            try { navigator.mediaSession.setActionHandler(a, null); } catch (e) {}
          });
        } catch (e) {}
      }
    } catch (e) {}
  }

  // ---------- Wake Lock ----------
  function requestWakeLock() {
    // Background Mode and Wake Lock are mutually exclusive: with Background
    // Mode on we WANT the screen to be allowed to sleep (phone in bag),
    // so never hold a screen wake lock then.
    if (bgModeOn) return;
    if (!wakeLockOn) return;
    if (!("wakeLock" in navigator)) return;
    try {
      navigator.wakeLock.request("screen").then(function (wl) {
        wakeLock = wl;
        wakeLock.addEventListener("release", function () { wakeLock = null; });
      }).catch(function () { /* ignore */ });
    } catch (e) {}
  }
  function releaseWakeLock() {
    if (wakeLock) {
      try { wakeLock.release(); } catch (e) {}
      wakeLock = null;
    }
  }
  document.addEventListener("visibilitychange", function () {
    if (document.hidden) {
      // The OS may freeze/suspend this page at any moment while hidden.
      // Flush state NOW so no progress is lost if it never comes back.
      if (isTracking) saveState();
      // NOTE: tracking is intentionally NOT stopped here. With Background
      // Mode on, the silent-audio keep-alive keeps the page alive and GPS
      // fixes keep arriving while the screen is off.
      return;
    }
    // Tab came back to the foreground.
    if (isTracking) {
      if (wakeLockOn && !wakeLock) requestWakeLock();
      // The timer uses Date.now() diffs, so it auto-corrects for background
      // time. GPS fixes that were queued while hidden arrive now; fixes
      // that were lost (iOS suspension) are recovered by the catch-up
      // logic in onGpsSuccess comparing against the pre-sleep anchor.
      updateUI();
      updateTimer();
      // Nudge the GPS stack — after a suspension it can sit idle for a
      // while before watchPosition resumes delivering fixes on its own.
      if (watchId !== null && navigator.geolocation) {
        try {
          navigator.geolocation.getCurrentPosition(function () {}, function () {}, {
            enableHighAccuracy: true, maximumAge: 0, timeout: 8000
          });
        } catch (e) {}
      }
    }
  });
  // pagehide fires when the page is being unloaded (tab closed, app
  // switched away, browser killed it) — often the LAST callback we get.
  window.addEventListener("pagehide", function () { if (isTracking) saveState(); });
  window.addEventListener("beforeunload", function () { if (isTracking) saveState(); });

  // ---------- Milestones ----------
  function checkMilestones() {
    var km = Math.floor(totalDistance / 1000);
    for (var k = 1; k <= km; k++) {
      if (!reachedKmSet[k] && k * 1000 < targetDistance) {
        reachedKmSet[k] = true;
        // Record split time (cumulative elapsed at this km)
        splits[k - 1] = totalElapsed();
        if (milestonesOn) {
          toast(k + " " + unitLabelLong() + " done!", "Keep going, you're doing great.", "🎯");
          milestoneFanfare();
        }
        // Vibrate the phone for every 1km milestone (works for GPS and
        // step-counter distance alike — see attachMotionListener).
        vibrateKmMilestone();
        if (voiceOn) speak(k + " kilometers complete. Keep going!");
      }
    }
  }

  // ---------- Vibration helpers ----------
  function vibrateShort(ms) {
    try { if (navigator.vibrate) navigator.vibrate(ms || 300); } catch (e) {}
  }
  // Double-buzz for each 1 km milestone — unmistakable vs. random notifications.
  function vibrateKmMilestone() {
    try { if (navigator.vibrate) navigator.vibrate([250, 120, 250]); } catch (e) {}
  }
  // Near-continuous vibration for goal completion (1 minute)
  function startCelebrationVibration() {
    try {
      if (!navigator.vibrate) return;
      stopCelebrationVibration();
      // Burst of 700ms + 200ms + 700ms, restarted every 1.8s — reads as a
      // continuous alarm for a full minute. (Single calls are capped short
      // by browsers, so a repeating burst is the reliable way.)
      var pulse = function () { navigator.vibrate([700, 200, 700]); };
      pulse();
      celebrateVibrateTimer = setInterval(pulse, 1800);
      celebrateVibrateTimeout = setTimeout(stopCelebrationVibration, 60000); // auto-stop after 1 min
    } catch (e) {}
  }
  function stopCelebrationVibration() {
    if (celebrateVibrateTimer) {
      clearInterval(celebrateVibrateTimer);
      celebrateVibrateTimer = null;
    }
    if (celebrateVibrateTimeout) {
      clearTimeout(celebrateVibrateTimeout);
      celebrateVibrateTimeout = null;
    }
    try { if (navigator.vibrate) navigator.vibrate(0); } catch (e) {}
  }

  // ---------- Effective distance (max of GPS + steps) ----------
  // GPS is accurate for outdoor linear walks. The accelerometer step counter
  // catches back-and-forth / indoor walking that GPS filters out. We use the
  // greater of the two so both modes count as progress.
  function effectiveDistance() {
    if (stepCount >= STEP_WARMUP && stepDistance > totalDistance) {
      return stepDistance;
    }
    return totalDistance;
  }

  // ---------- Start / pause / end ----------
  // Snapshot of the current session, sent to Supabase (activities table).
  function activityStats() {
    var dist = effectiveDistance();
    var ms = totalElapsed();
    return {
      distance_m: dist,
      steps: stepCount,
      elapsed_ms: ms,
      calories: calcCalories(),
      target_m: targetDistance,
      goal_completed: goalMet(),
      pace_sec_per_km: dist > 50 ? Math.round(ms / (dist / 1000)) : null,
      route_points: routePoints.slice(-300).map(function (p) {
        return [Math.round(p.lat * 100000) / 100000, Math.round(p.lng * 100000) / 100000];
      }),
      splits: splits
    };
  }

  function syncActivity(cloudFn) {
    try {
      if (window.AGENT && typeof window.AGENT[cloudFn] === "function") {
        window.AGENT[cloudFn](activityStats());
      }
    } catch (e) { /* cloud sync must never break tracking */ }
  }

  function startTracking(resume) {
    isTracking = true;
    startTime = Date.now();
    lastMovementAt = Date.now();
    // Show Pause + End, hide Start
    el.startBtn.classList.add("hidden");
    el.stopBtn.classList.remove("hidden");
    if (el.endBtn) el.endBtn.classList.remove("hidden");
    document.body.classList.add("is-tracking");
    if (bgModeOn) {
      // Background Mode: screen is allowed to sleep (phone in bag). The
      // silent-audio keep-alive prevents the browser from freezing the
      // page while it is hidden, so GPS keeps recording.
      releaseWakeLock();
      startSilentAudio();
    } else {
      requestWakeLock();
    }
    startWorkout();
    startStepCounter();

    // Cloud sync: open a live row in Supabase immediately, then refresh it
    // every 3 minutes so the dashboard stays current even if the user never
    // closes the site.
    syncActivity("startActivity");
    if (cloudSyncTimer) clearInterval(cloudSyncTimer);
    cloudSyncTimer = setInterval(function () { syncActivity("updateActivity"); }, 3 * 60 * 1000);

    if (!("geolocation" in navigator)) {
      setStatus("error", "Geolocation not supported",
        "This browser does not support GPS. Try a modern mobile browser.");
      stopTracking(false);
      return;
    }
    setStatus("searching", "Searching for GPS…",
      resume
        ? "Resuming from saved progress. Keep moving for an accurate signal."
        : "Stand still for a moment while we lock onto satellites.");
    watchId = navigator.geolocation.watchPosition(onGpsSuccess, onGpsError, HIGH_ACCURACY_OPTS);

    if (timerInterval) clearInterval(timerInterval);
    timerInterval = setInterval(updateTimer, 1000);
  }

  function stopTracking(manual) {
    if (watchId !== null) {
      navigator.geolocation.clearWatch(watchId);
      watchId = null;
    }
    stopStepCounter();
    if (timerInterval) { clearInterval(timerInterval); timerInterval = null; }
    if (startTime) { elapsedMs += Date.now() - startTime; startTime = null; }
    isTracking = false;
    lastPosition = null;
    lastFix = null;
    releaseWakeLock();
    stopSilentAudio();
    document.body.classList.remove("is-tracking");
    stopWorkout();
    saveState();
    // Paused (or auto-stopped): push a fresh snapshot to Supabase now.
    syncActivity("updateActivity");

    // Show Start, hide Pause + End
    el.stopBtn.classList.add("hidden");
    if (el.endBtn) el.endBtn.classList.add("hidden");
    el.startBtn.classList.remove("hidden");

    if (manual && !goalMet()) {
      setStatus("paused", "Paused",
        "Progress saved. Press resume to continue from " + fmtDist(effectiveDistance()) + " " + unitLabelLong() + ".");
      el.startBtn.querySelector("span").textContent = "Resume Tracking";
    }
  }

  // End: stop tracking, save session to history, reset progress
  function endSession() {
    var hadProgress = effectiveDistance() > 10; // more than 10m = meaningful
    // ALWAYS save to Supabase — even a session that was started and ended
    // after one second is recorded (status "completed", distance 0). Runs
    // before stopTracking so the pause-sync there is a no-op.
    syncActivity("endActivity");
    if (cloudSyncTimer) { clearInterval(cloudSyncTimer); cloudSyncTimer = null; }
    stopTracking(false);
    stopCelebrationVibration();

    if (hadProgress) {
      // Save to history (same as goal-reached, but without celebration)
      var ms = totalElapsed();
      var sessionEntry = {
        ts: Date.now(),
        distance: effectiveDistance(),
        elapsedMs: ms,
        calories: calcCalories(),
        unit: unit,
        target: targetDistance,
        completed: goalMet(),
        routePoints: routePoints.slice(-400),
        splits: splits
      };
      var list = loadHistory();
      list.unshift(sessionEntry);
      if (list.length > 200) list = list.slice(0, 200);
      saveHistory(list);
      renderHistory();
      refreshStats();
      renderAchievements();
      toast("Session ended", "Saved to history. " + fmtDist(effectiveDistance()) + " " + unitLabelLong() + " recorded.", "📋");
    } else {
      toast("Session ended", "No significant distance recorded.", "📋");
    }

    // Reset progress
    totalDistance = 0;
    stepDistance = 0;
    stepCount = 0;
    elapsedMs = 0;
    pointCount = 0;
    lastPosition = null;
    lastFix = null;
    lastAcceptedAt = 0;
    lastMovementAt = 0;
    accelBaseline = 1.0;
    lastStepAt = 0;
    routePoints = [];
    speedSamples = [];
    splits = [];
    reachedKmSet = {};
    clearState();

    document.body.classList.remove("goal-reached");
    el.goalOverlay.classList.remove("show");
    el.goalOverlay.setAttribute("aria-hidden", "true");
    el.startBtn.querySelector("span").textContent = "Start Tracking";

    el.gpsAccuracy.textContent = "—";
    el.gpsSpeed.textContent = "—";
    el.timeValue.textContent = "00:00";
    el.paceValue.textContent = "—";

    updateUI();
    setStatus("idle", "Ready when you are.", "Press start to begin tracking your walk or run.");
  }

  // ---------- GPS success ----------
  // Multi-stage filter, rewritten to fix two real-world failures:
  //
  //   DISTANCE UNDERCOUNT (the "GPS not working" bug):
  //   The old drift filter re-anchored on every rejected sub-5m fix. GPS
  //   fixes arrive ~once per second and a normal 1.4 m/s walk moves only
  //   ~1.4m between fixes, so EVERY fix was rejected as jitter and GPS
  //   distance stayed near zero for ordinary walking. The filter now
  //   measures NET displacement from a fixed anchor and only moves the
  //   anchor once that net displacement crosses the (accuracy-scaled)
  //   drift limit. Slow-but-steady movement therefore accumulates, while
  //   stationary jitter — which has no net displacement — stays filtered.
  //
  //   BACKGROUND / SCREEN-OFF (phone in bag):
  //   While the page is hidden or suspended, fixes are queued (Android
  //   with the silent-audio keep-alive) or lost (iOS suspends the page).
  //   On resume the first fix can legitimately be far from the last
  //   anchor. The jump gate is now time-aware (max speed x elapsed time)
  //   and the stationary freeze is bypassed for genuine catch-up
  //   displacement, so distance walked with the screen off is recovered.
  //
  // Stages:
  //   1) Reject fixes with poor accuracy.
  //   2) Reject fixes that arrive too quickly (< 1s apart).
  //   3) Reject fixes that imply an impossible jump or speed (time-aware).
  //   4) Drift gate: accumulate only net displacement from the anchor.
  //   5) Stationary freeze (skipped for genuine background catch-ups).
  // NOTE: Back-and-forth / indoor walking is handled by the step counter
  // (see effectiveDistance()). GPS only accumulates for outdoor movement.
  function onGpsSuccess(position) {
    var coords = position.coords;
    updateGpsReadout(coords.accuracy, coords.speed);
    if (!isTracking) return;

    // Stage 1: accuracy gate
    if (coords.accuracy && coords.accuracy > GPS_MIN_ACCURACY) {
      return;
    }

    var now = position.timestamp || Date.now();
    var lat = coords.latitude;
    var lng = coords.longitude;

    if (!lastPosition) {
      // First good fix: establish both the accumulation anchor and the
      // raw-fix tracker.
      lastPosition = { lat: lat, lng: lng, ts: now };
      lastFix = { lat: lat, lng: lng, ts: now };
      lastAcceptedAt = now;
      routePoints.push({ lat: lat, lng: lng });
      setStatus("tracking", "Tracking…",
        bgModeOn
          ? "GPS locked. You can turn the screen off — tracking continues."
          : "GPS locked. Start moving to record distance.");
      drawMap();
      return;
    }

    // Stage 2: minimum time delta between processed fixes
    var fixDt = (now - (lastFix ? lastFix.ts : now)) / 1000;
    if (fixDt * 1000 < GPS_MIN_DT_MS) return;

    // recentD: displacement since the previous processed fix → jump/speed
    // gates (instantaneous motion). d: NET displacement from the
    // accumulation anchor → drift gate + distance.
    var recentD = haversine(lastFix.lat, lastFix.lng, lat, lng);
    var d = haversine(lastPosition.lat, lastPosition.lng, lat, lng);
    // A gap this large between fixes means the page was suspended (screen
    // off / backgrounded) — treat as a catch-up fix.
    var isCatchUp = fixDt * 1000 > GPS_STATIONARY_WINDOW_MS;

    var instSpeed = (fixDt > 0) ? (recentD / fixDt) : 0;
    if (coords.speed !== null && coords.speed !== undefined && !isNaN(coords.speed) && coords.speed >= 0) {
      instSpeed = coords.speed;
    }

    // Remember this fix for the next recentD computation.
    lastFix = { lat: lat, lng: lng, ts: now };

    // Stage 3: impossible-jump / implausible-speed gates, scaled by elapsed
    // time so catch-up fixes after a background suspension are not rejected.
    var maxStep = Math.max(GPS_MAX_STEP_METERS, GPS_MAX_SPEED_MPS * fixDt);
    if (recentD > maxStep || instSpeed > GPS_MAX_SPEED_MPS) {
      lastPosition = { lat: lat, lng: lng, ts: now };
      lastAcceptedAt = now;
      return;
    }

    // Stage 4: drift gate (anchor-based, accuracy-scaled).
    var driftLimit = Math.max(GPS_DRIFT_THRESHOLD, (coords.accuracy || 0) * 0.6);
    if (d < driftLimit) {
      // Sub-threshold: do NOT move the anchor. A slow walker keeps
      // accumulating net displacement until it crosses the limit; a
      // stationary phone's jitter never develops net displacement.
      return;
    }

    // Stage 5: stationary freeze. Skipped for catch-up fixes whose net
    // displacement exceeds the accuracy circle — that is real movement
    // that happened while the screen was off, not drift.
    var sinceLastMove = now - lastMovementAt;
    var genuineCatchUp = isCatchUp && d > Math.max(driftLimit, coords.accuracy || 0);
    if (!genuineCatchUp && instSpeed < GPS_MIN_SPEED_MPS && sinceLastMove > GPS_STATIONARY_WINDOW_MS) {
      lastPosition = { lat: lat, lng: lng, ts: now };
      lastAcceptedAt = now;
      return;
    }

    // --- Accept the point ---
    totalDistance += d;
    lastMovementAt = now;
    pointCount += 1;
    if (instSpeed > 0) {
      speedSamples.push({ t: now, speed: instSpeed });
      if (speedSamples.length > 80) speedSamples.shift();
    }
    lastPosition = { lat: lat, lng: lng, ts: now };
    lastAcceptedAt = now;
    routePoints.push({ lat: lat, lng: lng });
    if (routePoints.length > 400) routePoints.shift();

    updateUI();
    checkMilestones();
    saveState();

    if (goalMet()) onGoalReached();
  }

  function onGpsError(err) {
    var msg, detail;
    switch (err.code) {
      case err.PERMISSION_DENIED:
        msg = "Location permission denied";
        detail = "Allow location access in your browser settings to start tracking.";
        break;
      case err.POSITION_UNAVAILABLE:
        msg = "GPS signal unavailable";
        detail = "Move to an open area with a clear view of the sky. Your progress is saved.";
        break;
      case err.TIMEOUT:
        setStatus("searching", "Searching for GPS…", "Still looking for a signal. Stay still and keep the screen on.");
        return;
      default:
        msg = "Tracking error";
        detail = "Something went wrong with GPS. Your progress is saved.";
    }
    setStatus("error", msg, detail);
  }

  // ---------- Accelerometer step counter ----------
  // Detects steps by peak-detecting the magnitude of device acceleration.
  // Works without GPS permission, and is used as a sanity check on
  // GPS-derived distance (see Stage 6 in onGpsSuccess).
  function startStepCounter() {
    // iOS 13+ requires an explicit permission request.
    if (typeof DeviceMotionEvent !== "undefined" &&
        typeof DeviceMotionEvent.requestPermission === "function") {
      DeviceMotionEvent.requestPermission().then(function (resp) {
        if (resp === "granted") {
          deviceMotionGranted = true;
          attachMotionListener();
        }
      }).catch(function () { /* ignore — GPS-only mode */ });
    } else if ("DeviceMotionEvent" in window) {
      deviceMotionGranted = true;
      attachMotionListener();
    }
  }

  function attachMotionListener() {
    if (motionListener) return;
    motionListener = function (event) {
      var acc = event.accelerationIncludingGravity;
      if (!acc || acc.x == null || acc.y == null || acc.z == null) return;
      // magnitude in m/s^2, divide by 9.81 to get g-equivalent
      var mag = Math.sqrt(acc.x * acc.x + acc.y * acc.y + acc.z * acc.z) / 9.81;
      // EMA baseline (≈ 1.0 g when phone is stationary)
      accelBaseline = (STEP_BASELINE_ALPHA * accelBaseline) + ((1 - STEP_BASELINE_ALPHA) * mag);
      var delta = mag - accelBaseline;
      var now = Date.now();
      // Peak detection: positive delta crosses threshold AND enough time since last step
      if (delta > (STEP_PEAK_THRESHOLD - 1.0) && (now - lastStepAt) > STEP_MIN_PEAK_GAP_MS) {
        lastStepAt = now;
        stepCount += 1;
        stepDistance += STEP_STRIDE_M;
        // If step distance exceeds GPS distance (back-and-forth / indoor),
        // push it to totalDistance so all downstream code (goalMet, UI, etc.)
        // sees the higher value.
        if (stepCount >= STEP_WARMUP && stepDistance > totalDistance) {
          totalDistance = stepDistance;
        }
        // Update UI + check milestones when steps add new distance
        if (isTracking && stepCount >= STEP_WARMUP) {
          updateUI();
          checkMilestones();
          saveState();
          if (goalMet()) onGoalReached();
        }
      }
    };
    window.addEventListener("devicemotion", motionListener);
  }

  function stopStepCounter() {
    if (motionListener) {
      window.removeEventListener("devicemotion", motionListener);
      motionListener = null;
    }
    deviceMotionGranted = false;
  }

  // ---------- Goal reached ----------
  function onGoalReached() {
    stopTracking(false);
    updateUI();
    setStatus("done", "Goal Reached! 🎉", "You hit " + fmtDist(targetDistance) + " " + unitLabelLong() + ". Amazing work!");
    document.body.classList.add("goal-reached");

    var ms = totalElapsed();
    var distDisp = toDisplay(totalDistance);
    var pace = (distDisp > 0 && ms > 0) ? ((ms / 60000) / distDisp) : 0;
    var paceStr = "—";
    if (pace > 0) {
      var pm = Math.floor(pace), ps = Math.round((pace - pm) * 60);
      if (ps === 60) { pm += 1; ps = 0; }
      paceStr = pm + ":" + (ps < 10 ? "0" + ps : ps);
    }
    var avgSpeed = (ms > 0) ? (totalDistance / (ms / 1000)) : 0; // m/s
    var avgSpeedDisp = unit === "mi" ? (avgSpeed * 2.23694).toFixed(1) + " mph" : (avgSpeed * 3.6).toFixed(1) + " km/h";

    el.finalDistance.textContent = fmtDist(totalDistance) + " " + unitLabelLong();
    el.finalTime.textContent = fmtTime(ms);
    var cal = calcCalories();
    el.goalStats.innerHTML =
      '<div class="goal-stat"><span class="goal-stat-v">' + paceStr + "</span><span class='goal-stat-l'>Pace</span></div>" +
      '<div class="goal-stat"><span class="goal-stat-v">' + avgSpeedDisp + "</span><span class='goal-stat-l'>Avg speed</span></div>" +
      '<div class="goal-stat"><span class="goal-stat-v">' + cal + "</span><span class='goal-stat-l'>Calories</span></div>" +
      '<div class="goal-stat"><span class="goal-stat-v">' + pointCount + "</span><span class='goal-stat-l'>Points</span></div>";

    el.goalOverlay.classList.add("show");
    el.goalOverlay.setAttribute("aria-hidden", "false");
    launchConfetti();
    goalFanfare();
    // Continuous vibration for 1 minute to indicate the goal is complete
    startCelebrationVibration();
    if (voiceOn) speak("Goal reached! You completed " + fmtDist(totalDistance) + " " + unitLabelLong() + ". Amazing work!");

    // Save to history
    try {
      addHistory({
        ts: Date.now(),
        distance: totalDistance,
        elapsedMs: ms,
        pace: paceStr + " min/" + unitLabelLong(),
        goalMet: true,
        unit: unit,
        target: targetDistance,
        goalType: goalType,
        calorieGoal: calorieGoal,
        calories: cal,
        routePoints: routePoints.slice(-300),
        splits: splits.slice()
      });
      // Check achievements against the new session
      checkAchievements({
        ts: Date.now(),
        distance: totalDistance,
        elapsedMs: ms,
        calories: cal,
        pace: paceStr
      });
    } catch (e) {
      console.error("[5K] addHistory error: " + e.message);
    }
  }

  // ---------- Confetti ----------
  function launchConfetti() {
    var colors = ["#34d399", "#2dd4bf", "#fbbf24", "#a3e635", "#f472b6", "#60a5fa"];
    el.confetti.innerHTML = "";
    var count = 140;
    for (var i = 0; i < count; i++) {
      var piece = document.createElement("div");
      piece.className = "confetti-piece";
      piece.style.left = Math.random() * 100 + "%";
      piece.style.background = colors[Math.floor(Math.random() * colors.length)];
      piece.style.width = (6 + Math.random() * 8) + "px";
      piece.style.height = (8 + Math.random() * 10) + "px";
      piece.style.animationDuration = (2.4 + Math.random() * 2.4) + "s";
      piece.style.animationDelay = (Math.random() * 0.8) + "s";
      piece.style.transform = "rotate(" + (Math.random() * 360) + "deg)";
      el.confetti.appendChild(piece);
    }
    setTimeout(function () { el.confetti.innerHTML = ""; }, 6500);
  }

  // ---------- Share ----------
  function shareResults() {
    var text = "I just completed " + fmtDist(totalDistance) + " " + unitLabelLong() +
      " in " + fmtTime(totalElapsed()) + " with 5K Tracker! 🏃";
    if (navigator.share) {
      navigator.share({ title: "5K Tracker", text: text }).catch(function () {});
    } else if (navigator.clipboard) {
      navigator.clipboard.writeText(text).then(function () {
        toast("Copied!", "Result copied to clipboard.", "📋");
      }, function () {
        toast("Share", text, "📋");
      });
    } else {
      toast("Share", text, "📋");
    }
  }

  // ---------- Custom confirm ----------
  function showConfirm(title, msg, onOk) {
    el.confirmTitle.textContent = title;
    el.confirmMsg.textContent = msg;
    pendingConfirm = onOk;
    el.confirmOverlay.classList.add("show");
    el.confirmOverlay.setAttribute("aria-hidden", "false");
  }
  function hideConfirm() {
    el.confirmOverlay.classList.remove("show");
    el.confirmOverlay.setAttribute("aria-hidden", "true");
    pendingConfirm = null;
  }

  // ---------- Reset ----------
  function resetProgress() {
    showConfirm("Reset progress?", "This clears your current distance, time, and route. This cannot be undone.",
      function () {
        syncActivity("endActivity");
        if (cloudSyncTimer) { clearInterval(cloudSyncTimer); cloudSyncTimer = null; }
        stopTracking(false);
        stopCelebrationVibration();
        totalDistance = 0;
        stepDistance = 0;
        stepCount = 0;
        elapsedMs = 0;
        pointCount = 0;
        lastPosition = null;
        lastFix = null;
        lastAcceptedAt = 0;
        lastMovementAt = 0;
        accelBaseline = 1.0;
        lastStepAt = 0;
        routePoints = [];
        speedSamples = [];
        splits = [];
        reachedKmSet = {};
        clearState();

        document.body.classList.remove("goal-reached");
        el.goalOverlay.classList.remove("show");
        el.goalOverlay.setAttribute("aria-hidden", "true");
        el.startBtn.querySelector("span").textContent = "Start Tracking";

        el.gpsAccuracy.textContent = "—";
        el.gpsSpeed.textContent = "—";
        el.timeValue.textContent = "00:00";
        el.paceValue.textContent = "—";

        updateUI();
        setStatus("idle", "Ready when you are.", "Press start to begin tracking your walk or run.");
        toast("Reset", "Progress cleared.", "🔄");
      });
  }

  // ---------- Unit toggle ----------
  function setUnit(u) {
    unit = u;
    saveSettings();
    // update seg buttons
    document.querySelectorAll('.seg-btn[data-unit]').forEach(function (b) {
      b.classList.toggle("active", b.getAttribute("data-unit") === u);
    });
    updateUI();
    renderHistory();
    refreshStats();
  }

  // ---------- Goal selector ----------
  function setGoal(meters) {
    if (isTracking) {
      toast("Tracking active", "Pause before changing the goal.", "⏸️");
      return;
    }
    targetDistance = meters;
    saveSettings();
    document.querySelectorAll('.seg-btn[data-goal]').forEach(function (b) {
      b.classList.toggle("active", parseInt(b.getAttribute("data-goal"), 10) === meters);
    });
    // reset progress when goal changes (different target)
    totalDistance = 0;
    stepDistance = 0;
    stepCount = 0;
    elapsedMs = 0;
    pointCount = 0;
    lastPosition = null;
    lastFix = null;
    lastAcceptedAt = 0;
    lastMovementAt = 0;
    accelBaseline = 1.0;
    lastStepAt = 0;
    routePoints = [];
    speedSamples = [];
    splits = [];
    reachedKmSet = {};
    clearState();
    buildRingTicks();
    // rebuild milestone chips for the new goal
    rebuildMilestones();
    updateUI();
    setStatus("idle", "Ready when you are.",
      "New goal: " + fmtDist(targetDistance) + " " + unitLabelLong() + ". Press start to begin.");
    el.startBtn.querySelector("span").textContent = "Start Tracking";
  }

  // ---------- Goal type toggle (distance vs calories) ----------
  function setGoalType(t) {
    if (isTracking) {
      toast("Tracking active", "Pause before changing the goal type.", "⏸️");
      return;
    }
    goalType = t;
    saveSettings();
    document.querySelectorAll('.seg-btn[data-goaltype]').forEach(function (b) {
      b.classList.toggle("active", b.getAttribute("data-goaltype") === t);
    });
    // show/hide goal rows
    el.goalDistanceRow.classList.toggle("hidden", t !== "dist");
    el.goalCaloriesRow.classList.toggle("hidden", t !== "cal");
    el.goalTimeRow.classList.toggle("hidden", t !== "time");
    // reset progress when goal type changes
    totalDistance = 0;
    stepDistance = 0;
    stepCount = 0;
    elapsedMs = 0;
    pointCount = 0;
    lastPosition = null;
    lastFix = null;
    lastAcceptedAt = 0;
    lastMovementAt = 0;
    accelBaseline = 1.0;
    lastStepAt = 0;
    routePoints = [];
    speedSamples = [];
    splits = [];
    reachedKmSet = {};
    clearState();
    updateUI();
    var msg;
    if (t === "cal") msg = "Calorie goal: burn " + calorieGoal + " kcal. Press start to begin.";
    else if (t === "time") msg = "Time goal: run for " + timeGoal + " min. Press start to begin.";
    else msg = "Distance goal: " + fmtDist(targetDistance) + " " + unitLabelLong() + ". Press start to begin.";
    setStatus("idle", "Ready when you are.", msg);
    el.startBtn.querySelector("span").textContent = "Start Tracking";
  }
  function setCalorieGoal(delta) {
    if (isTracking) {
      toast("Tracking active", "Pause before changing the goal.", "⏸️");
      return;
    }
    calorieGoal = Math.max(50, Math.min(2000, calorieGoal + delta));
    if (el.calGoalValue) el.calGoalValue.textContent = calorieGoal;
    saveSettings();
    // reset progress
    totalDistance = 0;
    elapsedMs = 0;
    pointCount = 0;
    routePoints = [];
    speedSamples = [];
    splits = [];
    reachedKmSet = {};
    clearState();
    updateUI();
    setStatus("idle", "Ready when you are.",
      "Calorie goal: burn " + calorieGoal + " kcal. Press start to begin.");
    el.startBtn.querySelector("span").textContent = "Start Tracking";
  }
  function setTimeGoal(delta) {
    if (isTracking) {
      toast("Tracking active", "Pause before changing the goal.", "⏸️");
      return;
    }
    timeGoal = Math.max(5, Math.min(180, timeGoal + delta));
    if (el.timeGoalValue) el.timeGoalValue.textContent = timeGoal;
    saveSettings();
    // reset progress
    totalDistance = 0;
    elapsedMs = 0;
    pointCount = 0;
    routePoints = [];
    speedSamples = [];
    splits = [];
    reachedKmSet = {};
    clearState();
    updateUI();
    setStatus("idle", "Ready when you are.",
      "Time goal: run for " + timeGoal + " min. Press start to begin.");
    el.startBtn.querySelector("span").textContent = "Start Tracking";
  }

  function rebuildMilestones() {
    var total = Math.max(1, Math.round(targetDistance / 1000));
    el.milestones.innerHTML = "";
    for (var k = 1; k <= total; k++) {
      var s = document.createElement("span");
      s.className = "milestone";
      s.setAttribute("data-km", k);
      s.textContent = (targetDistance >= 1000 ? k : (k * 1000) + "m");
      el.milestones.appendChild(s);
    }
  }

  // ---------- Settings sheet ----------
  function openSettings() {
    el.settingsOverlay.classList.add("show");
    el.settingsOverlay.setAttribute("aria-hidden", "false");
  }
  function closeSettings() {
    el.settingsOverlay.classList.remove("show");
    el.settingsOverlay.setAttribute("aria-hidden", "true");
  }

  // ---------- Init ----------
  function init() {
    cacheDom();

    // Let analytics.js snapshot live stats if the tab closes mid-session.
    if (window.AGENT) window.AGENT.getActivityStats = activityStats;

    // Load settings
    var s = loadSettings();
    if (s) {
      unit = s.unit || "km";
      targetDistance = s.target || DEFAULT_TARGET;
      milestonesOn = s.milestones !== false;
      wakeLockOn = s.wakeLock !== false;
      bgModeOn = s.bgMode !== false;      // default ON — track with screen off
      voiceOn = s.voice === true;
      theme = s.theme || "dark";
      bodyWeight = s.weight || 70;
      goalType = s.goalType || "dist";
      calorieGoal = s.calorieGoal || 300;
      timeGoal = s.timeGoal || 30;
      weeklyGoalKm = s.weeklyGoalKm || 10;
    }
    // Background Mode and Wake Lock are mutually exclusive (one wants the
    // screen OFF, the other keeps it ON). Background Mode is the default;
    // if it is on, the wake-lock preference is overridden off.
    if (bgModeOn) wakeLockOn = false;
    el.milestoneToggle.checked = milestonesOn;
    el.wakeLockToggle.checked = wakeLockOn;
    if (el.bgModeToggle) el.bgModeToggle.checked = bgModeOn;
    if (el.voiceToggle) el.voiceToggle.checked = voiceOn;
    if (el.weightValue) el.weightValue.textContent = bodyWeight;
    if (el.weightUnit) el.weightUnit.textContent = "kg";
    if (el.calGoalValue) el.calGoalValue.textContent = calorieGoal;
    if (el.timeGoalValue) el.timeGoalValue.textContent = timeGoal;
    applyTheme();
    // reflect in seg buttons
    document.querySelectorAll('.seg-btn[data-unit]').forEach(function (b) {
      b.classList.toggle("active", b.getAttribute("data-unit") === unit);
    });
    document.querySelectorAll('.seg-btn[data-goal]').forEach(function (b) {
      b.classList.toggle("active", parseInt(b.getAttribute("data-goal"), 10) === targetDistance);
    });
    document.querySelectorAll('.seg-btn[data-goaltype]').forEach(function (b) {
      b.classList.toggle("active", b.getAttribute("data-goaltype") === goalType);
    });
    // show/hide goal rows based on goalType
    el.goalDistanceRow.classList.toggle("hidden", goalType !== "dist");
    el.goalCaloriesRow.classList.toggle("hidden", goalType !== "cal");
    el.goalTimeRow.classList.toggle("hidden", goalType !== "time");

    buildRingTicks();
    rebuildMilestones();

    // Restore saved state
    var saved = loadState();
    if (saved && saved.totalDistance > 0) {
      // If target changed since last save, treat fresh
      if (saved.target && saved.target !== targetDistance) {
        clearState();
      } else {
        totalDistance = saved.totalDistance;
        stepDistance = saved.stepDistance || 0;
        stepCount = saved.stepCount || 0;
        elapsedMs = saved.elapsedMs || 0;
        pointCount = saved.pointCount || 0;
        routePoints = (saved.routePoints || []).slice(-400);
        reachedKmSet = saved.reachedKm || {};

        if (goalMet()) {
          updateUI();
          onGoalReached();
          renderHistory();
          refreshStats();
          renderAchievements();
          wireEvents();
          return;
        }

        splits = saved.splits || [];
        updateUI();
        el.timeValue.textContent = fmtTime(elapsedMs);
        el.startBtn.querySelector("span").textContent = "Resume Tracking";
        setStatus("paused", "Paused",
          "You have " + fmtDist(totalDistance) + " " + unitLabelLong() + " saved. Press resume to continue.");
      }
    } else {
      updateUI();
    }

    renderHistory();
    refreshStats();
    renderAchievements();
    renderCustomWorkouts();
    wireEvents();

    // Register service worker for offline PWA
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.register("./sw.js").catch(function () {
        // SW registration fails in some environments (e.g. iframes) — ignore
      });
    }

    // Show onboarding for first-time users
    if (!hasOnboarded()) {
      setTimeout(openOnboarding, 400);
    }
  }

  function wireEvents() {
    el.startBtn.addEventListener("click", function () {
      var resuming = totalDistance > 0;
      startTracking(resuming);
    });
    el.stopBtn.addEventListener("click", function () { stopTracking(true); });
    if (el.endBtn) el.endBtn.addEventListener("click", function () {
      showConfirm("End session?", "This stops tracking, saves your progress to history, and resets. This cannot be undone.",
        function () { endSession(); });
    });
    el.resetBtn.addEventListener("click", resetProgress);

    // Unit quick toggle (header)
    el.unitToggle.addEventListener("click", function () {
      setUnit(unit === "km" ? "mi" : "km");
    });

    // Settings
    el.settingsBtn.addEventListener("click", openSettings);
    el.settingsClose.addEventListener("click", closeSettings);
    el.settingsOverlay.addEventListener("click", function (e) {
      if (e.target === el.settingsOverlay) closeSettings();
    });
    document.querySelectorAll('.seg-btn[data-unit]').forEach(function (b) {
      b.addEventListener("click", function () { setUnit(b.getAttribute("data-unit")); });
    });
    document.querySelectorAll('.seg-btn[data-goal]').forEach(function (b) {
      b.addEventListener("click", function () { setGoal(parseInt(b.getAttribute("data-goal"), 10)); });
    });
    document.querySelectorAll('.seg-btn[data-goaltype]').forEach(function (b) {
      b.addEventListener("click", function () { setGoalType(b.getAttribute("data-goaltype")); });
    });
    document.querySelectorAll('[data-calstep]').forEach(function (btn) {
      btn.addEventListener("click", function () {
        var step = parseInt(btn.getAttribute("data-calstep"), 10);
        setCalorieGoal(step);
      });
    });
    document.querySelectorAll('[data-timestep]').forEach(function (btn) {
      btn.addEventListener("click", function () {
        var step = parseInt(btn.getAttribute("data-timestep"), 10);
        setTimeGoal(step);
      });
    });
    // Export + Import buttons
    el.exportJsonBtn.addEventListener("click", exportJson);
    el.exportCsvBtn.addEventListener("click", exportCsv);
    el.importJsonBtn.addEventListener("click", function () { el.importFileInput.click(); });
    el.importFileInput.addEventListener("change", function (e) {
      if (e.target.files && e.target.files[0]) importJson(e.target.files[0]);
      e.target.value = ""; // reset
    });
    // Session name input (save on blur + Enter)
    el.detailName.addEventListener("blur", function () {
      if (currentDetailIdx !== null) saveSessionName(currentDetailIdx, el.detailName.value.trim());
    });
    el.detailName.addEventListener("keydown", function (ev) {
      if (ev.key === "Enter") { el.detailName.blur(); }
    });
    el.milestoneToggle.addEventListener("change", function () {
      milestonesOn = el.milestoneToggle.checked;
      saveSettings();
    });
    el.wakeLockToggle.addEventListener("change", function () {
      wakeLockOn = el.wakeLockToggle.checked;
      // Exclusive with Background Mode: choosing to keep the screen on
      // means leaving background (screen-off) mode.
      if (wakeLockOn && bgModeOn) {
        bgModeOn = false;
        if (el.bgModeToggle) el.bgModeToggle.checked = false;
      }
      saveSettings();
      if (wakeLockOn && isTracking) { stopSilentAudio(); requestWakeLock(); }
      else if (!wakeLockOn) releaseWakeLock();
    });
    if (el.bgModeToggle) {
      el.bgModeToggle.addEventListener("change", function () {
        bgModeOn = el.bgModeToggle.checked;
        // Exclusive with Wake Lock: background mode lets the screen sleep.
        if (bgModeOn && wakeLockOn) {
          wakeLockOn = false;
          el.wakeLockToggle.checked = false;
        }
        saveSettings();
        if (isTracking) {
          if (bgModeOn) { releaseWakeLock(); startSilentAudio(); }
          else { stopSilentAudio(); if (wakeLockOn) requestWakeLock(); }
        }
      });
    }
    if (el.voiceToggle) {
      el.voiceToggle.addEventListener("change", function () {
        voiceOn = el.voiceToggle.checked;
        saveSettings();
        if (voiceOn) speak("Voice milestones on.");
      });
    }
    // Weight stepper
    document.querySelectorAll('[data-weight-step]').forEach(function (btn) {
      btn.addEventListener("click", function () {
        var step = parseInt(btn.getAttribute("data-weight-step"), 10);
        bodyWeight = Math.max(30, Math.min(200, bodyWeight + step));
        if (el.weightValue) el.weightValue.textContent = bodyWeight;
        saveSettings();
        updateUI();
      });
    });
    // Theme toggle
    if (el.themeBtn) el.themeBtn.addEventListener("click", toggleTheme);
    // GPX export
    if (el.exportGpxBtn) el.exportGpxBtn.addEventListener("click", exportGpx);
    if (el.goalGpx) el.goalGpx.addEventListener("click", exportGpx);

    // History clear
    el.clearHistoryBtn.addEventListener("click", function () {
      showConfirm("Clear history?", "This removes all saved sessions. This cannot be undone.",
        function () { clearHistory(); toast("History cleared", "", "🗂️"); });
    });
    // History search + sort
    el.historySearch.addEventListener("input", renderHistory);
    el.historySort.addEventListener("change", renderHistory);

    // Guided workouts
    document.querySelectorAll(".workout-card").forEach(function (card) {
      card.addEventListener("click", function () {
        selectWorkout(card.getAttribute("data-workout"));
      });
    });
    el.workoutClearBtn.addEventListener("click", clearWorkout);

    // Weekly goal stepper
    document.querySelectorAll('[data-weekly-step]').forEach(function (btn) {
      btn.addEventListener("click", function () {
        var step = parseInt(btn.getAttribute("data-weekly-step"), 10);
        setWeeklyGoal(step);
      });
    });

    // Goal overlay
    el.goalClose.addEventListener("click", function () {
      stopCelebrationVibration();
      el.goalOverlay.classList.remove("show");
      el.goalOverlay.setAttribute("aria-hidden", "true");
    });
    el.goalShare.addEventListener("click", shareResults);

    // Confirm modal
    el.confirmCancel.addEventListener("click", hideConfirm);
    el.confirmOk.addEventListener("click", function () {
      var cb = pendingConfirm;
      hideConfirm();
      if (cb) cb();
    });
    el.confirmOverlay.addEventListener("click", function (e) {
      if (e.target === el.confirmOverlay) hideConfirm();
    });

    // Session detail modal
    el.detailClose.addEventListener("click", closeSessionDetail);
    el.detailOverlay.addEventListener("click", function (e) {
      if (e.target === el.detailOverlay) closeSessionDetail();
    });
    el.detailShare.addEventListener("click", function () {
      if (currentDetailIdx !== null) shareSession(currentDetailIdx);
    });
    el.detailImage.addEventListener("click", function () {
      if (currentDetailIdx !== null) exportRouteImage(currentDetailIdx);
    });
    el.detailFav.addEventListener("click", function () {
      if (currentDetailIdx !== null) toggleFavorite(currentDetailIdx);
    });
    // Favorite filter
    el.favFilterBtn.addEventListener("click", function () {
      favFilterOn = !favFilterOn;
      el.favFilterBtn.classList.toggle("active", favFilterOn);
      renderHistory();
    });
    // Custom workout builder
    el.customWorkoutBtn.addEventListener("click", openWorkoutBuilder);
    el.builderClose.addEventListener("click", closeWorkoutBuilder);
    el.builderCancel.addEventListener("click", closeWorkoutBuilder);
    el.builderSave.addEventListener("click", saveCustomWorkout);
    el.workoutBuilderOverlay.addEventListener("click", function (e) {
      if (e.target === el.workoutBuilderOverlay) closeWorkoutBuilder();
    });
    document.querySelectorAll('[data-builder-add]').forEach(function (btn) {
      btn.addEventListener("click", function () { addBuilderPhase(btn.getAttribute("data-builder-add")); });
    });
    // Goal overlay share card (in addition to existing share)
    el.goalShare.addEventListener("click", exportShareCard);
    el.detailDelete.addEventListener("click", function () {
      if (currentDetailIdx === null) return;
      var idx = currentDetailIdx;
      showConfirm("Delete session?", "This will remove this session from your history.",
        function () {
          deleteSession(idx);
          closeSessionDetail();
          toast("Deleted", "Session removed from history.", "🗑️");
        });
    });
    el.detailReplay.addEventListener("click", function () {
      if (currentDetailIdx === null) return;
      var list = loadHistory();
      var e = list[currentDetailIdx];
      if (e && e.routePoints && e.routePoints.length > 1) {
        replayRoute(e.routePoints);
      } else {
        toast("No route", "This session has no route data to replay.", "ℹ️");
      }
    });

    // Onboarding
    el.onboardNext.addEventListener("click", function () {
      if (onboardStep >= ONBOARD_STEPS) closeOnboarding();
      else showOnboardStep(onboardStep + 1);
    });
    el.onboardPrev.addEventListener("click", function () {
      showOnboardStep(onboardStep - 1);
    });
    el.onboardSkip.addEventListener("click", closeOnboarding);

    // Periodic save
    setInterval(function () { if (isTracking) saveState(); }, 10000);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
