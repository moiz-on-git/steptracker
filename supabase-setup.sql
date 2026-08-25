-- ==========================================================================
   5K Tracker — supabase-setup.sql
   ==========================================================================
   Creates the `activities` table that stores every tracking session
   (started with Start, saved when the user presses End — even if the
   session was only seconds long — and refreshed every 3 minutes while
   the session is still open).

   RUN THIS ONCE:
   1. Open https://supabase.com → your project.
   2. Left sidebar → "SQL Editor" → "New query".
   3. Paste this entire file and click "Run".
   ==========================================================================

create table if not exists public.activities (
  id               text primary key,          -- act_xxx (generated in the browser)
  device_id        text,                      -- persists in localStorage (unique devices)
  session_id       text,                      -- links to visitor_sessions.session_id
  status           text not null default 'live',  -- live | completed
  started_at       bigint not null,           -- epoch ms, Start pressed
  ended_at         bigint,                    -- epoch ms, End pressed (null while live)
  last_sync_at     bigint,                    -- epoch ms, last 3-minute refresh
  distance_m       double precision default 0,
  steps            integer default 0,
  elapsed_ms       bigint default 0,
  calories         double precision default 0,
  target_m         double precision default 0,
  goal_completed   boolean default false,     -- true when the 5K goal was reached
  pace_sec_per_km  double precision,
  route_points     jsonb,                     -- [[lat,lng], ...] sampled route
  splits           jsonb,                     -- [ms] cumulative time per km
  user_agent       text,
  created_at       timestamptz default now()
);

alter table public.activities enable row level security;

drop policy if exists "anon can read activities"   on public.activities;
drop policy if exists "anon can insert activities" on public.activities;
drop policy if exists "anon can update activities" on public.activities;
drop policy if exists "anon can delete activities" on public.activities;

create policy "anon can read activities"   on public.activities for select to anon using (true);
create policy "anon can insert activities" on public.activities for insert to anon with check (true);
create policy "anon can update activities" on public.activities for update to anon using (true) with check (true);

-- Helpful index for dashboards (most recent first).
create index if not exists activities_started_at_idx on public.activities (started_at desc);
