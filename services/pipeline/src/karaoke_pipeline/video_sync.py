"""Line karaoke videos up with the studio recording by their sound, so the Stage's lyrics fit them exactly.

    karaoke-pipeline sync-videos            # work through the queue (Stage requests first), then stop
    karaoke-pipeline sync-videos --loop     # keep going, checking for new requests

For each karaoke video it fetches the audio of that video and of the song's studio recording on YouTube, matches the
two over the whole song (chroma + onsets + loudness, so a title card, a cut intro or a slightly different tempo is
measured, not guessed) and saves only the offset (`video_timing`). The audio is analysed in a temporary folder and
deleted straight away: nothing is kept, uploaded or played to anyone.

Runs on a home connection (YouTube refuses most cloud servers). Needs SUPABASE_URL + SUPABASE_SECRET_KEY.
"""

from __future__ import annotations

import os
import subprocess
import tempfile
import time
from dataclasses import dataclass
from pathlib import Path

import numpy as np

SR = 22050
HOP = 1024                 # 46 ms frames
HOP_S = HOP / SR
MAX_LAG_S = 60.0           # karaoke title cards run to ~45 s; a cut intro makes the lag negative
MIN_CONFIDENCE = 0.12


# ---------- signal ----------

def decode(path: Path) -> np.ndarray:
    """Mono float32 at SR via ffmpeg (any container yt-dlp gives us)."""
    out = subprocess.run(["ffmpeg", "-v", "error", "-i", str(path), "-ac", "1", "-ar", str(SR), "-f", "f32le", "-"],
                         check=True, capture_output=True).stdout
    return np.frombuffer(out, dtype=np.float32).copy()


def features(y: np.ndarray) -> np.ndarray:
    """(frames, 14): 12 log-chroma (unit length), onset strength, loudness (dB). Shared between a mix and its
    instrumental: the chords, the beat and the song's dynamics, not the vocal."""
    import librosa

    S = np.abs(librosa.stft(y, n_fft=4096, hop_length=HOP)) ** 2
    chroma = librosa.feature.chroma_stft(S=S, sr=SR, hop_length=HOP, n_fft=4096, tuning=0.0)
    chroma = np.log1p(100 * chroma / (chroma.sum(axis=0, keepdims=True) + 1e-9))
    chroma /= np.linalg.norm(chroma, axis=0, keepdims=True) + 1e-9
    onset = librosa.onset.onset_strength(S=librosa.power_to_db(S), sr=SR, hop_length=HOP)
    loud = 10 * np.log10(S.sum(axis=0) + 1e-10)
    n = min(chroma.shape[1], onset.shape[0], loud.shape[0])
    return np.vstack([chroma[:, :n], np.log1p(onset[:n])[None], np.maximum(loud[:n], loud.max() - 80)[None]]).T.astype(np.float32)


def _z(f: np.ndarray) -> np.ndarray:
    return (f - f.mean(axis=0)) / (f.std(axis=0) + 1e-6)


def correlate(ref: np.ndarray, cand: np.ndarray, max_lag: int) -> tuple[np.ndarray, np.ndarray]:
    """Mean per-frame dot product of z-scored features for every lag (cand frame = ref frame + lag), via FFT.
    Returns (lags, scores); scores ~0 for unrelated sound and ~1 for identical."""
    a, b = _z(ref), _z(cand)
    n = 1 << int(np.ceil(np.log2(len(a) + len(b))))
    acc = np.zeros(n)
    for d in range(a.shape[1]):
        acc += np.fft.irfft(np.conj(np.fft.rfft(a[:, d], n)) * np.fft.rfft(b[:, d], n), n)
    ones_a, ones_b = np.ones(len(a)), np.ones(len(b))
    overlap = np.fft.irfft(np.conj(np.fft.rfft(ones_a, n)) * np.fft.rfft(ones_b, n), n)
    lags = np.arange(-max_lag, max_lag + 1)
    idx = lags % n
    ov = np.maximum(overlap[idx], 1.0)
    scores = acc[idx] / ov / a.shape[1]
    scores[ov < 0.5 * min(len(a), len(b))] = -1.0     # too little overlap to trust
    return lags, scores


