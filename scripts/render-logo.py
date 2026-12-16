#!/usr/bin/env python3
"""Render the openbridge logo lockups into assets/ and website/assets/.

The wordmark is set in Baloo 2 ExtraBold (matching the supplied artwork:
heavy rounded lowercase with a single-storey g) and converted to outlined
SVG paths, so the logo renders identically in README, browsers and print
without depending on a viewer-side font. A bright-blue arch sits under the
wordmark, slightly narrower than the text, with the p/g descenders drawn
over it.

Variants:
  logo-dark.svg/.png   white wordmark on a black rounded card (README dark)
  logo-light.svg/.png  navy wordmark on transparency (README light)
  logo-white.svg/.png  white wordmark on transparency (dark surfaces)
  icon.svg/.png        circular mark: navy ring over navy + blue arches
                       on a white disc (favicon / app icon)

The static Baloo 2 ExtraBold font is fetched from Google Fonts into the
system temp dir on first run (override with BALOO2_FONT=/path/to/font.ttf).
A static instance is used on purpose: pinning the variable font's outlines
proved unreliable, and the supplied artwork is the ExtraBold weight.

"""

import os
import re
import tempfile
import urllib.request

from fontTools import ttLib
from fontTools.pens.svgPathPen import SVGPathPen
from fontTools.pens.boundsPen import BoundsPen
from PIL import Image, ImageDraw, ImageFont

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BLUE = '#0066FF'
BLUE_RGB = (0, 102, 255)
TEXT = 'openbridge'
FONT_CSS = 'https://fonts.googleapis.com/css2?family=Baloo+2:wght@800'
WEIGHT = 800

# Lockup geometry on a 1200x360 canvas.
CANVAS_W, CANVAS_H = 1200, 360
TARGET_W = 1040          # visual width of the wordmark
BASELINE = 208
ARCH_X1, ARCH_X2 = 270, 930
ARCH_Y1, ARCH_CY, ARCH_T = 262, 182, 50   # outer arc ends/control, band thickness


def font_path() -> str:
    cached = os.environ.get('BALOO2_FONT')
    if cached and os.path.exists(cached):
        return cached
    dest = os.path.join(tempfile.gettempdir(), 'ob-logo', 'Baloo2-ExtraBold.ttf')
    if not os.path.exists(dest):
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        # An old UA makes Google Fonts return a TTF (static instance) URL.
        req = urllib.request.Request(
            FONT_CSS, headers={'User-Agent': 'Mozilla/5.0 (Windows NT 6.1; WOW64)'})
        css = urllib.request.urlopen(req, timeout=60).read().decode()
        match = re.search(r'url\((https://[^)]+\.ttf)\)', css)
        if not match:
            raise RuntimeError('could not resolve Baloo 2 ExtraBold TTF from Google Fonts')
        req = urllib.request.Request(match.group(1), headers={'User-Agent': 'Mozilla/5.0'})
        with urllib.request.urlopen(req, timeout=60) as resp, open(dest, 'wb') as fh:
            fh.write(resp.read())
    return dest


def load_font():
    return ttLib.TTFont(font_path())


def glyph_paths(font):
    """Return (list of (path_data, pen_x_units), total_advance, upm)."""
    glyph_set = font.getGlyphSet()
    hmtx = font['hmtx']
    cmap = font.getBestCmap()
    names = [cmap[ord(c)] for c in TEXT]
    advances = [hmtx[n][0] for n in names]
    out = []
    x = 0
    for name, adv in zip(names, advances):
        pen = SVGPathPen(glyph_set)
        glyph_set[name].draw(pen)
        out.append((pen.getCommands(), x))
        x += adv
    return out, x


def glyph_bounds(font, glyph_name):
    pen = BoundsPen(font.getGlyphSet())
    font.getGlyphSet()[glyph_name].draw(pen)
    return pen.bounds  # (xmin, ymin, xmax, ymax) or None


def layout(font):
    glyphs, total = glyph_paths(font)
    cmap = font.getBestCmap()
    first = glyph_bounds(font, cmap[ord(TEXT[0])])
    last_name = cmap[ord(TEXT[-1])]
    last = glyph_bounds(font, last_name)
    last_adv = font['hmtx'][last_name][0]
    visual = total - first[0] - (last_adv - last[2])
    scale = TARGET_W / visual
    pen_start = (CANVAS_W - visual * scale) / 2 - first[0] * scale
    return glyphs, pen_start, scale


