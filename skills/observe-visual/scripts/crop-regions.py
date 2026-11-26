#!/usr/bin/env python3
"""Cut zoomed crops out of a PNG screenshot and draw an overview with numbered outlines.

Input: a screenshot and the result of visualProbes.regions() (the whole object, or
just its `regions` list; JSON file or standard input). Output: one zoomed crop per region, one overview image, and a
compact JSON index on standard output. The screenshot is never modified, and the
annotation happens on a copy, so the page under test is never touched.

Coordinate space: the regions carry two boxes. Use --space viewport for a
screenshot of the visible area only (browser screenshot tools, extension captures)
and --space page for a full-page screenshot. The script cannot tell them apart.

Requires Python 3.9+ and Pillow 10.1 or newer.
"""

from __future__ import annotations

import argparse
import json
import math
import os
import re
import sys
import warnings
from dataclasses import dataclass
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont, UnidentifiedImageError

PNG_MAGIC = b"\x89PNG\r\n\x1a\n"
DEFAULT_ZOOM = 3.0
OUTLINE_COLOR = (255, 0, 255)
TAG_TEXT_COLOR = (255, 255, 255)
OUTLINE_WIDTH = 2
TAG_FONT_SIZE = 14
OVERVIEW_NAME = "overview.png"
SPACES = ("viewport", "page")
SAFE_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]*$")
WINDOWS_DEVICES = re.compile(r"^(con|prn|aux|nul|com[1-9]|lpt[1-9])$")
MAX_ZOOM = 16.0
MAX_SIDE = 8000  # pixels, per side of one crop
MAX_DPR = 16.0
MAX_COORD = 1e7  # CSS pixels
MAX_MARGIN = 1e6  # CSS pixels

Box = tuple[float, float, float, float]
PixelBox = tuple[int, int, int, int]


class CropError(Exception):
    """A problem the user can fix; reported on stderr with a non-zero exit code."""


@dataclass(frozen=True)
class Region:
    id: str
    probe: str
    label: str
    measure: str
    box: Box
    dpr: float | None
    scroll_to: dict | None


@dataclass(frozen=True)
class Placement:
    region: Region
    box: PixelBox
    requested: PixelBox


def decode_utf8(data: bytes, what: str) -> str:
    try:
        return data.decode("utf-8-sig")
    except UnicodeDecodeError as error:
        raise CropError(
            f"{what} must be UTF-8 text (Windows PowerShell 5 '>' writes UTF-16; "
            f"write the file with 'Out-File -Encoding utf8' or pass it with --regions): {error}"
        ) from error


def read_regions_text(source: str | None) -> str:
    if source and source != "-":
        path = Path(source)
        if not path.is_file():
            raise CropError(f"regions file does not exist: {path}")
        return decode_utf8(path.read_bytes(), "regions file")
    if source is None and sys.stdin.isatty():
        raise CropError("no regions given: pass --regions FILE, or pipe the JSON on standard input")
    return decode_utf8(sys.stdin.buffer.read(), "regions input")


def parse_box(raw: object, number: int, space: str) -> Box:
    if not isinstance(raw, list) or len(raw) != 4:
        raise CropError(f"region {number}: '{space}' must be a list of 4 numbers [x0, y0, x1, y1]")
    if not all(isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v) for v in raw):
        raise CropError(f"region {number}: '{space}' must contain only finite numbers")
    x0, y0, x1, y1 = (float(v) for v in raw)
    if max(abs(x0), abs(y0), abs(x1), abs(y1)) > MAX_COORD:
        raise CropError(f"region {number}: '{space}' coordinates are out of range (limit {MAX_COORD:g})")
    if x1 <= x0 or y1 <= y0:
        raise CropError(f"region {number}: '{space}' must have x1 > x0 and y1 > y0")
    return (x0, y0, x1, y1)


def check_id(region_id: object, number: int) -> str:
    if not isinstance(region_id, str) or not SAFE_ID.match(region_id):
        raise CropError(f"region {number}: id must be letters, digits, '-' or '_' (got {region_id!r})")
    folded = region_id.casefold()
    if folded == Path(OVERVIEW_NAME).stem or WINDOWS_DEVICES.match(folded):
        raise CropError(f"region {number}: id {region_id!r} is reserved (overview image or Windows device name)")
    return region_id


