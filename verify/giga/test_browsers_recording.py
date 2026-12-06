"""Local tests for checks_browsers_recording; they do not replace the live checks."""
import unittest
from unittest.mock import Mock, patch

import checks_browsers_recording as r
from core import REGISTRY, Fail


def box(kind, body=b""):
    return (8 + len(body)).to_bytes(4, "big") + kind.encode("latin-1") + body


class Mp4Shape(unittest.TestCase):
    def test_an_h264_fragmented_mp4_reads_whole(self):
        mp4 = box("ftyp", b"iso5") + box("moov", box("trak", b"..avc1..avcC..")) + box("moof", b"x") + box("mdat", b"y" * 20) + box("moof") + box("mdat", b"z")
        self.assertEqual(r.mp4_shape(mp4), {"ftyp_first": True, "h264": True, "fragments": 2, "whole": True})

    def test_a_clean_finish_ends_with_the_fragment_index(self):
        mp4 = box("ftyp") + box("moov", b"avc1avcC") + box("moof") + box("mdat", b"y") + box("mfra", b"i" * 8)
        self.assertTrue(r.mp4_shape(mp4)["whole"])
        self.assertFalse(r.mp4_shape(mp4 + box("free"))["whole"])

    def test_a_torn_tail_another_codec_or_no_header_is_seen(self):
        good = box("ftyp") + box("moov", b"avc1avcC") + box("moof") + box("mdat", b"y" * 20)
        self.assertFalse(r.mp4_shape(good[:-3])["whole"])
        self.assertFalse(r.mp4_shape(box("ftyp") + box("moov", b"hvc1hvcC") + box("moof") + box("mdat"))["h264"])
        self.assertFalse(r.mp4_shape(box("moov", b"avc1avcC") + box("ftyp"))["ftyp_first"])
        self.assertEqual(r.mp4_shape(b"")["fragments"], 0)


def fake_ctx(answers):
    ctx = Mock()
    ctx.t.api = "https://api.example"
    ctx.req.side_effect = lambda method, path, body=None, **kw: (answers.get((method, path, str(body)), 404), {"code": "x"}, 1)
    return ctx


class Contract(unittest.TestCase):
    def setUp(self):
        self.assertIn("browsers.recording_contract", REGISTRY)
        self.assertIn("browsers.recording_viewport", REGISTRY)

    def run_contract(self, answers, mp4=404):
        ctx = fake_ctx(answers)
        with patch.object(r, "_namespace_on") as on, patch.object(r, "_get", return_value=(mp4, {}, b"")):
            on.return_value.__enter__ = lambda s: None
            on.return_value.__exit__ = lambda s, *a: False
            r.browsers_recording_contract(ctx)
        return ctx

    def test_every_refusal_as_documented_passes(self):
        posts = {("POST", "/v1/browsers", str(b)): 400 for b in (
            {"viewport": {"width": 320, "height": 720}}, {"viewport": {"width": 1280, "height": 4000}},
            {"viewport": r.VIEWPORT, "headful": True}, {"viewport": {"width": 1280}}, {"record": "yes"})}
        ctx = self.run_contract({**posts, ("GET", f"/v1/browsers/{r.NOBODY}/recordings?before=soon", "None"): 400})
        name, got = ctx.metric.call_args[0]
        self.assertEqual(name, "contract")
        self.assertEqual(got["mp4 forged token"], 404)
        self.assertEqual(len(got), 11)

    def test_a_create_that_is_not_refused_fails(self):
        with self.assertRaises(Fail):
            self.run_contract({("POST", "/v1/browsers", str({"viewport": {"width": 320, "height": 720}})): 201})

    def test_an_mp4_url_that_opens_without_a_valid_token_fails(self):
        posts = {("POST", "/v1/browsers", str(b)): 400 for b in (
            {"viewport": {"width": 320, "height": 720}}, {"viewport": {"width": 1280, "height": 4000}},
            {"viewport": r.VIEWPORT, "headful": True}, {"viewport": {"width": 1280}}, {"record": "yes"})}
        with self.assertRaises(Fail):
            self.run_contract(posts, mp4=200)


if __name__ == "__main__":
    unittest.main()
