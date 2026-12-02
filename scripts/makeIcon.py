"""Generate the Paper Reader icon.

Deliberately not an illustration: VS Code's own icons are flat, single-colour line
glyphs, so the mark is the official Codicon "book" (the font the editor ships),
in VS Code blue, plus one short amber underline that makes it distinct from the
other book marks on the Marketplace. Transparent background, so it reads like a
sidebar icon in both themes.
"""

from PIL import Image, ImageDraw, ImageFont

FONT_PATH = "media/markdown/codicons/codicon.ttf"
BOOK = 0xEAA4
BLUE = (0, 122, 204, 255)
AMBER = (232, 163, 61, 255)

OUT = 512
CANVAS = OUT * 2
GLYPH_FRACTION = 0.64


def text_layer(char, color, font_path, fraction):
    """Render one glyph, centred, filling `fraction` of the canvas."""
    probe = ImageDraw.Draw(Image.new("L", (10, 10)))
    base = CANVAS
    font = ImageFont.truetype(font_path, base)
    left, top, right, bottom = probe.textbbox((0, 0), char, font=font)
    width, height = right - left, bottom - top
    target = base * fraction
    font = ImageFont.truetype(font_path, max(1, int(base * target / max(width, height))))
    left, top, right, bottom = probe.textbbox((0, 0), char, font=font)
    width, height = right - left, bottom - top
    layer = Image.new("RGBA", (CANVAS, CANVAS), (0, 0, 0, 0))
    ImageDraw.Draw(layer).text(
        ((CANVAS - width) / 2 - left, (CANVAS - height) / 2 - top),
        char,
        font=font,
        fill=color,
    )
    return layer, (width, height)


def main():
    image = Image.new("RGBA", (CANVAS, CANVAS), (0, 0, 0, 0))
    glyph, (width, height) = text_layer(chr(BOOK), BLUE, FONT_PATH, GLYPH_FRACTION)
    image.alpha_composite(glyph)

    # Reading underline: short, rounded, sits just under the book.
    draw = ImageDraw.Draw(image)
    bar_width = int(CANVAS * 0.32)
    bar_height = int(CANVAS * 0.04)
    bar_top = int((CANVAS + height) / 2 + CANVAS * 0.028)
    draw.rounded_rectangle(
        ((CANVAS - bar_width) // 2, bar_top, (CANVAS + bar_width) // 2, bar_top + bar_height),
        radius=bar_height // 2,
        fill=AMBER,
    )

    image.resize((OUT, OUT), Image.LANCZOS).save("icon.png", optimize=True)
    saved = Image.open("icon.png")
    print("wrote icon.png", saved.size, saved.mode)


if __name__ == "__main__":
    main()