def best_peak(lags: np.ndarray, scores: np.ndarray, apart: int) -> tuple[int, float, float]:
    """(lag, score, confidence): confidence is how far the best peak beats the best one `apart` frames away."""
    i = int(np.argmax(scores))
    far = np.abs(lags - lags[i]) >= apart
    rival = float(scores[far].max()) if far.any() else 0.0
    best = float(scores[i])
    return int(lags[i]), best, (best - rival) / max(best, 1e-6)


@dataclass
class Alignment:
    offset_s: float          # cand time − ref time where the singing starts
    score: float
    confidence: float
    drift_pct: float         # cand runs this much slower (+) or faster (−) than ref
    semitones: int           # cand is transposed by this much


def align(ref: np.ndarray, cand: np.ndarray, at_s: float = 0.0) -> Alignment:
    """Align a karaoke track's features to the studio recording's. `at_s`: ref time to report the offset at (where the
    first line is sung), so a re-recording that drifts is right where it matters most."""
    max_lag = int(MAX_LAG_S / HOP_S)
    best: tuple[int, float, float, int] | None = None
    for semi in (0, -1, 1, -2, 2):                       # a karaoke version in another key: rotate its chroma
        c = cand.copy()
        if semi:
            c[:, :12] = np.roll(cand[:, :12], -semi, axis=1)
        lags, scores = correlate(ref, c, max_lag)
        lag, score, conf = best_peak(lags, scores, apart=int(1.0 / HOP_S))
        if best is None or score > best[1] + 0.02:
            best = (lag, score, conf, semi)
        if semi == 0 and conf > 0.3:
            break
    assert best is not None
    lag0, score, conf, semi = best
    c = cand.copy()
    if semi:
        c[:, :12] = np.roll(cand[:, :12], -semi, axis=1)

    # local offsets along the song (30 s windows, ±3 s around the global lag): a tempo difference shows as a slope
    win, step, slack = int(30 / HOP_S), int(15 / HOP_S), int(3 / HOP_S)
    pts: list[tuple[float, float, float]] = []
    for s in range(0, max(1, len(ref) - win), step):
        r = ref[s:s + win]
        lo = s + lag0 - slack
        if lo < 0 or lo + win + 2 * slack > len(c):
            continue
        lags, scores = correlate(r, c[lo:lo + win + 2 * slack], 2 * slack)
        keep = (lags >= 0) & (lags <= 2 * slack)
        l, sc, cf = best_peak(lags[keep], scores[keep], apart=int(0.5 / HOP_S))
        if cf > 0.05:
            pts.append(((s + win / 2) * HOP_S, (lo + l - s) * HOP_S, cf))
    offset, drift = lag0 * HOP_S, 0.0
    if len(pts) >= 3:
        t = np.array([p[0] for p in pts]); o = np.array([p[1] for p in pts]); w = np.array([p[2] for p in pts])
        slope, icpt = np.polyfit(t, o, 1, w=w)
        resid = np.abs(o - (slope * t + icpt))
        if np.median(resid) < 0.15:                      # a clean line: trust it
            drift, offset = float(slope * 100), float(slope * at_s + icpt)
    # refine to the nearest frame pair around `at_s` would add little: frames are 46 ms, singers hear ~50 ms
    return Alignment(offset_s=round(offset, 2), score=round(score, 3), confidence=round(conf, 3), drift_pct=round(drift, 3), semitones=semi)


# ---------- YouTube audio (temporary) ----------

def fetch_audio(video_id: str, folder: Path) -> Path:
    import yt_dlp

    opts = {"format": "bestaudio/best", "outtmpl": str(folder / f"{video_id}.%(ext)s"), "quiet": True, "no_warnings": True,
            "noplaylist": True, "retries": 3, "socket_timeout": 30, "noprogress": True}
    if os.environ.get("YT_COOKIES_FILE"):          # a signed-in session, where YouTube's bot check blocks guests
        opts["cookiefile"] = os.environ["YT_COOKIES_FILE"]
    with yt_dlp.YoutubeDL(opts) as ydl:
        info = ydl.extract_info(f"https://www.youtube.com/watch?v={video_id}", download=True)
        return Path(ydl.prepare_filename(info))


