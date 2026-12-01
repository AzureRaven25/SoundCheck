-- youtube_crawl_candidates took 11–18 s (an anti-join that re-scanned song_videos for each of 100k popular songs), so
-- PostgREST timed out. Same result, two cheap parts: songs searched with older rules (a small set), then the most
-- popular never-searched songs walked down the popularity index until enough are found.
create or replace function public.youtube_crawl_candidates(p_limit integer)
returns table (id uuid, title text, artist_credit text, duration_ms integer)
language sql stable security definer set search_path = ''
as $$
  (select t.id, t.title, t.artist_credit, t.duration_ms
     from private.youtube_searched s join public.tracks t on t.id = s.track_id
    where s.query_version < 3
    order by t.popularity desc, t.id
    limit least(greatest(p_limit, 1), 100))
  union all
  (select t.id, t.title, t.artist_credit, t.duration_ms
     from public.tracks t
    where t.popularity > 0 and length(t.title) > 0 and t.artist_credit not ilike 'unknown%'
      and not exists (select 1 from private.youtube_searched s where s.track_id = t.id)
      and not exists (select 1 from public.song_videos v where v.track_id = t.id and v.source = 'user')
    order by t.popularity desc, t.id
    limit least(greatest(p_limit, 1), 100))
  limit least(greatest(p_limit, 1), 100)
$$;
