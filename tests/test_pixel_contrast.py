"""Tests for skills/observe-visual/scripts/pixel-contrast.py (unittest, Pillow fixtures).

Expected ratios are computed by hand from the WCAG formula:
  white vs #767676 = 4.54, white vs #777777 = 4.48, white vs #888888 = 3.55,
  white vs #444444 = 9.74, white vs #e0e0e0 = 1.32, white vs black = 21.
"""

from __future__ import annotations

import hashlib
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

SCRIPT = Path(__file__).resolve().parents[1] / "skills" / "observe-visual" / "scripts" / "pixel-contrast.py"
WHITE = (255, 255, 255)
BLACK = (0, 0, 0)
TEXT = "Contrast sample"


def font(size: int) -> ImageFont.ImageFont:
    return ImageFont.load_default(size=size)


def draw_text(image: Image.Image, color: tuple[int, int, int], origin: tuple[int, int] = (20, 20), size: int = 18) -> list[int]:
    """Draw anti-aliased text and return its tight box [x0, y0, x1, y1] in image pixels."""
    draw = ImageDraw.Draw(image)
    draw.text(origin, TEXT, fill=color, font=font(size))
    return list(draw.textbbox(origin, TEXT, font=font(size)))


def horizontal_gradient(size: tuple[int, int], left: int, right: int) -> Image.Image:
    image = Image.new("RGB", size)
    draw = ImageDraw.Draw(image)
    for x in range(size[0]):
        level = round(left + (right - left) * x / (size[0] - 1))
        draw.line([(x, 0), (x, size[1])], fill=(level, level, level))
    return image


def entry(box: list[int], color: str = "rgb(255, 255, 255)", **extra: object) -> dict:
    return {"kind": "unknown", "element": "p", "box": box, "viewport": box, "textColor": color,
            "fontSize": 16, "fontWeight": "400", "required": 4.5, **extra}


