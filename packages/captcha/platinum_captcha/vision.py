"""Tile scorers for image-grid challenges. Each scorer answers: how likely is it that this tile
shows <target>? Both run on onnxruntime on CPU; neither needs torch.

- ClipScorer: zero-shot CLIP (ViT-B/16, MIT weights). Works for any prompt, including hCaptcha's
  open-ended ones, given a list of plain-language labels.
- YoloClsScorer: a 14-class tile classifier trained on reCAPTCHA tiles (optional; the weights are
  not ours and carry their own licence, so the path is configured, never bundled).
"""
from __future__ import annotations

import ast
import io
import json
import os
from dataclasses import dataclass
from typing import Sequence

import numpy as np
from PIL import Image

_CLIP_MEAN = np.array([0.48145466, 0.4578275, 0.40821073], np.float32)
_CLIP_STD = np.array([0.26862954, 0.26130258, 0.27577711], np.float32)


def _ort_session(path: str):
    import onnxruntime as ort

    opts = ort.SessionOptions()
    opts.intra_op_num_threads = int(os.environ.get("PT_CAPTCHA_THREADS", "4"))
    return ort.InferenceSession(path, opts, providers=["CPUExecutionProvider"])


def _to_rgb(img: bytes | Image.Image) -> Image.Image:
    if isinstance(img, (bytes, bytearray)):
        img = Image.open(io.BytesIO(img))
    return img.convert("RGB")


def _center_square(img: Image.Image, size: int) -> np.ndarray:
    w, h = img.size
    s = size / min(w, h)
    img = img.resize((max(size, round(w * s)), max(size, round(h * s))), Image.BICUBIC)
    w, h = img.size
    l, t = (w - size) // 2, (h - size) // 2
    return np.asarray(img.crop((l, t, l + size, t + size)), np.float32) / 255.0


class ClipScorer:
    """Zero-shot CLIP. `score(tiles, positives, negatives)` returns, per tile, the softmax mass on
    the positive prompts against positives+negatives."""

    def __init__(self, model_dir: str):
        from tokenizers import Tokenizer

        self.vision = _ort_session(os.path.join(model_dir, "vision_model_quantized.onnx"))
        self.text = _ort_session(os.path.join(model_dir, "text_model_quantized.onnx"))
        self.tok = Tokenizer.from_file(os.path.join(model_dir, "tokenizer.json"))
        self.tok.enable_padding(length=77, pad_id=49407)
        self.tok.enable_truncation(77)
        self._text_cache: dict[str, np.ndarray] = {}

    def embed_text(self, prompts: Sequence[str]) -> np.ndarray:
        missing = [p for p in prompts if p not in self._text_cache]
        if missing:
            ids = np.array([e.ids for e in self.tok.encode_batch(missing)], np.int64)
            feeds = {"input_ids": ids}
            if any(i.name == "attention_mask" for i in self.text.get_inputs()):
                feeds["attention_mask"] = (ids != 49407).astype(np.int64) | (ids == ids.max(axis=1, keepdims=True))
            out = self.text.run(None, feeds)
            emb = out[0] if out[0].ndim == 2 else out[1]
            emb = emb / np.linalg.norm(emb, axis=1, keepdims=True)
            for p, e in zip(missing, emb):
                self._text_cache[p] = e
        return np.stack([self._text_cache[p] for p in prompts])

    def embed_images(self, tiles: Sequence[bytes | Image.Image]) -> np.ndarray:
        x = np.stack([(_center_square(_to_rgb(t), 224) - _CLIP_MEAN) / _CLIP_STD for t in tiles])
        out = self.vision.run(None, {"pixel_values": x.transpose(0, 3, 1, 2).astype(np.float32)})
        emb = out[0] if out[0].ndim == 2 else out[1]
        return emb / np.linalg.norm(emb, axis=1, keepdims=True)

    def score(self, tiles, positives: Sequence[str], negatives: Sequence[str]) -> np.ndarray:
        return self.score_embedded(self.embed_images(tiles), positives, negatives)

    def score_embedded(self, img: np.ndarray, positives: Sequence[str], negatives: Sequence[str]) -> np.ndarray:
        txt = self.embed_text([*positives, *negatives])
        logits = 100.0 * img @ txt.T
        p = np.exp(logits - logits.max(axis=1, keepdims=True))
        p /= p.sum(axis=1, keepdims=True)
        return p[:, : len(positives)].sum(axis=1)


