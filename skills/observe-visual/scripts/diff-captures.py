#!/usr/bin/env python3
"""Find what changed between two screenshots of the same viewport.

Writes one zoomed before/after/difference image per changed region plus an
overview of the "after" capture with numbered outlines, and prints compact
JSON on stdout. Built on Pillow operations only (no per-pixel Python loop over
the image; pixels are visited one by one only inside small mixed tiles when
--merge-gap is below 7).

Requires Python 3.9+ and Pillow 9.1 or newer (tested with Pillow 12.3).
"""

from __future__ import annotations

import argparse
import json
import math
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Callable, NoReturn, Sequence, TypeVar

from PIL import Image, ImageChops, ImageDraw, UnidentifiedImageError

# Per-channel tolerance. A pixel counts as changed when any of its R, G, B
# channels differs by MORE than this value (0 to 255). Anti-aliasing, font
# smoothing and lossy re-encoding move channels by a few levels (typically up
# to about 6), while an intended visual change (hover tint, focus ring, text
# colour) moves at least one channel by 16 or more. 8 sits between the two,
# so noise is ignored and a subtle hover shade still registers.
DEFAULT_THRESHOLD = 8
# 9 changed pixels is a 3 by 3 block: below that is a speck (a caret edge, a
# stray anti-aliased pixel), not something an explorer can act on.
DEFAULT_MIN_AREA = 9
# Unchanged pixels allowed between two changes for them to share a region:
# wide enough that a changed line of text is one region, narrow enough that
# two controls in a toolbar stay separate.
DEFAULT_MERGE_GAP = 16
DEFAULT_ZOOM = 3
MAX_ZOOM = 16
DEFAULT_MAX_REGIONS = 50

# Tiles are max(gap + 1, MIN_TILE) pixels wide. Two changes in one tile of
# gap + 1 pixels are never further apart than the gap, so the tile bounding
# box is exact. With a smaller gap, tiles that are neither empty nor full are
# split pixel by pixel (see pixel_groups), which keeps the result exact while
# bounding the number of units: an empty or full tile costs one crop.
MIN_TILE = 8
MAX_CELLS = 64  # Regions covering more grid cells are checked against all.
CONTEXT_PAD = 8  # Unchanged pixels shown around a region in its zoomed image.
PANEL_GAP = 6
LABEL_HEIGHT = 14
MAX_SIDE = 8000  # No written image is wider or taller than this many pixels.
HIGHLIGHT = (255, 0, 255)
OUTLINE = (255, 0, 0)
CANVAS = (225, 225, 225)
TEXT = (0, 0, 0)
DIM_AMOUNT = 0.6
PNG_MAGIC = b"\x89PNG\r\n\x1a\n"

T = TypeVar("T")


class CliError(Exception):
    """A user-facing failure: printed on stderr, exit code 2."""


@dataclass(frozen=True)
class Box:
    """Half-open pixel box: x1 and y1 are exclusive."""

    x0: int
    y0: int
    x1: int
    y1: int

    @property
    def width(self) -> int:
        return self.x1 - self.x0

    @property
    def height(self) -> int:
        return self.y1 - self.y0

    def as_list(self) -> list[int]:
        return [self.x0, self.y0, self.x1, self.y1]

    def as_tuple(self) -> tuple[int, int, int, int]:
        return (self.x0, self.y0, self.x1, self.y1)
    def union(self, other: Box) -> Box:
        return Box(
            min(self.x0, other.x0),
            min(self.y0, other.y0),
            max(self.x1, other.x1),
            max(self.y1, other.y1),
        )

    def gap_to(self, other: Box) -> int:
        """Largest empty distance along either axis (0 when touching or overlapping)."""
        gap_x = max(0, max(self.x0, other.x0) - min(self.x1, other.x1))
        gap_y = max(0, max(self.y0, other.y0) - min(self.y1, other.y1))
        return max(gap_x, gap_y)

    def intersects(self, other: Box) -> bool:
        return self.x0 < other.x1 and other.x0 < self.x1 and self.y0 < other.y1 and other.y0 < self.y1

    def contains(self, other: Box) -> bool:
        return self.x0 <= other.x0 and self.y0 <= other.y0 and other.x1 <= self.x1 and other.y1 <= self.y1

    def padded(self, pad: int, limit: Box) -> Box:
        return Box(
            max(limit.x0, self.x0 - pad),
            max(limit.y0, self.y0 - pad),
            min(limit.x1, self.x1 + pad),
            min(limit.y1, self.y1 + pad),
        )