def arch_path(x1=ARCH_X1, x2=ARCH_X2, y1=ARCH_Y1, cy=ARCH_CY, t=ARCH_T):
    cx = (x1 + x2) / 2
    return (f'M{x1} {y1} Q{cx} {cy} {x2} {y1} '
            f'L{x2} {y1 + t} Q{cx} {cy + t} {x1} {y1 + t} Z')


def lockup_svg(font, text_fill, bg=None, title='openbridge', desc=''):
    glyphs, pen_start, scale = layout(font)
    parts = []
    for d, x_units in glyphs:
        if not d.strip():
            continue
        tx = pen_start + x_units * scale
        parts.append(
            f'<path transform="translate({tx:.2f} {BASELINE}) scale({scale:.5f} {-scale:.5f})" d="{d}"/>'
        )
    bg_rect = ''
    if bg:
        bg_rect = f'<rect width="{CANVAS_W}" height="{CANVAS_H}" rx="36" fill="{bg}"/>\n  '
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{CANVAS_W}" height="{CANVAS_H}" '
        f'viewBox="0 0 {CANVAS_W} {CANVAS_H}" role="img" aria-labelledby="ob-title ob-desc">\n'
        f'  <title id="ob-title">{title}</title>\n'
        f'  <desc id="ob-desc">{desc}</desc>\n'
        f'  {bg_rect}<path d="{arch_path()}" fill="{BLUE}"/>\n'
        f'  <g fill="{text_fill}">\n    ' + '\n    '.join(parts) + '\n  </g>\n'
        '</svg>\n'
    )


NAVY = '#0A1E33'
NAVY_RGB = (10, 30, 51)


def icon_svg(font=None):
    """Circular mark: navy ring over navy + blue arches, on a white disc."""
    return (
        '<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512" '
        'role="img" aria-labelledby="ob-icon-title ob-icon-desc">\n'
        '  <title id="ob-icon-title">openbridge icon</title>\n'
        '  <desc id="ob-icon-desc">A navy ring above a navy arch and a bright blue arch, on a white circle.</desc>\n'
        '  <circle cx="256" cy="256" r="250" fill="#FFFFFF"/>\n'
        f'  <circle cx="256" cy="198" r="82.5" fill="none" stroke="{NAVY}" stroke-width="59"/>\n'
        f'  <path d="M82 372 Q256 282 430 372 Q256 342 82 372 Z" fill="{NAVY}"/>\n'
        f'  <path d="{arch_path(128, 384, 410, 338, 42)}" fill="{BLUE}"/>\n'
        '</svg>\n'
    )


def icon_png(size=512, supersample=2):
    """Rasterise the circular icon with Pillow.

    Drawn on a ``size * supersample`` canvas, then downsampled to ``size``.
    Geometry is authored on a 512x512 grid and scaled to the canvas.
    """
    s = size * supersample
    k = s / 512.0
    img = Image.new('RGBA', (s, s), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)

    def quad(p0, pc, p1, n=64):
        pts = []
        for i in range(n + 1):
            t = i / n
            x = (1 - t) ** 2 * p0[0] + 2 * (1 - t) * t * pc[0] + t ** 2 * p1[0]
            y = (1 - t) ** 2 * p0[1] + 2 * (1 - t) * t * pc[1] + t ** 2 * p1[1]
            pts.append((x * k, y * k))
        return pts

    d.ellipse([6 * k, 6 * k, 506 * k, 506 * k],
              fill=(255, 255, 255, 255))
    # Navy ring: outer disc minus inner disc.
    d.ellipse([144 * k, 86 * k, 368 * k, 310 * k],
              fill=NAVY_RGB + (255,))
    d.ellipse([203 * k, 145 * k, 309 * k, 251 * k],
              fill=(255, 255, 255, 255))
    # Navy lens arch.
    lens = quad((82, 372), (256, 282), (430, 372)) + quad((430, 372), (256, 342), (82, 372))
    d.polygon(lens, fill=NAVY_RGB + (255,))
    # Blue arch band.
    band = quad((128, 410), (256, 338), (384, 410)) + quad((384, 452), (256, 380), (128, 452))
    d.polygon(band, fill=BLUE_RGB + (255,))
    return img.resize((size, size), Image.LANCZOS)


def icon_png_opaque(size=180, supersample=4):
    """Same circular icon composited on opaque white (iOS fills alpha with black)."""
    img = icon_png(size, supersample)
    bg = Image.new('RGBA', img.size, (255, 255, 255, 255))
    return Image.alpha_composite(bg, img).convert('RGB')