class YoloClsScorer:
    """An ultralytics-exported YOLO classification ONNX (names + imgsz in its metadata)."""

    def __init__(self, path: str, imgsz: int | None = None):
        self.sess = _ort_session(path)
        meta = self.sess.get_modelmeta().custom_metadata_map
        self.names = {int(k): v.lower() for k, v in ast.literal_eval(meta["names"]).items()}
        self.imgsz = imgsz or ast.literal_eval(meta.get("imgsz", "[224, 224]"))[0]

    def class_of(self, label: str) -> int | None:
        label = label.lower().rstrip("s")
        for i, n in self.names.items():
            if n.rstrip("s") == label or n.replace(" ", "") == label.replace(" ", ""):
                return i
        return None

    def probs(self, tiles) -> np.ndarray:
        x = np.stack([_center_square(_to_rgb(t), self.imgsz) for t in tiles]).transpose(0, 3, 1, 2)
        return np.concatenate([self.sess.run(None, {"images": x[i : i + 1]})[0] for i in range(len(x))])

    def score(self, tiles, label: str) -> np.ndarray | None:
        c = self.class_of(label)
        return None if c is None else self.probs(tiles)[:, c]


@dataclass
class Target:
    """A challenge target in our vocabulary: the class name (for the YOLO classifier) and the
    CLIP prompts that stand for it."""
    name: str
    prompts: list[str]


# reCAPTCHA's fixed target vocabulary (English). Keys are what the challenge text says.
RECAPTCHA_TARGETS: dict[str, Target] = {
    k: Target(name, [f"a photo of {p}" for p in prompts])
    for k, name, prompts in [
        ("bicycle", "bicycle", ["a bicycle", "bicycles"]),
        ("bus", "bus", ["a bus"]),
        ("car", "car", ["a car", "cars on a street"]),
        ("motorcycle", "motorcycle", ["a motorcycle"]),
        ("fire hydrant", "hydrant", ["a fire hydrant"]),
        ("traffic light", "traffic light", ["a traffic light"]),
        ("crosswalk", "crosswalk", ["a pedestrian crosswalk", "zebra crossing stripes on a road"]),
        ("bridge", "bridge", ["a bridge"]),
        ("chimney", "chimney", ["a chimney on a roof"]),
        ("mountain", "mountain", ["mountains or hills"]),
        ("palm tree", "palm", ["a palm tree"]),
        ("stair", "stair", ["stairs"]),
        ("tractor", "tractor", ["a tractor"]),
        ("boat", "boat", ["a boat"]),
        ("taxi", "car", ["a taxi"]),
        ("parking meter", "other", ["a parking meter"]),
    ]
}
RECAPTCHA_NEGATIVES = [f"a photo of {p}" for p in [
    "an empty road", "a building", "trees", "the sky", "a street", "a sidewalk", "a parking lot",
    "grass", "a house", "a wall", "a highway", "a pole", "a sign", "a fence",
    "a truck", "a van", "power lines", "a person", "a shop front",
]]


def recaptcha_negatives(target: Target) -> list[str]:
    """Scene prompts plus every other target class: CLIP then has to tell a bus from a van, not
    just a bus from an empty road."""
    others = [p for t in RECAPTCHA_TARGETS.values() if t.name != target.name for p in t.prompts]
    return [*RECAPTCHA_NEGATIVES, *dict.fromkeys(p for p in others if p not in target.prompts)]


def recaptcha_target(text: str) -> Target | None:
    t = text.lower().strip()
    for key in sorted(RECAPTCHA_TARGETS, key=len, reverse=True):
        if key in t or key + "s" in t or key + "es" in t:
            return RECAPTCHA_TARGETS[key]
    return None


def dump(obj) -> str:
    return json.dumps(obj, default=lambda o: o.tolist() if hasattr(o, "tolist") else str(o))
