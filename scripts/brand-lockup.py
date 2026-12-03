#!/usr/bin/env python3
"""Builds the "Xailon marketplace" lockup: the Xailon logo with "marketplace" set in
Lustra, the typeface the logo's letters are drawn from, converted to outlines.

    uv run --with fonttools --with uharfbuzz python scripts/brand-lockup.py <lustra-500.otf>

Reads site/assets/xailon-logo.svg (the official logo). "marketplace" sits on the logo's
baseline at the logo's x-height, in Lustra Medium (the weight whose stem matches the
logo's), shaped with HarfBuzz so kerning matches, and is written as paths, so the result
needs no font. Writes site/assets/xailon-marketplace.svg and site/assets/xailon-mark.svg
(the X alone, for the favicon). The Lustra file is licensed and not kept in this repository.
"""

import re
import sys
from pathlib import Path

import uharfbuzz as hb
from fontTools.pens.svgPathPen import SVGPathPen
from fontTools.pens.transformPen import TransformPen
from fontTools.ttLib import TTFont

ROOT = Path(__file__).resolve().parent.parent
ASSETS = ROOT / "site" / "assets"


def logo_geometry():
    svg = (ASSETS / "xailon-logo.svg").read_text()
    left, top, width, height = map(float, re.search(r'viewBox="([^"]+)"', svg).group(1).split())
    body = re.search(r"<svg[^>]*>(.*)</svg>", svg, re.S).group(1)
    # Baseline: the bottom of the letters; x-height: the top of the "a" bowl (lowest top edge
    # among the letters that start above the baseline by more than half the height).
    tops = [float(y) for y in re.findall(r'<rect[^>]*y="([\d.]+)"', body)]
    tops += [float(m) for m in re.findall(r'h-\d[\d.]*C\d[\d.]*,([\d.]+),', body)]
    baseline = top + height
    x_height = baseline - max(t for t in tops if t < baseline - height / 2)
    return body, left, top, left + width, baseline, x_height


def main():
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    font_path = sys.argv[1]
    body, left, top, right, baseline, x_height = logo_geometry()

    font = TTFont(font_path)
    scale = x_height / font["OS/2"].sxHeight
    hb_font = hb.Font(hb.Face(hb.Blob.from_file_path(font_path)))
    buf = hb.Buffer()
    buf.add_str("marketplace")
    buf.guess_segment_properties()
    hb.shape(hb_font, buf, {"kern": True})
    glyph_set, order = font.getGlyphSet(), font.getGlyphOrder()
    pen = SVGPathPen(glyph_set)
    x = right + font["hmtx"][font.getBestCmap()[32]][0] * scale  # one word space after the logo
    for info, pos in zip(buf.glyph_infos, buf.glyph_positions):
        transform = (scale, 0, 0, -scale, x + pos.x_offset * scale, baseline - pos.y_offset * scale)
        glyph_set[order[info.codepoint]].draw(TransformPen(pen, transform))
        x += pos.x_advance * scale
    descender = -font["OS/2"].sTypoDescender * scale

    width = x - left + 2
    height = baseline + descender - top
    lockup = (
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="{left:.2f} {top:.2f} {width:.2f} {height:.2f}" '
        f'role="img" aria-label="Xailon marketplace">{body}<path fill="#FFFFFF" d="{pen.getCommands()}"/></svg>\n'
    )
    (ASSETS / "xailon-marketplace.svg").write_text(lockup)

    # The X alone: the three chevron paths that start left of the letters.
    chevrons = [p for p in re.findall(r"<path[^>]*/?>(?:</path>)?", body) if float(re.search(r'd="M([\d.]+)', p).group(1)) < 200]
    mark = (
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#0D0D0D"/>'
        f'<g transform="translate(10 11) scale(0.252) translate(-31.26 -40.41)">{"".join(chevrons)}</g></svg>\n'
    )
    (ASSETS / "xailon-mark.svg").write_text(mark)
    print(f"x-height {x_height:.2f}, baseline {baseline:.2f}, lockup {width:.0f}x{height:.0f}, mark {len(chevrons)} paths")


if __name__ == "__main__":
    main()
