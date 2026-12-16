#!/usr/bin/env python3
"""Render assets/demo.gif — a deterministic terminal demo for openbridge.

Frames are drawn with Pillow (real text, no screenshots) and encoded through
ffmpeg's palettegen/paletteuse so the GIF stays small and crisp.

Usage:  python scripts/render-demo-gif.py
"""

from __future__ import annotations

import math
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter, ImageFont

W, H = 960, 540
FPS = 12
DURATION = 14.0

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "assets" / "demo.gif"
FONT_PATH = Path(os.environ.get("WINDIR", r"C:\Windows")) / "Fonts" / "CascadiaMono.ttf"

# Palette
BG_TOP = (6, 9, 16)
BG_BOT = (12, 18, 32)
WIN = (11, 18, 32)
WIN_TOP = (15, 23, 42)
PANEL = (10, 19, 34)
BORDER = (30, 41, 59)
TEXT = (226, 232, 240)
WHITE = (248, 250, 252)
MUTED = (148, 163, 184)
DIM = (100, 116, 139)
EMERALD = (16, 185, 129)
MINT = (52, 211, 153)
CYAN = (56, 189, 248)
CORAL = (217, 119, 87)
AMBER = (251, 191, 36)
RED = (248, 113, 113)

PROMPT = r"PS C:\dev\my-app>"
CMD = "openbridge claude"
MSG = "refactor the auth middleware to rotate refresh tokens"
RESUME_CMD = "openbridge claude --resume"

_fonts: dict[tuple[int, str], ImageFont.FreeTypeFont] = {}


def ft(size: int, weight: str = "Regular") -> ImageFont.FreeTypeFont:
    key = (size, weight)
    if key not in _fonts:
        f = ImageFont.truetype(str(FONT_PATH), size)
        try:
            f.set_variation_by_name(weight)
        except Exception:
            pass
        _fonts[key] = f
    return _fonts[key]


def text(d, x, y, s, size=17, color=TEXT, weight="Regular"):
    f = ft(size, weight)
    d.text((x, y), s, font=f, fill=color)
    return x + d.textlength(s, font=f)


def text_right(d, right, y, s, size=17, color=TEXT, weight="Regular"):
    f = ft(size, weight)
    x = right - d.textlength(s, font=f)
    d.text((x, y), s, font=f, fill=color)
    return x


def text_center(d, cx, y, s, size=17, color=TEXT, weight="Regular"):
    f = ft(size, weight)
    x = cx - d.textlength(s, font=f) / 2
    d.text((x, y), s, font=f, fill=color)
    return x


def blend(a, b, t):
    return tuple(round(a[i] + (b[i] - a[i]) * t) for i in range(3))