def parse_dpr(raw: object, where: str) -> float | None:
    if raw is None:
        return None
    if isinstance(raw, bool) or not isinstance(raw, (int, float)) or not 0 < raw <= MAX_DPR:
        raise CropError(f"{where}: devicePixelRatio must be a number above 0 and at most {MAX_DPR:g}")
    return float(raw)


def parse_region(raw: object, number: int, space: str, default_dpr: float | None = None) -> Region:
    if not isinstance(raw, dict):
        raise CropError(f"region {number}: expected an object")
    region_id = check_id(raw.get("id"), number)
    dpr = parse_dpr(raw.get("devicePixelRatio"), f"region {number}") or default_dpr
    scroll = raw.get("scrollTo")
    return Region(
        id=region_id,
        probe=str(raw.get("probe", "")),
        label=str(raw.get("label", "")),
        measure=str(raw.get("measure", "")),
        box=parse_box(raw.get(space), number, space),
        dpr=dpr,
        scroll_to=scroll if isinstance(scroll, dict) else None,
    )


def cut_report(data: dict) -> dict:
    """What regions() cut before handing over its list, so the index says so too."""
    dropped = data.get("dropped")
    count = dropped.get("count") if isinstance(dropped, dict) else None
    if not isinstance(count, int) or isinstance(count, bool) or count <= 0:
        return {}
    total = data.get("total")
    return {"dropped": dropped, **({"total": total} if isinstance(total, int) else {})}


def parse_regions(text: str, space: str) -> tuple[list[Region], dict]:
    """Regions from a bare list (ratio per region) or from the object regions() returns."""
    try:
        data = json.loads(text)
    except json.JSONDecodeError as error:
        raise CropError(f"regions input is not valid JSON: {error}") from error
    default_dpr, extras = None, {}
    if isinstance(data, dict) and isinstance(data.get("regions"), list):
        default_dpr = parse_dpr(data.get("devicePixelRatio"), "regions input")
        extras = cut_report(data)
        data = data["regions"]
    if not isinstance(data, list):
        raise CropError("regions input must be a list of regions (or an object with a 'regions' list)")
    regions = [parse_region(raw, i, space, default_dpr) for i, raw in enumerate(data, start=1)]
    ids = [r.id.casefold() for r in regions]  # file names collide without regard to case
    duplicates = sorted({i for i in ids if ids.count(i) > 1})
    if duplicates:
        raise CropError(f"duplicate id in regions (compared without case): {', '.join(duplicates)}")
    return regions, extras


def load_screenshot(path: Path) -> Image.Image:
    if not path.is_file():
        raise CropError(f"screenshot does not exist: {path}")
    with path.open("rb") as handle:
        if handle.read(len(PNG_MAGIC)) != PNG_MAGIC:
            raise CropError(f"not a PNG file: {path}")
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("error", Image.DecompressionBombWarning)
            with Image.open(path) as image:
                image.load()
                return image.convert("RGB")
    except (OSError, ValueError, SyntaxError, UnidentifiedImageError,
            Image.DecompressionBombError, Image.DecompressionBombWarning) as error:
        raise CropError(f"cannot read PNG {path}: {error}") from error


def to_pixel_box(box: Box, dpr: float, extra_margin: float) -> PixelBox:
    """CSS pixels to image pixels, rounded outwards so no part of the region is lost."""
    x0, y0, x1, y1 = box
    return (
        math.floor((x0 - extra_margin) * dpr),
        math.floor((y0 - extra_margin) * dpr),
        math.ceil((x1 + extra_margin) * dpr),
        math.ceil((y1 + extra_margin) * dpr),
    )


def clamp_box(box: PixelBox, size: tuple[int, int]) -> PixelBox | None:
    """The part of the box inside the image, or None when nothing is inside."""
    x0, y0, x1, y1 = max(box[0], 0), max(box[1], 0), min(box[2], size[0]), min(box[3], size[1])
    return (x0, y0, x1, y1) if x1 > x0 and y1 > y0 else None


