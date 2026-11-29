#!/usr/bin/env python3
"""Estimate text contrast from a screenshot, for text whose background the probes could not compute.

Input: a PNG screenshot and a JSON list of text entries (file or standard input), usually the
`unknownBackground` list of visualProbes.lowContrast(), or the whole lowContrast()/survey()
result. The text colour is known, so the pixels of the text box that are neither glyph nor
foreign content are the background; the ring around the box only helps to estimate it.
A confident verdict (`passes`, `below`) is given only when the pixels back it; everything
else is `uncertain` with a `code` and a `reason`: look at the crop (`--out`) before filing.

Entry fields: a box (`viewport`, `page`, or the frame-relative `textBox`, placed with an
`origin` {x, y, scrollX, scrollY, devicePixelRatio} carried by the lowContrast() result or
given with --origin; entry-level values win), a text colour (`textColor` or `color`),
`fontSize`, `required`, optionally `fontWeight`, `devicePixelRatio`, `element`, `scrollTo`.

Requires Pillow 9.1 or newer. Every failure is one `error: ...` line on stderr and exit code 2.
"""

from __future__ import annotations

import argparse
import json
import math
import re
import sys
from collections import Counter
from dataclasses import dataclass, replace
from pathlib import Path

from PIL import Image, UnidentifiedImageError

PNG_MAGIC = b"\x89PNG\r\n\x1a\n"
SPACES = ("viewport", "page")
NORMAL_RATIO, LARGE_RATIO = 4.5, 3.0
LARGE_PX, LARGE_BOLD_PX = 24.0, 18.66
MAX_DPR = 16.0
MAX_COORDINATE = 1e7
METHOD = "interior-background-v2"
RULE = ("background = text-box pixels that are not glyph and not foreign content; worstRatio = lowest ratio among "
        "them; passes: none fails; below: at least 5% of them fail, in one cluster; anything else: uncertain")

MIN_RING = 16            # ring pixels needed to estimate the background
MIN_SAMPLES = 24         # background pixels needed in the box
PIXEL_BUDGET = 40000     # interior pixels analysed per entry; larger boxes are sampled on a stride
UNIFORM_TOL = 12         # channel range of the ring below which the background counts as flat
AGREE_L1 = 30            # two opposite ring sides that differ less than this agree with each other
FLAT = 12.0              # RGB distance from the background below which a pixel is background
MIN_SEPARATION = 24.0    # text to background distance below which glyphs cannot be told apart
CORE_ALPHA = 0.4         # share of the text colour that makes a pixel part of a glyph
EDGE_ALPHA = 0.1
HALO, HALO_ALPHA = 2, 0.02
STRONG, DIFFER = 60.0, 45.0
MIN_FAIL_SHARE = 0.05
MIN_CLUSTER_SHARE = 0.6
NEAR_MARGIN = 0.10
VARYING_RANGE = 10       # channel range of the background samples above which it counts as varying
MAX_FOREIGN_SHARE = 0.02
MAX_AMBIGUOUS_SHARE = 0.005
MAX_TEXTURE = 30.0
MIN_BG_SHARE = 0.25
MAX_EDGE_SHARE = 0.25
INVISIBLE_RATIO = 1.25
INK_CHECK_MIN_PX = 14.0  # smaller text never reaches full coverage, so its colour cannot be checked
INK_FULL = 0.85
MIN_INK = 12
PLATEAU_DISTANCE = 14.0
RUN_LETTERS = 1.0        # a same-colour run this many font sizes long is not a stroke
CROP_ZOOM, CROP_MAX_SIDE = 4.0, 1600

Rgb = tuple[float, float, float]
PixelBox = tuple[int, int, int, int]
BG, CORE, FOREIGN = 0, 1, 2  # pixel classes


class ContrastError(Exception):
    """A problem the user can fix; reported on stderr with a non-zero exit code."""


@dataclass(frozen=True)
class Entry:
    number: int
    element: str
    box: tuple[float, float, float, float]
    color: Rgb
    alpha: float
    required: float
    dpr: float | None
    font_px: float
    scroll_to: dict | None


@dataclass(frozen=True)
class Geometry:
    width: int
    ix0: int
    iy0: int
    ix1: int
    iy1: int
    stride: int


@dataclass(frozen=True)
class Scan:
    cores: dict          # (x, y) -> (colour, alpha, distance to the expected text colour)
    backgrounds: list    # (x, y, colour, alpha, distance from the local background)
    foreign: list        # (x, y, colour)
    ambiguous: int
    total: int


# ---- Colours -----------------------------------------------------------------

def channel(value: float) -> float:
    v = value / 255
    return v / 12.92 if v <= 0.03928 else ((v + 0.055) / 1.055) ** 2.4


def luminance(color: tuple) -> float:
    return 0.2126 * channel(color[0]) + 0.7152 * channel(color[1]) + 0.0722 * channel(color[2])


def ratio(a: tuple, b: tuple) -> float:
    hi, lo = sorted((luminance(a), luminance(b)), reverse=True)
    return (hi + 0.05) / (lo + 0.05)


def blend(top: tuple, alpha: float, bottom: tuple) -> Rgb:
    return tuple(top[i] * alpha + bottom[i] * (1 - alpha) for i in range(3))