def lockup_png(text_rgb, bg_rgb=None, scale2=2):
    """Rasterise the lockup at 2x with Pillow/FreeType."""
    path = font_path()
    W, H = CANVAS_W * scale2, CANVAS_H * scale2
    img = Image.new('RGBA', (W, H), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    if bg_rgb is not None:
        d.rounded_rectangle([0, 0, W - 1, H - 1], radius=36 * scale2, fill=bg_rgb + (255,))
    # Arch: sample the same quadratic band the SVG uses, then fill the polygon.
    def quad(p0, pc, p1, n=48):
        pts = []
        for i in range(n + 1):
            t = i / n
            x = (1 - t) ** 2 * p0[0] + 2 * (1 - t) * t * pc[0] + t ** 2 * p1[0]
            y = (1 - t) ** 2 * p0[1] + 2 * (1 - t) * t * pc[1] + t ** 2 * p1[1]
            pts.append((x * scale2, y * scale2))
        return pts

    cx = (ARCH_X1 + ARCH_X2) / 2
    outer = quad((ARCH_X1, ARCH_Y1), (cx, ARCH_CY), (ARCH_X2, ARCH_Y1))
    inner = quad((ARCH_X2, ARCH_Y1 + ARCH_T), (cx, ARCH_CY + ARCH_T), (ARCH_X1, ARCH_Y1 + ARCH_T))
    d.polygon(outer + inner, fill=BLUE_RGB + (255,))
    # Wordmark: fit Baloo ExtraBold to TARGET_W*scale2.
    size = int(TARGET_W * scale2 * 0.72)
    font = ImageFont.truetype(path, size)
    try:
        font.set_variation_by_axes([WEIGHT])
    except Exception:
        pass
    while d.textlength(TEXT, font=font) > TARGET_W * scale2:
        size -= 4 * scale2
        font = ImageFont.truetype(path, size)
        try:
            font.set_variation_by_axes([WEIGHT])
        except Exception:
            pass
    tw = d.textlength(TEXT, font=font)
    # Pillow anchor 'ls' = left-baseline; nudge so the visual text centres.
    bbox = d.textbbox((0, 0), TEXT, font=font)
    x = (W - (bbox[2] - bbox[0])) / 2 - bbox[0]
    d.text((x, BASELINE * scale2), TEXT, font=font, fill=text_rgb + (255,), anchor='ls')
    return img


def write_outputs(name, data):
    for base in ('assets', os.path.join('website', 'assets')):
        dest = os.path.join(ROOT, base, name)
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        mode = 'wb' if isinstance(data, bytes) else 'w'
        with open(dest, mode, encoding=None if mode == 'wb' else 'utf-8') as fh:
            fh.write(data)


def main():
    font = load_font()
    write_outputs('logo-dark.svg', lockup_svg(
        font, '#FFFFFF', bg='#000000',
        desc='The openbridge wordmark in white above a bright blue arch, on a black background.'))
    write_outputs('logo-light.svg', lockup_svg(
        font, '#0F172A',
        desc='The openbridge wordmark in dark navy above a bright blue arch, on a transparent background.'))
    write_outputs('logo-white.svg', lockup_svg(
        font, '#FFFFFF',
        desc='The openbridge wordmark in white above a bright blue arch, on a transparent background.'))
    write_outputs('icon.svg', icon_svg(font))

    import io
    buf = io.BytesIO()
    icon_png().save(buf, format='PNG', optimize=True)
    write_outputs('icon.png', buf.getvalue())

    buf = io.BytesIO()
    icon_png(32, supersample=8).save(buf, format='PNG', optimize=True)
    write_outputs('favicon-32x32.png', buf.getvalue())

    buf = io.BytesIO()
    icon_png_opaque(180, supersample=4).save(buf, format='PNG', optimize=True)
    write_outputs('apple-touch-icon.png', buf.getvalue())


    for name, text_rgb, bg_rgb in (
        ('logo-dark.png', (255, 255, 255), (0, 0, 0)),
        ('logo-light.png', (15, 23, 42), None),
        ('logo-white.png', (255, 255, 255), None),
    ):
        img = lockup_png(text_rgb, bg_rgb)
        buf = io.BytesIO()
        img.save(buf, format='PNG', optimize=True)
        write_outputs(name, buf.getvalue())
    print('logos written to assets/ and website/assets/')


if __name__ == '__main__':
    main()
