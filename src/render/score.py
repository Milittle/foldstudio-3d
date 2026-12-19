"""Compose background music, paper foley, voice clips, SRT subtitles and MP4 chapters.

Usage: python3 src/render/score.py planes/<slug>
"""
import json, math, sys, wave, subprocess
from pathlib import Path
import numpy as np
from scipy.signal import butter, sosfilt, resample_poly

R = 44100


def frames(t):
    return int(round(t * R))


def ts(t):
    m = round(t * 1000)
    return f'{m // 3600000:02d}:{m // 60000 % 60:02d}:{m // 1000 % 60:02d},{m % 1000:03d}'


def main(plane_dir: Path):
    lesson_path = plane_dir / 'lesson.json'
    clips_dir = plane_dir / 'clips'
    book = json.loads(lesson_path.read_text(encoding='utf8'))

    # 1. Timing pass: extend any shot shorter than its voice clip + 0.75s breathing room.
    for _, _, rows in book['chapters']:
        for row in rows:
            wav = clips_dir / f'{row[0]}.wav'
            if wav.exists():
                with wave.open(str(wav), 'rb') as w:
                    span = w.getnframes() / w.getframerate()
                row[1] = max(row[1], math.ceil((span + 0.75) * 10) / 10)
    lesson_path.write_text(json.dumps(book, ensure_ascii=False, indent=1) + '\n', encoding='utf8')

    # 2. Mix soundtrack, paper foley, and voice.
    total = sum(row[1] for _, _, rows in book['chapters'] for row in rows)
    mix = np.zeros((frames(total), 2))
    rng = np.random.default_rng(12)

    def add(t, x, pan=0.0):
        a = frames(t)
        if a >= len(mix):
            return
        x = x[: len(mix) - a]
        mix[a : a + len(x)] += x[:, None] * np.array([1 - pan, 1 + pan])[None, :]

    def key(t, n, amp=0.014, span=1.75, pan=0.0):
        x = np.arange(frames(span)) / R
        w = x * (2 * np.pi * 440 * 2 ** ((n - 69) / 12))
        y = np.sin(w) + 0.23 * np.sin(2.001 * w) * np.exp(-4 * x) + 0.11 * np.sin(w * 3.01) * np.exp(-7 * x)
        y *= amp * (1 - np.exp(-x * 130)) * np.exp(-5 * x / span)
        add(t, y * 0.58, pan)
        add(t + 0.218, y * 0.09, -pan)

    def paper(t, span):
        x = np.arange(frames(span)) / R
        rough = sosfilt(butter(2, [1500, 8400], btype='band', fs=R, output='sos'), rng.normal(size=len(x)))
        y = (np.sin(np.pi * x / span) ** 2) * rough * (0.6 + 0.24 * np.sin(44 * x) + 0.16 * np.sin(81 * x))
        add(t, 0.014 * y, 0.2)
        add(t + span * 0.85, 0.016 * rough * np.exp(-x * 27), -0.1)

    chords = [[50, 57, 61, 66, 69], [47, 54, 62, 66, 69], [43, 50, 59, 62, 69], [45, 52, 59, 61, 64]]
    for i, start in enumerate(np.arange(0, max(0, total - 3), 3.2)):
        chord = chords[i % 4]
        for j, k in enumerate([0, 2, 3, 1, 4]):
            if j in (1, 4) and i % 3 == 1:
                continue
            key(start + [0, 0.4, 0.8, 1.6, 2.4][j], chord[k], 0.018 if j == 0 else 0.009, 3.15 if j == 0 else 2.25, [0, -0.3, 0.3, 0.1, -0.22][j])
    if total > 3.5:
        for j, k in enumerate([50, 57, 62, 66, 76]):
            key(total - 3.1 + j * 0.15, k, 0.016, 2.7, 0.1)

    title_str = f"{book.get('name', plane_dir.name)} · {book.get('zhName', '折纸教学')}"
    chapters_meta = f';FFMETADATA1\ntitle={title_str}\nartist=FoldStudio\n'
    subs = []
    t = 0.0
    quiet_ids = {'hero', 'ready', 'glide', 'show', 'check', 'mark', 'inspect', 'press', 'focus', 'spine', 'shoulder'}

    for n, (title, eng, lines) in enumerate(book['chapters']):
        end = t + sum(row[1] for row in lines)
        chapters_meta += f'[CHAPTER]\nTIMEBASE=1/1000\nSTART={round(t * 1000)}\nEND={round(end * 1000)}\ntitle={n:02d} {title}\n'
        if n > 0 and n % 3 == 1:
            key(t + 0.04, 78, 0.017, 0.68, -0.2)
        for row in lines:
            act, d, sub_caption = row[0], row[1], row[2]
            beats = row[3] if len(row) > 3 else []
            wav = clips_dir / f'{act}.wav'
            at = t + 0.04
            span_voice = max(1.0, d - 0.5)
            if wav.exists():
                with wave.open(str(wav), 'rb') as w:
                    assert w.getnchannels() == 1 and w.getsampwidth() == 2, f'{wav} must be mono 16-bit PCM'
                    y = np.frombuffer(w.readframes(w.getnframes()), dtype='<i2') / 32768.0
                    if w.getframerate() != R:
                        y = resample_poly(y, R, w.getframerate())
                y = sosfilt(butter(2, 86, btype='high', fs=R, output='sos'), y)
                rms = float(np.sqrt((y * y).mean())) or 1e-4
                y = np.tanh(0.123 * y / rms) * 0.93
                y += 0.021 * np.roll(y, 1037) + 0.017 * np.roll(y, 1673)
                add(at, y)
                span_voice = len(y) / R
            if act not in quiet_ids:
                paper(t + d * 0.52, min(0.93, d * 0.205))
            spoken = ''.join(b[1] for b in beats) if beats else sub_caption
            subs.append(f'{len(subs) + 1}\n{ts(at)} --> {ts(min(t + d - 0.1, at + span_voice + 0.36))}\n{spoken}\n')
            t += d

    (plane_dir / 'subtitles.srt').write_text('\n'.join(subs), encoding='utf8')
    (plane_dir / 'chapters.txt').write_text(chapters_meta, encoding='utf8')
    fade = min(R, len(mix))
    mix[-fade:] *= np.linspace(1, 0, fade)[:, None]
    peak = float(np.max(np.abs(mix))) or 1.0
    mix *= 0.90 / peak

    out_m4a = plane_dir / 'soundtrack.m4a'
    subprocess.run(
        ['ffmpeg', '-v', 'error', '-y', '-f', 's16le', '-ar', str(R), '-ac', '2', '-i', '-', '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart', str(out_m4a)],
        input=(mix * 32767).astype('<i2').tobytes(),
        check=True,
    )
    print(f'Audio: {len(subs)} cues, {round(t, 2)} s -> {out_m4a}')


if __name__ == '__main__':
    main(Path(sys.argv[1]))
