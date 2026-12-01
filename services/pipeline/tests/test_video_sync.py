"""Aligning a karaoke track to the studio recording by sound (video_sync.align), on synthetic songs."""

import numpy as np

from karaoke_pipeline.video_sync import SR, align, features

CHORDS = [[60, 64, 67], [57, 60, 64], [65, 69, 72], [67, 71, 74], [62, 65, 69], [64, 67, 71]]


def hz(m):
    return 440 * 2 ** ((m - 69) / 12)


def song(seconds, vocal, seed=7, tempo=1.0, semis=0, title_card=0.0, cut=0.0):
    """Chords from a fixed random progression with a section change, clicks on the beat, optional melody.
    `tempo` < 1 plays slower; `title_card` adds silence before; `cut` drops the first seconds of the song."""
    rng = np.random.default_rng(seed)
    prog = [CHORDS[i] for i in rng.integers(0, len(CHORDS), int(seconds) + 2)]
    mel = 72 + rng.integers(0, 8, int(seconds * 2) + 4)
    n = int(seconds * SR / tempo)
    t = np.arange(n) / SR * tempo + cut          # song time of each sample
    t = t[t < seconds]
    y = np.zeros(len(t))
    idx = np.minimum(t.astype(int), len(prog) - 1)
    for k in range(3):
        f = np.array([hz(prog[i][k] + semis) for i in idx])
        y += np.sin(2 * np.pi * np.cumsum(f) / SR * tempo) / 3
    beat = (t % 0.5) < 0.03
    y += beat * rng.uniform(-1, 1, len(t)) * 0.8
    y *= 0.5 + 0.5 * (np.sin(2 * np.pi * t / 23) > 0)      # dynamics: loud and quiet sections
    if vocal:
        f = np.array([hz(int(mel[min(int(x * 2), len(mel) - 1)])) for x in t])
        y += 0.4 * np.sin(2 * np.pi * np.cumsum(f) / SR)
    y = np.concatenate([np.zeros(int(title_card * SR)), y]) + rng.normal(0, 0.01, int(title_card * SR) + len(y))
    return (0.2 * y).astype(np.float32)


ORIG = features(song(120, vocal=True))


def test_title_card():
    k = features(song(120, vocal=False, seed=7, title_card=7.3))
    a = align(ORIG, k, at_s=20)
    assert abs(a.offset_s - 7.3) < 0.1 and a.confidence > 0.12


def test_shortened_intro_makes_the_lag_negative():
    k = features(song(120, vocal=False, seed=7, cut=4.0))
    a = align(ORIG, k, at_s=20)
    assert abs(a.offset_s + 4.0) < 0.1


def test_slower_rerecording_offset_where_the_singing_starts():
    # 1% slower with a 5 s title card: at song time 30 s the karaoke is at 5 + 30 / 0.99 ≈ 35.3 s
    k = features(song(120, vocal=False, seed=7, tempo=0.99, title_card=5.0))
    a = align(ORIG, k, at_s=30)
    assert abs(a.offset_s - (5.0 + 30 / 0.99 - 30)) < 0.2
    assert 0.6 < a.drift_pct < 1.4


def test_karaoke_in_another_key():
    k = features(song(120, vocal=False, seed=7, semis=-2, title_card=3.0))
    a = align(ORIG, k, at_s=20)
    assert abs(a.offset_s - 3.0) < 0.1 and a.semitones == -2
