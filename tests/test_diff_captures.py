"""Tests for skills/observe-visual/scripts/diff-captures.py (CLI level).

Every PNG is built with Pillow in a temporary directory; nothing binary is
committed. Run from the repository root:

    python -m unittest discover -s tests -p "test_diff_captures.py"
"""

from __future__ import annotations

import hashlib
import importlib.util
import json
import random
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from typing import Any, Sequence

from PIL import Image, ImageDraw

SCRIPT = (
    Path(__file__).resolve().parents[1]
    / "skills"
    / "observe-visual"
    / "scripts"
    / "diff-captures.py"
)

WHITE = (255, 255, 255)
BLACK = (0, 0, 0)
BLUE = (20, 60, 200)

Rect = tuple[tuple[int, int, int, int], tuple[int, int, int]]


def make_png(
    path: Path,
    size: tuple[int, int] = (400, 300),
    rects: Sequence[Rect] = (),
    background: tuple[int, int, int] = WHITE,
) -> Path:
    """Write a PNG; each rect is a half-open box (x0, y0, x1, y1) plus colour."""
    image = Image.new("RGB", size, background)
    draw = ImageDraw.Draw(image)
    for (x0, y0, x1, y1), color in rects:
        draw.rectangle((x0, y0, x1 - 1, y1 - 1), fill=color)
    image.save(path)
    return path


def sha(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


class DiffCapturesTestCase(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.dir = Path(self._tmp.name)
        self.out = self.dir / "out"

    def run_cli(
        self, before: Path, after: Path, *extra: str, out: Path | None = None
    ) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [
                sys.executable,
                str(SCRIPT),
                str(before),
                str(after),
                "--out",
                str(out if out is not None else self.out),
                *extra,
            ],
            capture_output=True,
            text=True,
            check=False,
        )

    def diff(self, before: Path, after: Path, *extra: str) -> dict[str, Any]:
        result = self.run_cli(before, after, *extra)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stderr, "")
        lines = result.stdout.strip().splitlines()
        self.assertEqual(len(lines), 1, "stdout must be one compact JSON line")
        return json.loads(lines[0])

    def pair(
        self,
        rects: Sequence[Rect],
        size: tuple[int, int] = (400, 300),
        before_rects: Sequence[Rect] = (),
    ) -> tuple[Path, Path]:
        before = make_png(self.dir / "before.png", size, before_rects)
        after = make_png(self.dir / "after.png", size, rects)
        return before, after