def mean_color(colors: list) -> Rgb:
    return tuple(sum(c[i] for c in colors) / len(colors) for i in range(3))
def median_color(colors: list) -> Rgb:
    return tuple(sorted(c[i] for c in colors)[len(colors) // 2] for i in range(3))


def hex_of(color: tuple) -> str:
    return "#" + "".join(f"{max(0, min(255, round(v))):02x}" for v in color)


NUMBER = r"[-+]?\d*\.?\d+(?:e[-+]?\d+)?"


def clamp_channels(values: list[float], where: str) -> Rgb:
    if not all(math.isfinite(v) for v in values):
        raise ContrastError(f"{where}: colour channels must be finite numbers")
    return tuple(max(0.0, min(255.0, v)) for v in values[:3])


def parse_alpha(text: str | None, percent: str | None, where: str) -> float:
    if not text:
        return 1.0
    value = float(text) / (100 if percent else 1)
    if not math.isfinite(value):
        raise ContrastError(f"{where}: the alpha must be a finite number")
    return max(0.0, min(1.0, value))


def parse_color(raw: object, where: str) -> tuple[Rgb, float]:
    """A CSS colour string as ((r, g, b) in 0..255, alpha)."""
    if not isinstance(raw, str):
        raise ContrastError(f"{where}: the text colour must be a CSS colour string")
    text = raw.strip().lower()
    hexa = re.fullmatch(r"#([0-9a-f]{3,8})", text)
    if hexa and len(hexa[1]) in (3, 4, 6, 8):
        h = hexa[1] if len(hexa[1]) > 4 else "".join(c * 2 for c in hexa[1])
        v = [int(h[i:i + 2], 16) for i in range(0, len(h), 2)]
        return (float(v[0]), float(v[1]), float(v[2])), (v[3] / 255 if len(v) == 4 else 1.0)
    srgb = re.fullmatch(rf"color\(srgb\s+({NUMBER})\s+({NUMBER})\s+({NUMBER})(?:\s*/\s*({NUMBER})(%?))?\)", text)
    if srgb:
        return clamp_channels([float(srgb[i]) * 255 for i in (1, 2, 3)], where), parse_alpha(srgb[4], srgb[5], where)
    rgb = re.fullmatch(rf"rgba?\(\s*({NUMBER})[,\s]+({NUMBER})[,\s]+({NUMBER})(?:[,\s/]+({NUMBER})(%?))?\s*\)", text)
    if rgb:
        return clamp_channels([float(rgb[i]) for i in (1, 2, 3)], where), parse_alpha(rgb[4], rgb[5], where)
    raise ContrastError(f"{where}: cannot read the colour {raw[:40]!r} (use rgb(), rgba(), color(srgb ...) or a hex colour)")


# ---- Input -------------------------------------------------------------------

def decode(data: bytes, what: str) -> str:
    try:
        return data.decode("utf-8-sig")
    except UnicodeDecodeError as error:
        raise ContrastError(f"{what} is not UTF-8 text ({error.reason}); re-save it as UTF-8 "
                            "(PowerShell 5 redirection writes UTF-16)") from error


def read_text(source: str | None) -> str:
    if source and source != "-":
        path = Path(source)
        if not path.is_file():
            raise ContrastError(f"entries file does not exist: {path}")
        try:
            return decode(path.read_bytes(), "entries file")
        except OSError as error:
            raise ContrastError(f"cannot read entries file {path}: {error.strerror or error}") from error
    if sys.stdin is None or sys.stdin.isatty():
        raise ContrastError("no entries given: pass --entries FILE or pipe the JSON on standard input")
    return decode(sys.stdin.buffer.read(), "standard input")


def is_number(value: object) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def parse_origin(raw: object, where: str) -> dict | None:
    if raw is None:
        return None
    if not isinstance(raw, dict):
        raise ContrastError(f"{where}: 'origin' must be an object {{x, y, scrollX, scrollY, devicePixelRatio}}")
    for key, value in raw.items():
        if key in ("x", "y", "scrollX", "scrollY", "devicePixelRatio") and not is_number(value):
            raise ContrastError(f"{where}: origin.{key} must be a finite number")
    return dict(raw)


def find_entries(data: object) -> tuple[list, dict | None]:
    """The entry list and the origin inside a list, a lowContrast() result or a survey() result."""
    if isinstance(data, list):
        return data, None
    if isinstance(data, dict):
        if isinstance(data.get("unknownBackground"), list):
            return data["unknownBackground"], parse_origin(data.get("origin"), "result")
        if isinstance(data.get("lowContrast"), dict):
            return find_entries(data["lowContrast"])
        if isinstance(data.get("entries"), list):
            return data["entries"], parse_origin(data.get("origin"), "result")
    raise ContrastError("entries input must be a list of entries, or a lowContrast()/survey() result with 'unknownBackground'")


def required_ratio(raw: dict, size: float) -> float:
    given = raw.get("required")
    if is_number(given) and 0 < given <= 21:
        return float(given)
    weight = str(raw.get("fontWeight", "400")).lower()
    bold = weight == "bold" or (weight.isdigit() and int(weight) >= 700)
    return LARGE_RATIO if size >= LARGE_PX or (size >= LARGE_BOLD_PX and bold) else NORMAL_RATIO


def box_from(raw: object, key: str, number: int) -> tuple[float, float, float, float]:
    ok = isinstance(raw, list) and len(raw) == 4 and all(is_number(v) and abs(v) <= MAX_COORDINATE for v in raw)
    if not ok or raw[2] <= raw[0] or raw[3] <= raw[1]:
        raise ContrastError(f"entry {number}: '{key}' must be [x0, y0, x1, y1] of finite numbers with x1 > x0 and y1 > y0")
    return (float(raw[0]), float(raw[1]), float(raw[2]), float(raw[3]))


def locate_box(raw: dict, space: str, number: int, origin: dict | None) -> tuple[float, float, float, float]:
    if raw.get(space) is not None:
        return box_from(raw[space], space, number)
    if raw.get("textBox") is not None:
        o = origin or {}
        needed = ("x", "y") if space == "viewport" else ("x", "y", "scrollX", "scrollY")
        if not all(k in o for k in needed):
            raise ContrastError(f"entry {number}: its 'textBox' is relative to the frame and no origin places it; use the 'origin' "
                                f"of the lowContrast() result or pass --origin x,y,scrollX,scrollY (and --dpr)")
        x0, y0, x1, y1 = box_from(raw["textBox"], "textBox", number)
        dx = o["x"] + (o["scrollX"] if space == "page" else 0)
        dy = o["y"] + (o["scrollY"] if space == "page" else 0)
        return (x0 + dx, y0 + dy, x1 + dx, y1 + dy)
    if space == "viewport" and raw.get("box") is not None:
        return box_from(raw["box"], "box", number)
    where = "a 'page' box or a 'textBox' with an origin" if space == "page" else "a box ('viewport', 'textBox' with an origin, or 'box')"
    raise ContrastError(f"entry {number}: needs {where}")


def parse_dpr(value: object, where: str) -> float | None:
    if value is None:
        return None
    if not is_number(value) or not 0 < value <= MAX_DPR:
        raise ContrastError(f"{where}: devicePixelRatio must be a number above 0 and at most {MAX_DPR:g} (got {value!r})")
    return float(value)


def parse_entry(raw: object, number: int, space: str, origin: dict | None) -> Entry:
    if not isinstance(raw, dict):
        raise ContrastError(f"entry {number}: expected an object")
    merged = {**(origin or {}), **(parse_origin(raw.get("origin"), f"entry {number}") or {})}
    box = locate_box(raw, space, number, merged)
    field = "textColor" if "textColor" in raw else "color"
    if raw.get(field) is None:
        raise ContrastError(f"entry {number}: needs a text colour ('textColor' or 'color')")
    color, alpha = parse_color(raw[field], f"entry {number} {field}")
    opacity = raw.get("opacity")
    if field == "color" and is_number(opacity):
        alpha *= max(0.0, min(1.0, float(opacity)))
    size = raw.get("fontSize", 16)
    if not is_number(size) or not 0 < size <= 1000:
        raise ContrastError(f"entry {number}: fontSize must be a finite number above 0 (got {size!r})")
    dpr = parse_dpr(raw.get("devicePixelRatio", merged.get("devicePixelRatio")), f"entry {number}")
    scroll = raw.get("scrollTo")
    return Entry(number, str(raw.get("element", "")), box, color, alpha, required_ratio(raw, float(size)),
                 dpr, float(size), scroll if isinstance(scroll, dict) else None)


def parse_entries(text: str, space: str, cli_origin: dict | None) -> list[Entry]:
    try:
        data = json.loads(text)
    except json.JSONDecodeError as error:
        raise ContrastError(f"entries input is not valid JSON: {error}") from error
    except RecursionError as error:
        raise ContrastError("entries input is nested too deeply to be a list of entries") from error
    items, origin = find_entries(data)
    # --origin overrides the position only; the devicePixelRatio of the result stays.
    merged = {**(origin or {}), **(cli_origin or {})} or None
    return [parse_entry(raw, i, space, merged) for i, raw in enumerate(items, start=1)]


def parse_origin_option(text: str | None) -> dict | None:
    if not text:
        return None
    try:
        values = [float(v) for v in text.split(",")]
    except ValueError:
        values = []
    if len(values) not in (2, 4) or not all(math.isfinite(v) for v in values):
        raise ContrastError("--origin must be x,y or x,y,scrollX,scrollY (CSS pixels)")
    return dict(zip(("x", "y", "scrollX", "scrollY"), values))


def load_screenshot(path: Path) -> tuple[Image.Image, list[str]]:
    if not path.is_file():
        raise ContrastError(f"screenshot does not exist: {path}")
    try:
        with path.open("rb") as handle:
            if handle.read(len(PNG_MAGIC)) != PNG_MAGIC:
                raise ContrastError(f"not a PNG file: {path}")
        with Image.open(path) as image:
            image.load()
            return flatten(image)
    except Image.DecompressionBombError as error:
        raise ContrastError(f"PNG {path} is too large to load safely ({error})") from error
    except (OSError, UnidentifiedImageError, SyntaxError, ValueError) as error:
        raise ContrastError(f"cannot read PNG {path}: {error}") from error


def flatten(image: Image.Image) -> tuple[Image.Image, list[str]]:
    """RGB copy; transparency is composited on white, which is said in the warnings."""
    if "A" in image.getbands() or image.info.get("transparency") is not None:
        rgba = image.convert("RGBA")
        if rgba.getchannel("A").getextrema()[0] < 255:
            white = Image.new("RGBA", rgba.size, (255, 255, 255, 255))
            return Image.alpha_composite(white, rgba).convert("RGB"), ["the screenshot has transparency; it was composited on white"]
    return image.convert("RGB"), []


# ---- Background model ------------------------------------------------------------

def to_pixel_box(box: tuple[float, float, float, float], dpr: float) -> PixelBox:
    return (math.floor(box[0] * dpr), math.floor(box[1] * dpr), math.ceil(box[2] * dpr), math.ceil(box[3] * dpr))


def clamp(box: PixelBox, size: tuple[int, int]) -> PixelBox | None:
    x0, y0, x1, y1 = max(box[0], 0), max(box[1], 0), min(box[2], size[0]), min(box[3], size[1])
    return (x0, y0, x1, y1) if x1 > x0 and y1 > y0 else None


def ring_width(inner: PixelBox) -> int:
    return max(3, min(8, round((inner[3] - inner[1]) * 0.25)))


def grow(box: PixelBox, by: int, size: tuple[int, int]) -> PixelBox:
    return (max(0, box[0] - by), max(0, box[1] - by), min(size[0], box[2] + by), min(size[1], box[3] + by))


def sample_stride(inner: PixelBox) -> int:
    area = (inner[2] - inner[0]) * (inner[3] - inner[1])
    return 1 if area <= PIXEL_BUDGET else math.ceil(math.sqrt(area / PIXEL_BUDGET))


def load_region(image: Image.Image, inner: PixelBox) -> tuple[list, Geometry]:
    """The pixels of the box and its ring in one bulk read, and where the box sits in them."""
    outer = grow(inner, ring_width(inner), image.size)
    crop = image.crop(outer)
    raw = crop.tobytes()
    pixels = list(zip(raw[0::3], raw[1::3], raw[2::3]))
    geo = Geometry(crop.width, inner[0] - outer[0], inner[1] - outer[1], inner[2] - outer[0], inner[3] - outer[1],
                   sample_stride(inner))
    return pixels, geo


def side_means(pix: list, geo: Geometry, height: int) -> tuple[list, list, list, list]:
    """Mean ring colour above, below, left and right of the box, per column or row (None where there is no ring)."""
    w = geo.width

    def avg(points: list) -> Rgb | None:
        return mean_color([pix[i] for i in points]) if points else None
    cols = range(geo.ix0, geo.ix1)
    rows = range(geo.iy0, geo.iy1)
    return ([avg([y * w + x for y in range(0, geo.iy0)]) for x in cols],
            [avg([y * w + x for y in range(geo.iy1, height)]) for x in cols],
            [avg([y * w + x for x in range(0, geo.ix0)]) for y in rows],
            [avg([y * w + x for x in range(geo.ix1, w)]) for y in rows])


def lerp(a: Rgb, b: Rgb, t: float) -> Rgb:
    return (a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t)


def l1(a: tuple, b: tuple) -> float:
    return sum(abs(a[i] - b[i]) for i in range(3))


def combine(vertical: Rgb | None, horizontal: Rgb | None, vd: float, hd: float) -> Rgb | None:
    """Background under a pixel from the vertical and the horizontal estimate, or None when they conflict."""
    if vertical is None or horizontal is None:
        return vertical or horizontal
    if vd <= AGREE_L1 and hd <= AGREE_L1:
        # Both pairs agree with themselves: they must agree with each other, else something sits between them.
        return None if l1(vertical, horizontal) > AGREE_L1 else lerp(vertical, horizontal, 0.5)
    if vd > AGREE_L1 and hd > AGREE_L1:
        return lerp(vertical, horizontal, 0.5)
    return vertical if vd < hd else horizontal


def make_model(pix: list, geo: Geometry, height: int):
    """(constant background or None, function giving the background at x, y), or None without a usable ring."""
    top, bottom, left, right = side_means(pix, geo, height)
    sides = [c for side in (top, bottom, left, right) for c in side if c is not None]
    ring_pixels = geo.width * height - (geo.ix1 - geo.ix0) * (geo.iy1 - geo.iy0)
    if ring_pixels < MIN_RING or not sides:
        return None
    if all(max(c[i] for c in sides) - min(c[i] for c in sides) <= UNIFORM_TOL for i in range(3)):
        return median_color(sides), None
    iw, ih = geo.ix1 - geo.ix0, geo.iy1 - geo.iy0

    def at(x: int, y: int) -> Rgb | None:
        cx, cy = x - geo.ix0, y - geo.iy0
        t, b, l, r = top[cx], bottom[cx], left[cy], right[cy]
        v = lerp(t, b, (y + 0.5 - geo.iy0) / ih) if t and b else (t or b)
        h = lerp(l, r, (x + 0.5 - geo.ix0) / iw) if l and r else (l or r)
        return combine(v, h, l1(t, b) if t and b else 0.0, l1(l, r) if l and r else 0.0)
    return None, at


# ---- Pixel classes -------------------------------------------------------------

def classify(p: tuple, bg: Rgb, text: Rgb, text_alpha: float) -> tuple[int, float, float, float]:
    """(class, share of the text colour, distance from the local background, distance to the expected text colour)."""
    dr, dg, db = p[0] - bg[0], p[1] - bg[1], p[2] - bg[2]
    strength2 = dr * dr + dg * dg + db * db
    if strength2 <= FLAT * FLAT:
        return BG, 0.0, math.sqrt(strength2), 0.0
    strength = math.sqrt(strength2)
    ax, ay, az = (text[i] * text_alpha + bg[i] * (1 - text_alpha) - bg[i] for i in range(3))
    span2 = ax * ax + ay * ay + az * az
    if span2 < MIN_SEPARATION ** 2:
        return (FOREIGN if strength >= STRONG else BG), 0.0, strength, 0.0
    a = max(0.0, min(1.0, (dr * ax + dg * ay + db * az) / span2))
    residual = math.sqrt((dr - a * ax) ** 2 + (dg - a * ay) ** 2 + (db - a * az) ** 2)
    if a >= CORE_ALPHA and residual <= 25 + 0.2 * strength:
        return CORE, a, strength, math.sqrt((dr - ax) ** 2 + (dg - ay) ** 2 + (db - az) ** 2)
    if strength >= STRONG and residual > DIFFER:
        return FOREIGN, a, strength, 0.0
    return BG, a, strength, 0.0


def scan_box(pix: list, geo: Geometry, model, entry: Entry) -> Scan:
    const, at = model
    cores: dict = {}
    backgrounds: list = []
    foreign: list = []
    ambiguous = total = 0
    for y in range(geo.iy0, geo.iy1, geo.stride):
        row = y * geo.width
        for x in range(geo.ix0, geo.ix1, geo.stride):
            total += 1
            p = pix[row + x]
            bg = const or at(x, y)
            if bg is None:
                ambiguous += 1
                continue
            kind, a, strength, target = classify(p, bg, entry.color, entry.alpha)
            if kind == CORE:
                cores[(x, y)] = (p, a, target)
            elif kind == FOREIGN:
                foreign.append((x, y, p))
            else:
                # Within noise of the estimate: the estimate stands for the pixel, so stray anti-aliasing cannot lower the worst case.
                colour = tuple(round(v) for v in bg) if strength <= FLAT else p
                backgrounds.append((x, y, colour, a, strength))
    return Scan(cores, backgrounds, foreign, ambiguous, total)


def glyph_zone(scan: Scan, stride: int) -> set:
    """Pixels at or next to a glyph pixel: anti-aliasing, including coloured sub-pixel fringes."""
    radius = HALO if stride == 1 else 1
    offsets = [(dx * stride, dy * stride) for dx in range(-radius, radius + 1) for dy in range(-radius, radius + 1)]
    return {(x + dx, y + dy) for (x, y) in scan.cores for dx, dy in offsets}


def clean_backgrounds(scan: Scan, near: set) -> tuple[list, int]:
    """Background samples without glyph edges, and the count of unexplained in-between pixels."""
    kept, unexplained = [], 0
    for x, y, p, a, strength in scan.backgrounds:
        if a > HALO_ALPHA and (x, y) in near:
            continue
        unexplained += a > EDGE_ALPHA
        kept.append((x, y, p, strength))
    return kept, unexplained


# ---- Checks that make a verdict uncertain -----------------------------------------

def solid_square(cores: dict, x: int, y: int, radius: int, stride: int) -> bool:
    return all((x + dx * stride, y + dy * stride) in cores for dx in range(-radius, radius + 1) for dy in range(-radius, radius + 1))


def thick_or_flat(scan: Scan, font_px: float, stride: int) -> str | None:
    """Ink-coloured shapes that a glyph stroke cannot explain: a blob, or a flat area of another colour."""
    cores = scan.cores
    radius = max(2, round(0.12 * font_px / stride))
    wide = [(dx * radius * stride, dy * radius * stride) for dx in (-1, 0, 1) for dy in (-1, 0, 1) if dx or dy]
    thick = sum(1 for (x, y) in cores
                if all((x + dx, y + dy) in cores for dx, dy in wide) and solid_square(cores, x, y, radius, stride))
    if thick >= 2:
        return "an ink-coloured area thicker than a text stroke"
    flat = sum(1 for (x, y), (p, _, target) in cores.items()
               if target > PLATEAU_DISTANCE and solid_square(cores, x, y, 1, stride)
               and all(l1(cores[(x + dx * stride, y + dy * stride)][0], p) <= 18 for dx in (-1, 0, 1) for dy in (-1, 0, 1)))
    return "a flat area of a colour close to the text colour but not the text colour" if flat >= 2 else None


def run_extent(positions: set, stride: int) -> int:
    """Longest side of the biggest 8-connected group of pixels."""
    seen, best = set(), 0
    steps = [(i * stride, j * stride) for i in (-1, 0, 1) for j in (-1, 0, 1) if i or j]
    for start in positions:
        if start in seen:
            continue
        stack, group = [start], [start]
        seen.add(start)
        while stack:
            cx, cy = stack.pop()
            for dx, dy in steps:
                nxt = (cx + dx, cy + dy)
                if nxt in positions and nxt not in seen:
                    seen.add(nxt)
                    stack.append(nxt)
                    group.append(nxt)
        if len(group) >= 6:
            best = max(best, max(max(g[0] for g in group) - min(g[0] for g in group), max(g[1] for g in group) - min(g[1] for g in group)) + 1)
    return best


def same_colour_run(scan: Scan, font_px: float, stride: int) -> str | None:
    """Ink-like pixels of one colour that is not the text colour, in a line longer than a letter: a band, bar or line."""
    groups: dict = {}
    for pos, (p, _, target) in scan.cores.items():
        if target > PLATEAU_DISTANCE:
            groups.setdefault((p[0] >> 3, p[1] >> 3, p[2] >> 3), set()).add(pos)
    if any(run_extent(g, stride) >= RUN_LETTERS * font_px for g in groups.values()):
        return "a line of one colour close to the text colour but not the text colour, longer than a letter (band, bar or line)"
    return None


def ink_summary(scan: Scan, entry: Entry, dpr: float, typical: Rgb | None) -> dict:
    """What the pixels say the text colour is, and whether that can be checked."""
    cores = scan.cores
    font_img = entry.font_px * dpr
    summary: dict = {"inkPixels": len(cores), "inkCheck": "applied" if font_img >= INK_CHECK_MIN_PX else "skipped: text under 14 px, strokes never reach full coverage"}
    if len(cores) < MIN_INK or typical is None:
        return {**summary, "differs": False}
    ordered = sorted(cores.values(), key=lambda c: c[1])
    p95 = ordered[min(len(ordered) - 1, int(0.95 * len(ordered)))][1]
    top = [c[0] for c in ordered[int(0.9 * len(ordered)):]] or [ordered[-1][0]]
    observed = median_color(top)
    return {**summary, "observed": observed, "observedRatio": ratio(observed, typical),
            "differs": font_img >= INK_CHECK_MIN_PX and p95 < INK_FULL}


def foreign_observed(scan: Scan) -> Rgb | None:
    """A consistent text colour of another hue than declared: no glyph pixels, but many strong foreign ones."""
    if scan.cores or len(scan.foreign) < 6 or len(scan.foreign) < 0.02 * scan.total:
        return None
    ranked = sorted(scan.foreign, key=lambda f: -sum(f[2]))[:max(1, len(scan.foreign) // 10)]
    spread = max(max(f[2][i] for f in ranked) - min(f[2][i] for f in ranked) for i in range(3))
    return median_color([f[2] for f in ranked]) if spread <= 80 else None


# ---- Verdict ---------------------------------------------------------------------

def failing_cluster(fails: list, stride: int) -> float:
    """Share of the failing pixels that lie in the largest connected group (cells of a few pixels)."""
    size = max(4, 3 * stride)
    cells = Counter((x // size, y // size) for x, y in fails)
    seen, best = set(), 0
    for start in cells:
        if start in seen:
            continue
        stack, total = [start], 0
        seen.add(start)
        while stack:
            cx, cy = stack.pop()
            total += cells[(cx, cy)]
            for nxt in ((cx + i, cy + j) for i in (-1, 0, 1) for j in (-1, 0, 1)):
                if nxt in cells and nxt not in seen:
                    seen.add(nxt)
                    stack.append(nxt)
        best = max(best, total)
    return best / len(fails)


def ratio_numbers(entry: Entry, samples: list) -> dict:
    cache: dict = {}
    scored = []
    for x, y, p, _ in samples:
        if p not in cache:
            cache[p] = ratio(blend(entry.color, entry.alpha, p), p)
        scored.append((cache[p], x, y, p))
    scored.sort(key=lambda s: s[0])
    fails = [(x, y) for r, x, y, _ in scored if r < entry.required]
    spread = max(max(s[3][i] for s in scored) - min(s[3][i] for s in scored) for i in range(3))
    return {"worst": scored[0], "typical": scored[len(scored) // 2], "fails": fails, "n": len(scored), "varying": spread > VARYING_RANGE}


def ratio_verdict(entry: Entry, nums: dict, stride: int) -> tuple[str, str | None, str | None]:
    worst, near = nums["worst"][0], abs(nums["worst"][0] - entry.required) <= NEAR_MARGIN * entry.required
    if near and nums["varying"]:
        return "uncertain", "near_threshold", "near the threshold on a varying background"
    if not nums["fails"]:
        return "passes", None, None
    share = len(nums["fails"]) / nums["n"]
    if share < MIN_FAIL_SHARE or failing_cluster(nums["fails"], stride) < MIN_CLUSTER_SHARE:
        return "uncertain", "small_failing_share", (f"only {share:.1%} of the background pixels fail (worst {worst:.2f}, needs {entry.required:g}): "
                                                    "a small spot or scattered pixels, not a region; look at the crop")
    return "below", None, None


def blocking_problem(entry: Entry, scan: Scan, samples: list, unexplained: int, ink: dict, nums: dict | None) -> tuple[str, str] | None:
    """The first reason the pixels cannot back a confident verdict, as (code, reason)."""
    if len(samples) < MIN_SAMPLES:
        return "few_background", f"too few background pixels in the text box ({len(samples)}); the box is tiny or covered by text"
    if foreign_observed(scan) is not None:
        return "ink_differs", "the text colour in the pixels differs from the declared colour (blend mode, filter or another layer)"
    if len(scan.foreign) > MAX_FOREIGN_SHARE * scan.total:
        return "foreign_content", "something that is neither text nor the surrounding background is in the box (icon, line, image edge)"
    if scan.ambiguous > MAX_AMBIGUOUS_SHARE * scan.total and scan.ambiguous >= 4:
        return "varying_background", "the background changes inside the box in a way its surroundings do not explain"
    for found in (thick_or_flat(scan, entry.font_px * ink["dpr"], ink["stride"]), same_colour_run(scan, entry.font_px * ink["dpr"], ink["stride"])):
        if found:
            return "feature_in_box", f"{found}: it cannot be told from text, so the background may be hidden"
    if ink["differs"]:
        return "ink_differs", "the text is rendered lighter or darker than declared (filter, blend mode, text fill colour, background-clip or an ancestor effect)"
    if not scan.cores and nums and nums["typical"][0] >= INVISIBLE_RATIO:
        return "no_ink", "no text pixels found in the box; it may be misplaced, or the text hidden or clipped"
    if len(samples) < MIN_BG_SHARE * scan.total:
        return "covers_box", "text covers most of the box, too few background pixels to sample"
    if unexplained / max(1, scan.total) > MAX_EDGE_SHARE or (sorted(s[3] for s in samples)[len(samples) // 2] > MAX_TEXTURE):
        return "texture", "background too mixed: fine detail (texture or photo) cannot be told apart from the text"
    return None


def format_numbers(nums: dict) -> dict:
    worst, typical = nums["worst"], nums["typical"]
    return {"worstRatio": round(worst[0], 3), "typicalRatio": round(typical[0], 3), "worstBackground": hex_of(worst[3]),
            "typicalBackground": hex_of(typical[3]), "failingBackgroundShare": round(len(nums["fails"]) / nums["n"], 3),
            "samples": nums["n"]}


def judge(entry: Entry, scan: Scan, geo: Geometry, dpr: float, base: dict) -> dict:
    near = glyph_zone(scan, geo.stride)
    scan = replace(scan, foreign=[f for f in scan.foreign if (f[0], f[1]) not in near] if scan.cores else scan.foreign)
    samples, unexplained = clean_backgrounds(scan, near)
    nums = ratio_numbers(entry, samples) if samples else None
    typical = nums["typical"][3] if nums else None
    ink = {**ink_summary(scan, entry, dpr, typical), "dpr": dpr, "stride": geo.stride}
    base = {**base, "inkPixels": ink["inkPixels"], "inkCheck": ink["inkCheck"], **({"stride": geo.stride} if geo.stride > 1 else {})}
    if "observed" in ink:
        base = {**base, "observedRatio": round(ink["observedRatio"], 3)}
    problem = blocking_problem(entry, scan, samples, unexplained, ink, nums)
    observed = foreign_observed(scan) or (ink.get("observed") if ink["differs"] else None)
    if observed is not None:
        base = {**base, "observedTextColor": hex_of(observed)}
        if nums and "observedRatio" not in base:
            base = {**base, "observedRatio": round(ratio(observed, nums["typical"][3]), 3)}
    if problem:
        return {**base, "verdict": "uncertain", "code": problem[0], "reason": problem[1],
                **({"diagnostic": format_numbers(nums)} if nums else {})}
    verdict, code, reason = ratio_verdict(entry, nums, geo.stride)
    numbers = format_numbers(nums)
    return {**base, "verdict": verdict, **({"code": code, "reason": reason} if code else {}),
            **({"diagnostic": numbers} if verdict == "uncertain" else numbers)}


def estimate(image: Image.Image, entry: Entry, inner: PixelBox, dpr: float) -> dict:
    base = {"n": entry.number, "element": entry.element, "box": list(inner), "required": entry.required,
            "declared": hex_of(entry.color), "dpr": dpr, "method": METHOD}
    if entry.alpha < 1:
        base = {**base, "declaredAlpha": round(entry.alpha, 2)}
    pixels, geo = load_region(image, inner)
    model = make_model(pixels, geo, len(pixels) // geo.width)
    if model is None:
        return {**base, "verdict": "uncertain", "code": "few_background",
                "reason": "too few background pixels around the text; the box fills the image or is tiny"}
    return judge(entry, scan_box(pixels, geo, model, entry), geo, dpr, base)


# ---- Output ------------------------------------------------------------------

def write_crop(image: Image.Image, inner: PixelBox, number: int, out: Path) -> dict:
    box = grow(inner, ring_width(inner), image.size)
    crop = image.crop(box)
    zoom = min(CROP_ZOOM, CROP_MAX_SIDE / max(crop.size))
    size = (max(1, round(crop.width * zoom)), max(1, round(crop.height * zoom)))
    path = out / f"contrast{number}.png"
    crop.resize(size, Image.Resampling.NEAREST).save(path)
    return {"crop": str(path), "cropZoom": round(zoom, 3)}


def outside_result(entry: Entry, requested: PixelBox, size: tuple[int, int]) -> dict:
    return {"n": entry.number, "element": entry.element, "verdict": "uncertain", "code": "outside_image", "requested": list(requested),
            "reason": f"box is outside the {size[0]}x{size[1]} image (wrong coordinate space or device pixel ratio, or scrolled out of view)",
            **({"scrollTo": entry.scroll_to} if entry.scroll_to else {})}


def entry_result(image: Image.Image, entry: Entry, args: argparse.Namespace) -> dict:
    dpr = args.dpr or entry.dpr or 1.0
    requested = to_pixel_box(entry.box, dpr)
    inner = clamp(requested, image.size)
    if inner is None:
        if args.strict:
            raise ContrastError(f"entry {entry.number}: box {list(requested)} is outside the {image.width}x{image.height} image")
        return outside_result(entry, requested, image.size)
    result = estimate(image, entry, inner, dpr)
    if inner != requested:
        result = {**result, "clamped": True, "requested": list(requested)}
    if args.out:
        try:
            result = {**result, **write_crop(image, inner, entry.number, args.out)}
        except OSError as error:
            raise ContrastError(f"cannot write the crop into {args.out}: {error.strerror or error}") from error
    return result


def prepare_out(out: Path, source: Path, count: int) -> None:
    if source.resolve() in {(out / f"contrast{i}.png").resolve() for i in range(1, count + 1)}:
        raise ContrastError(f"refusing to overwrite the input screenshot {source}; choose another --out")
    try:
        out.mkdir(parents=True, exist_ok=True)
    except OSError as error:
        raise ContrastError(f"cannot create --out directory {out}: {error.strerror or error}") from error


def stale_files(out: Path, count: int) -> list[str]:
    written = {f"contrast{i}.png".casefold() for i in range(1, count + 1)}
    return sorted(str(p) for p in out.glob("*.png") if p.name.casefold() not in written)


def run(args: argparse.Namespace) -> dict:
    if args.dpr is not None and not (math.isfinite(args.dpr) and 0 < args.dpr <= MAX_DPR):
        raise ContrastError(f"--dpr must be a number above 0 and at most {MAX_DPR:g} (got {args.dpr})")
    image, warnings = load_screenshot(args.screenshot)
    entries = parse_entries(read_text(args.entries), args.space, parse_origin_option(args.origin))
    if args.out:
        prepare_out(args.out, args.screenshot, len(entries))
    results = [entry_result(image, entry, args) for entry in entries]
    stale = stale_files(args.out, len(entries)) if args.out else []
    return {"image": list(image.size), "space": args.space, "rule": RULE, "results": results,
            **({"warnings": warnings} if warnings else {}), **({"staleFiles": stale} if stale else {})}


def parse_args(argv: list[str] | None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Estimate WCAG text contrast from a screenshot, from the pixels of the text box. Reports the worst and the "
                    "typical ratio against the background pixels, or why it cannot tell.",
        epilog="Rule: " + RULE + ". Verdicts: passes, below, uncertain (with a code and a reason; ratios then sit under "
               "'diagnostic'). worstRatio is the lowest ratio among the background pixels. failingBackgroundShare is the share of "
               "those pixels below the required ratio. observedRatio uses the text colour seen in the pixels (a lower bound for text "
               "under 14 px). Input boxes are CSS pixels (times the device pixel ratio). Every box in the output is in image pixels, "
               "[x0, y0, x1, y1], half-open (x1 and y1 excluded), origin at the top left. Exit code 0 means the estimate ran, "
               "whatever it found; 2 means it could not run.")
    parser.add_argument("screenshot", type=Path, help="PNG screenshot (never modified)")
    parser.add_argument("--entries", help="JSON file with the entries (an unknownBackground list or a lowContrast() result); default or '-' reads standard input")
    parser.add_argument("--space", choices=SPACES, default="viewport",
                        help="coordinates of the screenshot: 'viewport' (visible area) or 'page' (full page)")
    parser.add_argument("--origin", help="x,y[,scrollX,scrollY]: where the probe's frame sits in the top-level viewport and how far the top "
                                         "window is scrolled (CSS pixels), for entries that carry only a frame-relative textBox")
    parser.add_argument("--dpr", type=float, help="device pixel ratio of the screenshot; overrides the entries and the origin; default: from them, else 1")
    parser.add_argument("--out", type=Path, help="directory for one zoomed crop per entry (contrast<n>.png); created if missing")
    parser.add_argument("--strict", action="store_true", help="fail on a box outside the image instead of reporting that entry as uncertain (outside_image)")
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    try:
        report = run(args)
    except ContrastError as error:
        print(f"error: {error}", file=sys.stderr)
        return 2
    except (RecursionError, OverflowError, MemoryError, OSError) as error:
        print(f"error: cannot process the input ({type(error).__name__}: {error})", file=sys.stderr)
        return 2
    print(json.dumps(report, separators=(",", ":")))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