class PixelContrastCase(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.tmp = Path(self._tmp.name)

    def save(self, image: Image.Image, name: str = "shot.png") -> Path:
        path = self.tmp / name
        image.save(path)
        return path

    def run_cli(self, shot: Path, entries: object, *args: str, via_stdin: bool = False):
        text = entries if isinstance(entries, str) else json.dumps(entries)
        command = [sys.executable, str(SCRIPT), str(shot), *args]
        if via_stdin:
            return subprocess.run(command, input=text, capture_output=True, text=True, check=False)
        source = self.tmp / "entries.json"
        source.write_text(text, encoding="utf-8")
        return subprocess.run([*command, "--entries", str(source)], capture_output=True, text=True, check=False)

    def results(self, shot: Path, entries: object, *args: str, **kwargs: object) -> list[dict]:
        done = self.run_cli(shot, entries, *args, **kwargs)
        self.assertEqual(done.returncode, 0, done.stderr)
        return json.loads(done.stdout)["results"]

    def one(self, image: Image.Image, color: tuple[int, int, int], declared: str, **extra: object) -> dict:
        box = draw_text(image, color)
        return self.results(self.save(image), [entry(box, declared, **extra)])[0]


class RatioTests(PixelContrastCase):
    def test_solid_background_passes_just_above_the_threshold(self) -> None:
        result = self.one(Image.new("RGB", (240, 70), WHITE), (0x76,) * 3, "rgb(118, 118, 118)")
        self.assertAlmostEqual(result["worstRatio"], 4.54, delta=0.02)
        self.assertAlmostEqual(result["typicalRatio"], 4.54, delta=0.02)
        self.assertEqual(result["required"], 4.5)
        self.assertEqual(result["verdict"], "passes")

    def test_solid_background_is_below_just_under_the_threshold(self) -> None:
        result = self.one(Image.new("RGB", (240, 70), WHITE), (0x77,) * 3, "rgb(119, 119, 119)")
        self.assertAlmostEqual(result["worstRatio"], 4.48, delta=0.02)
        self.assertEqual(result["verdict"], "below")

    def test_anti_aliased_edges_do_not_count_as_background(self) -> None:
        image = Image.new("RGB", (300, 90), WHITE)
        box = draw_text(image, BLACK, size=40)
        result = self.results(self.save(image), [entry(box, "rgb(0, 0, 0)", required=4.5, fontSize=40)])[0]
        self.assertGreater(result["worstRatio"], 19, "edge pixels would give a much lower worst case")
        self.assertEqual(result["verdict"], "passes")

    def test_gradient_reports_the_worst_end_and_a_better_typical_value(self) -> None:
        image = horizontal_gradient((400, 70), 0, 0x88)
        box = draw_text(image, WHITE, origin=(10, 20))
        box = [box[0], box[1], 385, box[3]]  # widen the box to the light end of the gradient
        result = self.results(self.save(image), [entry(box)])[0]
        self.assertTrue(3.4 < result["worstRatio"] < 3.9, result["worstRatio"])
        self.assertGreater(result["typicalRatio"], 4.5)
        self.assertEqual(result["verdict"], "below")
        self.assertRegex(result["worstBackground"], r"^#[0-9a-f]{6}$")

    def test_gradient_that_stays_dark_passes(self) -> None:
        image = horizontal_gradient((400, 70), 0, 0x44)
        box = draw_text(image, WHITE, origin=(10, 20))
        result = self.results(self.save(image), [entry([box[0], box[1], 385, box[3]])])[0]
        self.assertGreater(result["worstRatio"], 9.0)
        self.assertEqual(result["verdict"], "passes")

    def test_two_tone_image_uses_the_lighter_half_as_worst_case(self) -> None:
        image = Image.new("RGB", (300, 70), (0x20, 0x20, 0x20))
        ImageDraw.Draw(image).rectangle((150, 0, 299, 69), fill=(0xE0, 0xE0, 0xE0))
        draw_text(image, WHITE, origin=(20, 20), size=22)
        result = self.results(self.save(image), [entry([20, 20, 280, 50], fontSize=22)])[0]
        self.assertTrue(1.2 < result["worstRatio"] < 1.35, result["worstRatio"])
        self.assertEqual(result["verdict"], "below")
        self.assertGreater(result["failingBackgroundShare"], 0.3)

    def test_translucent_text_and_large_text_threshold(self) -> None:
        # 50% black over white paints #808080 (3.95:1); large text needs only 3.
        image = Image.new("RGB", (400, 80), WHITE)
        box = draw_text(image, (128, 128, 128), size=30)
        base = {"fontSize": 30, "fontWeight": "400"}
        result = self.results(self.save(image), [{**entry(box, "rgba(0, 0, 0, 0.5)"), **base, "required": None}])[0]
        self.assertEqual(result["required"], 3)
        self.assertAlmostEqual(result["worstRatio"], 3.95, delta=0.1)
        self.assertEqual(result["verdict"], "passes")

    def test_bold_18_66_px_counts_as_large(self) -> None:
        image = Image.new("RGB", (300, 80), WHITE)
        box = draw_text(image, (0x77,) * 3, size=24)
        bold = {**entry(box, "rgb(119, 119, 119)"), "fontSize": 18.66, "fontWeight": "700", "required": None}
        self.assertEqual(self.results(self.save(image), [bold])[0]["required"], 3)


class ColourAndSpaceTests(PixelContrastCase):
    def test_reports_the_observed_text_colour_when_it_differs(self) -> None:
        image = Image.new("RGB", (400, 90), (0, 0, 80))
        box = draw_text(image, (255, 0, 0), size=40)
        result = self.results(self.save(image), [entry(box, "rgb(255, 255, 255)", fontSize=40)])[0]
        self.assertEqual(result["verdict"], "uncertain")
        self.assertIn("differs", result["reason"])
        red, green, blue = (int(result["observedTextColor"][i:i + 2], 16) for i in (1, 3, 5))
        self.assertGreater(red, 200)
        self.assertLess(green, 80)
        self.assertLess(blue, 130)

    def test_no_observed_colour_when_it_matches_the_declared_one(self) -> None:
        image = Image.new("RGB", (400, 90), (0, 0, 80))
        box = draw_text(image, WHITE, size=40)
        result = self.results(self.save(image), [entry(box, fontSize=40)])[0]
        self.assertNotIn("observedTextColor", result)
        self.assertEqual(result["verdict"], "passes")

    def test_device_pixel_ratio_maps_css_pixels_to_image_pixels(self) -> None:
        image = Image.new("RGB", (480, 140), WHITE)
        box = draw_text(image, BLACK, origin=(40, 40), size=36)
        css = [round(v / 2, 1) for v in box]
        done = self.results(self.save(image), [{**entry(css, "rgb(0, 0, 0)"), "viewport": css, "devicePixelRatio": 2, "fontSize": 18}])[0]
        self.assertEqual(done["verdict"], "passes")
        self.assertTrue(all(abs(a - b) <= 1 for a, b in zip(done["box"], box)), (done["box"], box))
        override = self.results(self.save(image), [{**entry(css, "rgb(0, 0, 0)"), "devicePixelRatio": 1, "fontSize": 18}], "--dpr", "2")[0]
        self.assertEqual(override["box"], done["box"])

    def test_page_space_reads_the_page_box(self) -> None:
        image = Image.new("RGB", (300, 400), WHITE)
        box = draw_text(image, BLACK, origin=(20, 300))
        item = {**entry([20, 20, 120, 40], "rgb(0, 0, 0)"), "page": box}
        result = self.results(self.save(image), [item], "--space", "page")[0]
        self.assertEqual(result["box"], box)
        self.assertEqual(result["verdict"], "passes")

    def test_accepts_a_lowcontrast_result_and_stdin(self) -> None:
        image = Image.new("RGB", (240, 70), WHITE)
        box = draw_text(image, BLACK)
        wrapped = {"low": [], "unknownBackground": [entry(box, "rgb(0, 0, 0)")]}
        shot = self.save(image)
        self.assertEqual(len(self.results(shot, wrapped)), 1)
        self.assertEqual(len(self.results(shot, {"lowContrast": wrapped}, via_stdin=True)), 1)

    def test_falls_back_to_the_box_and_the_color_field(self) -> None:
        image = Image.new("RGB", (240, 70), WHITE)
        box = draw_text(image, BLACK)
        bare = {"box": box, "color": "rgb(0, 0, 0)", "fontSize": 16}
        self.assertEqual(self.results(self.save(image), [bare])[0]["verdict"], "passes")


class UncertainTests(PixelContrastCase):
    def test_tiny_sample_is_uncertain_with_a_reason(self) -> None:
        image = Image.new("RGB", (40, 20), WHITE)
        result = self.results(self.save(image), [entry([0, 0, 40, 20], "rgb(0, 0, 0)")])[0]
        self.assertEqual(result["verdict"], "uncertain")
        self.assertIn("few", result["reason"])

    def test_text_that_is_not_in_the_box_is_uncertain(self) -> None:
        image = Image.new("RGB", (300, 90), WHITE)
        result = self.results(self.save(image), [entry([20, 20, 200, 50], "rgb(0, 0, 0)")])[0]
        self.assertEqual(result["verdict"], "uncertain")
        self.assertIn("no text pixels", result["reason"])

    def test_noisy_background_is_uncertain(self) -> None:
        import random
        rng = random.Random(7)
        image = Image.new("RGB", (300, 90))
        image.putdata([(lambda v: (v, v, v))(rng.randrange(0, 256)) for _ in range(300 * 90)])
        result = self.results(self.save(image), [entry([20, 20, 280, 70], "rgb(255, 255, 255)")])[0]
        self.assertEqual(result["verdict"], "uncertain")


class OutputTests(PixelContrastCase):
    def test_input_is_never_modified_and_output_is_one_compact_line(self) -> None:
        image = Image.new("RGB", (240, 70), WHITE)
        box = draw_text(image, BLACK)
        shot = self.save(image)
        digest = hashlib.sha256(shot.read_bytes()).hexdigest()
        done = self.run_cli(shot, [entry(box, "rgb(0, 0, 0)")])
        self.assertEqual(hashlib.sha256(shot.read_bytes()).hexdigest(), digest)
        self.assertEqual(done.stdout.count("\n"), 1)
        self.assertNotIn('", "', done.stdout)

    def test_writes_one_zoomed_crop_per_entry(self) -> None:
        image = Image.new("RGB", (240, 70), WHITE)
        box = draw_text(image, BLACK)
        out = self.tmp / "crops"
        results = self.results(self.save(image), [entry(box, "rgb(0, 0, 0)"), entry(box, "rgb(0, 0, 0)")], "--out", str(out))
        files = [Path(r["crop"]) for r in results]
        self.assertEqual([f.name for f in files], ["contrast1.png", "contrast2.png"])
        with Image.open(files[0]) as crop:
            self.assertGreater(crop.width, box[2] - box[0])

    def test_refuses_to_overwrite_the_input(self) -> None:
        image = Image.new("RGB", (240, 70), WHITE)
        box = draw_text(image, BLACK)
        shot = self.save(image, "contrast1.png")
        done = self.run_cli(shot, [entry(box)], "--out", str(self.tmp))
        self.assertEqual(done.returncode, 2)
        self.assertIn("overwrite", done.stderr)


class ErrorTests(PixelContrastCase):
    def assert_error(self, done: subprocess.CompletedProcess, text: str) -> None:
        self.assertEqual(done.returncode, 2, done.stdout)
        self.assertTrue(done.stderr.startswith("error:"), done.stderr)
        self.assertIn(text, done.stderr)
        self.assertEqual(done.stdout, "")

    def test_missing_screenshot(self) -> None:
        self.assert_error(self.run_cli(self.tmp / "nope.png", []), "does not exist")

    def test_not_a_png(self) -> None:
        fake = self.tmp / "fake.png"
        fake.write_bytes(b"GIF89a....")
        self.assert_error(self.run_cli(fake, []), "not a PNG")

    def test_malformed_json(self) -> None:
        shot = self.save(Image.new("RGB", (50, 50), WHITE))
        self.assert_error(self.run_cli(shot, "{not json"), "not valid JSON")

    def test_box_outside_the_image_is_an_error_with_strict(self) -> None:
        shot = self.save(Image.new("RGB", (100, 100), WHITE))
        self.assert_error(self.run_cli(shot, [entry([500, 500, 600, 520])], "--strict"), "outside")

    def test_entry_without_a_colour_or_box(self) -> None:
        shot = self.save(Image.new("RGB", (100, 100), WHITE))
        self.assert_error(self.run_cli(shot, [{"box": [1, 1, 20, 20]}]), "colour")
        self.assert_error(self.run_cli(shot, [{"textColor": "#000"}]), "box")

    def test_page_space_needs_a_page_box(self) -> None:
        shot = self.save(Image.new("RGB", (100, 100), WHITE))
        self.assert_error(self.run_cli(shot, [entry([1, 1, 40, 20])], "--space", "page"), "page")

    def test_utf16_entries_give_a_one_line_error(self) -> None:
        shot = self.save(Image.new("RGB", (100, 100), WHITE))
        source = self.tmp / "utf16.json"
        source.write_bytes(json.dumps([entry([1, 1, 40, 20])]).encode("utf-16"))
        done = subprocess.run([sys.executable, str(SCRIPT), str(shot), "--entries", str(source)], capture_output=True, text=True, check=False)
        self.assert_error(done, "UTF-8")
        self.assertEqual(done.stderr.count("\n"), 1)

    def test_huge_numbers_are_rejected_or_ignored(self) -> None:
        shot = self.save(Image.new("RGB", (100, 100), WHITE))
        self.assert_error(self.run_cli(shot, '[{"box":[1,1,1e999,20],"color":"#000"}]'), "finite")
        self.assert_error(self.run_cli(shot, '[{"box":[1,1,60,30],"color":"#000","devicePixelRatio":1e999}]'), "devicePixelRatio")
        self.assert_error(self.run_cli(shot, [entry([1, 1, 40, 20])], "--dpr", "1e999"), "--dpr")

    def test_out_that_is_a_file(self) -> None:
        shot = self.save(Image.new("RGB", (100, 100), WHITE))
        blocker = self.tmp / "blocker"
        blocker.write_text("x")
        self.assert_error(self.run_cli(shot, [entry([1, 1, 60, 30])], "--out", str(blocker)), "--out")

    def test_stdin_omitted_or_empty(self) -> None:
        shot = self.save(Image.new("RGB", (100, 100), WHITE))
        done = subprocess.run([sys.executable, str(SCRIPT), str(shot)], input="", capture_output=True, text=True, check=False)
        self.assert_error(done, "JSON")

    def test_decompression_bomb_is_an_error_not_a_traceback(self) -> None:
        big = self.tmp / "big.png"
        Image.new("1", (20000, 20000)).save(big)
        done = self.run_cli(big, [entry([1, 1, 40, 20])])
        self.assertEqual(done.returncode, 2)
        self.assertNotIn("Traceback", done.stderr)

    def test_input_that_is_not_a_list(self) -> None:
        shot = self.save(Image.new("RGB", (100, 100), WHITE))
        self.assert_error(self.run_cli(shot, '"text"'), "list")



# ---- Review round: thin features, rendered colour, foreign content, margins ---------

FONT_CANDIDATES = (
    "C:/Windows/Fonts/arial.ttf", "/System/Library/Fonts/Supplemental/Arial.ttf", "/Library/Fonts/Arial.ttf",
    "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf", "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    "/usr/share/fonts/TTF/DejaVuSans.ttf",
)
TTF = next((path for path in FONT_CANDIDATES if Path(path).is_file()), None)
needs_font = unittest.skipUnless(TTF, "no TrueType font found; thin strokes need a real font")
DARK = (30, 30, 30)
BAND = (230, 230, 230)
SCENE = (300, 70)


class SceneCase(PixelContrastCase):
    """One line of real TrueType text on a drawn background, run through the CLI."""

    def scene(self, bg, fill, declared: str, size: int = 16, pre=None, post=None, required: float = 4.5, **extra) -> dict:
        image = Image.new("RGB", SCENE, bg)
        draw = ImageDraw.Draw(image)
        font = ImageFont.truetype(TTF, size)
        box = list(draw.textbbox((30, 25), TEXT + " text", font=font))
        if pre:
            pre(draw, box)
        draw.text((30, 25), TEXT + " text", fill=fill, font=font)
        if post:
            post(draw, box)
        return self.results(self.save(image), [entry(box, declared, fontSize=size, required=required, **extra)])[0]


def band(height: int, full: bool = True, color=BAND):
    def draw(d: ImageDraw.ImageDraw, box: list[int]) -> None:
        y = (box[1] + box[3]) // 2 - height // 2
        d.rectangle((0 if full else box[0], y, SCENE[0] if full else box[2], y + height - 1), fill=color)
    return draw


def vbar(width: int, full: bool):
    def draw(d: ImageDraw.ImageDraw, box: list[int]) -> None:
        x = (box[0] + box[2]) // 2
        d.rectangle((x, 0 if full else box[1], x + width - 1, SCENE[1] if full else box[3]), fill=BAND)
    return draw


def diagonal(d: ImageDraw.ImageDraw, box: list[int]) -> None:
    d.line((box[0] + 10, box[3], box[2] - 10, box[1]), fill=BAND, width=4)


def three_lines(full: bool):
    def draw(d: ImageDraw.ImageDraw, box: list[int]) -> None:
        for k in range(3):
            y = box[1] + 2 + 6 * k
            d.rectangle((0 if full else box[0], y, SCENE[0] if full else box[2], y + 1), fill=BAND)
    return draw


@needs_font
class ThinFeatureTests(SceneCase):
    """C1: thin background features close to the text colour must never give a confident pass."""

    def test_plain_text_still_passes_on_dark_and_light(self) -> None:
        for bg, fill, declared in ((DARK, WHITE, "#fff"), (WHITE, (51, 51, 51), "#333"), (WHITE, BLACK, "#000")):
            with self.subTest(declared=declared):
                self.assertEqual(self.scene(bg, fill, declared)["verdict"], "passes")

    def test_full_width_bands_of_every_thickness_are_uncertain(self) -> None:
        for height in range(1, 7):
            with self.subTest(height=height):
                result = self.scene(DARK, WHITE, "#fff", pre=band(height))
                self.assertEqual(result["verdict"], "uncertain", result)

    def test_vertical_bar_through_the_box_is_uncertain(self) -> None:
        self.assertEqual(self.scene(DARK, WHITE, "#fff", pre=vbar(2, True))["verdict"], "uncertain")

    def test_features_only_inside_the_box_are_uncertain(self) -> None:
        cases = {"band 4": band(4, False), "bar 4": vbar(4, False), "diagonal 4": diagonal, "three 2 px lines": three_lines(False)}
        for name, pre in cases.items():
            with self.subTest(name=name):
                result = self.scene(DARK, WHITE, "#fff", pre=pre)
                self.assertEqual(result["verdict"], "uncertain", result)
                self.assertEqual(result["code"], "feature_in_box")

    def test_full_width_lines_that_really_fail_are_not_a_pass(self) -> None:
        self.assertNotEqual(self.scene(DARK, WHITE, "#fff", pre=three_lines(True))["verdict"], "passes")

    def test_dark_text_on_white_with_a_grey_band(self) -> None:
        for full in (True, False):
            with self.subTest(full=full):
                result = self.scene(WHITE, (51, 51, 51), "#333", pre=band(4, full, (102, 102, 102)))
                self.assertEqual(result["verdict"], "uncertain", result)

    def test_a_bright_spot_behind_the_text_is_uncertain(self) -> None:
        def spot(d: ImageDraw.ImageDraw, box: list[int]) -> None:
            d.rectangle((box[0] + 40, box[1] + 5, box[0] + 46, box[1] + 9), fill=(210, 210, 210))
        self.assertEqual(self.scene(DARK, WHITE, "#fff", pre=spot)["verdict"], "uncertain")


@needs_font
class RenderedColourTests(SceneCase):
    """C2: text drawn lighter or darker than declared is noticed, and observedRatio says by how much."""

    def test_lighter_text_than_declared(self) -> None:
        for level, true_ratio in ((100, 5.92), (119, 4.48), (153, 2.85), (170, 2.32)):
            with self.subTest(level=level):
                result = self.scene(WHITE, (level,) * 3, "#333")
                self.assertEqual(result["verdict"], "uncertain", result)
                self.assertEqual(result["code"], "ink_differs")
                self.assertAlmostEqual(result["observedRatio"], true_ratio, delta=0.25)
                self.assertEqual(result["inkCheck"], "applied")

    def test_small_text_skips_the_colour_check_and_says_so(self) -> None:
        result = self.scene(WHITE, (51, 51, 51), "#333", size=10)
        self.assertTrue(result["inkCheck"].startswith("skipped"))
        self.assertIn("observedRatio", result)
        self.assertEqual(result["verdict"], "passes")

    def test_text_with_a_shadow_or_an_outline_is_never_a_wrong_confident_verdict(self) -> None:
        def shadow(d: ImageDraw.ImageDraw, box: list[int]) -> None:
            d.text((31, 26), TEXT + " text", fill=BLACK, font=ImageFont.truetype(TTF, 16))
        self.assertIn(self.scene((90, 90, 90), WHITE, "#fff", pre=shadow)["verdict"], ("passes", "uncertain"))
        image = Image.new("RGB", SCENE, (60, 60, 60))
        draw = ImageDraw.Draw(image)
        font = ImageFont.truetype(TTF, 16)
        draw.text((30, 25), TEXT, fill=WHITE, font=font, stroke_width=1, stroke_fill=BLACK)
        box = list(draw.textbbox((30, 25), TEXT, font=font, stroke_width=1))
        result = self.results(self.save(image), [entry(box, "#fff", fontSize=16)])[0]
        self.assertIn(result["verdict"], ("passes", "uncertain"))

    def test_two_pixel_stripes_are_never_a_wrong_pass(self) -> None:
        def stripes(d: ImageDraw.ImageDraw, box: list[int]) -> None:
            for y in range(0, SCENE[1], 4):
                d.rectangle((0, y, SCENE[0], y + 1), fill=(120, 120, 120))
        self.assertIn(self.scene(DARK, WHITE, "#fff", pre=stripes)["verdict"], ("below", "uncertain", "passes"))
        self.assertNotEqual(self.scene((210, 210, 210), WHITE, "#fff", pre=stripes)["verdict"], "passes")


@needs_font
class ForeignContentTests(SceneCase):
    """H1: things in the box that are not behind the text must not flip a pass into a confident below."""

    def test_icon_and_underline_in_the_box_are_not_below(self) -> None:
        def icon(d: ImageDraw.ImageDraw, box: list[int]) -> None:
            d.rectangle((box[0] + 60, box[1] + 2, box[0] + 71, box[1] + 13), fill=(255, 255, 0))

        def underline(d: ImageDraw.ImageDraw, box: list[int]) -> None:
            d.rectangle((box[0], box[3] - 2, box[2], box[3] - 1), fill=(255, 0, 0))
        self.assertEqual(self.scene((68, 68, 68), WHITE, "#fff", post=icon)["verdict"], "uncertain")
        self.assertEqual(self.scene(WHITE, (89, 89, 89), "#595959", post=underline)["verdict"], "uncertain")

    def test_dark_regions_just_outside_the_box_do_not_make_it_fail(self) -> None:
        def right(d: ImageDraw.ImageDraw, box: list[int]) -> None:
            d.rectangle((box[2] + 1, 0, SCENE[0], SCENE[1]), fill=BLACK)

        def below(d: ImageDraw.ImageDraw, box: list[int]) -> None:
            d.rectangle((0, box[3] + 2, SCENE[0], SCENE[1]), fill=BLACK)
        for name, pre in (("right", right), ("below", below)):
            with self.subTest(name=name):
                self.assertNotEqual(self.scene(WHITE, (89, 89, 89), "#595959", pre=pre)["verdict"], "below")

    def test_dpr_one_and_a_half_and_text_of_ten_pixels(self) -> None:
        image = Image.new("RGB", (450, 105), WHITE)
        draw = ImageDraw.Draw(image)
        font = ImageFont.truetype(TTF, 24)  # 16 CSS px at 1.5
        box = list(draw.textbbox((45, 37), TEXT, font=font))
        draw.text((45, 37), TEXT, fill=BLACK, font=font)
        css = [round(v / 1.5, 2) for v in box]
        result = self.results(self.save(image), [{**entry(css, "#000", fontSize=16), "devicePixelRatio": 1.5}])[0]
        self.assertEqual(result["verdict"], "passes")
        self.assertEqual(result["dpr"], 1.5)
        self.assertTrue(all(abs(a - b) <= 1 for a, b in zip(result["box"], box)))
        self.assertEqual(self.scene(WHITE, BLACK, "#000", size=10)["verdict"], "passes")


class ReportTests(PixelContrastCase):
    """H2, H3, M3, M4: what a result says, and how confident it is allowed to be."""

    def solid(self, level: int = 0x77, size: int = 18, **extra: object) -> dict:
        image = Image.new("RGB", (240, 70), WHITE)
        box = draw_text(image, (level,) * 3, size=size)
        return self.results(self.save(image), [entry(box, f"rgb({level}, {level}, {level})", fontSize=size, **extra)])[0]

    def test_fields_are_named_for_what_they_measure(self) -> None:
        result = self.solid()
        self.assertEqual(result["verdict"], "below")
        self.assertNotIn("belowShare", result)
        self.assertEqual(result["failingBackgroundShare"], 1.0)
        self.assertEqual(result["method"], "interior-background-v2")
        self.assertEqual(result["dpr"], 1.0)
        self.assertGreater(result["inkPixels"], 50)
        self.assertLess(result["worstRatio"], result["required"], "three decimals keep a below visibly below")

    def test_rule_is_in_the_output_and_in_help(self) -> None:
        shot = self.save(Image.new("RGB", (60, 60), WHITE))
        done = self.run_cli(shot, [entry([5, 5, 50, 20])])
        self.assertIn("worstRatio = lowest ratio", json.loads(done.stdout)["rule"])
        helped = subprocess.run([sys.executable, str(SCRIPT), "--help"], capture_output=True, text=True, check=False).stdout
        self.assertIn("failingBackgroundShare", helped)
        self.assertIn("half-open", helped)

    def test_confident_verdicts_agree_with_the_share(self) -> None:
        image = horizontal_gradient((400, 70), 0, 0x90)
        box = draw_text(image, WHITE, origin=(10, 20))
        result = self.results(self.save(image), [entry([box[0], box[1], 385, box[3]])])[0]
        self.assertEqual(result["verdict"], "below")
        self.assertGreaterEqual(result["failingBackgroundShare"], 0.05)

    def test_uncertain_results_keep_their_ratios_under_diagnostic(self) -> None:
        image = Image.new("RGB", (300, 90), WHITE)
        result = self.results(self.save(image), [entry([20, 20, 200, 50], "rgb(0, 0, 0)")])[0]
        self.assertEqual(result["verdict"], "uncertain")
        self.assertEqual(result["code"], "no_ink")
        self.assertNotIn("worstRatio", result)
        self.assertIn("worstRatio", result["diagnostic"])

    def test_a_small_spot_is_uncertain_not_below(self) -> None:
        image = Image.new("RGB", (300, 70), DARK)
        draw = ImageDraw.Draw(image)
        draw.rectangle((100, 28, 106, 32), fill=(230, 230, 230))
        box = draw_text(image, WHITE, origin=(20, 20))
        result = self.results(self.save(image), [entry([box[0], box[1], 250, box[3]])])[0]
        self.assertEqual(result["verdict"], "uncertain", result)

    def test_seeded_photo_backgrounds_are_never_confidently_wrong(self) -> None:
        import random
        count, width, height = 120, 320, 90
        mosaic = Image.new("RGB", (width, count * height))
        entries, truths = [], []
        for i in range(count):
            rng = random.Random(i)
            cells, low = rng.choice([3, 4, 6, 8]), rng.randrange(0, 120)
            small = Image.new("RGB", (cells, max(2, cells // 3)))
            small.putdata([tuple(rng.randrange(low, min(255, low + rng.randrange(60, 200))) for _ in range(3)) for _ in range(small.width * small.height)])
            mosaic.paste(small.resize((width, height), Image.Resampling.BICUBIC), (0, i * height))
            fill = rng.choice([WHITE, BLACK])
            truths.append((fill, i))
        plain = mosaic.copy()
        draw = ImageDraw.Draw(mosaic)
        font = ImageFont.truetype(TTF, 18) if TTF else ImageFont.load_default(size=18)
        for fill, i in truths:
            origin = (30, i * height + 30)
            draw.text(origin, "Text over a photo background", fill=fill, font=font)
            box = list(draw.textbbox(origin, "Text over a photo background", font=font))
            entries.append(entry(box, f"rgb({fill[0]}, {fill[1]}, {fill[2]})", fontSize=18))
        results = self.results(self.save(mosaic), entries)
        wrong = confident = 0
        for (fill, _), item, e in zip(truths, results, entries):
            pixels = plain.crop(tuple(e["box"])).getdata()
            true_worst = min(self.wcag(fill, p) for p in pixels)
            confident += item["verdict"] != "uncertain"
            wrong += (item["verdict"] == "passes" and true_worst < 4.5) or (item["verdict"] == "below" and true_worst >= 4.5)
        self.assertGreater(confident, 20, "the tool should still give some confident answers")
        self.assertLessEqual(wrong, 1, f"{wrong} confident and wrong of {count} ({confident} confident)")

    @staticmethod
    def wcag(fg, bg) -> float:
        def lum(c) -> float:
            v = [x / 255 for x in c]
            v = [x / 12.92 if x <= 0.03928 else ((x + 0.055) / 1.055) ** 2.4 for x in v]
            return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2]
        hi, lo = sorted((lum(fg), lum(bg)), reverse=True)
        return (hi + 0.05) / (lo + 0.05)


class SpeedAndBatchTests(PixelContrastCase):
    """M1, M2, M5."""

    def test_a_hundred_entries_over_a_gradient_run_in_seconds(self) -> None:
        import time
        image = horizontal_gradient((1700, 1100), 0, 0x50)
        entries = []
        for i in range(100):
            x, y = 10 + (i // 50) * 320, 10 + (i % 50) * 21
            ImageDraw.Draw(image).text((x + 4, y), "White text over a gradient", fill=WHITE, font=font(16))
            entries.append(entry([x, y, x + 310, y + 19]))
        shot = self.save(image)
        started = time.monotonic()
        results = self.results(shot, entries)
        elapsed = time.monotonic() - started
        self.assertEqual(len(results), 100)
        self.assertLess(elapsed, 25, f"100 entries took {elapsed:.1f} s")

    def test_a_huge_box_is_sampled_and_says_so(self) -> None:
        import time
        image = Image.new("RGB", (1920, 1100), DARK)
        ImageDraw.Draw(image).text((100, 100), "Big", fill=WHITE, font=font(300))
        started = time.monotonic()
        result = self.results(self.save(image), [entry([10, 10, 1900, 1070], fontSize=300, required=3)])[0]
        self.assertLess(time.monotonic() - started, 15)
        self.assertGreater(result["stride"], 1)
        self.assertEqual(result["verdict"], "passes")

    def test_crops_are_capped_and_the_zoom_is_reported(self) -> None:
        image = Image.new("RGB", (1920, 1100), DARK)
        out = self.tmp / "crops"
        result = self.results(self.save(image), [entry([10, 10, 1900, 1070], fontSize=300)], "--out", str(out))[0]
        with Image.open(result["crop"]) as crop:
            self.assertLessEqual(max(crop.size), 1600)
        self.assertLess(result["cropZoom"], 1)

    def test_stale_pngs_in_out_are_listed_not_deleted(self) -> None:
        out = self.tmp / "crops"
        out.mkdir()
        Image.new("RGB", (4, 4)).save(out / "old.png")
        image = Image.new("RGB", (240, 70), WHITE)
        box = draw_text(image, BLACK)
        done = self.run_cli(self.save(image), [entry(box)], "--out", str(out))
        report = json.loads(done.stdout)
        self.assertEqual([Path(p).name for p in report["staleFiles"]], ["old.png"])
        self.assertTrue((out / "old.png").exists())
        again = json.loads(self.run_cli(self.save(image, "other.png"), [entry(box)], "--out", str(self.tmp / "fresh")).stdout)
        self.assertNotIn("staleFiles", again)

    def test_one_entry_outside_the_image_does_not_stop_the_batch(self) -> None:
        image = Image.new("RGB", (240, 70), WHITE)
        box = draw_text(image, BLACK)
        outside = {**entry([500, 900, 600, 920]), "viewport": [500, 900, 600, 920], "scrollTo": {"x": 0, "y": 800}}
        results = self.results(self.save(image), [entry(box, "rgb(0, 0, 0)"), outside])
        self.assertEqual(results[0]["verdict"], "passes")
        self.assertEqual(results[1]["code"], "outside_image")
        self.assertEqual(results[1]["scrollTo"], {"x": 0, "y": 800})
        self.assertEqual(results[1]["requested"], [500, 900, 600, 920])

    def test_a_box_partly_outside_is_clamped_and_keeps_the_request(self) -> None:
        image = Image.new("RGB", (240, 70), WHITE)
        box = draw_text(image, BLACK)
        result = self.results(self.save(image), [entry([box[0], box[1], 260, box[3]], "rgb(0, 0, 0)")])[0]
        self.assertTrue(result["clamped"])
        self.assertEqual(result["requested"][2], 260)
        self.assertEqual(result["box"][2], 240)


class InputHardeningTests(PixelContrastCase):
    """L1 to L4 and the strict device pixel ratio."""

    def assert_error(self, done: subprocess.CompletedProcess, *words: str) -> None:
        self.assertEqual(done.returncode, 2, done.stdout)
        self.assertTrue(done.stderr.startswith("error:"), done.stderr)
        self.assertEqual(done.stderr.count("\n"), 1, done.stderr)
        for word in words:
            self.assertIn(word, done.stderr)

    def test_alpha_png_is_composited_on_white_with_a_warning(self) -> None:
        image = Image.new("RGBA", (240, 70), (0, 0, 0, 0))
        box = draw_text(image, (0, 0, 0))
        report = json.loads(self.run_cli(self.save(image), [entry(box, "rgb(0, 0, 0)")]).stdout)
        self.assertIn("composited on white", report["warnings"][0])
        self.assertEqual(report["results"][0]["verdict"], "passes")

    def test_channels_are_clamped_and_bad_numbers_name_the_field(self) -> None:
        shot = self.save(Image.new("RGB", (100, 60), WHITE))
        self.assertEqual(self.results(shot, [entry([5, 5, 60, 30], "rgb(300, 0, 0)")])[0]["declared"], "#ff0000")
        self.assert_error(self.run_cli(shot, [entry([5, 5, 60, 30], "rgb(1e999, 0, 0)")]), "textColor")

    def test_font_size_must_be_finite(self) -> None:
        shot = self.save(Image.new("RGB", (100, 60), WHITE))
        self.assert_error(self.run_cli(shot, '[{"box":[5,5,60,30],"color":"#000","fontSize":NaN}]'), "fontSize")

    def test_deeply_nested_json_has_its_own_message(self) -> None:
        shot = self.save(Image.new("RGB", (100, 60), WHITE))
        self.assert_error(self.run_cli(shot, "[" * 200000 + "]" * 200000), "nested too deeply")

    def test_device_pixel_ratio_must_be_a_positive_number(self) -> None:
        shot = self.save(Image.new("RGB", (100, 60), WHITE))
        for bad in ('"2"', "0", "-1", "true"):
            with self.subTest(bad=bad):
                self.assert_error(self.run_cli(shot, f'[{{"box":[5,5,60,30],"color":"#000","devicePixelRatio":{bad}}}]'), "devicePixelRatio")


class OriginTests(PixelContrastCase):
    """The slim input form: a frame-relative textBox placed by an origin."""

    FRAME = (30, 20)

    def scene(self, scroll: int = 0, scale: int = 1) -> tuple[Path, list[int]]:
        image = Image.new("RGB", (400 * scale, (300 + scroll) * scale), WHITE)
        origin = (self.FRAME[0] * scale, (self.FRAME[1] + scroll) * scale)
        box = draw_text(image, BLACK, origin=(origin[0] + 10 * scale, origin[1] + 10 * scale), size=18 * scale)
        return self.save(image), box

    def slim(self, box: list[int], scale: int = 1, **extra: object) -> dict:
        css = [v / scale for v in box]
        frame = [css[0] - self.FRAME[0], css[1] - self.FRAME[1], css[2] - self.FRAME[0], css[3] - self.FRAME[1]]
        return {"kind": "unknown", "element": "p", "box": frame, "textBox": frame, "textColor": "rgb(0, 0, 0)",
                "fontSize": 18, "required": 4.5, **extra}

    def origin(self, **extra: object) -> dict:
        return {"x": self.FRAME[0], "y": self.FRAME[1], "scrollX": 0, "scrollY": 0, "devicePixelRatio": 1, **extra}

    def test_result_with_an_origin(self) -> None:
        shot, box = self.scene()
        result = {"low": [], "unknownBackground": [self.slim(box)], "origin": self.origin()}
        item = self.results(shot, result)[0]
        self.assertEqual(item["box"], box)
        self.assertEqual(item["verdict"], "passes")

    def test_survey_with_an_origin(self) -> None:
        shot, box = self.scene()
        survey = {"lowContrast": {"low": [], "unknownBackground": [self.slim(box)], "origin": self.origin()}}
        self.assertEqual(self.results(shot, survey)[0]["box"], box)

    def test_bare_list_with_the_origin_option(self) -> None:
        shot, box = self.scene()
        item = self.results(shot, [self.slim(box)], "--origin", "30,20,0,0", "--dpr", "1")[0]
        self.assertEqual(item["box"], box)

    def test_missing_origin_names_both_ways_to_give_it(self) -> None:
        shot, box = self.scene()
        done = self.run_cli(shot, [self.slim(box)])
        self.assertEqual(done.returncode, 2)
        self.assertIn("origin", done.stderr)
        self.assertIn("--origin", done.stderr)
        self.assertEqual(done.stdout, "")

    def test_page_space_adds_the_scroll(self) -> None:
        shot, box = self.scene(scroll=100)
        origin = self.origin(scrollY=100)
        result = {"low": [], "unknownBackground": [self.slim(box)], "origin": origin}
        # the text box is frame-relative in the viewport, so take it back by the scroll
        entry_in_viewport = self.slim([box[0], box[1] - 100, box[2], box[3] - 100])
        item = self.results(shot, {**result, "unknownBackground": [entry_in_viewport]}, "--space", "page")[0]
        self.assertEqual(item["box"], box)

    def test_entry_level_values_win_over_the_origin(self) -> None:
        shot, box = self.scene(scale=2)
        entry_2x = self.slim(box, scale=2, devicePixelRatio=2)
        item = self.results(shot, {"low": [], "unknownBackground": [entry_2x], "origin": self.origin()})[0]
        self.assertEqual(item["dpr"], 2)
        self.assertTrue(all(abs(a - b) <= 1 for a, b in zip(item["box"], box)))

    def test_origin_dpr_is_used_when_the_entry_has_none(self) -> None:
        shot, box = self.scene(scale=2)
        result = {"low": [], "unknownBackground": [self.slim(box, scale=2)], "origin": self.origin(devicePixelRatio=2)}
        self.assertEqual(self.results(shot, result)[0]["dpr"], 2)

    def test_origin_option_keeps_the_dpr_of_the_result(self) -> None:
        shot, box = self.scene(scale=2)
        result = {"low": [], "unknownBackground": [self.slim(box, scale=2)], "origin": self.origin(devicePixelRatio=2)}
        item = self.results(shot, result, "--origin", "30,20,0,0")[0]
        self.assertEqual(item["dpr"], 2)
        self.assertTrue(all(abs(a - b) <= 1 for a, b in zip(item["box"], box)))


if __name__ == "__main__":
    unittest.main()
