"""Offline tests: no browser, no network, no model weights."""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "bench"))

from platinum_captcha.hcaptcha import phrase  # noqa: E402
from platinum_captcha.vision import recaptcha_negatives, recaptcha_target  # noqa: E402


def test_recaptcha_targets():
    assert recaptcha_target("Select all images with\nbuses").name == "bus"
    assert recaptcha_target("a fire hydrant").name == "hydrant"
    assert recaptcha_target("traffic lights").name == "traffic light"
    assert recaptcha_target("crosswalks").name == "crosswalk"
    assert recaptcha_target("tractors").name == "tractor"
    assert recaptcha_target("giraffes") is None


def test_negatives_exclude_own_class():
    t = recaptcha_target("cars")
    neg = recaptcha_negatives(t)
    assert not any(p in neg for p in t.prompts)
    assert "a photo of a bus" in neg and "a photo of a taxi" not in neg  # taxi maps to car


def test_hcaptcha_phrase():
    assert phrase("Choose the sports or game related item") == "sports or game related item"
    assert phrase("Please click on the bicycle") == "bicycle"
    assert phrase("Please click on the THREE icons that break the pattern") is None
    assert phrase("Drag the TWO shapes into their outlines") is None
    assert phrase("Select animals that share the same home as the example") is None


def test_image_flags_match_image_ts():
    from launch import image_flags

    f = image_flags()
    assert "--headless=new" in f and "--use-angle=swiftshader" in f
    assert any(x.startswith("--disable-features=AcceptCHFrame,") and x.endswith("Translate") for x in f)
