-- Video timing measured from the audio itself (services/pipeline `sync-videos`): the worker matches each karaoke
-- video's whole soundtrack against the studio recording's and keeps only the resulting offset. Audio is never stored.
-- These offsets are authoritative: video_offsets prefers them over singers' mic checks and nudges.

create table public.video_timing (
  track_id    uuid not null references public.tracks(id) on delete cascade,
  video_id    text not null check (video_id ~ '^[A-Za-z0-9_-]{11}$'),
  offset_ms   integer not null check (offset_ms between -300000 and 300000),
  -- how clearly the best alignment beat the next one (0–1), the reference video it was matched against, and the
  -- tempo difference (a re-recording 1% slow drifts 1 s per 100 s; the offset is taken where the singing starts)
  confidence  real not null,
  ref_video_id text,
  drift_pct   real,
  measured_at timestamptz not null default now(),
  primary key (track_id, video_id)
);
alter table public.video_timing enable row level security;
create policy "video timing is public" on public.video_timing for select to anon, authenticated using (true);
-- writes: service role only (the worker), no policy for anyone else

-- videos waiting for the worker (queued by the Stage when a karaoke version's timing isn't known)
create table private.video_timing_requests (
  track_id     uuid not null references public.tracks(id) on delete cascade,
  video_id     text not null check (video_id ~ '^[A-Za-z0-9_-]{11}$'),
  requested_at timestamptz not null default now(),
  attempts     smallint not null default 0,
  last_error   text,
  done_at      timestamptz,
  primary key (track_id, video_id)
);

create or replace function public.request_video_timing(p_track_id uuid, p_video_id text)
returns void
language sql security definer set search_path = ''
as $$
  insert into private.video_timing_requests (track_id, video_id)
  select p_track_id, p_video_id
   where p_video_id ~ '^[A-Za-z0-9_-]{11}$'
     and exists (select 1 from public.song_videos v where v.track_id = p_track_id and v.video_id = p_video_id)
     and not exists (select 1 from public.video_timing t where t.track_id = p_track_id and t.video_id = p_video_id)
     and (select count(*) from private.video_timing_requests r where r.requested_at > now() - interval '1 minute') < 60
  on conflict (track_id, video_id) do update set requested_at = now()
    where private.video_timing_requests.done_at is null
$$;
grant execute on function public.request_video_timing(uuid, text) to anon, authenticated;

-- the worker's queue: requested first (newest first), then popular songs' unmeasured karaoke videos
create or replace function public.video_timing_queue(p_limit integer)
returns table (track_id uuid, video_id text, title text, artist_credit text, duration_ms integer, requested boolean)
language sql stable security definer set search_path = ''
as $$
  (select r.track_id, r.video_id, t.title, t.artist_credit, t.duration_ms, true
     from private.video_timing_requests r join public.tracks t on t.id = r.track_id
    where r.done_at is null and r.attempts < 3
    order by r.requested_at desc limit greatest(p_limit, 1))
  union all
  (select v.track_id, v.video_id, t.title, t.artist_credit, t.duration_ms, false
     from public.song_videos v join public.tracks t on t.id = v.track_id
    where v.kind = 'karaoke'
      and not exists (select 1 from public.video_timing x where x.track_id = v.track_id and x.video_id = v.video_id)
      and not exists (select 1 from private.video_timing_requests r where r.track_id = v.track_id and r.video_id = v.video_id
                      and (r.done_at is null or r.attempts >= 3))
    order by t.popularity desc nulls last, v.quality desc limit greatest(p_limit, 1))
$$;

create or replace function public.video_timing_done(p_track_id uuid, p_video_id text, p_error text default null)
returns void
language sql security definer set search_path = ''
as $$
  insert into private.video_timing_requests (track_id, video_id, attempts, last_error, done_at)
  values (p_track_id, p_video_id, 1, p_error, case when p_error is null then now() end)
  on conflict (track_id, video_id) do update set attempts = private.video_timing_requests.attempts + 1,
    last_error = excluded.last_error, done_at = excluded.done_at
$$;
revoke all on function public.video_timing_queue(integer) from public, anon, authenticated;
revoke all on function public.video_timing_done(uuid, text, text) from public, anon, authenticated;
grant execute on function public.video_timing_queue(integer) to service_role;
grant execute on function public.video_timing_done(uuid, text, text) to service_role;

-- offsets: audio-measured first (reported as 1,000 measurements so clients treat it as settled), then singers'
create or replace function public.video_offsets(p_track_id uuid)
returns table (video_id text, offset_ms integer, votes integer, measured integer)
language sql stable security definer set search_path = ''
as $$
  select t.video_id, t.offset_ms, 1000, 1000 from public.video_timing t where t.track_id = p_track_id
  union all
  select v.video_id,
         case when count(*) filter (where v.measured) > 0
                   and count(*) filter (where not v.measured) <= 2 * count(*) filter (where v.measured)
              then (percentile_disc(0.5) within group (order by v.offset_ms) filter (where v.measured))::integer
              else (percentile_disc(0.5) within group (order by v.offset_ms))::integer end,
         count(*)::integer,
         (count(*) filter (where v.measured))::integer
    from public.video_sync v
   where v.track_id = p_track_id
     and not exists (select 1 from public.video_timing t where t.track_id = p_track_id and t.video_id = v.video_id)
   group by v.video_id
$$;
