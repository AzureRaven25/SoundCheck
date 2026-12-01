-- A video with no clear match is retried once a day (up to 3 times), not straight away: it was holding the queue's
-- front while new requests waited.
alter table private.video_timing_requests add column tried_at timestamptz;

create or replace function public.video_timing_queue(p_limit integer)
returns table (track_id uuid, video_id text, title text, artist_credit text, duration_ms integer, requested boolean)
language sql stable security definer set search_path = ''
as $$
  (select r.track_id, r.video_id, t.title, t.artist_credit, t.duration_ms, true
     from private.video_timing_requests r join public.tracks t on t.id = r.track_id
    where r.done_at is null and r.attempts < 3 and (r.tried_at is null or r.tried_at < now() - interval '1 day')
    order by r.attempts, r.requested_at desc limit greatest(p_limit, 1))
  union all
  (select v.track_id, v.video_id, t.title, t.artist_credit, t.duration_ms, false
     from public.song_videos v join public.tracks t on t.id = v.track_id
    where v.kind = 'karaoke'
      and not exists (select 1 from public.video_timing x where x.track_id = v.track_id and x.video_id = v.video_id)
      and not exists (select 1 from private.video_timing_requests r where r.track_id = v.track_id and r.video_id = v.video_id)
    order by t.popularity desc nulls last, v.quality desc limit greatest(p_limit, 1))
$$;

create or replace function public.video_timing_done(p_track_id uuid, p_video_id text, p_error text default null)
returns void
language sql security definer set search_path = ''
as $$
  insert into private.video_timing_requests (track_id, video_id, attempts, last_error, done_at, tried_at)
  values (p_track_id, p_video_id, 1, p_error, case when p_error is null then now() end, now())
  on conflict (track_id, video_id) do update set attempts = private.video_timing_requests.attempts + 1,
    last_error = excluded.last_error, done_at = excluded.done_at, tried_at = now()
$$;
