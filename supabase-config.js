/* ==========================================================================
   5K Tracker — supabase-config.js
   ==========================================================================
   PASTE YOUR SUPABASE CREDENTIALS HERE.
   Without valid keys, analytics + Agent dashboard simply stay disabled —
   the rest of the app (GPS tracking, history, etc.) keeps working.

   HOW TO GET THESE KEYS:
   1. Go to https://supabase.com and sign in (free tier is fine).
   2. Click "New project", give it a name, set a strong DB password,
      choose a region close to your visitors, and click "Create new project".
   3. Wait ~2 minutes for provisioning to finish.
   4. In the left sidebar, click the "SQL Editor" (the database icon).
      Paste the schema SQL from README.md → §1, step 3, and click "Run".
   5. In the left sidebar, click the gear icon → "Project Settings" → "API".
   6. Copy:
        - "Project URL"  → paste below as SUPABASE_URL
        - "anon public"  → paste below as SUPABASE_ANON_KEY
   ========================================================================== */

// IMPORTANT: these are placeholders. Replace each value with your own.
window.SUPABASE_URL = "https://nxdxeakbdhpmbcwbrcfy.supabase.co";
window.SUPABASE_ANON_KEY = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Im54ZHhlYWtiZGhwbWJjd2JyY2Z5Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODczMTY4MDIsImV4cCI6MjEwMjg5MjgwMn0.5qlBRXtc5f_SS-IRcVU4PC-oaAbyhnn2Go1fo47xWsA";

// Name of the table that stores visitor sessions (must match the SQL schema
// in README.md). Default: "visitor_sessions".
window.SUPABASE_TABLE = "visitor_sessions";

// Owner-only Agent Mode PIN (hardcoded as requested).
// Default: 2026  →  change here if you want a different PIN.
window.AGENT_PIN = "2026";

// Heartbeat interval (ms) — how often we ping Supabase with a "last active" stamp.
window.AGENT_HEARTBEAT_MS = 45000;        // 45 seconds

// Inactivity timeout (ms) — if no heartbeat for this long, mark auto-closed.
window.AGENT_INACTIVITY_MS = 10 * 60 * 1000;  // 10 minutes