@dataclass(frozen=True)
class Region:
    box: Box
    pixels: int


@dataclass(frozen=True)
class Comparison:
    compared: Box
    mask: Image.Image  # "L" image of the compared box, 255 where changed
    changed_pixels: int


@dataclass(frozen=True)
class RegionView:
    zoom: int
    shown: Box  # the part of the region neighbourhood drawn in the image
    cropped: bool


# ---------------------------------------------------------------- arguments


def bounded(
    parse: Callable[[str], T], ok: Callable[[T], bool], expected: str
) -> Callable[[str], T]:
    def convert(text: str) -> T:
        try:
            value = parse(text)
            valid = ok(value)
        except ValueError:
            valid = False
        if not valid:
            raise argparse.ArgumentTypeError(f"{text!r} is not valid: {expected}")
        return value

    return convert


def parse_box(text: str) -> Box:
    try:
        values = [int(part) for part in text.split(",")]
    except ValueError:
        values = []
    if len(values) != 4:
        raise argparse.ArgumentTypeError(
            f"{text!r} is not valid: expected four integers x0,y0,x1,y1"
        )
    box = Box(*values)
    if box.x0 < 0 or box.y0 < 0 or box.x1 <= box.x0 or box.y1 <= box.y0:
        raise argparse.ArgumentTypeError(
            f"{text!r} is not valid: need 0 <= x0 < x1 and 0 <= y0 < y1"
        )
    return box


EPILOG = (
    "Coordinates: every box and every distance is in image pixels, that is, "
    "pixels of the PNG files as saved (device pixels). Origin is the top "
    "left; boxes are x0,y0,x1,y1 with x1 and y1 excluded. Convert CSS pixels "
    "to image pixels by multiplying by the device pixel ratio. Regions are "
    "also reported in CSS pixels when --dpr is given. Each region has n, its "
    "sequence number in the output (reading order: top to bottom, then left "
    "to right); n is unrelated to the ids of any probe output. When there "
    "are more regions than --max-regions, the ones with the most changed "
    "pixels are written and truncated reports how many were not. Files "
    "already in --out are never deleted; PNG files this run did not write "
    "are listed in staleFiles. A top-level warnings list appears when "
    "something may mislead (size mismatch, truncation, a suspect "
    "--expect-change-in box). Exit code 0 means the comparison ran, "
    "whatever it found; 2 means it could not run."
)


def add_tuning_options(parser: argparse.ArgumentParser) -> None:
    parser.add_argument(
        "--threshold",
        type=bounded(int, lambda v: 0 <= v <= 255, "an integer from 0 to 255"),
        default=DEFAULT_THRESHOLD,
        help=f"per-channel tolerance in levels 0 to 255, not pixels: changed when a channel differs by more (default {DEFAULT_THRESHOLD})",
    )
    parser.add_argument(
        "--min-area",
        type=bounded(int, lambda v: v >= 1, "an integer of at least 1"),
        default=DEFAULT_MIN_AREA,
        help=f"minimum changed image pixels (a count) for a region to be reported (default {DEFAULT_MIN_AREA})",
    )
    parser.add_argument(
        "--merge-gap",
        type=bounded(int, lambda v: v >= 0, "an integer of at least 0"),
        default=DEFAULT_MERGE_GAP,
        help=f"changes at most this many unchanged image pixels apart share a region (default {DEFAULT_MERGE_GAP})",
    )
    parser.add_argument(
        "--zoom",
        type=bounded(int, lambda v: 1 <= v <= MAX_ZOOM, f"an integer from 1 to {MAX_ZOOM}"),
        default=DEFAULT_ZOOM,
        help=f"integer magnification (default {DEFAULT_ZOOM}); lowered if an image would pass {MAX_SIDE} pixels a side",
    )
    parser.add_argument(
        "--max-regions",
        type=bounded(int, lambda v: v >= 1, "an integer of at least 1"),
        default=DEFAULT_MAX_REGIONS,
        help=f"most regions to write; those with most changed pixels are kept (default {DEFAULT_MAX_REGIONS})",
    )


