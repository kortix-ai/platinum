"""Local speech-to-text for audio challenges: faster-whisper (CTranslate2, int8 on CPU)."""
from __future__ import annotations

import io
import re

import numpy as np

_DIGITS = {"zero": "0", "one": "1", "two": "2", "three": "3", "four": "4", "five": "5",
           "six": "6", "seven": "7", "eight": "8", "nine": "9"}


def decode(audio: bytes) -> np.ndarray:
    """Any container PyAV reads (reCAPTCHA serves mp3) to 16 kHz mono float32."""
    import av

    chunks = []
    with av.open(io.BytesIO(audio)) as c:
        rs = av.AudioResampler(format="s16", layout="mono", rate=16000)
        for frame in c.decode(audio=0):
            for f in rs.resample(frame):
                chunks.append(f.to_ndarray().reshape(-1))
        for f in rs.resample(None):
            chunks.append(f.to_ndarray().reshape(-1))
    pcm = np.concatenate(chunks) if chunks else np.zeros(0, np.int16)
    return pcm.astype(np.float32) / 32768.0


def normalize(text: str) -> str:
    words = re.sub(r"[^a-z0-9' ]", " ", text.lower()).split()
    return " ".join(words)


class Whisper:
    def __init__(self, size: str = "base.en", threads: int = 4):
        from faster_whisper import WhisperModel

        self.model = WhisperModel(size, device="cpu", compute_type="int8", cpu_threads=threads)

    def transcribe(self, audio: bytes) -> str:
        segs, _ = self.model.transcribe(
            decode(audio), language="en", beam_size=5, vad_filter=False, condition_on_previous_text=False,
        )
        return normalize(" ".join(s.text for s in segs))
