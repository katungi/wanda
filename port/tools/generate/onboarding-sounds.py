#!/usr/bin/env python3
"""Synthesizes the onboarding's sounds into native/crates/app/src/onboarding/media.

Every sound is made here from sine waves and noise, so the port ships no samples. Needs numpy and ffmpeg.
The marks of the score are those of native/crates/app/src/onboarding/timeline.rs.

Usage: port/tools/generate/onboarding-sounds.py [output directory]
"""

import subprocess
import sys
import wave
from pathlib import Path

import numpy as np

RATE = 44100
random = np.random.default_rng(11)

# D major pentatonic with the added ninth: nothing in it can clash, whatever rings together.
D3, A3, D4, E4, Fs4, A4, B4, D5, E5, Fs5, A5, B5, D6, E6, Fs6, A6, B6, D7 = (
    440 * 2 ** (note / 12) for note in (-19, -12, -7, -5, -3, 0, 2, 5, 7, 9, 12, 14, 17, 19, 21, 24, 26, 29)
)


def silence(seconds):
    return np.zeros((int(seconds * RATE), 2))


def clock(seconds):
    return np.arange(int(seconds * RATE)) / RATE


def place(track, sound, at, gain=1.0, pan=0.0):
    """Adds a mono or stereo sound at `at` seconds, `pan` from -1 (left) to 1."""
    if sound.ndim == 1:
        angle = (pan + 1) * np.pi / 4
        sound = np.stack([sound * np.cos(angle), sound * np.sin(angle)], axis=1) * np.sqrt(2)
    start = int(at * RATE)
    end = min(start + len(sound), len(track))
    if end > start:
        track[start:end] += sound[: end - start] * gain


def chime(frequency, seconds=5.0, brightness=1.0, attack=0.004):
    """A struck glass bar: the free bar's partials, each dying faster the higher it is, slightly detuned pairs beating."""
    t = clock(seconds)
    out = np.zeros_like(t)
    for ratio, gain, life in ((1, 1, 1), (2.0, 0.18, 0.7), (2.756, 0.32, 0.42), (5.404, 0.16, 0.2), (8.933, 0.06, 0.1)):
        partial = frequency * ratio
        if partial > 15000:
            continue
        decay = np.exp(-t * 4.6 / (seconds * life))
        pair = np.sin(2 * np.pi * partial * t) + 0.6 * np.sin(2 * np.pi * partial * 1.0009 * t + 1.3)
        out += gain * (brightness if ratio > 1 else 1) * decay * pair
    strike = 1 - np.exp(-t / attack)
    return out * strike * np.minimum(1, (seconds - t) / 0.2) * 0.4


def band(signal, low, high):
    """A smooth band-pass, by spectrum."""
    spectrum = np.fft.rfft(signal, axis=0)
    frequencies = np.fft.rfftfreq(len(signal), 1 / RATE)
    shape = 1 / (1 + (frequencies / high) ** 4) * (1 - 1 / (1 + (frequencies / low) ** 4))
    return np.fft.irfft(spectrum * (shape if signal.ndim == 1 else shape[:, None]), len(signal), axis=0)


def breath(seconds, low, high):
    """Air: stereo noise in a band."""
    noise = random.standard_normal((int(seconds * RATE), 2))
    out = band(noise, low, high)
    return out / np.abs(out).max()


def pad(notes, seconds, shimmer=0.25):
    """Slow voices, each a few detuned sines wandering against each other from side to side."""
    t = clock(seconds)
    out = np.zeros((len(t), 2))
    for note in notes:
        for voice in range(5):
            detune = 1 + (voice - 2) * 0.0016
            wander = 0.0011 * np.sin(2 * np.pi * (0.07 + 0.03 * voice) * t + random.uniform(0, 6))
            phase = 2 * np.pi * np.cumsum(note * detune * (1 + wander)) / RATE + random.uniform(0, 6)
            swell = 0.7 + 0.3 * np.sin(2 * np.pi * (0.11 + 0.05 * voice) * t + random.uniform(0, 6))
            tone = np.sin(phase) + shimmer * np.sin(2 * phase) + shimmer * 0.4 * np.sin(3 * phase)
            side = (voice - 2) / 2.4
            out[:, 0] += tone * swell * (1 - side) / 2
            out[:, 1] += tone * swell * (1 + side) / 2
    return out / (len(notes) * 3)


