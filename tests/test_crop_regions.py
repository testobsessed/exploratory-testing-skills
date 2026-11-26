"""Tests for skills/observe-visual/scripts/crop-regions.py (unittest, Pillow fixtures)."""

from __future__ import annotations

import hashlib
import importlib.util
import json
import subprocess
import sys
import tempfile
import unittest
from unittest import mock
from pathlib import Path

from PIL import Image

SCRIPT = Path(__file__).resolve().parents[1] / "skills" / "observe-visual" / "scripts" / "crop-regions.py"
WHITE = (255, 255, 255)
RED = (255, 0, 0)
MAGENTA = (255, 0, 255)


def make_screenshot(path: Path, size: tuple[int, int] = (200, 100)) -> Path:
    """White image with a red block at x 50..69, y 40..49."""
    image = Image.new("RGB", size, WHITE)
    image.paste(RED, (50, 40, 70, 50))
    image.save(path)
    return path


def load_module():
    spec = importlib.util.spec_from_file_location("crop_regions", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def open_rgb(path: str | Path) -> Image.Image:
    with Image.open(path) as image:
        return image.convert("RGB")


def region(rid: str = "r1", box: list[float] | None = None, **extra: object) -> dict:
    box = box if box is not None else [40, 30, 80, 60]
    return {
        "id": rid, "probe": "offScaleSpacing", "label": f"label {rid}", "measure": "padding 13px",
        "viewport": box, "page": box, "devicePixelRatio": 1, **extra,
    }


class CropTestCase(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.tmp = Path(self._tmp.name)
        self.shot = make_screenshot(self.tmp / "shot.png")
        self.out = self.tmp / "out"

    def run_cli(self, regions: object, *args: str, via_stdin: bool = False, shot: Path | None = None):
        text = regions if isinstance(regions, str) else json.dumps(regions)
        command = [sys.executable, str(SCRIPT), str(shot or self.shot), "--out", str(self.out), *args]
        if via_stdin:
            return subprocess.run(command, input=text, capture_output=True, text=True, check=False)
        regions_file = self.tmp / "regions.json"
        regions_file.write_text(text, encoding="utf-8")
        return subprocess.run([*command, "--regions", str(regions_file)], capture_output=True, text=True, check=False)

    def run_ok(self, regions: object, *args: str, **kwargs: object) -> dict:
        result = self.run_cli(regions, *args, **kwargs)
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout)

    def assert_fails(self, result: subprocess.CompletedProcess, fragment: str) -> None:
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("error:", result.stderr)
        self.assertIn(fragment, result.stderr)
        self.assertEqual(result.stdout, "")


class CropOutputTests(CropTestCase):
    def test_crop_is_zoomed_three_times_by_default_with_hard_pixel_edges(self) -> None:
        index = self.run_ok([region()])
        crop = open_rgb(index["crops"][0]["file"])
        self.assertEqual(crop.size, (120, 90))
        self.assertEqual(crop.getpixel((0, 0)), WHITE)
        self.assertEqual(crop.getpixel((29, 29)), WHITE)
        self.assertEqual(crop.getpixel((30, 30)), RED)
        self.assertEqual(crop.getpixel((89, 59)), RED)
        self.assertEqual(crop.getpixel((90, 60)), WHITE)
        colours = {colour for _, colour in crop.getcolors(maxcolors=100000)}
        self.assertEqual(colours, {WHITE, RED}, "no blended pixels")

    def test_zoom_option(self) -> None:
        index = self.run_ok([region()], "--zoom", "2")
        self.assertEqual(open_rgb(index["crops"][0]["file"]).size, (80, 60))
        self.assertEqual(index["crops"][0]["outputSize"], [80, 60])

    def test_device_pixel_ratio_from_the_region(self) -> None:
        index = self.run_ok([region(box=[20, 15, 40, 30], devicePixelRatio=2)])
        entry = index["crops"][0]
        self.assertEqual(entry["box"], [40, 30, 80, 60])
        self.assertEqual(open_rgb(entry["file"]).size, (120, 90))

    def test_dpr_option_overrides_the_region(self) -> None:
        index = self.run_ok([region(box=[20, 15, 40, 30], devicePixelRatio=1)], "--dpr", "2")
        self.assertEqual(index["crops"][0]["box"], [40, 30, 80, 60])

    def test_page_space_uses_document_coordinates(self) -> None:
        moved = region(box=[0, 0, 10, 10])
        moved["page"] = [40, 30, 80, 60]
        index = self.run_ok([moved], "--space", "page")
        self.assertEqual(index["crops"][0]["box"], [40, 30, 80, 60])
        self.assertEqual(index["space"], "page")
        viewport_index = self.run_ok([moved])
        self.assertEqual(viewport_index["crops"][0]["box"], [0, 0, 10, 10])

    def test_margin_option_is_added_around_the_box(self) -> None:
        index = self.run_ok([region(box=[40, 30, 80, 60])], "--margin", "5")
        self.assertEqual(index["crops"][0]["box"], [35, 25, 85, 65])
        shrunk = self.run_ok([region(box=[40, 30, 80, 60])], "--margin", "-5")
        self.assertEqual(shrunk["crops"][0]["box"], [45, 35, 75, 55])

    def test_fractional_boxes_grow_to_whole_pixels(self) -> None:
        index = self.run_ok([region(box=[40.2, 30.2, 79.6, 59.1])])
        self.assertEqual(index["crops"][0]["box"], [40, 30, 80, 60])

    def test_index_maps_id_file_probe_label_and_measure(self) -> None:
        index = self.run_ok([region("a1"), region("b2", box=[0, 0, 20, 20])])
        self.assertEqual([c["id"] for c in index["crops"]], ["a1", "b2"])
        first = index["crops"][0]
        self.assertEqual((first["probe"], first["label"], first["measure"]), ("offScaleSpacing", "label a1", "padding 13px"))
        self.assertEqual(first["n"], 1)
        self.assertTrue(first["file"].endswith("a1.png"))
        self.assertTrue(Path(first["file"]).is_file())
        self.assertEqual(index["imageSize"], [200, 100])
        self.assertTrue(Path(index["overview"]).is_file())
        self.assertNotIn("clamped", first)

    def test_overview_has_numbered_outlines_and_the_same_size(self) -> None:
        index = self.run_ok([region("a1", box=[40, 40, 100, 90])])
        overview = open_rgb(index["overview"])
        self.assertEqual(overview.size, (200, 100))
        self.assertEqual(overview.getpixel((40, 65)), MAGENTA, "left edge")
        self.assertEqual(overview.getpixel((99, 65)), MAGENTA, "right edge")
        self.assertEqual(overview.getpixel((70, 40)), MAGENTA, "top edge")
        self.assertEqual(overview.getpixel((70, 89)), MAGENTA, "bottom edge")
        self.assertEqual(overview.getpixel((90, 80)), WHITE, "interior is untouched")
        self.assertEqual(overview.getpixel((60, 45)), RED, "screenshot content survives")
        self.assertEqual(overview.getpixel((40, 38)), MAGENTA, "number tag sits above the box")

    def test_number_tag_goes_inside_when_there_is_no_room_above(self) -> None:
        index = self.run_ok([region("a1", box=[10, 0, 90, 60])])
        overview = open_rgb(index["overview"])
        self.assertEqual(overview.getpixel((12, 2)), MAGENTA)

    def test_input_file_is_never_modified(self) -> None:
        digest = hashlib.sha256(self.shot.read_bytes()).hexdigest()
        mtime = self.shot.stat().st_mtime_ns
        self.run_ok([region()])
        self.assertEqual(hashlib.sha256(self.shot.read_bytes()).hexdigest(), digest)
        self.assertEqual(self.shot.stat().st_mtime_ns, mtime)

    def test_regions_from_stdin_and_wrapped_object(self) -> None:
        index = self.run_ok({"regions": [region()]}, via_stdin=True)
        self.assertEqual(len(index["crops"]), 1)

    def test_empty_list_writes_only_the_overview(self) -> None:
        index = self.run_ok([])
        self.assertEqual(index["crops"], [])
        self.assertTrue(Path(index["overview"]).is_file())

    def test_non_ascii_labels_survive(self) -> None:
        index = self.run_ok([region(label="Bouton été ✓")])
        self.assertEqual(index["crops"][0]["label"], "Bouton été ✓")


class ClampingTests(CropTestCase):
    def test_region_past_the_image_is_clamped_and_reported(self) -> None:
        index = self.run_ok([region(box=[-10, -10, 30, 30])])
        entry = index["crops"][0]
        self.assertTrue(entry["clamped"])
        self.assertEqual(entry["box"], [0, 0, 30, 30])
        self.assertEqual(entry["requested"], [-10, -10, 30, 30])
        self.assertEqual(open_rgb(entry["file"]).size, (90, 90))

    def test_clamp_on_the_far_edges(self) -> None:
        index = self.run_ok([region(box=[180, 80, 260, 140])])
        self.assertEqual(index["crops"][0]["box"], [180, 80, 200, 100])
        self.assertTrue(index["crops"][0]["clamped"])

    def test_region_fully_outside_is_skipped_with_its_scroll_hint(self) -> None:
        outside = region("far", box=[10, 1500, 90, 1560], offscreen=True, scrollTo={"x": 0, "y": 1120})
        index = self.run_ok([outside, region("ok")])
        self.assertEqual([c["id"] for c in index["crops"]], ["ok"])
        self.assertEqual(index["skipped"][0]["id"], "far")
        self.assertEqual(index["skipped"][0]["code"], "outside_image")
        self.assertIn("outside", index["skipped"][0]["reason"])
        self.assertEqual(index["skipped"][0]["scrollTo"], {"x": 0, "y": 1120})
        self.assertFalse((self.out / "far.png").exists())

    def test_region_touching_the_edge_only_is_outside(self) -> None:
        index = self.run_ok([region("edge", box=[200, 10, 230, 40])])
        self.assertEqual(index["crops"], [])
        self.assertEqual(index["skipped"][0]["id"], "edge")


class ErrorTests(CropTestCase):
    def test_missing_screenshot(self) -> None:
        self.assert_fails(self.run_cli([region()], shot=self.tmp / "nope.png"), "does not exist")

    def test_not_a_png(self) -> None:
        jpeg = self.tmp / "shot.png"
        Image.new("RGB", (10, 10)).save(jpeg, format="JPEG")
        self.assert_fails(self.run_cli([region()], shot=jpeg), "not a PNG")

    def test_text_file_is_not_a_png(self) -> None:
        text = self.tmp / "notes.png"
        text.write_text("hello", encoding="utf-8")
        self.assert_fails(self.run_cli([region()], shot=text), "not a PNG")

    def test_truncated_png(self) -> None:
        broken = self.tmp / "broken.png"
        broken.write_bytes(self.shot.read_bytes()[:60])
        self.assert_fails(self.run_cli([region()], shot=broken), "cannot read")

    def test_malformed_json(self) -> None:
        self.assert_fails(self.run_cli("{not json"), "not valid JSON")

    def test_json_that_is_not_a_list(self) -> None:
        self.assert_fails(self.run_cli({"nope": 1}), "list of regions")

    def test_region_without_a_box(self) -> None:
        broken = {"id": "x", "probe": "p", "label": "l", "measure": "m"}
        self.assert_fails(self.run_cli([broken]), "region 1")

    def test_region_with_a_bad_box(self) -> None:
        self.assert_fails(self.run_cli([region(box=[10, 10, 5, 5])]), "region 1")
        self.assert_fails(self.run_cli([region(box=[1, 2, 3])]), "region 1")
        self.assert_fails(self.run_cli([region(box=["a", 2, 3, 4])]), "region 1")

    def test_region_that_is_not_an_object(self) -> None:
        self.assert_fails(self.run_cli([5]), "region 1")

    def test_duplicate_ids(self) -> None:
        self.assert_fails(self.run_cli([region("a"), region("a")]), "duplicate id")

    def test_id_that_is_not_a_safe_file_name(self) -> None:
        self.assert_fails(self.run_cli([region("../evil")]), "id")

    def test_bad_numeric_options(self) -> None:
        self.assert_fails(self.run_cli([region()], "--zoom", "0"), "zoom")
        self.assert_fails(self.run_cli([region()], "--dpr", "-1"), "dpr")

    def test_missing_regions_file(self) -> None:
        command = [sys.executable, str(SCRIPT), str(self.shot), "--out", str(self.out), "--regions", str(self.tmp / "none.json")]
        self.assert_fails(subprocess.run(command, capture_output=True, text=True, check=False), "does not exist")

    def test_refuses_to_overwrite_the_input(self) -> None:
        clash = make_screenshot(self.tmp / "overview.png")
        command = [sys.executable, str(SCRIPT), str(clash), "--out", str(self.tmp)]
        result = subprocess.run(command, input="[]", capture_output=True, text=True, check=False)
        self.assert_fails(result, "overwrite")
        self.assertEqual(open_rgb(clash).getpixel((0, 0)), WHITE)


class ReviewFixTests(CropTestCase):
    def test_non_utf8_regions_file_is_a_clean_error(self) -> None:
        (self.tmp / "utf16.json").write_bytes(b"\xff\xfe[\x00]\x00")
        command = [sys.executable, str(SCRIPT), str(self.shot), "--out", str(self.out), "--regions", str(self.tmp / "utf16.json")]
        result = subprocess.run(command, capture_output=True, text=True, check=False)
        self.assert_fails(result, "UTF-8")
        self.assertNotIn("Traceback", result.stderr)

    def test_non_utf8_stdin_is_a_clean_error(self) -> None:
        command = [sys.executable, str(SCRIPT), str(self.shot), "--out", str(self.out)]
        result = subprocess.run(command, input=b"\xff\xfe[]", capture_output=True, check=False)
        self.assertEqual(result.returncode, 2)
        self.assertIn(b"UTF-8", result.stderr)
        self.assertNotIn(b"Traceback", result.stderr)

    def test_out_that_is_a_file_or_under_a_file(self) -> None:
        blocker = self.tmp / "blocker"
        blocker.write_text("x", encoding="utf-8")
        for target in (blocker, blocker / "sub"):
            result = self.run_cli([region()], "--out", str(target))
            self.assert_fails(result, "cannot write")
            self.assertNotIn("Traceback", result.stderr)

    def test_non_finite_or_huge_scale_is_rejected(self) -> None:
        self.assert_fails(self.run_cli('[{"id":"a","viewport":[0,0,5,5],"devicePixelRatio":1e999}]'), "devicePixelRatio")
        self.assert_fails(self.run_cli([region(devicePixelRatio=1000)]), "devicePixelRatio")
        self.assert_fails(self.run_cli([region(devicePixelRatio="2")]), "devicePixelRatio")
        self.assert_fails(self.run_cli([region(box=[0, 0, 1e308, 10])], "--dpr", "3"), "out of range")
        self.assert_fails(self.run_cli('[{"id":"a","viewport":[0,0,NaN,5]}]'), "finite")
        self.assert_fails(self.run_cli([region()], "--dpr", "1000"), "dpr")
        self.assert_fails(self.run_cli([region()], "--zoom", "nan"), "zoom")
        self.assert_fails(self.run_cli([region()], "--margin", "inf"), "margin")

    def test_zoom_is_capped_and_the_zoom_used_is_reported(self) -> None:
        index = self.run_ok([region()], "--zoom", "100000")
        entry = index["crops"][0]
        self.assertEqual(entry["zoom"], 16)
        self.assertEqual(entry["outputSize"], [640, 480])
        self.assertEqual(self.run_ok([region()])["crops"][0]["zoom"], 3)

    def test_output_side_is_capped_by_lowering_the_zoom(self) -> None:
        wide = self.tmp / "wide.png"
        Image.new("RGB", (1000, 10), WHITE).save(wide)
        index = self.run_ok([region(box=[0, 0, 1000, 10])], "--zoom", "16", shot=wide)
        entry = index["crops"][0]
        self.assertEqual(entry["zoom"], 8)
        self.assertEqual(entry["outputSize"], [8000, 80])
        self.assertEqual(open_rgb(entry["file"]).size, (8000, 80))

    def test_decompression_bomb_is_a_clean_error(self) -> None:
        module = load_module()
        with mock.patch.object(Image, "MAX_IMAGE_PIXELS", 10):
            with self.assertRaises(module.CropError) as caught:
                module.load_screenshot(self.shot)
        self.assertIn("cannot read", str(caught.exception))

    def test_ids_that_differ_only_by_case_are_duplicates(self) -> None:
        self.assert_fails(self.run_cli([region("A"), region("a")]), "duplicate id")

    def test_reserved_ids_are_rejected(self) -> None:
        for name in ("overview", "Overview", "con", "NUL", "com1", "LPT9", "aux", "prn"):
            self.assert_fails(self.run_cli([region(name)]), "reserved")

    def test_margin_that_leaves_nothing_is_reported_as_such(self) -> None:
        index = self.run_ok([region("tiny", box=[10, 10, 20, 20])], "--margin", "-6")
        self.assertEqual(index["crops"], [])
        skipped = index["skipped"][0]
        self.assertEqual((skipped["id"], skipped["code"]), ("tiny", "empty_after_margin"))
        self.assertIn("margin", skipped["reason"])
        self.assertNotIn("outside", skipped["reason"])

    def test_stale_files_from_an_earlier_run_are_listed_and_kept(self) -> None:
        first = self.run_ok([region("a"), region("b")])
        self.assertNotIn("staleFiles", first)
        second = self.run_ok([region("a")])
        self.assertEqual([Path(f).name for f in second["staleFiles"]], ["b.png"])
        self.assertTrue((self.out / "b.png").is_file())

    def test_help_says_which_space_matches_which_capture(self) -> None:
        result = subprocess.run([sys.executable, str(SCRIPT), "--help"], capture_output=True, text=True, check=False)
        text = " ".join(result.stdout.split())
        self.assertIn("cannot detect", text)
        self.assertIn("full-page", text)

    def test_terminal_stdin_without_regions_fails_instead_of_blocking(self) -> None:
        module = load_module()

        class Terminal:
            def isatty(self) -> bool:
                return True

        with mock.patch.object(sys, "stdin", Terminal()):
            with self.assertRaises(module.CropError) as caught:
                module.read_regions_text(None)
        self.assertIn("--regions", str(caught.exception))

    def test_half_open_boxes_one_pixel_at_the_corners(self) -> None:
        corner = self.tmp / "corner.png"
        image = Image.new("RGB", (200, 100), WHITE)
        image.putpixel((0, 0), RED)
        image.putpixel((199, 99), (0, 0, 255))
        image.save(corner)
        index = self.run_ok(
            [region("tl", box=[0, 0, 1, 1]), region("br", box=[199, 99, 200, 100]), region("past", box=[200, 100, 201, 101])],
            "--zoom", "2", shot=corner,
        )
        top_left, bottom_right = index["crops"]
        self.assertEqual((top_left["box"], bottom_right["box"]), ([0, 0, 1, 1], [199, 99, 200, 100]))
        self.assertNotIn("clamped", top_left)
        self.assertNotIn("clamped", bottom_right)
        self.assertEqual(open_rgb(top_left["file"]).getcolors(), [(4, RED)])
        self.assertEqual(open_rgb(bottom_right["file"]).getcolors(), [(4, (0, 0, 255))])
        self.assertEqual(index["skipped"][0]["id"], "past")


def bare_region(rid: str, box: list[float], **extra: object) -> dict:
    return {"id": rid, "probe": "p", "label": "l", "measure": "m", "viewport": box, "page": box, **extra}


class ObjectFormTests(CropTestCase):
    """The regions() return value: an object with a top-level devicePixelRatio."""

    def test_top_level_ratio_applies_to_regions_without_their_own(self) -> None:
        wrapped = {"devicePixelRatio": 2, "scroll": {"x": 0, "y": 0}, "total": 1,
                   "dropped": {"count": 0, "byProbe": {}}, "regions": [bare_region("a", [20, 15, 40, 30])]}
        index = self.run_ok(wrapped)
        self.assertEqual(index["crops"][0]["box"], [40, 30, 80, 60])
        self.assertNotIn("dropped", index, "nothing was cut, so nothing to report")

    def test_a_region_ratio_wins_over_the_top_level_ratio(self) -> None:
        wrapped = {"devicePixelRatio": 2, "regions": [bare_region("a", [20, 15, 40, 30], devicePixelRatio=1)]}
        self.assertEqual(self.run_ok(wrapped)["crops"][0]["box"], [20, 15, 40, 30])

    def test_dpr_option_wins_over_both(self) -> None:
        wrapped = {"devicePixelRatio": 2, "regions": [bare_region("a", [20, 15, 40, 30], devicePixelRatio=3)]}
        self.assertEqual(self.run_ok(wrapped, "--dpr", "1")["crops"][0]["box"], [20, 15, 40, 30])

    def test_a_bare_list_with_per_region_ratios_still_works(self) -> None:
        index = self.run_ok([bare_region("a", [20, 15, 40, 30], devicePixelRatio=2)])
        self.assertEqual(index["crops"][0]["box"], [40, 30, 80, 60])

    def test_invalid_top_level_ratio_is_a_clean_error(self) -> None:
        for bad in (0, -1, 1000, "2", True):
            result = self.run_cli({"devicePixelRatio": bad, "regions": []})
            self.assert_fails(result, "devicePixelRatio")
        self.assert_fails(self.run_cli('{"devicePixelRatio":1e999,"regions":[]}'), "devicePixelRatio")

    def test_a_cut_made_by_regions_is_repeated_in_the_index(self) -> None:
        dropped = {"count": 70, "byProbe": {"offScaleSpacing": 70}}
        index = self.run_ok({"devicePixelRatio": 1, "total": 100, "dropped": dropped, "regions": [bare_region("a", [0, 0, 10, 10])]})
        self.assertEqual(index["dropped"], dropped)
        self.assertEqual(index["total"], 100)

    def test_the_scroll_hint_of_a_skipped_region_survives_in_the_object_form(self) -> None:
        far = bare_region("far", [0, 2000, 50, 2050], offscreen=True, scrollTo={"x": 0, "y": 1700})
        index = self.run_ok({"devicePixelRatio": 1, "regions": [far]})
        self.assertEqual(index["skipped"][0]["scrollTo"], {"x": 0, "y": 1700})

    def test_strip_ids_with_a_letter_suffix_are_accepted(self) -> None:
        index = self.run_ok({"devicePixelRatio": 1, "regions": [bare_region("edge3a", [0, 0, 10, 10]), bare_region("edge3b", [20, 20, 30, 30])]})
        self.assertEqual([c["id"] for c in index["crops"]], ["edge3a", "edge3b"])


if __name__ == "__main__":
    unittest.main()
