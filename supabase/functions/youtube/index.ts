/**
 * YouTube for listening and singing (research.md §3): videos for YouTube's official embedded player.
 *
 *   POST { track_id }  → { configured, videos: [{ id, title, channel }] }   (originals, for listening)
 *   POST { track_id, action: 'stage' } → { configured, songS, originals: RankedVideo[], karaoke: RankedVideo[], quotaExhausted? }
 *
 * Reads the shared song_videos table first (filled ahead of time by the hourly youtube-crawl, and by links singers
 * share); only a song nobody has looked up yet costs a search (2 searches + 1 details call ≈ 201 units, counted in
 * the quota ledger). Needs YOUTUBE_API_KEY (server-side). Audio is never separated or downloaded: YouTube's
 * developer policies restrict that, so YouTube is listen and sing-along only.
 */
import { createClient } from 'npm:@supabase/supabase-js@2.119.0';
import { adminClient, handle, json } from '../_shared/runtime.ts';
import { addOfficialInstrumental, dailyUnits, QuotaExhausted, searchAndStore, storedVideos, storeFound } from '../_shared/youtube_api.ts';
import type { RankedVideo } from '../_shared/youtube_rank.ts';

/** Stored videos, or a live search when the song has none (null when the day's quota is used up). */
async function videosFor(trackId: string, key: string): Promise<{ songS: number | null; originals: RankedVideo[]; karaoke: RankedVideo[] } | null | 'missing'> {
  const { data: t } = await adminClient().from('tracks').select('id, title, artist_credit, duration_ms').eq('id', trackId).maybeSingle();
  if (!t) return 'missing';
  const songS = t.duration_ms ? Math.round(t.duration_ms / 1000) : null;
  const stored = await storedVideos(t);
  if (stored && key && !stored.karaoke.some((k) => k.sameMaster)) {
    // searched before official instrumentals were looked for by name: look once now (they need no lining up)
    try {
      if (await addOfficialInstrumental(t, key, dailyUnits())) return { songS, ...((await storedVideos(t)) ?? stored) };
    } catch (e) { if (!(e instanceof QuotaExhausted)) console.error(e); }
  }
  if (stored) return { songS, ...stored };
  if (!key) return null;   // no API key: only videos found earlier (or shared by singers)
  try {
    return { songS, ...(await searchAndStore(t, key, dailyUnits())) };
  } catch (e) {
    if (e instanceof QuotaExhausted) return null;
    throw e;
  }
}

async function stage(trackId: string, key: string) {
  const v = await videosFor(trackId, key);
  if (v === 'missing') return json({ error: 'song not found' }, 404);
  if (!v) return json({ configured: !!key, songS: null, originals: [], karaoke: [], quotaExhausted: !!key });
  return json({ configured: !!key, ...v });
}

/** True when `token` is a service-role key: it may call a function only the service role can execute. */
async function isServiceRole(token: string): Promise<boolean> {
  if (!token) return false;
  const client = createClient(Deno.env.get('SUPABASE_URL')!, token, { auth: { persistSession: false, autoRefreshToken: false } });
  const { error } = await client.rpc('youtube_query_version', { p_track_id: '00000000-0000-0000-0000-000000000000' });
  return !error;
}

/**
 * POST { action: 'ingest', songs: [{ track_id, videos: [{ id, title, channel }] }] } (service role only): videos the
 * sync worker found by searching YouTube itself (services/pipeline find-videos). Checked with videos.list (1 unit per
 * 50: length, embeddable), ranked like any search, stored. → { songs, stored }
 */
async function ingest(body: Record<string, unknown>, key: string) {
  const songs = Array.isArray(body.songs) ? body.songs.slice(0, 25) as { track_id?: unknown; videos?: unknown }[] : [];
  const db = adminClient();
  let stored = 0, done = 0;
  for (const s of songs) {
    const trackId = String(s.track_id ?? '');
    if (!/^[0-9a-f-]{36}$/.test(trackId) || !Array.isArray(s.videos)) continue;
    const videos = (s.videos as { id?: unknown; title?: unknown; channel?: unknown }[])
      .filter((v) => typeof v.id === 'string' && /^[A-Za-z0-9_-]{11}$/.test(v.id)).slice(0, 40)
      .map((v) => ({ id: v.id as string, title: String(v.title ?? ''), channel: String(v.channel ?? '') }));
    const { data: t } = await db.from('tracks').select('id, title, artist_credit, duration_ms').eq('id', trackId).maybeSingle();
    if (!t) continue;
    const ranked = await storeFound(t, videos, key, dailyUnits());
    stored += ranked.originals.length + ranked.karaoke.length;
    done++;
  }
  return json({ songs: done, stored });
}

Deno.serve((req) => handle(req, async (body) => {
  const key = Deno.env.get('YOUTUBE_API_KEY');
  if (body.action === 'ingest') {
    const token = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '');
    if (!(await isServiceRole(token))) return json({ error: 'forbidden' }, 403);
    if (!key) return json({ error: 'YOUTUBE_API_KEY not set' }, 503);
    try { return await ingest(body, key); } catch (e) {
      if (e instanceof QuotaExhausted) return json({ error: 'quota' }, 429);
      throw e;
    }
  }
  const trackId = String(body.track_id ?? '');
  if (!/^[0-9a-f-]{36}$/.test(trackId)) return json({ error: 'track_id required' }, 400);
  if (body.action === 'stage') return stage(trackId, key ?? '');
  if (!key) return json({ configured: false, videos: [], originals: [], karaoke: [] });

  const v = await videosFor(trackId, key);
  if (v === 'missing') return json({ error: 'song not found' }, 404);
  const videos = (v?.originals ?? []).map((o) => ({ id: o.id, title: o.title, channel: o.channel }));
  if (videos[0]) {
    await adminClient().from('track_sources').upsert({
      track_id: trackId, provider: 'youtube', external_id: videos[0].id, url: `https://www.youtube.com/watch?v=${videos[0].id}`, karaoke_ok: false,
    }, { onConflict: 'provider,external_id' });
  }
  return json({ configured: true, videos, ...(v ? {} : { quotaExhausted: true }) });
}));