def envelope(seconds, points):
    """A curve through (second, level) points, eased between them."""
    t = clock(seconds)
    times, levels = zip(*points)
    index = np.clip(np.searchsorted(times, t, side="right") - 1, 0, len(times) - 2)
    times, levels = np.array(times), np.array(levels)
    x = np.clip((t - times[index]) / (times[index + 1] - times[index]), 0, 1)
    x = x * x * (3 - 2 * x)
    return (levels[index] + (levels[index + 1] - levels[index]) * x)[:, None]


def hall(track, wet=0.5, seconds=4.5):
    """A large soft hall: decaying noise, its highs dying first, after a short wait."""
    t = clock(seconds)
    noise = random.standard_normal((len(t), 2))
    room = band(noise, 180, 1800) * np.exp(-t * 6.9 / seconds)[:, None]
    room += 0.8 * band(noise, 1800, 8500) * np.exp(-t * 6.9 / (seconds * 0.6))[:, None]
    room *= (1 - np.exp(-t / 0.035))[:, None]
    room /= np.sqrt((room**2).sum(axis=0))
    size = 1 << int(np.ceil(np.log2(len(track) + len(room))))
    tail = np.fft.irfft(np.fft.rfft(track, size, axis=0) * np.fft.rfft(room, size, axis=0), size, axis=0)
    delay = int(0.028 * RATE)
    out = track * (1 - wet * 0.45)
    out[delay:] += tail[: len(track) - delay] * wet
    return out


def finish(track, peak, fade=0.4):
    """Peaks at `peak`, rounds loud moments off and ends in silence."""
    track = track - track.mean(axis=0)
    track = track / np.abs(track).max()
    track = np.tanh(track * 1.25) / np.tanh(1.25) * peak
    count = min(int(fade * RATE), len(track))
    track[-count:] *= (np.cos(np.linspace(0, np.pi, count)) * 0.5 + 0.5)[:, None]
    return track


def score():
    """The launch, second for second."""
    seconds = 13.0
    track = silence(seconds)
    # The room darkens.
    place(track, pad([D3 / 2, D3, A3], seconds, 0.12) * envelope(seconds, [(0, 0), (0.35, 0.02), (1.65, 0.5), (3.3, 0.42), (4.4, 0.75), (6.5, 0.4), (11.5, 0)]), 0)
    place(track, breath(2.2, 160, 900) * envelope(2.2, [(0, 0), (1.25, 0.16), (2.2, 0)]), 0.25)
    # The light appears and turns.
    shimmer = pad([D5, A5, E5, Fs5], seconds, 0.1)
    place(track, shimmer * envelope(seconds, [(0, 0), (0.62, 0), (1.6, 0.13), (3.2, 0.1), (4.4, 0.3), (5.4, 0.16), (10.5, 0)]), 0)
    for at, note, gain, side in ((1.02, A5, 0.17, -0.3), (1.62, D6, 0.15, 0.45), (2.1, Fs6, 0.09, -0.6), (2.5, E6, 0.13, 0.2), (2.98, A6, 0.07, 0.7), (3.24, B5, 0.12, -0.5)):
        place(track, chime(note, 4.5, 0.6, 0.012), at, gain, side)
    # It opens into the window: chimes running backwards into the moment the edge is there.
    for note, gain, side in ((D4, 0.3, 0), (A4, 0.24, -0.4), (E5, 0.2, 0.4), (Fs5, 0.17, -0.7), (B5, 0.11, 0.7)):
        backwards = chime(note, 2.4, 0.8)[::-1] * clock(2.4) ** 1.5 / 3.6
        place(track, backwards, 4.38 - 2.4, gain, side)
    place(track, breath(1.9, 500, 3400) * envelope(1.9, [(0, 0), (1.05, 0.07), (1.9, 0)]), 3.3)
    # The window: one deep, soft bloom.
    for note, gain in ((D3, 0.42), (A3, 0.26), (D4, 0.24), (Fs4, 0.13), (E5, 0.08)):
        place(track, chime(note, 6.5, 0.25, 0.05), 4.36, gain)
    # The wand is drawn.
    t = clock(0.95)
    place(track, breath(0.95, 1800, 9000) * envelope(0.95, [(0, 0), (0.42, 0.045), (0.95, 0)]), 4.05)
    for step, note in enumerate((A5, B5, D6, E6, Fs6)):
        place(track, chime(note, 1.6, 0.4, 0.01), 4.12 + step * 0.105, 0.035 + step * 0.006, -0.5 + step * 0.25)
    # The star.
    for note, gain, side in ((D6, 0.36, 0), (A6, 0.2, -0.35), (Fs5, 0.2, 0.3), (D7, 0.07, 0.5)):
        place(track, chime(note, 6.5, 0.9), 5.03, gain, side)
    # The words.
    for at, note, side in ((5.40, Fs5, -0.45), (5.62, A5, 0.0), (5.88, D6, 0.45)):
        place(track, chime(note, 5.5, 0.6, 0.008), at, 0.2, side)
    place(track, chime(E6, 5, 0.4, 0.01), 7.2, 0.07, -0.6)
    place(track, chime(B5, 5, 0.4, 0.01), 8.3, 0.06, 0.6)
    return finish(hall(track, 0.62), 0.82, 1.5)