class TestComparison(DiffCapturesTestCase):
    def test_identical_images(self) -> None:
        before, after = self.pair([])
        data = self.diff(before, after)
        self.assertTrue(data["identical"])
        self.assertTrue(data["sizesMatch"])
        self.assertEqual(data["beforeSize"], [400, 300])
        self.assertEqual(data["afterSize"], [400, 300])
        self.assertEqual(data["changedPixels"], 0)
        self.assertEqual(data["changedRatio"], 0)
        self.assertEqual(data["regions"], [])
        self.assertTrue((self.out / "overview.png").is_file())

    def test_single_rectangle_has_exact_box(self) -> None:
        before, after = self.pair([((100, 50, 140, 80), BLACK)])
        data = self.diff(before, after)
        self.assertFalse(data["identical"])
        self.assertEqual(len(data["regions"]), 1)
        region = data["regions"][0]
        self.assertEqual(region["id"], 1)
        self.assertEqual(region["box"], [100, 50, 140, 80])
        self.assertEqual(region["changedPixels"], 40 * 30)
        self.assertEqual(data["changedPixels"], 1200)
        self.assertAlmostEqual(data["changedRatio"], 1200 / (400 * 300), places=5)
        self.assertTrue(Path(region["file"]).is_file())
        self.assertNotIn("cssBox", region)

    def test_region_image_shows_highlight_and_scales_with_zoom(self) -> None:
        before, after = self.pair([((100, 50, 140, 80), BLACK)])
        small = self.diff(before, after, "--zoom", "1")["regions"][0]
        with Image.open(small["file"]) as small_image:
            small_size = small_image.size
        big = self.diff(before, after, "--zoom", "4")["regions"][0]
        with Image.open(big["file"]) as image:
            colors = {c for _, c in image.convert("RGB").getcolors(1_000_000)}
            self.assertIn((255, 0, 255), colors)
            self.assertGreater(image.size[0], small_size[0] * 3)
        self.assertEqual(big["zoom"], 4)

    def test_two_distant_changes_give_two_regions(self) -> None:
        before, after = self.pair(
            [((20, 20, 60, 50), BLACK), ((300, 220, 360, 270), BLUE)]
        )
        data = self.diff(before, after)
        self.assertEqual([r["id"] for r in data["regions"]], [1, 2])
        self.assertEqual(data["regions"][0]["box"], [20, 20, 60, 50])
        self.assertEqual(data["regions"][1]["box"], [300, 220, 360, 270])
        self.assertNotEqual(data["regions"][0]["file"], data["regions"][1]["file"])

    def test_nearby_changes_merge_and_gap_is_configurable(self) -> None:
        # Five unchanged pixels between the rectangles.
        before, after = self.pair(
            [((100, 100, 120, 120), BLACK), ((125, 100, 145, 120), BLACK)]
        )
        merged = self.diff(before, after)
        self.assertEqual(len(merged["regions"]), 1)
        self.assertEqual(merged["regions"][0]["box"], [100, 100, 145, 120])
        self.assertEqual(merged["regions"][0]["changedPixels"], 800)
        split = self.diff(before, after, "--merge-gap", "4")
        self.assertEqual(len(split["regions"]), 2)
        touching = self.diff(before, after, "--merge-gap", "5")
        self.assertEqual(len(touching["regions"]), 1)

    def test_merge_works_across_tile_boundaries(self) -> None:
        before, after = self.pair(
            [((60, 60, 70, 70), BLACK), ((70, 60, 200, 70), BLACK)]
        )
        data = self.diff(before, after)
        self.assertEqual([r["box"] for r in data["regions"]], [[60, 60, 200, 70]])

    def test_large_merge_gap_does_not_hang_or_break(self) -> None:
        before, after = self.pair(
            [((10, 10, 30, 30), BLACK), ((350, 250, 380, 280), BLACK)]
        )
        data = self.diff(before, after, "--merge-gap", "100000")
        self.assertEqual([r["box"] for r in data["regions"]], [[10, 10, 380, 280]])

    def test_noise_under_threshold_is_ignored(self) -> None:
        before = make_png(self.dir / "before.png", background=(100, 100, 100))
        after = make_png(self.dir / "after.png", background=(105, 98, 103))
        data = self.diff(before, after)
        self.assertTrue(data["identical"])
        self.assertEqual(data["changedPixels"], 0)
        strict = self.diff(before, after, "--threshold", "2")
        self.assertFalse(strict["identical"])
        self.assertEqual(strict["changedPixels"], 400 * 300)

    def test_threshold_boundary_is_exclusive(self) -> None:
        before = make_png(self.dir / "before.png", background=(100, 100, 100))
        after = make_png(self.dir / "after.png", background=(110, 100, 100))
        self.assertTrue(self.diff(before, after, "--threshold", "10")["identical"])
        self.assertFalse(self.diff(before, after, "--threshold", "9")["identical"])

    def test_specks_below_min_area_are_dropped(self) -> None:
        before, after = self.pair([((50, 50, 52, 52), BLACK)])  # 4 pixels
        data = self.diff(before, after)
        self.assertEqual(data["regions"], [])
        self.assertEqual(data["droppedSpecks"], 1)
        self.assertEqual(data["changedPixels"], 4)
        kept = self.diff(before, after, "--min-area", "4")
        self.assertEqual(len(kept["regions"]), 1)
        self.assertEqual(kept["droppedSpecks"], 0)

    def test_speck_next_to_real_change_merges_instead_of_dropping(self) -> None:
        before, after = self.pair(
            [((100, 100, 140, 140), BLACK), ((145, 100, 146, 101), BLACK)]
        )
        data = self.diff(before, after)
        self.assertEqual(len(data["regions"]), 1)
        self.assertEqual(data["regions"][0]["box"], [100, 100, 146, 140])

    def test_ignore_region_masks_changes(self) -> None:
        before, after = self.pair(
            [((10, 10, 50, 30), BLACK), ((200, 100, 240, 140), BLACK)]
        )
        one = self.diff(before, after, "--ignore", "0,0,100,100")
        self.assertEqual([r["box"] for r in one["regions"]], [[200, 100, 240, 140]])
        both = self.diff(
            before, after, "--ignore", "0,0,100,100", "--ignore", "190,90,250,150"
        )
        self.assertTrue(both["identical"])

    def test_ignore_partially_covering_a_change_keeps_the_rest(self) -> None:
        before, after = self.pair([((100, 100, 140, 140), BLACK)])
        data = self.diff(before, after, "--ignore", "100,100,120,140")
        self.assertEqual(data["regions"][0]["box"], [120, 100, 140, 140])

    def test_expect_change_in_true_and_false(self) -> None:
        before, after = self.pair([((100, 50, 140, 80), BLACK)])
        hit = self.diff(before, after, "--expect-change-in", "90,40,150,90")
        self.assertIs(hit["expectedChange"], True)
        self.assertEqual(hit["expectedChangeRegions"], [1])
        miss = self.diff(before, after, "--expect-change-in", "300,200,340,240")
        self.assertIs(miss["expectedChange"], False)
        self.assertEqual(miss["expectedChangeRegions"], [])
        touching = self.diff(before, after, "--expect-change-in", "140,50,200,80")
        self.assertIs(touching["expectedChange"], False)

    def test_expect_change_absent_when_not_requested(self) -> None:
        before, after = self.pair([((100, 50, 140, 80), BLACK)])
        self.assertNotIn("expectedChange", self.diff(before, after))

    def test_expect_change_false_when_images_identical(self) -> None:
        before, after = self.pair([])
        data = self.diff(before, after, "--expect-change-in", "0,0,400,300")
        self.assertIs(data["expectedChange"], False)

    def test_scale_factor_adds_css_boxes(self) -> None:
        before, after = self.pair([((100, 50, 140, 80), BLACK)])
        data = self.diff(before, after, "--scale-factor", "2")
        self.assertEqual(data["scaleFactor"], 2)
        self.assertEqual(data["regions"][0]["box"], [100, 50, 140, 80])
        self.assertEqual(data["regions"][0]["cssBox"], [50, 25, 70, 40])

    def test_fractional_scale_factor(self) -> None:
        before, after = self.pair([((100, 50, 140, 80), BLACK)])
        data = self.diff(before, after, "--scale-factor", "1.5")
        self.assertEqual(data["regions"][0]["cssBox"], [66.67, 33.33, 93.33, 53.33])

    def test_overview_is_after_image_sized(self) -> None:
        before, after = self.pair([((100, 50, 140, 80), BLACK)])
        self.diff(before, after)
        with Image.open(self.out / "overview.png") as overview:
            self.assertEqual(overview.size, (400, 300))
            self.assertNotEqual(overview.convert("RGB").getpixel((100, 50)), WHITE)
            # The outline hugs the box from outside, over untouched pixels.
            self.assertEqual(overview.convert("RGB").getpixel((99, 65)), (255, 0, 0))
            self.assertEqual(overview.convert("RGB").getpixel((120, 65)), BLACK)

    def test_output_directory_is_created(self) -> None:
        before, after = self.pair([((10, 10, 40, 40), BLACK)])
        nested = self.dir / "a" / "b"
        result = self.run_cli(before, after, out=nested)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue((nested / "overview.png").is_file())

    def test_inputs_are_not_modified(self) -> None:
        before, after = self.pair([((10, 10, 40, 40), BLACK)])
        hashes = (sha(before), sha(after))
        self.diff(before, after, "--ignore", "0,0,5,5")
        self.assertEqual((sha(before), sha(after)), hashes)

    def test_rgba_and_palette_pngs_are_accepted(self) -> None:
        before = self.dir / "b.png"
        after = self.dir / "a.png"
        Image.new("RGBA", (50, 50), (255, 255, 255, 255)).save(before)
        palette = Image.new("P", (50, 50), 0)
        palette.putpalette([0, 0, 0] + [255, 255, 255] * 255)
        palette.save(after)
        data = self.diff(before, after)
        self.assertEqual(data["changedPixels"], 50 * 50)

    def test_help_states_coordinate_units(self) -> None:
        result = subprocess.run(
            [sys.executable, str(SCRIPT), "--help"],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(result.returncode, 0)
        text = " ".join(result.stdout.split())
        for option in ("--ignore", "--expect-change-in", "--merge-gap", "--min-area"):
            self.assertIn(option, text)
        self.assertGreaterEqual(text.count("image pixels"), 4)
        self.assertIn("CSS pixels", text)


class TestSizeMismatch(DiffCapturesTestCase):
    @staticmethod
    def strips(data: dict[str, Any]) -> list[dict[str, Any]]:
        return [{"image": s["image"], "box": s["box"]} for s in data["uncompared"]]

    def test_mismatch_warns_and_writes_a_view_of_each_strip(self) -> None:
        before = make_png(self.dir / "b.png", (100, 80))
        after = make_png(
            self.dir / "a.png", (100, 120), [((10, 90, 60, 110), BLACK)]
        )
        data = self.diff(before, after)
        self.assertEqual(data["regions"], [])
        self.assertEqual(len(data["warnings"]), 1)
        self.assertIn("100x80", data["warnings"][0])
        self.assertIn("100x120", data["warnings"][0])
        self.assertIn("not compared", data["warnings"][0])
        strip = data["uncompared"][0]
        self.assertIn("only in the after image", strip["note"])
        with Image.open(strip["file"]) as view:
            self.assertEqual(view.size, (100, 40))
            self.assertEqual(view.convert("RGB").getpixel((20, 10)), BLACK)

    def test_no_warnings_key_when_sizes_match(self) -> None:
        before, after = self.pair([((10, 10, 40, 40), BLACK)])
        self.assertNotIn("warnings", self.diff(before, after))
        self.assertNotIn("staleFiles", self.diff(before, after))

    def test_wider_after_reports_right_strip(self) -> None:
        before = make_png(self.dir / "b.png", (100, 80), [((10, 10, 30, 30), BLACK)])
        after = make_png(self.dir / "a.png", (120, 80), [((10, 10, 30, 30), BLACK)])
        data = self.diff(before, after)
        self.assertFalse(data["sizesMatch"])
        self.assertFalse(data["identical"])
        self.assertEqual(data["beforeSize"], [100, 80])
        self.assertEqual(data["afterSize"], [120, 80])
        self.assertEqual(data["comparedBox"], [0, 0, 100, 80])
        self.assertEqual(
            self.strips(data), [{"image": "after", "box": [100, 0, 120, 80]}]
        )
        self.assertEqual(data["changedPixels"], 0)
        with Image.open(self.out / "overview.png") as overview:
            self.assertEqual(overview.size, (120, 80))

    def test_mixed_mismatch_reports_both_strips(self) -> None:
        before = make_png(self.dir / "b.png", (100, 90))
        after = make_png(self.dir / "a.png", (120, 80), [((10, 10, 30, 30), BLACK)])
        data = self.diff(before, after)
        self.assertEqual(data["comparedBox"], [0, 0, 100, 80])
        self.assertEqual(
            self.strips(data),
            [
                {"image": "before", "box": [0, 80, 100, 90]},
                {"image": "after", "box": [100, 0, 120, 80]},
            ],
        )
        self.assertEqual(data["regions"][0]["box"], [10, 10, 30, 30])
        self.assertAlmostEqual(data["changedRatio"], 400 / (100 * 80), places=5)

    def test_taller_after_reports_bottom_strip_and_never_resizes(self) -> None:
        before = make_png(self.dir / "b.png", (100, 80))
        after = make_png(self.dir / "a.png", (100, 200), [((0, 150, 50, 190), BLACK)])
        data = self.diff(before, after)
        self.assertEqual(
            self.strips(data), [{"image": "after", "box": [0, 80, 100, 200]}]
        )
        self.assertEqual(data["regions"], [])
        self.assertEqual(data["changedPixels"], 0)

    def test_matching_sizes_have_empty_uncompared(self) -> None:
        before, after = self.pair([])
        data = self.diff(before, after)
        self.assertEqual(data["uncompared"], [])
        self.assertEqual(data["comparedBox"], [0, 0, 400, 300])


class TestOptionsAndOutputs(DiffCapturesTestCase):
    def test_dpr_is_the_documented_name_and_scale_factor_an_alias(self) -> None:
        before, after = self.pair([((100, 50, 140, 80), BLACK)])
        by_dpr = self.diff(before, after, "--dpr", "2")
        by_alias = self.diff(before, after, "--scale-factor", "2")
        self.assertEqual(by_dpr["regions"][0]["cssBox"], [50, 25, 70, 40])
        self.assertEqual(by_alias["regions"][0]["cssBox"], [50, 25, 70, 40])
        result = subprocess.run(
            [sys.executable, str(SCRIPT), "--help"],
            capture_output=True,
            text=True,
            check=False,
        )
        text = " ".join(result.stdout.split())
        self.assertIn("--dpr", text)
        self.assertIn("sequence number", text)
        self.assertIn("--max-regions", text)

    def test_region_has_sequence_number_equal_to_id(self) -> None:
        before, after = self.pair(
            [((20, 20, 60, 50), BLACK), ((300, 220, 360, 270), BLUE)]
        )
        regions = self.diff(before, after)["regions"]
        self.assertEqual([r["n"] for r in regions], [1, 2])
        self.assertEqual([r["id"] for r in regions], [1, 2])

    def test_max_regions_keeps_the_largest_in_reading_order(self) -> None:
        rects = [
            ((10, 10, 20, 20), BLACK),
            ((100, 10, 160, 60), BLACK),
            ((10, 100, 30, 130), BLACK),
            ((200, 200, 300, 280), BLACK),
            ((350, 10, 360, 20), BLACK),
        ]
        before, after = self.pair(rects)
        data = self.diff(before, after, "--max-regions", "2")
        self.assertEqual(
            [r["box"] for r in data["regions"]],
            [[100, 10, 160, 60], [200, 200, 300, 280]],
        )
        self.assertEqual(data["truncated"], 3)
        self.assertTrue(any("not written" in w for w in data["warnings"]))
        self.assertEqual(data["changedPixels"], 100 + 3000 + 600 + 8000 + 100)
        full = self.diff(before, after)
        self.assertEqual(full["truncated"], 0)
        self.assertEqual(len(full["regions"]), 5)

    def test_max_regions_must_be_positive(self) -> None:
        before, after = self.pair([])
        result = self.run_cli(before, after, "--max-regions", "0")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("--max-regions", result.stderr)

    def test_wide_region_images_stay_within_the_size_cap(self) -> None:
        before = make_png(self.dir / "b.png", (3000, 120))
        after = make_png(self.dir / "a.png", (3000, 120), [((0, 20, 3000, 60), BLACK)])
        region = self.diff(before, after)["regions"][0]
        self.assertEqual(region["zoom"], 1)
        self.assertTrue(region["cropped"])
        shown = region["shownBox"]
        self.assertLess(shown[2], 3000)
        with Image.open(region["file"]) as image:
            self.assertLessEqual(max(image.size), 8000)

    def test_uncropped_regions_have_no_crop_fields(self) -> None:
        before, after = self.pair([((100, 50, 140, 80), BLACK)])
        region = self.diff(before, after)["regions"][0]
        self.assertNotIn("cropped", region)
        self.assertNotIn("shownBox", region)

    def test_overwrite_check_uses_the_names_this_run_writes(self) -> None:
        self.out.mkdir()
        # One region: region-01.png is written, region-60.png is not.
        before = make_png(self.dir / "before.png")
        after = make_png(self.dir / "after.png", rects=[((10, 10, 40, 40), BLACK)])
        spare = make_png(self.out / "region-60.png")
        self.assertEqual(self.run_cli(spare, after).returncode, 0)
        clash = make_png(self.out / "region-01.png")
        result = self.run_cli(clash, after)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("overwrite", result.stderr)
        self.assertEqual(self.run_cli(before, after).returncode, 0)

    def test_overwrite_check_covers_regions_beyond_99(self) -> None:
        self.out.mkdir()
        rects = [((x * 6, y * 6, x * 6 + 3, y * 6 + 3), BLACK) for y in range(11) for x in range(10)]
        self.assertEqual(len(rects), 110)
        after = make_png(self.dir / "after.png", (80, 80), rects)
        clash = make_png(self.out / "region-105.png", (80, 80))
        result = self.run_cli(clash, after, "--merge-gap", "0", "--max-regions", "200")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("overwrite", result.stderr)

    def test_stale_files_from_an_earlier_run_are_listed_not_deleted(self) -> None:
        before = make_png(self.dir / "before.png")
        two = make_png(
            self.dir / "two.png",
            rects=[((10, 10, 40, 40), BLACK), ((300, 200, 340, 240), BLACK)],
        )
        one = make_png(self.dir / "one.png", rects=[((10, 10, 40, 40), BLACK)])
        first = self.diff(before, two)
        self.assertNotIn("staleFiles", first)
        second = self.diff(before, one)
        stale = second["staleFiles"]
        self.assertEqual([Path(p).name for p in stale], ["region-02.png"])
        self.assertTrue((self.out / "region-02.png").is_file())
        self.assertTrue(any("previous run" in w for w in second["warnings"]))

    def test_expect_change_warns_when_box_is_outside_the_compared_area(self) -> None:
        before, after = self.pair([((100, 50, 140, 80), BLACK)])
        outside = self.diff(before, after, "--expect-change-in", "500,500,600,600")
        self.assertIs(outside["expectedChange"], False)
        self.assertTrue(any("outside the compared area" in w for w in outside["warnings"]))
        partly = self.diff(before, after, "--expect-change-in", "380,280,450,350")
        self.assertTrue(any("partly outside" in w for w in partly["warnings"]))
        inside = self.diff(before, after, "--expect-change-in", "90,40,150,90")
        self.assertNotIn("warnings", inside)

    def test_expect_change_warns_when_box_is_inside_an_ignored_box(self) -> None:
        before, after = self.pair([((100, 50, 140, 80), BLACK)])
        data = self.diff(
            before,
            after,
            "--ignore",
            "50,20,200,120",
            "--expect-change-in",
            "90,40,150,90",
        )
        self.assertIs(data["expectedChange"], False)
        self.assertTrue(any("--ignore" in w for w in data["warnings"]))


def load_module() -> Any:
    spec = importlib.util.spec_from_file_location("diff_captures", SCRIPT)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules["diff_captures"] = module
    spec.loader.exec_module(module)
    return module


def naive_regions(points: set[tuple[int, int]], gap: int, min_area: int) -> set[Any]:
    """Pixel-level reference: merge 1x1 boxes until no two are within the gap."""
    groups = [[x, y, x + 1, y + 1, 1] for x, y in sorted(points)]
    merged = True
    while merged:
        merged = False
        for i in range(len(groups)):
            for j in range(i + 1, len(groups)):
                a, b = groups[i], groups[j]
                gap_x = max(0, max(a[0], b[0]) - min(a[2], b[2]))
                gap_y = max(0, max(a[1], b[1]) - min(a[3], b[3]))
                if max(gap_x, gap_y) <= gap:
                    groups[i] = [
                        min(a[0], b[0]),
                        min(a[1], b[1]),
                        max(a[2], b[2]),
                        max(a[3], b[3]),
                        a[4] + b[4],
                    ]
                    del groups[j]
                    merged = True
                    break
            if merged:
                break
    return {tuple(g[:4]) + (g[4],) for g in groups if g[4] >= min_area}


class TestRegionFindingEquivalence(unittest.TestCase):
    def test_matches_naive_pixel_merge_on_random_masks(self) -> None:
        module = load_module()
        rng = random.Random(20260127)
        for case in range(60):
            width, height = rng.randint(1, 90), rng.randint(1, 70)
            density = rng.choice([0.002, 0.01, 0.03])
            points = {
                (x, y)
                for x in range(width)
                for y in range(height)
                if rng.random() < density
            }
            # Add a few small blobs so clusters span tile boundaries.
            for _ in range(rng.randint(0, 3)):
                bx, by = rng.randrange(width), rng.randrange(height)
                for dx in range(rng.randint(1, 6)):
                    for dy in range(rng.randint(1, 6)):
                        if bx + dx < width and by + dy < height:
                            points.add((bx + dx, by + dy))
            mask = Image.new("L", (width, height), 0)
            for point in points:
                mask.putpixel(point, 255)
            gap = rng.choice([0, 1, 2, 3, 5, 7, 8, 12, 20, 40])
            min_area = rng.choice([1, 1, 4])
            kept, dropped = module.find_regions(mask, gap, min_area)
            got = {(r.box.x0, r.box.y0, r.box.x1, r.box.y1, r.pixels) for r in kept}
            expected = naive_regions(points, gap, min_area)
            with self.subTest(case=case, gap=gap, size=(width, height)):
                self.assertEqual(got, expected)
                every = naive_regions(points, gap, 1)
                self.assertEqual(dropped, len(every) - len(expected))


class TestDenseDiffs(DiffCapturesTestCase):
    @staticmethod
    def pattern_pair(size: tuple[int, int], dots: bool) -> tuple[Image.Image, Image.Image]:
        width, height = size
        if dots:  # isolated pixels two apart in both directions
            row_on = bytes(255 if x % 2 == 0 else 0 for x in range(width))
            data = b"".join(row_on if y % 2 == 0 else bytes(width) for y in range(height))
        else:  # checkerboard: pixels touch diagonally
            row_a = bytes(255 if x % 2 == 0 else 0 for x in range(width))
            row_b = bytes(255 if x % 2 == 1 else 0 for x in range(width))
            data = b"".join(row_a if y % 2 == 0 else row_b for y in range(height))
        mask = Image.frombytes("L", size, data)
        white = Image.new("RGB", size, WHITE)
        black = Image.new("RGB", size, BLACK)
        return white, Image.composite(black, white, mask)

    def run_pair(self, before: Image.Image, after: Image.Image, *extra: str) -> tuple[float, dict[str, Any]]:
        b, a = self.dir / "dense-b.png", self.dir / "dense-a.png"
        before.save(b, compress_level=1)
        after.save(a, compress_level=1)
        start = time.perf_counter()
        data = self.diff(b, a, *extra)
        return time.perf_counter() - start, data

    def test_checkerboard_at_gap_zero_is_one_region_and_fast(self) -> None:
        before, after = self.pattern_pair((640, 640), dots=False)
        elapsed, data = self.run_pair(before, after, "--merge-gap", "0")
        self.assertEqual(data["changedPixels"], 640 * 640 // 2)
        self.assertEqual(len(data["regions"]), 1)
        self.assertEqual(data["regions"][0]["box"], [0, 0, 640, 640])
        self.assertLess(elapsed, 20.0)

    def test_many_isolated_pixels_at_gap_zero_stay_separate_and_fast(self) -> None:
        before, after = self.pattern_pair((400, 400), dots=True)
        elapsed, data = self.run_pair(before, after, "--merge-gap", "0", "--min-area", "1")
        self.assertEqual(data["changedPixels"], 200 * 200)
        self.assertEqual(len(data["regions"]) + data["truncated"], 200 * 200)
        self.assertLessEqual(len(data["regions"]), 50)
        self.assertLess(elapsed, 30.0)

    def test_fully_changed_image_at_gap_zero_is_one_region_and_fast(self) -> None:
        before = Image.new("RGB", (1000, 800), WHITE)
        after = Image.new("RGB", (1000, 800), BLACK)
        elapsed, data = self.run_pair(before, after, "--merge-gap", "0")
        self.assertEqual(data["regions"][0]["box"], [0, 0, 1000, 800])
        self.assertLess(elapsed, 10.0)


class TestErrors(DiffCapturesTestCase):
    def assert_fails(self, result: subprocess.CompletedProcess[str], text: str) -> None:
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stdout, "")
        self.assertIn(text, result.stderr.lower())
        self.assertNotIn("traceback", result.stderr.lower())

    def test_missing_file(self) -> None:
        _, after = self.pair([])
        result = self.run_cli(self.dir / "nope.png", after)
        self.assert_fails(result, "nope.png")

    def test_missing_after_file(self) -> None:
        before, _ = self.pair([])
        self.assert_fails(self.run_cli(before, self.dir / "gone.png"), "gone.png")

    def test_non_png_file(self) -> None:
        before, after = self.pair([])
        jpeg = self.dir / "shot.png"
        Image.new("RGB", (20, 20), WHITE).save(jpeg, format="JPEG")
        self.assert_fails(self.run_cli(before, jpeg), "png")
        text = self.dir / "notes.png"
        text.write_text("not an image", encoding="utf-8")
        self.assert_fails(self.run_cli(text, after), "png")

    def test_truncated_png(self) -> None:
        before, after = self.pair([((10, 10, 40, 40), BLACK)])
        cut = self.dir / "cut.png"
        cut.write_bytes(after.read_bytes()[:-40])
        result = self.run_cli(before, cut)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stdout, "")
        self.assertNotIn("traceback", result.stderr.lower())

    def test_directory_instead_of_file(self) -> None:
        _, after = self.pair([])
        self.assert_fails(self.run_cli(self.dir, after), "file")

    def test_malformed_options(self) -> None:
        before, after = self.pair([])
        bad = [
            ("--threshold", "300"),
            ("--threshold", "-1"),
            ("--threshold", "abc"),
            ("--min-area", "0"),
            ("--min-area", "x"),
            ("--merge-gap", "-3"),
            ("--zoom", "0"),
            ("--zoom", "100"),
            ("--zoom", "2.5"),
            ("--scale-factor", "0"),
            ("--scale-factor", "-2"),
            ("--scale-factor", "nan"),
            ("--scale-factor", "fast"),
            ("--ignore", "1,2,3"),
            ("--ignore", "1,2,3,x"),
            ("--ignore", "5,5,5,5"),
            ("--ignore", "10,10,5,20"),
            ("--ignore", "-1,0,5,5"),
            ("--expect-change-in", "a,b,c,d"),
            ("--expect-change-in", "1,2,3"),
        ]
        for option, value in bad:
            with self.subTest(option=option, value=value):
                result = self.run_cli(before, after, option, value)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(result.stdout, "")
                self.assertIn(option, result.stderr)
                self.assertNotIn("traceback", result.stderr.lower())

    def test_unwritable_output_directory(self) -> None:
        before, after = self.pair([((10, 10, 40, 40), BLACK)])
        blocker = self.dir / "blocker"
        blocker.write_text("a file, not a directory", encoding="utf-8")
        result = self.run_cli(before, after, out=blocker)
        self.assert_fails(result, "output")
        under = self.run_cli(before, after, out=blocker / "child")
        self.assert_fails(under, "output")

    def test_output_may_not_overwrite_an_input(self) -> None:
        self.out.mkdir()
        before = make_png(self.out / "overview.png")
        after = make_png(self.dir / "after.png", rects=[((10, 10, 40, 40), BLACK)])
        digest = sha(before)
        result = self.run_cli(before, after)
        self.assert_fails(result, "overwrite")
        self.assertEqual(sha(before), digest)

    def test_requires_out_option(self) -> None:
        before, after = self.pair([])
        result = subprocess.run(
            [sys.executable, str(SCRIPT), str(before), str(after)],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("--out", result.stderr)


class TestPerformance(DiffCapturesTestCase):
    @staticmethod
    def noisy(size: tuple[int, int]) -> Image.Image:
        return Image.effect_noise(size, 40).convert("RGB")

    def timed(self, size: tuple[int, int], rects: Sequence[Rect]) -> float:
        base = self.noisy(size)
        changed = base.copy()
        draw = ImageDraw.Draw(changed)
        for (x0, y0, x1, y1), color in rects:
            draw.rectangle((x0, y0, x1 - 1, y1 - 1), fill=color)
        before = self.dir / "big-before.png"
        after = self.dir / "big-after.png"
        base.save(before, compress_level=1)
        changed.save(after, compress_level=1)
        start = time.perf_counter()
        data = self.diff(before, after)
        elapsed = time.perf_counter() - start
        self.assertEqual(len(data["regions"]), len(rects))
        return elapsed

    def test_full_hd_pair(self) -> None:
        elapsed = self.timed(
            (1920, 1080),
            [((100, 100, 300, 200), BLACK), ((1500, 800, 1700, 900), BLUE)],
        )
        self.assertLess(elapsed, 6.0)

    def test_long_full_page_capture(self) -> None:
        elapsed = self.timed(
            (1280, 12000),
            [
                ((100, 200, 400, 300), BLACK),
                ((600, 6000, 900, 6100), BLUE),
                ((100, 11800, 400, 11900), BLACK),
            ],
        )
        self.assertLess(elapsed, 20.0)


if __name__ == "__main__":
    unittest.main()
