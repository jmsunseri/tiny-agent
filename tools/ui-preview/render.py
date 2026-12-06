#!/usr/bin/env python3
"""Draw a captured frame to a PNG.

capture.mjs records the Poco calls the watch app made; this turns the recording
back into pixels so a screen can be checked without an emulator. Geometry and
colours are exact. Text is close rather than exact: the mock measures with the
advance table in mocks/commodetto/advances.json, and this draws with a desktop
font of the same size, so a line may look a little wider or narrower than the
watch's own Gothic. Do not judge kerning here, do judge layout and colour.
"""
import json
import os
import sys

from PIL import Image, ImageDraw, ImageFont

# Four device pixels per watch pixel, so a 200x228 screen is readable inline.
S = 4
HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
MIC = os.path.join(ROOT, "resources/images/mic.png")

FONTS = [
    ("/usr/share/fonts/liberation-sans-fonts/LiberationSans-Bold.ttf",
     "/usr/share/fonts/liberation-sans-fonts/LiberationSans-Regular.ttf"),
    ("/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
     "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"),
]


def font_files():
    for bold, regular in FONTS:
        if os.path.exists(bold) and os.path.exists(regular):
            return bold, regular
    raise SystemExit("no usable TrueType font found; install liberation or dejavu")


BOLD_FILE, REGULAR_FILE = font_files()


def rgb(value):
    return ((value >> 16) & 255, (value >> 8) & 255, value & 255)


def render(path, out):
    frame = json.load(open(path))
    width, height = frame["width"], frame["height"]
    screen = Image.new("RGB", (width * S, height * S), (0, 0, 0))
    draw = ImageDraw.Draw(screen)
    fonts = {}
    mic = Image.open(MIC).convert("RGBA")

    for call in frame["calls"]:
        kind = call[0]
        if kind == "fillRectangle":
            _, color, x, y, w, h = call
            draw.rectangle(
                [round(x * S), round(y * S), round((x + w) * S) - 1, round((y + h) * S) - 1],
                fill=rgb(color),
            )
        elif kind == "drawText":
            _, text, size, bold, color, x, y = call
            key = (size, bold)
            if key not in fonts:
                fonts[key] = ImageFont.truetype(BOLD_FILE if bold else REGULAR_FILE, size * S)
            draw.text((round(x * S), round(y * S)), text, font=fonts[key],
                      fill=rgb(color), anchor="la")
        elif kind == "drawBitmap":
            _, bitmap, x, y, w, h = call
            source = {2: mic}.get(bitmap)
            if source:
                tile = source.resize((w * S, h * S), Image.NEAREST)
                screen.paste(tile, (round(x * S), round(y * S)), tile)
        elif kind == "drawLine":
            _, color, x1, y1, x2, y2, widthpx = call
            draw.line([x1 * S, y1 * S, x2 * S, y2 * S], fill=rgb(color), width=widthpx * S)
        elif kind == "drawCircle":
            _, color, x, y, r = call
            draw.ellipse([(x - r) * S, (y - r) * S, (x + r) * S, (y + r) * S], fill=rgb(color))

    # Device bezel: a dark surround so a round screen reads as round and a
    # rectangular one has an edge.
    bezel = Image.new("RGB", ((width + 24) * S, (height + 24) * S), (18, 18, 18))
    if frame["round"]:
        mask = Image.new("L", (width * S, height * S), 0)
        ImageDraw.Draw(mask).ellipse([0, 0, width * S - 1, height * S - 1], fill=255)
        bezel.paste(screen, (12 * S, 12 * S), mask)
    else:
        bezel.paste(screen, (12 * S, 12 * S))
    bezel.save(out)
    print("wrote", out, bezel.size)


if __name__ == "__main__":
    render(sys.argv[1], sys.argv[2])