def skip_entry(region: Region, code: str, reason: str) -> dict:
    hint = {"scrollTo": region.scroll_to} if region.scroll_to else {}
    return {"id": region.id, "code": code, "reason": reason, **hint}


def place_regions(
    regions: list[Region], size: tuple[int, int], dpr: float | None, extra_margin: float
) -> tuple[list[Placement], list[dict]]:
    placements: list[Placement] = []
    skipped: list[dict] = []
    for region in regions:
        requested = to_pixel_box(region.box, dpr or region.dpr or 1.0, extra_margin)
        if requested[2] <= requested[0] or requested[3] <= requested[1]:
            reason = f"margin {extra_margin:g} leaves nothing of the region"
            skipped.append(skip_entry(region, "empty_after_margin", reason))
            continue
        inside = clamp_box(requested, size)
        if inside is None:
            reason = f"outside the {size[0]}x{size[1]} image (box {list(requested)})"
            skipped.append(skip_entry(region, "outside_image", reason))
        else:
            placements.append(Placement(region, inside, requested))
    return placements, skipped


def effective_zoom(size: tuple[int, int], zoom: float) -> float:
    """The requested zoom, lowered so that no output side exceeds MAX_SIDE."""
    return min(zoom, MAX_ZOOM, MAX_SIDE / size[0], MAX_SIDE / size[1])


def render_crop(image: Image.Image, box: PixelBox, zoom: float) -> tuple[Image.Image, float]:
    # NEAREST on purpose: the crop exists to inspect pixel-level defects (1 px gaps,
    # off-by-one edges, faint borders). Smoothing filters such as LANCZOS or BICUBIC
    # blend neighbouring pixels and ring around edges, which can hide a defect or
    # invent one. NEAREST shows every source pixel as a hard-edged block.
    crop = image.crop(box)
    used = effective_zoom(crop.size, zoom)
    size = (min(MAX_SIDE, max(1, round(crop.width * used))), min(MAX_SIDE, max(1, round(crop.height * used))))
    return crop.resize(size, Image.Resampling.NEAREST), used


def load_tag_font() -> ImageFont.ImageFont:
    try:
        return ImageFont.load_default(size=TAG_FONT_SIZE)  # Pillow 10.1+
    except TypeError:  # older Pillow: the fixed-size bitmap font
        return ImageFont.load_default()


def draw_tag(draw: ImageDraw.ImageDraw, box: PixelBox, number: int, font: ImageFont.ImageFont) -> None:
    text = str(number)
    left, top, right, bottom = draw.textbbox((0, 0), text, font=font)
    width, height = right - left + 6, bottom - top + 4
    # Above the box when there is room, else just inside its top-left corner.
    x, y = (box[0], box[1] - height) if box[1] >= height else (box[0] + OUTLINE_WIDTH, box[1] + OUTLINE_WIDTH)
    draw.rectangle((x, y, x + width - 1, y + height - 1), fill=OUTLINE_COLOR)
    draw.text((x + 3 - left, y + 2 - top), text, fill=TAG_TEXT_COLOR, font=font)


def render_overview(image: Image.Image, placements: list[Placement]) -> Image.Image:
    overview = image.copy()
    draw = ImageDraw.Draw(overview)
    font = load_tag_font()
    for number, placement in enumerate(placements, start=1):
        x0, y0, x1, y1 = placement.box
        draw.rectangle((x0, y0, x1 - 1, y1 - 1), outline=OUTLINE_COLOR, width=OUTLINE_WIDTH)
        draw_tag(draw, placement.box, number, font)
    return overview


def index_entry(number: int, placement: Placement, path: Path, size: tuple[int, int], zoom: float) -> dict:
    region = placement.region
    entry: dict = {
        "n": number, "id": region.id, "file": str(path), "probe": region.probe,
        "label": region.label, "measure": region.measure,
        "box": list(placement.box), "zoom": round(zoom, 3), "outputSize": list(size),
    }
    if placement.box != placement.requested:
        entry.update({"clamped": True, "requested": list(placement.requested)})
    return entry


