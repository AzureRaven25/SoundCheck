# karaoke-pipeline

Offline processing that turns audio files **you own** into karaoke song bundles. This is Phase 0, spike 1 in [docs/PLAN.md](../../docs/PLAN.md).

## Setup (macOS, Apple Silicon)

```bash
brew install uv ffmpeg
cd services/pipeline
uv sync
```

## Usage

```bash
uv run karaoke-pipeline process ~/Music/karaoke-test -o library
```

Arguments:
- The input can be one file or a folder (searched recursively). Supported formats: MP3, FLAC, M4A/ALAC, WAV, AIFF, OGG, Opus.
- Title, artist and album come from the file's tags, falling back to `Artist - Title.ext` filenames. Tag your files properly (for example with MusicBrainz Picard) so the lyrics lookup finds them.
- Songs that already have a bundle are skipped. Use `--force` to reprocess them.
- Options: `--model htdemucs_ft` (about 4x slower, slightly cleaner separation), `--crepe-model tiny` (faster, rougher pitch), `--skip-lyrics`.

The first run downloads the HTDemucs weights (about 80 MB) from Meta's servers.

## Output: one folder per song

| File | What it is | Used for |
|---|---|---|
| `original.<ext>` | Byte-for-byte copy of the input | **Original mode** (exactly as released) |
| `instrumental.m4a` | Everything except the vocals (AAC 256k) | **Karaoke mode** |
| `vocals.m4a` | Isolated vocals | **Guide-vocal slider** |
| `melody.json` | 10 ms pitch contour (MIDI, `null` = silent) and a note list `{start, end, pitch}` | Scoring and the on-screen pitch bar |
| `lyrics.json` | Synced lines `{start, end, text}` from LRCLIB | Lyrics display |
| `meta.json` | Title/artist, key, tempo, vocal range (`low`/`high` = 5th–95th percentile MIDI note), per-step timings | Library, key suggestions |

## Performance (M5, 32 GB)

On a 9-second synthetic test clip: separation took about 6 s and pitch tracking about 6 s, both on the Apple GPU (MPS). Expect roughly 1–2 minutes per 4-minute song. Pitch tracking on the CPU is about 14x slower, which is why the GPU is the default.

## What to judge with real songs

1. **Separation:** does `instrumental.m4a` still have vocal bleed, especially reverb tails and backing vocals?
2. **Melody:** do the notes in `melody.json` match the sung melody? Known artifact: big pitch jumps and fade-outs can leave short stray notes.
3. **Lyrics:** do LRCLIB's line timings line up with the vocals? Timing is line-level for now; word-level alignment (WhisperX) is the next step.

## Tests

```bash
uv run pytest
```

## Cloud worker (SoundCheck M4)

`karaoke-pipeline worker` consumes the Supabase `audio_processing` queue. For each upload it:
1. downloads the original from Storage;
2. separates the stems (HTDemucs);
3. extracts the melody (CREPE), then splits repeated notes at vocal onsets;
4. word-aligns the lyrics (torchaudio MMS forced aligner on the vocal stem, line by line);
5. detects key and tempo;
6. uploads the stems and pitch contour to `audio/<owner>/<track>/<asset>/`;
7. writes the `audio_assets` stems, `karaoke_analysis` and word-timed `lyrics` rows.

It needs only `SUPABASE_URL` + `SUPABASE_SECRET_KEY` (service-role RPCs, no DB password). A 27 s song processes in about 19 s on an M5.

```bash
SUPABASE_URL=... SUPABASE_SECRET_KEY=... uv run karaoke-pipeline worker      # loop
uv run karaoke-pipeline worker --once                                        # one job
```

Deploy on a GPU host with the `Dockerfile`, or to Modal with `modal_app.py`, which scales to zero.

Tests:
- `uv run pytest`: unit tests, plus a macOS-only end-to-end run on a sung TTS test song with separation SI-SDR > 12 dB and word alignment.
- `tests/test_worker_e2e.py`: upload → worker → assets, against the local Supabase stack.

## Karaoke video timing (`sync-videos`)

Lines each karaoke video on YouTube up with the song's studio recording by their sound, so the Stage's lyrics (timed
to the studio recording) fit it exactly:

```bash
SUPABASE_URL=... SUPABASE_SECRET_KEY=... uv run karaoke-pipeline sync-videos          # the queue, then stop
uv run karaoke-pipeline sync-videos --loop                                              # keep checking
```

It works through `video_timing_queue` (videos the Stage asked about first, then popular songs), fetches both
soundtracks with yt-dlp into a temporary folder, matches them over the whole song (chroma + onsets + loudness, in
30 s sections, so a title card, a cut intro, another key or a slightly different tempo is measured) and writes only
the offset to `video_timing`. The audio is deleted as soon as it's analysed. Run it on a home connection: YouTube
refuses most cloud servers.

`find-videos` finds the YouTube videos themselves for the most popular songs nobody has searched yet (yt-dlp search,
no Data API quota; the `youtube` function checks, ranks and stores them, 1 API unit per 50 videos):
`uv run karaoke-pipeline find-videos --limit 20`.

Both run every 30 minutes on GitHub Actions (`.github/workflows/videos.yml`; repository secret `SUPABASE_SECRET_KEY`).
YouTube's bot check blocks downloads from GitHub's servers for guests, so lining up there needs the `YT_COOKIES`
secret: a cookies.txt export from a YouTube session (best a spare Google account, since heavy downloading can get it
flagged). Export it from a private browser window signed in to YouTube, then close that window so YouTube doesn't
replace the session, and store it with `gh secret set YT_COOKIES < cookies.txt` (then delete the file). When the
session expires, the runs log "YouTube is blocking downloads" and only the search part keeps working until it's
replaced. Locally, `YT_COOKIES_FILE=<path>` does the same.

Optional, instead (no cookies needed on a home connection), to line videos up every 10 minutes while a Mac is awake: `scripts/install-sync-agent.sh` (remove with
`--uninstall`). A download YouTube refuses (bot check, 403, 429) isn't counted as a try, and a clear block ends the run. The
background job can't use the Supabase CLI's login, so give it the service key once, in a file only you can read:

```bash
umask 077; supabase projects api-keys --project-ref ppmzqjrfcbemzzbwicrd -o json | python3 -c "import json,sys; print('SUPABASE_SECRET_KEY=' + next(k['api_key'] for k in json.load(sys.stdin) if k.get('name')=='service_role'))" > ~/Library/Application\ Support/SoundCheck/service.env
```