def base_window() -> Image.Image:
    img = Image.new("RGB", (W, H), BG_TOP)
    d = ImageDraw.Draw(img)
    for y in range(H):
        d.line([(0, y), (W, y)], fill=blend(BG_TOP, BG_BOT, y / (H - 1)))

    glow = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    gd = ImageDraw.Draw(glow)
    gd.ellipse((W // 2 - 340, -220, W // 2 + 340, 300), fill=(16, 185, 129, 34))
    gd.ellipse((W // 2 - 200, 240, W // 2 + 260, 620), fill=(56, 189, 248, 18))
    glow = glow.filter(ImageFilter.GaussianBlur(90))
    img = Image.alpha_composite(img.convert("RGBA"), glow).convert("RGB")

    d = ImageDraw.Draw(img)
    d.rounded_rectangle((28, 28, 932, 512), radius=16, fill=WIN, outline=BORDER, width=1)
    d.rounded_rectangle((28, 28, 932, 72), radius=16, fill=WIN_TOP)
    d.rectangle((28, 56, 932, 72), fill=WIN_TOP)
    d.line((28, 72, 932, 72), fill=BORDER, width=1)

    for cx, col in ((52, RED), (72, AMBER), (92, EMERALD)):
        d.ellipse((cx - 5, 44, cx + 5, 54), fill=col)

    text_center(d, W / 2, 41, "openbridge — terminal demo", 13, MUTED)
    text_right(d, 884, 41, "● live", 12, EMERALD)
    return img


BASE = base_window()


def cursor(d, x, y, on=True):
    if on:
        d.rounded_rectangle((x, y + 3, x + 9, y + 19), radius=1, fill=TEXT)


def draw_prompt(d, y, command, t, start, cps, show_cursor=True):
    x = 56
    x = text(d, x, y, "PS", 17, CYAN, "SemiBold")
    x = text(d, x, y, r" C:\dev\my-app>", 17, MUTED)
    x += 8
    typed = command[: max(0, min(len(command), int((t - start) * cps)))] if start else command
    x = text(d, x, y, typed, 17, TEXT)
    if show_cursor:
        cursor(d, x + 2, y, int(t * 2.2) % 2 == 0 or (start and t - start < len(command) / cps))
    return x


def draw_preflight(d, t):
    draw_prompt(d, 100, CMD, t, 0.35, 22, show_cursor=False)

    if t >= 2.0:
        x = text(d, 56, 150, "◈", 34, CYAN, "SemiBold")
        x = text(d, x + 12, 152, "openbridge", 34, WHITE, "SemiBold")
        text(d, x + 14, 168, "v0.1.0", 13, DIM)
    if t >= 2.22:
        text(d, 58, 202, "Zero-Config Multi-Provider Gateway for Claude Code", 15, MUTED)

    rows = [
        ("✓", EMERALD, "preflight", "opencode 2.5.1 · claude 2.1.347", TEXT),
        ("✓", EMERALD, "providers", "opencode-zen · openrouter · nvidia", TEXT),
        ("✓", EMERALD, "catalog", "38 chat-capable models · 8 free", TEXT),
        ("◈", CYAN, "gateway", "127.0.0.1:51423 · local only", CYAN),
        ("✓", EMERALD, "claude", "session 7f3a · big-pickle", TEXT),
    ]
    for i, (glyph, gcol, label, value, vcol) in enumerate(rows):
        if t < 2.6 + i * 0.3:
            continue
        y = 250 + i * 31
        text(d, 56, y, glyph, 17, gcol, "SemiBold")
        text(d, 88, y, label, 17, MUTED)
        text(d, 212, y, value, 17, vcol)

    if t >= 4.2:
        text(d, 58, 430, "Tip: type /model inside Claude Code to switch providers mid-session.", 14, DIM)


def draw_claude(d, t):
    # Header
    d.rounded_rectangle((48, 88, 912, 168), radius=12, fill=PANEL, outline=BORDER, width=1)
    text(d, 70, 102, "Claude Code", 18, WHITE, "SemiBold")
    x = text(d, 70, 132, "big-pickle", 14, CYAN, "SemiBold")
    text(d, x, 132, "  ·  opencode  ·  gateway 127.0.0.1:51423", 14, MUTED)
    text_right(d, 892, 104, "● live", 13, EMERALD)

    # User message (typed)
    msg_start, msg_cps = 5.55, 38
    typed = MSG[: max(0, min(len(MSG), int((t - msg_start) * msg_cps)))]
    d.rounded_rectangle((48, 186, 912, 216), radius=6, fill=(13, 23, 40))
    x = text(d, 62, 192, ">", 16, EMERALD, "Bold")
    x = text(d, x + 10, 192, typed, 16, TEXT)
    if t < msg_start + len(MSG) / msg_cps:
        cursor(d, x + 2, 191, True)
    else:
        cursor(d, x + 2, 191, int(t * 2.2) % 2 == 0)

    if t >= 6.95:
        text(d, 62, 230, "●", 13, EMERALD)
        text(d, 82, 226, "Rewriting refresh-token rotation in src/auth/refresh.js", 15, TEXT)

    # /model command
    if t >= 7.12:
        typed_model = "/model"[: max(0, min(6, int((t - 7.12) * 34)))]
        d.rounded_rectangle((48, 254, 912, 284), radius=6, fill=(13, 23, 40))
        text(d, 62, 260, ">", 16, EMERALD, "Bold")
        x = text(d, 80, 260, typed_model, 16, TEXT)
        if t < 7.12 + 6 / 34:
            cursor(d, x + 2, 259, True)

    # Model picker
    if 7.38 <= t < 8.78:
        d.rounded_rectangle((48, 296, 912, 452), radius=12, fill=PANEL, outline=(30, 58, 95), width=1)
        text(d, 68, 308, "Select model", 13, MUTED, "SemiBold")
        text_right(d, 892, 308, "esc to cancel", 12, DIM)
        rows = [
            ("claude-code/opencode/big-pickle", True),
            ("claude-code/nvidia/qwen3-coder", True),
            ("claude-code/openrouter/claude-sonnet-5", False),
        ]
        selected = 1 if t >= 8.25 else 0
        for i, (name, free) in enumerate(rows):
            y = 334 + i * 28
            if i == selected:
                d.rounded_rectangle((58, y - 4, 902, y + 22), radius=6, fill=(12, 35, 36))
                d.rectangle((58, y - 4, 62, y + 22), fill=EMERALD)
            text(d, 70, y, "❯" if i == selected else " ", 15, EMERALD if i == selected else DIM, "Bold")
            text(d, 94, y, name, 15, WHITE if i == selected else MUTED)
            if free:
                text_right(d, 884, y + 2, "[free]", 12, EMERALD)
        text(d, 68, 428, "↑↓ select    enter confirm    esc cancel", 12, DIM)

    # After switch: routed + diff
    if t >= 8.82:
        text(d, 62, 300, "✓", 15, EMERALD, "Bold")
        x = text(d, 86, 298, "routed", 15, MUTED)
        x = text(d, x + 18, 298, "nvidia · qwen3-coder", 15, CYAN, "SemiBold")
        text(d, x + 18, 298, "(mid-session, no restart)", 13, DIM)

    if t >= 9.3:
        x = text(d, 62, 334, "src/auth/refresh.js", 14, WHITE, "SemiBold")
        text(d, x + 16, 334, "+42", 13, EMERALD)
        text(d, x + 58, 334, "−18", 13, RED)
        d.rounded_rectangle((48, 358, 912, 452), radius=10, fill=(8, 15, 27), outline=BORDER, width=1)
        diff = [
            ("-", RED, "const ttl = 60 * 60 * 24 * 30;"),
            ("+", EMERALD, "const ttl = 60 * 15;"),
            ("+", EMERALD, "await rotateRefreshToken(session);"),
        ]
        for i, (sign, col, code) in enumerate(diff):
            if t < 9.55 + i * 0.14:
                continue
            y = 368 + i * 27
            text(d, 64, y, sign, 14, col, "Bold")
            text(d, 88, y, code, 14, col if sign == "-" else MINT)

    if t >= 10.55:
        text(d, 62, 464, "✓", 14, EMERALD, "Bold")
        x = text(d, 86, 463, "session", 14, MUTED)
        text(d, x + 18, 463, "model pinned to nvidia/qwen3-coder · resume restores it", 14, TEXT)


def draw_resume(d, t):
    draw_prompt(d, 100, CMD, t, 0, 0, show_cursor=False)

    text(d, 62, 154, "✓", 16, EMERALD, "Bold")
    x = text(d, 86, 153, "session", 16, MUTED)
    text(d, x + 18, 153, "model nvidia/qwen3-coder saved · id 7f3a", 16, TEXT)

    draw_prompt(d, 204, RESUME_CMD, t, 11.78, 30, show_cursor=True)

    if t >= 12.78:
        text(d, 62, 250, "✓", 16, EMERALD, "Bold")
        x = text(d, 86, 249, "restored", 16, MUTED)
        x = text(d, x + 18, 249, "nvidia/qwen3-coder", 16, CYAN, "SemiBold")
        text(d, x + 18, 249, "· same session, same context", 15, MUTED)

    if t >= 13.05:
        text(d, 62, 286, "›", 18, EMERALD, "Bold")
        text(d, 86, 286, "Ready. Type /model any time to switch providers.", 16, TEXT)

    d.rounded_rectangle((48, 356, 912, 466), radius=14, fill=PANEL, outline=BORDER, width=1)
    text_center(d, W / 2, 378, "openbridge · Zero-Config Multi-Provider Gateway for Claude Code", 15, MUTED)
    text_center(d, W / 2, 408, "Your OpenCode models. Inside Claude Code.", 24, WHITE, "SemiBold")
    text_center(d, W / 2, 442, "github.com/d-kavinraja/openbridge", 13, DIM)


def render(t: float) -> Image.Image:
    img = BASE.copy()
    d = ImageDraw.Draw(img)
    if t < 5.2:
        draw_preflight(d, t)
    elif t < 11.35:
        draw_claude(d, t)
    else:
        draw_resume(d, t)
    return img


def main() -> int:
    if not FONT_PATH.exists():
        print(f"missing font: {FONT_PATH}", file=sys.stderr)
        return 1

    frames_dir = Path(tempfile.mkdtemp(prefix="ob-demo-"))
    total = int(DURATION * FPS)
    print(f"rendering {total} frames to {frames_dir}")
    for i in range(total):
        render(i / FPS).save(frames_dir / f"f{i:04d}.png", optimize=True)

    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        print("ffmpeg not found", file=sys.stderr)
        return 1

    OUT.parent.mkdir(parents=True, exist_ok=True)
    vf = (
        "split[a][b];"
        "[a]palettegen=max_colors=96:stats_mode=diff[p];"
        "[b][p]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle"
    )
    cmd = [
        ffmpeg, "-y", "-loglevel", "error",
        "-framerate", str(FPS),
        "-i", str(frames_dir / "f%04d.png"),
        "-filter_complex", vf,
        "-loop", "0",
        str(OUT),
    ]
    subprocess.run(cmd, check=True)
    size = OUT.stat().st_size
    print(f"wrote {OUT} ({size / 1024 / 1024:.2f} MiB)")
    shutil.rmtree(frames_dir, ignore_errors=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