def add_box_options(parser: argparse.ArgumentParser) -> None:
    parser.add_argument(
        "--dpr",
        "--scale-factor",
        dest="scale_factor",
        type=bounded(float, lambda v: math.isfinite(v) and v > 0, "a number above 0"),
        help=(
            "device pixel ratio (--scale-factor is an alias); adds cssBox, "
            "the region box in CSS pixels (image pixels divided by this value)"
        ),
    )
    parser.add_argument(
        "--ignore",
        type=parse_box,
        action="append",
        default=[],
        metavar="x0,y0,x1,y1",
        help=(
            "box in image pixels excluded from the comparison (clock, caret, "
            "animation); repeatable"
        ),
    )
    parser.add_argument(
        "--expect-change-in",
        type=parse_box,
        metavar="x0,y0,x1,y1",
        help=(
            "box in image pixels where a change is expected; reports "
            "expectedChange true or false and the overlapping regions. "
            "For a focus check, pad the control's box by a few image pixels "
            "because focus rings are drawn outside it"
        ),
    )


def parse_args(argv: Sequence[str] | None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description=(
            "Compare two PNG screenshots of the same viewport and report the "
            "changed regions as JSON, with one zoomed before/after/difference "
            "image per region and an overview of the after capture."
        ),
        epilog=EPILOG,
    )
    parser.add_argument("before", type=Path, help="PNG captured before the action")
    parser.add_argument("after", type=Path, help="PNG captured after the action")
    parser.add_argument("--out", type=Path, required=True, help="output directory, created if missing")
    add_tuning_options(parser)
    add_box_options(parser)
    return parser.parse_args(argv)


# ------------------------------------------------------------------ loading


def load_png(path: Path, label: str) -> Image.Image:
    if not path.exists():
        raise CliError(f"{label} file not found: {path}")
    if not path.is_file():
        raise CliError(f"{label} is not a file: {path}")
    try:
        with path.open("rb") as handle:
            magic = handle.read(len(PNG_MAGIC))
    except OSError as error:
        raise CliError(f"{label} cannot be read ({error}): {path}")
    if magic != PNG_MAGIC:
        raise CliError(f"{label} is not a PNG image (bad signature): {path}")
    try:
        with Image.open(path) as image:
            image.load()
            return image.convert("RGB")
    except UnidentifiedImageError:
        raise CliError(f"{label} is not a PNG image: {path}")
    except (OSError, SyntaxError, ValueError, Image.DecompressionBombError) as error:
        raise CliError(f"{label} cannot be read as a PNG ({error}): {path}")


def prepare_output(out: Path, inputs: Sequence[Path], names: Sequence[str]) -> None:
    protected = {path.resolve() for path in inputs}
    for name in names:
        if (out / name).resolve() in protected:
            raise CliError(f"output file {out / name} would overwrite an input capture")
    try:
        out.mkdir(parents=True, exist_ok=True)
    except OSError as error:
        raise CliError(f"cannot create output directory {out}: {error}")
    if not out.is_dir():
        raise CliError(f"output path is not a directory: {out}")


# --------------------------------------------------------------- comparison


def compare(before: Image.Image, after: Image.Image, args: argparse.Namespace) -> Comparison:
    """Mask of changed pixels over the area both images share (top-left anchored)."""
    compared = Box(0, 0, min(before.width, after.width), min(before.height, after.height))
    diff = ImageChops.difference(
        before.crop(compared.as_tuple()), after.crop(compared.as_tuple())
    )
    red, green, blue = diff.split()
    biggest = ImageChops.lighter(ImageChops.lighter(red, green), blue)
    lut = [0] * (args.threshold + 1) + [255] * (255 - args.threshold)
    mask = biggest.point(lut)
    draw = ImageDraw.Draw(mask)
    for box in args.ignore:
        draw.rectangle((box.x0, box.y0, box.x1 - 1, box.y1 - 1), fill=0)
    return Comparison(compared, mask, mask.histogram()[255])


def tile_size(gap: int) -> int:
    return max(gap + 1, MIN_TILE)