def phrase(notes, seconds, peak, wet=0.5, brightness=0.6, attack=0.006):
    """Chimes at (second, note, gain, pan) in the hall."""
    track = silence(seconds)
    for at, note, gain, side in notes:
        place(track, chime(note, min(4.0, seconds - at), brightness, attack), at, gain, side)
    return finish(hall(track, wet, 3.2), peak, 0.8)


def reveal():
    """The editor: the window's bloom again, brighter, rising."""
    seconds = 7.0
    track = silence(seconds)
    place(track, pad([D3, A3, Fs4, E5], seconds, 0.15) * envelope(seconds, [(0, 0), (0.75, 0.55), (2.2, 0.3), (6, 0)]), 0)
    place(track, breath(1.4, 600, 6500) * envelope(1.4, [(0, 0), (0.6, 0.15), (1.4, 0)]), 0)
    for step, note in enumerate((D5, Fs5, A5, D6, E6, A6)):
        place(track, chime(note, 5, 0.6, 0.008), 0.08 + step * 0.115, 0.2 - step * 0.018, -0.6 + step * 0.24)
    place(track, chime(D7, 5, 0.6), 0.95, 0.07)
    return finish(hall(track, 0.6), 0.7, 1.2)


def ambience():
    """Slow chimes far away. Begins and ends in silence, so it can start over."""
    seconds = 48.0
    track = silence(seconds)
    wash = pad([D3, A3, D4], seconds, 0.08) + 0.35 * pad([E5, A5], seconds, 0.05)
    place(track, wash * envelope(seconds, [(0, 0), (6, 0.2), (18, 0.13), (30, 0.21), (40, 0.12), (47, 0)]), 0)
    notes = (A5, D6, E5, Fs5, B5, E6, A5, D5, Fs6, B5, E5, D6)
    at = 2.5
    for note in notes:
        place(track, chime(note, 6.5, 0.35, 0.02), at, random.uniform(0.1, 0.19), random.uniform(-0.8, 0.8))
        if random.random() < 0.4:
            place(track, chime(note * 1.5, 6, 0.25, 0.03), at + 0.45, 0.06, random.uniform(-0.8, 0.8))
        at += random.uniform(2.6, 4.2)
    return finish(hall(track, 0.75, 6.0), 0.42, 3.0)