# ---------- worker ----------

def _first_line_s(sb, track_id: str) -> float:
    try:
        res = sb.invoke("fetch-lyrics", {"track_id": track_id})
        starts = [l["start"] for l in res.get("lines", []) if l.get("start") is not None and str(l.get("text", "")).strip()]
        return float(starts[0]) if starts else 20.0
    except Exception:
        return 20.0


def _references(sb, track_id: str, duration_ms: int | None) -> list[tuple[str, float]]:
    """Studio recordings on YouTube (what the lyrics are timed to) with their offsets, best first: the artist's Topic
    upload if there is one, then originals whose length matches the song."""
    rows = sb.select("song_videos", {"select": "video_id,channel,duration_s,quality", "track_id": f"eq.{track_id}", "kind": "eq.original"})
    song_s = duration_ms / 1000 if duration_ms else None
    rows = [r for r in rows if song_s is None or r.get("duration_s") is None or abs(r["duration_s"] - song_s) <= 3]
    rows.sort(key=lambda r: (not str(r.get("channel", "")).endswith(" - Topic"), -(r.get("quality") or 0)))
    out = []
    for r in rows[:2]:
        if str(r.get("channel", "")).endswith(" - Topic"):
            out.append((r["video_id"], 0.0))
            continue
        known = sb.select("video_timing", {"select": "offset_ms", "track_id": f"eq.{track_id}", "video_id": f"eq.{r['video_id']}"})
        out.append((r["video_id"], known[0]["offset_ms"] / 1000 if known else 0.0))
    return out


def _feat(vid: str, cache: dict[str, np.ndarray]) -> np.ndarray:
    if vid not in cache:
        with tempfile.TemporaryDirectory(prefix="soundcheck-sync-") as tmp:
            p = fetch_audio(vid, Path(tmp))
            cache[vid] = features(decode(p))
            p.unlink(missing_ok=True)                    # analysed: the audio itself is not kept
    return cache[vid]


