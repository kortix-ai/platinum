"""Model loading, kept apart so the solver modules import without the heavy dependencies."""
from __future__ import annotations

import os


def load_stt(size: str = "base.en", threads: int | None = None):
    from .stt import Whisper

    return Whisper(size, threads=threads or int(os.environ.get("PT_CAPTCHA_THREADS", "4")))


def load_scorer(clip_dir: str | None = None, yolo_path: str | None = None):
    from .recaptcha import GridScorer
    from .vision import ClipScorer, YoloClsScorer

    return GridScorer(clip=ClipScorer(clip_dir) if clip_dir else None,
                      yolo=YoloClsScorer(yolo_path) if yolo_path else None)