def is_same_file(first: Path, second: Path) -> bool:
    return second.exists() and os.path.samefile(first, second)


def stale_pngs(out_dir: Path, written: list[Path], source: Path) -> list[str]:
    names = {path.name.casefold() for path in written}
    return sorted(
        str(path) for path in out_dir.glob("*.png")
        if path.name.casefold() not in names and not is_same_file(source, path)
    )


def write_outputs(
    image: Image.Image, placements: list[Placement], out_dir: Path, zoom: float, source: Path
) -> tuple[Path, list[dict], list[str]]:
    crop_paths = [out_dir / f"{p.region.id}.png" for p in placements]
    overview_path = out_dir / OVERVIEW_NAME
    for target in [*crop_paths, overview_path]:
        if is_same_file(source, target):
            raise CropError(f"refusing to overwrite the input screenshot {source}; choose another --out")
    entries = []
    try:
        out_dir.mkdir(parents=True, exist_ok=True)
        for number, (placement, path) in enumerate(zip(placements, crop_paths), start=1):
            crop, used = render_crop(image, placement.box, zoom)
            crop.save(path)
            entries.append(index_entry(number, placement, path, crop.size, used))
        render_overview(image, placements).save(overview_path)
        return overview_path, entries, stale_pngs(out_dir, [*crop_paths, overview_path], source)
    except OSError as error:
        raise CropError(f"cannot write to {out_dir}: {error}") from error


def check_number(name: str, value: float, low: float, high: float | None = None, *, strict: bool = True) -> None:
    """Finite, above `low` (or at least `low` when not strict), and at most `high`."""
    above = value > low if strict else value >= low
    if not (math.isfinite(value) and above and (high is None or value <= high)):
        raise CropError(f"{name} {value} is out of range (finite, above {low:g}{f', at most {high:g}' if high else ''})")


def run(args: argparse.Namespace) -> dict:
    check_number("zoom", args.zoom, 0)
    if args.dpr is not None:
        check_number("dpr", args.dpr, 0, MAX_DPR)
    check_number("margin", args.margin, -MAX_MARGIN, MAX_MARGIN, strict=False)
    image = load_screenshot(args.screenshot)
    regions, extras = parse_regions(read_regions_text(args.regions), args.space)
    placements, skipped = place_regions(regions, image.size, args.dpr, args.margin)
    overview, entries, stale = write_outputs(image, placements, args.out, args.zoom, args.screenshot)
    index = {
        "source": str(args.screenshot), "imageSize": list(image.size), "space": args.space,
        "overview": str(overview), "crops": entries, "skipped": skipped, **extras,
    }
    return {**index, "staleFiles": stale} if stale else index


def parse_args(argv: list[str] | None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Zoomed crops and a numbered overview from a screenshot and a visualProbes.regions() result."
    )
    parser.add_argument("screenshot", type=Path, help="PNG screenshot (never modified)")
    parser.add_argument("--regions", help="JSON file with the regions list; default or '-' reads standard input")
    parser.add_argument("--out", type=Path, default=Path("regions-out"), help="output directory (created if missing)")
    parser.add_argument("--space", choices=SPACES, default="viewport",
                        help="which box of each region matches the screenshot. 'viewport': a screenshot of the "
                             "visible area only (browser screenshot tools, extension captures). 'page': a full-page "
                             "screenshot. The script cannot detect which one you have; a wrong choice crops the wrong place")
    parser.add_argument("--dpr", type=float, help="device pixel ratio of the screenshot; default: from each region, else 1")
    parser.add_argument("--zoom", type=float, default=DEFAULT_ZOOM, help=f"crop magnification (default 3, at most {MAX_ZOOM:g}; also lowered so no side exceeds {MAX_SIDE} px)")
    parser.add_argument("--margin", type=float, default=0.0,
                        help="CSS pixels added around each box on top of the margin regions() already includes (negative shrinks)")
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    try:
        index = run(args)
    except (CropError, OSError) as error:
        print(f"error: {error}", file=sys.stderr)
        return 2
    print(json.dumps(index, separators=(",", ":")))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