def sync_one(sb, item: dict, cache: dict[str, np.ndarray]) -> str:
    track, vid = item["track_id"], item["video_id"]
    refs = _references(sb, track, item.get("duration_ms"))
    if not refs:
        raise RuntimeError("no studio recording on YouTube to match against")
    first = _first_line_s(sb, track)
    best: tuple[Alignment, str, float] | None = None
    for ref_id, ref_off in refs:                         # a second reference when the first gives no clear match
        a = align(_feat(ref_id, cache), _feat(vid, cache), at_s=max(0.0, first + ref_off))
        if best is None or a.score > best[0].score:
            best = (a, ref_id, ref_off)
        if a.confidence >= MIN_CONFIDENCE and a.score >= 0.2:
            break
    assert best is not None
    a, ref_id, ref_off = best
    if a.confidence < MIN_CONFIDENCE or a.score < 0.2:
        raise RuntimeError(f"no clear match (score {a.score}, confidence {a.confidence})")
    offset_ms = int(round((ref_off + a.offset_s) * 1000))
    sb.insert("video_timing", {"track_id": track, "video_id": vid, "offset_ms": offset_ms, "confidence": a.confidence,
                               "ref_video_id": ref_id, "drift_pct": a.drift_pct,
                               "measured_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}, upsert_on="track_id,video_id")
    return f"{offset_ms / 1000:+.2f} s (score {a.score}, confidence {a.confidence}, drift {a.drift_pct}%, key {a.semitones:+d})"


def youtube_blocked(msg: str) -> bool:
    """YouTube refused this connection (bot check, rate limit, 403), as opposed to a problem with the video itself."""
    return any(s in msg for s in ("not a bot", "HTTP Error 403", "HTTP Error 429", "Too Many Requests",
                                  "Requested format is not available"))   # what a failed JS challenge looks like


def run(loop: bool = False, limit: int | None = None, pause_s: float = 4.0) -> int:
    from .worker import Supabase

    url, key = os.environ.get("SUPABASE_URL"), os.environ.get("SUPABASE_SECRET_KEY")
    if not url or not key:
        raise SystemExit("SUPABASE_URL and SUPABASE_SECRET_KEY must be set")
    sb = Supabase(url, key)
    done = blocked = 0
    while True:
        batch = sb.rpc("video_timing_queue", {"p_limit": 10}) or []
        seen: set[tuple[str, str]] = set()
        batch = [b for b in batch if (b["track_id"], b["video_id"]) not in seen and not seen.add((b["track_id"], b["video_id"]))]
        if not batch:
            if not loop:
                break
            time.sleep(60)
            continue
        cache: dict[str, np.ndarray] = {}
        for item in batch:
            label = f"{item['artist_credit']} – {item['title']} [{item['video_id']}]"
            try:
                print(f"{label}: {sync_one(sb, item, cache)}", flush=True)
                sb.rpc("video_timing_done", {"p_track_id": item["track_id"], "p_video_id": item["video_id"], "p_error": None})
                blocked = 0
            except Exception as e:  # noqa: BLE001 — one bad video must not stop the batch
                msg = str(e).splitlines()[0][:300]
                if youtube_blocked(msg):
                    # YouTube refusing this connection says nothing about the video: don't count it as a try, and
                    # stop once it's clearly a block (bot check, rate limit, or several refusals in a row)
                    blocked += 1
                    print(f"{label}: YouTube refused the download, will try again later", flush=True)
                    if "not a bot" in msg or "429" in msg or blocked >= 3:
                        print("YouTube is blocking downloads from this connection; stopping this run", flush=True)
                        return done
                    continue
                print(f"{label}: skipped ({msg})", flush=True)
                sb.rpc("video_timing_done", {"p_track_id": item["track_id"], "p_video_id": item["video_id"], "p_error": msg})
            done += 1
            if limit and done >= limit:
                return done
            time.sleep(pause_s)                            # gentle on YouTube
    return done


# ---------- finding the videos (no API quota) ----------

def search_youtube(query: str, n: int = 10) -> list[dict]:
    """YouTube search results (id, title, channel) via yt-dlp, without downloading anything."""
    import yt_dlp

    with yt_dlp.YoutubeDL({"quiet": True, "no_warnings": True, "extract_flat": True, "noprogress": True}) as ydl:
        res = ydl.extract_info(f"ytsearch{n}:{query}", download=False) or {}
    out = []
    for e in res.get("entries") or []:
        vid = e.get("id")
        if vid and len(vid) == 11:
            out.append({"id": vid, "title": e.get("title") or "", "channel": e.get("channel") or e.get("uploader") or ""})
    return out


def find_videos(limit: int = 20, pause_s: float = 2.0) -> int:
    """Search YouTube for the most popular songs nobody has searched yet (originals, karaoke versions and official
    instrumentals) and hand the results to the `youtube` function, which checks, ranks and stores them."""
    from .worker import Supabase

    url, key = os.environ.get("SUPABASE_URL"), os.environ.get("SUPABASE_SECRET_KEY")
    if not url or not key:
        raise SystemExit("SUPABASE_URL and SUPABASE_SECRET_KEY must be set")
    sb = Supabase(url, key)
    songs = sb.rpc("youtube_crawl_candidates", {"p_limit": limit}) or []
    done = 0
    for i in range(0, len(songs), 5):
        batch = []
        for s in songs[i:i + 5]:
            name = f"{s['artist_credit']} {s['title']}"
            found: list[dict] = []
            try:
                for q in (f"{name} audio", f"{name} instrumental karaoke", f"{name} official instrumental"):
                    found += search_youtube(q, 10)
                    time.sleep(pause_s)
            except Exception as e:  # noqa: BLE001
                print(f"{name}: search failed ({str(e).splitlines()[0][:200]})", flush=True)
                continue
            batch.append({"track_id": s["id"], "videos": found})
        if batch:
            res = sb.invoke("youtube", {"action": "ingest", "songs": batch})
            done += res.get("songs", 0)
            print(f"stored {res.get('stored', 0)} videos for {res.get('songs', 0)} songs: "
                  + ", ".join(f"{s['artist_credit']} – {s['title']}" for s in songs[i:i + 5]), flush=True)
    return done