def knock(seconds, contact, modes):
    """Something solid being touched: a burst of contact noise and the body's few modes, all dying within milliseconds.

    `contact` is (low, high, life, gain) of the noise, `modes` are (frequency, life, gain). No hall: it is at the finger.
    """
    t = clock(seconds)
    low, high, life, gain = contact
    noise = band(random.standard_normal(len(t)), low, high)
    out = noise / np.abs(noise).max() * np.exp(-t / life) * gain
    for frequency, life, gain in modes:
        # The body gives a little under the blow, so each mode starts sharp and settles.
        phase = 2 * np.pi * frequency * (t - 0.12 * 0.004 * np.exp(-t / 0.004))
        out += np.sin(phase) * np.exp(-t / life) * (1 - np.exp(-t / 0.0004)) * gain
    return np.stack([out, out], axis=1)


def solid(peak, *arguments):
    track = knock(*arguments)
    return finish(track, peak, 0.02)


# These answer a finger, so they must start at once: an mp3 begins with a few hundredths of a second of silence.
DRY = {
    # A detent the pointer runs over, in three grains so that a row of them does not sound like a machine.
    **{
        f"tick-{index}": lambda pitch=pitch: solid(0.5, 0.05, (1800, 6500, 0.0016, 0.5), [(1240 * pitch, 0.0045, 0.6), (2650 * pitch, 0.002, 0.25)])
        for index, pitch in enumerate((1.0, 1.06, 0.95))
    },
    # A key going down and staying there, and coming up again.
    "press": lambda: solid(0.8, 0.16, (900, 4200, 0.003, 0.5), [(148, 0.026, 1.0), (330, 0.014, 0.5), (870, 0.006, 0.28)]),
    "release": lambda: solid(0.6, 0.11, (1500, 5600, 0.0024, 0.5), [(265, 0.015, 0.7), (610, 0.009, 0.5), (1480, 0.004, 0.25)]),
}

SOUNDS = {
    "score": score,
    "ambience": ambience,
    "reveal": reveal,
    "advance": lambda: phrase([(0, A5, 0.3, -0.2), (0.09, D6, 0.26, 0.2)], 3.0, 0.42),
    "back": lambda: phrase([(0, D6, 0.2, 0.2), (0.09, A5, 0.26, -0.2)], 2.6, 0.3),
    "done": lambda: phrase([(0, D5, 0.3, -0.3), (0.13, A5, 0.26, 0), (0.26, E6, 0.22, 0.3), (0.45, Fs6, 0.12, -0.1)], 4.2, 0.5),
    **{
        f"icon-{index}": lambda note=note: phrase([(0, note, 0.34, 0), (0.02, note / 2, 0.16, 0), (0.12, note * 2, 0.04, 0.4)], 3.2, 0.44)
        for index, note in enumerate((D5, E5, Fs5, A5, B5))
    },
}


def main():
    root = Path(__file__).resolve().parents[3]
    out = Path(sys.argv[1]) if len(sys.argv) > 1 else root / "native/crates/app/src/onboarding/media"
    out.mkdir(parents=True, exist_ok=True)
    for name, make in SOUNDS.items():
        samples = np.clip(make(), -1, 1)
        pcm = (samples * 32767).astype("<i2").tobytes()
        bitrate = "128k" if name in ("score", "reveal") else "96k"
        subprocess.run(
            ["ffmpeg", "-v", "error", "-y", "-f", "s16le", "-ar", str(RATE), "-ac", "2", "-i", "-", "-map_metadata", "-1",
             "-c:a", "libmp3lame", "-b:a", bitrate, str(out / f"{name}.mp3")],
            input=pcm, check=True,
        )
        print(f"{name}.mp3 {len(samples) / RATE:.1f}s peak {np.abs(samples).max():.2f}")
    for name, make in DRY.items():
        samples = np.clip(make()[:, 0], -1, 1)
        with wave.open(str(out / f"{name}.wav"), "wb") as file:
            file.setnchannels(1)
            file.setsampwidth(2)
            file.setframerate(RATE)
            file.writeframes((samples * 32767).astype("<i2").tobytes())
        print(f"{name}.wav {len(samples) / RATE:.2f}s peak {np.abs(samples).max():.2f}")


if __name__ == "__main__":
    main()