def pixel_groups(cell: Image.Image, left: int, top: int, gap: int) -> list[Region]:
    """Exact groups of changed pixels inside one small tile (flood fill)."""
    width = cell.width
    pending = {(i % width, i // width) for i, value in enumerate(cell.tobytes()) if value}
    reach = range(-(gap + 1), gap + 2)
    groups: list[Region] = []
    while pending:
        stack = [pending.pop()]
        x0, y0, x1, y1, count = stack[0][0], stack[0][1], stack[0][0], stack[0][1], 0
        while stack:
            x, y = stack.pop()
            count += 1
            x0, y0, x1, y1 = min(x0, x), min(y0, y), max(x1, x), max(y1, y)
            for dx in reach:
                for dy in reach:
                    near = (x + dx, y + dy)
                    if near in pending:
                        pending.discard(near)
                        stack.append(near)
        groups.append(Region(Box(left + x0, top + y0, left + x1 + 1, top + y1 + 1), count))
    return groups


def changed_units(mask: Image.Image, gap: int) -> list[Region]:
    """Groups of changed pixels that must share a region, found tile by tile."""
    tile = tile_size(gap)
    units: list[Region] = []
    for top in range(0, mask.height, tile):
        bottom = min(top + tile, mask.height)
        band = mask.crop((0, top, mask.width, bottom)).getbbox()
        if band is None:
            continue
        for left in range(band[0] // tile * tile, band[2], tile):
            cell = mask.crop((left, top, min(left + tile, mask.width), bottom))
            found = cell.getbbox()
            if found is None:
                continue
            count = cell.histogram()[255]
            if gap + 1 >= tile or count == cell.width * cell.height or count == 1:
                box = Box(left + found[0], top + found[1], left + found[2], top + found[3])
                units.append(Region(box, count))
            else:
                units.extend(pixel_groups(cell, left, top, gap))
    return units


def find_root(parents: list[int], index: int) -> int:
    while parents[index] != index:
        parents[index] = parents[parents[index]]
        index = parents[index]
    return index


def unite(regions: Sequence[Region], pairs: Sequence[tuple[int, int]]) -> list[Region]:
    """Merge regions joined by pairs (transitively): union box, summed pixels."""
    parents = list(range(len(regions)))
    for first, second in pairs:
        parents[find_root(parents, first)] = find_root(parents, second)
    groups: dict[int, Region] = {}
    for index, region in enumerate(regions):
        root = find_root(parents, index)
        known = groups.get(root)
        groups[root] = (
            region
            if known is None
            else Region(known.box.union(region.box), known.pixels + region.pixels)
        )
    return list(groups.values())


def unit_pairs(units: Sequence[Region], gap: int) -> list[tuple[int, int]]:
    """Pairs of units within the gap. Each unit lies inside one tile, and tiles
    are wider than the gap, so only the 3 by 3 tiles around a unit matter."""
    tile = tile_size(gap)
    cells: dict[tuple[int, int], list[int]] = {}
    for index, unit in enumerate(units):
        cells.setdefault((unit.box.x0 // tile, unit.box.y0 // tile), []).append(index)
    pairs: list[tuple[int, int]] = []
    for (cx, cy), members in cells.items():
        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1):
                for other in cells.get((cx + dx, cy + dy), ()):
                    pairs.extend(
                        (i, other)
                        for i in members
                        if i < other and units[i].box.gap_to(units[other].box) <= gap
                    )
    return pairs


def candidate_pairs(regions: Sequence[Region], gap: int) -> set[tuple[int, int]]:
    """Superset of the pairs within the gap, from a grid of boxes grown by half the gap."""
    pad = gap // 2 + 1
    cell = 2 * pad
    grid: dict[tuple[int, int], list[int]] = {}
    big: list[int] = []
    for index, region in enumerate(regions):
        b = region.box
        xs = range((b.x0 - pad) // cell, (b.x1 + pad - 1) // cell + 1)
        ys = range((b.y0 - pad) // cell, (b.y1 + pad - 1) // cell + 1)
        if len(xs) * len(ys) > MAX_CELLS:
            big.append(index)
            continue
        for cx in xs:
            for cy in ys:
                grid.setdefault((cx, cy), []).append(index)
    pairs = {
        (a, b)
        for members in grid.values()
        for position, a in enumerate(members)
        for b in members[position + 1 :]
    }
    for index in big:
        pairs.update((min(index, o), max(index, o)) for o in range(len(regions)) if o != index)
    return pairs


def merge_close(regions: Sequence[Region], gap: int) -> list[Region]:
    """Merge regions whose union boxes are within the gap until none are."""
    items = list(regions)
    while True:
        close = [
            (a, b)
            for a, b in candidate_pairs(items, gap)
            if items[a].box.gap_to(items[b].box) <= gap
        ]
        if not close:
            return items
        items = unite(items, close)


def find_regions(mask: Image.Image, gap: int, min_area: int) -> tuple[list[Region], int]:
    """Regions of at least min_area pixels in reading order, and the dropped count."""
    units = changed_units(mask, gap)
    merged = merge_close(unite(units, unit_pairs(units, gap)), gap)
    kept = sorted((r for r in merged if r.pixels >= min_area), key=lambda r: (r.box.y0, r.box.x0))
    return kept, len(merged) - len(kept)


def largest_in_reading_order(regions: Sequence[Region], limit: int) -> list[Region]:
    largest = sorted(regions, key=lambda r: (-r.pixels, r.box.y0, r.box.x0))[:limit]
    return sorted(largest, key=lambda r: (r.box.y0, r.box.x0))


@dataclass(frozen=True)
class Strip:
    image: str
    box: Box


def uncompared_strips(label: str, image: Image.Image, compared: Box) -> list[Strip]:
    strips: list[Box] = []
    if image.width > compared.x1:
        strips.append(Box(compared.x1, 0, image.width, image.height))
    if image.height > compared.y1:
        strips.append(Box(0, compared.y1, compared.x1, image.height))
    return [Strip(label, strip) for strip in strips]


# ------------------------------------------------------------------- images


def region_view(crop: Box, zoom: int) -> RegionView:
    """Zoom and shown area so that the whole image stays within MAX_SIDE."""
    max_width = (MAX_SIDE - 2 * PANEL_GAP) // 3
    max_height = MAX_SIDE - LABEL_HEIGHT
    shown = Box(
        crop.x0,
        crop.y0,
        crop.x0 + min(crop.width, max_width),
        crop.y0 + min(crop.height, max_height),
    )
    fitted = max(1, min(zoom, max_width // shown.width, max_height // shown.height))
    return RegionView(fitted, shown, shown != crop)


def region_panels(
    before: Image.Image, after: Image.Image, mask: Image.Image, area: Box
) -> list[Image.Image]:
    box = area.as_tuple()
    after_crop = after.crop(box)
    shown = Image.blend(after_crop, Image.new("RGB", after_crop.size, (255, 255, 255)), DIM_AMOUNT)
    shown.paste(HIGHLIGHT, mask=mask.crop(box))
    return [before.crop(box), after_crop, shown]


def render_region(
    before: Image.Image,
    after: Image.Image,
    comparison: Comparison,
    region: Region,
    zoom: int,
    path: Path,
) -> RegionView:
    """Write the side-by-side image and say what it shows."""
    view = region_view(region.box.padded(CONTEXT_PAD, comparison.compared), zoom)
    panels = region_panels(before, after, comparison.mask, view.shown)
    width, height = view.shown.width * view.zoom, view.shown.height * view.zoom
    canvas = Image.new("RGB", (3 * width + 2 * PANEL_GAP, height + LABEL_HEIGHT), CANVAS)
    draw = ImageDraw.Draw(canvas)
    for index, (name, panel) in enumerate(zip(("before", "after", "diff"), panels)):
        left = index * (width + PANEL_GAP)
        # NEAREST: every source pixel becomes a crisp zoom-by-zoom block, so
        # the explorer inspects real pixel values. Bilinear or Lanczos would
        # invent in-between colours and blur one-pixel edges and anti-aliasing.
        canvas.paste(panel.resize((width, height), Image.Resampling.NEAREST), (left, LABEL_HEIGHT))
        draw.text((left + 2, 1), name, fill=TEXT)
    canvas.save(path)
    return view


def render_strip(image: Image.Image, strip: Strip, path: Path) -> bool:
    """Write the uncompared strip at 1:1 (capped at MAX_SIDE); True if cropped."""
    box = strip.box
    shown = Box(box.x0, box.y0, box.x0 + min(box.width, MAX_SIDE), box.y0 + min(box.height, MAX_SIDE))
    image.crop(shown.as_tuple()).save(path)
    return shown != box


def render_overview(
    after: Image.Image, regions: Sequence[Region], strips: Sequence[Strip], path: Path
) -> None:
    overview = after.copy()
    for strip in strips:
        area = overview.crop(strip.box.as_tuple())
        grey = Image.new("RGB", area.size, (128, 128, 128))
        overview.paste(Image.blend(area, grey, 0.5), (strip.box.x0, strip.box.y0))
    draw = ImageDraw.Draw(overview)
    for number, region in enumerate(regions, start=1):
        box = region.box
        draw.rectangle((box.x0 - 1, box.y0 - 1, box.x1, box.y1), outline=OUTLINE, width=1)
        label = str(number)
        left, top, right, bottom = draw.textbbox((0, 0), label)
        tag_w, tag_h = right - left + 4, bottom - top + 4
        tag_y = box.y0 - 1 - tag_h if box.y0 - 1 - tag_h >= 0 else box.y1 + 1
        draw.rectangle((box.x0 - 1, tag_y, box.x0 - 1 + tag_w, tag_y + tag_h), fill=OUTLINE)
        draw.text((box.x0 + 1 - left, tag_y + 2 - top), label, fill=(255, 255, 255))
    overview.save(path)


# ------------------------------------------------------------------- report


def region_file_name(number: int) -> str:
    return f"region-{number:02d}.png"


def strip_file_name(number: int) -> str:
    return f"uncompared-{number:02d}.png"


def region_entry(
    number: int, region: Region, view: RegionView, args: argparse.Namespace
) -> dict[str, object]:
    entry: dict[str, object] = {"id": number, "n": number, "box": region.box.as_list()}
    if args.scale_factor is not None:
        entry["cssBox"] = [round(v / args.scale_factor, 2) for v in region.box.as_list()]
    entry["changedPixels"] = region.pixels
    entry["zoom"] = view.zoom
    if view.cropped:
        entry["cropped"] = True
        entry["shownBox"] = view.shown.as_list()
    entry["file"] = str(args.out / region_file_name(number))
    return entry


def strip_entry(
    number: int, strip: Strip, cropped: bool, args: argparse.Namespace
) -> dict[str, object]:
    entry: dict[str, object] = {
        "image": strip.image,
        "box": strip.box.as_list(),
        "note": f"present only in the {strip.image} image; not compared",
        "file": str(args.out / strip_file_name(number)),
    }
    if cropped:
        entry["cropped"] = True
    return entry


def mismatch_warning(before: Image.Image, after: Image.Image, compared: Box) -> str:
    return (
        f"Image sizes differ (before {before.width}x{before.height}, after "
        f"{after.width}x{after.height}). Only the shared top-left "
        f"{compared.width}x{compared.height} area was compared. The strips in "
        "uncompared were not compared: they hold content present in only one "
        "image, so regions and changedPixels say nothing about them; look at "
        "their files."
    )


def expect_warnings(box: Box, compared: Box, ignores: Sequence[Box]) -> list[str]:
    warnings: list[str] = []
    if not box.intersects(compared):
        warnings.append(
            "--expect-change-in box lies entirely outside the compared area, "
            "so expectedChange cannot be true"
        )
    elif not compared.contains(box):
        warnings.append("--expect-change-in box lies partly outside the compared area")
    if any(ignore.contains(box) for ignore in ignores):
        warnings.append(
            "--expect-change-in box lies entirely inside an --ignore box, "
            "so no change can be reported there"
        )
    return warnings


def stale_files(out: Path, written: set[str]) -> list[str]:
    return [str(path) for path in sorted(out.glob("*.png")) if path.name not in written]


# --------------------------------------------------------------------- main


def write_outputs(
    args: argparse.Namespace,
    images: tuple[Image.Image, Image.Image],
    comparison: Comparison,
    regions: Sequence[Region],
    strips: Sequence[Strip],
) -> tuple[list[RegionView], list[dict[str, object]]]:
    before, after = images
    try:
        views = [
            render_region(before, after, comparison, r, args.zoom, args.out / region_file_name(n))
            for n, r in enumerate(regions, start=1)
        ]
        entries = []
        for number, strip in enumerate(strips, start=1):
            source = before if strip.image == "before" else after
            cropped = render_strip(source, strip, args.out / strip_file_name(number))
            entries.append(strip_entry(number, strip, cropped, args))
        after_strips = [s for s in strips if s.image == "after"]
        render_overview(after, regions, after_strips, args.out / "overview.png")
    except OSError as error:
        raise CliError(f"cannot write output files in {args.out}: {error}")
    return views, entries


def add_expectation(
    report: dict[str, object],
    args: argparse.Namespace,
    comparison: Comparison,
    found: Sequence[Region],
    regions: Sequence[Region],
) -> list[str]:
    box = args.expect_change_in
    numbers = [n for n, r in enumerate(regions, start=1) if r.box.intersects(box)]
    unwritten = sum(1 for r in found if r.box.intersects(box)) - len(numbers)
    report["expectedChange"] = bool(numbers) or unwritten > 0
    report["expectedChangeBox"] = box.as_list()
    report["expectedChangeRegions"] = numbers
    warnings = expect_warnings(box, comparison.compared, args.ignore)
    if unwritten:
        warnings.append(
            f"{unwritten} regions overlapping --expect-change-in were not "
            "written (--max-regions); expectedChange counts them"
        )
    return warnings


def planned_names(region_count: int, strip_count: int) -> list[str]:
    return (
        ["overview.png"]
        + [region_file_name(n) for n in range(1, region_count + 1)]
        + [strip_file_name(n) for n in range(1, strip_count + 1)]
    )


def collect_warnings(
    args: argparse.Namespace, images: tuple[Image.Image, Image.Image], compared: Box, truncated: int
) -> list[str]:
    warnings: list[str] = []
    if images[0].size != images[1].size:
        warnings.append(mismatch_warning(images[0], images[1], compared))
    if truncated:
        warnings.append(
            f"{truncated} smaller regions were not written (--max-regions "
            f"{args.max_regions}); the regions with the most changed pixels were kept"
        )
    return warnings


def run(args: argparse.Namespace) -> dict[str, object]:
    before = load_png(args.before, "before")
    after = load_png(args.after, "after")
    comparison = compare(before, after, args)
    found, dropped = find_regions(comparison.mask, args.merge_gap, args.min_area)
    regions = largest_in_reading_order(found, args.max_regions)
    strips = uncompared_strips("before", before, comparison.compared) + uncompared_strips(
        "after", after, comparison.compared
    )
    names = planned_names(len(regions), len(strips))
    prepare_output(args.out, [args.before, args.after], names)
    views, strip_entries = write_outputs(args, (before, after), comparison, regions, strips)
    warnings = collect_warnings(args, (before, after), comparison.compared, len(found) - len(regions))
    area = comparison.compared.width * comparison.compared.height
    same_size = before.size == after.size
    report: dict[str, object] = {
        "beforeSize": [before.width, before.height],
        "afterSize": [after.width, after.height],
        "sizesMatch": same_size,
        "comparedBox": comparison.compared.as_list(),
        "uncompared": strip_entries,
        "changedPixels": comparison.changed_pixels,
        "changedRatio": round(comparison.changed_pixels / area, 6) if area else 0,
        "identical": same_size and comparison.changed_pixels == 0,
        "droppedSpecks": dropped,
        "truncated": len(found) - len(regions),
        "regions": [region_entry(n, r, views[n - 1], args) for n, r in enumerate(regions, start=1)],
        "overview": str(args.out / "overview.png"),
    }
    if args.scale_factor is not None:
        report["scaleFactor"] = args.scale_factor
    if args.expect_change_in is not None:
        warnings.extend(add_expectation(report, args, comparison, found, regions))
    return finish(report, args.out, names, warnings)


def finish(
    report: dict[str, object], out: Path, names: Sequence[str], warnings: list[str]
) -> dict[str, object]:
    try:
        stale = stale_files(out, set(names))
    except OSError as error:
        raise CliError(f"cannot list output files in {out}: {error}")
    if stale:
        report["staleFiles"] = stale
        warnings.append(
            f"{len(stale)} PNG files in {out} were not written by this run "
            "(previous run); see staleFiles and do not read them as results"
        )
    if warnings:
        report["warnings"] = warnings
    return report


def fail(message: str) -> NoReturn:
    print(f"error: {message}", file=sys.stderr)
    raise SystemExit(2)


def main(argv: Sequence[str] | None = None) -> int:
    args = parse_args(argv)
    try:
        report = run(args)
    except CliError as error:
        fail(str(error))
    print(json.dumps(report, separators=(",", ":")))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
