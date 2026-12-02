"""Generate the Paper Reader icon.

VS Code's activity bar icons are flat, single-colour line glyphs on dark chrome,
so the mark is the official Codicon "book" in the editor's icon grey (#CCCCCC),
on the side bar colour (#252526), plus one short underline for distinctiveness.
Transparent outside the rounded tile.
"""

from PIL import Image, ImageDraw, ImageFont

FONT_PATH = "media/markdown/codicons/codicon.ttf"
BOOK = 0xEAA4
ICON_GREY = (204, 204, 204, 255)
TILE_BG = (37, 37, 38, 255)
TILE_EDGE = (60, 60, 60, 255)

OUT = 512
CANVAS = OUT * 2
GLYPH_FRACTION = 0.62


def text_layer(char, color, font_path, fraction):
    """Render one glyph, centred, filling `fraction` of the canvas."""
    probe = ImageDraw.Draw(Image.new("L", (10, 10)))
    base = CANVAS
    font = ImageFont.truetype(font_path, base)
    left, top, right, bottom = probe.textbbox((0, 0), char, font=font)
    width, height = right - left, bottom - top
    font = ImageFont.truetype(font_path, max(1, int(base * (base * fraction) / max(width, height))))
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
    draw = ImageDraw.Draw(image)
    # Same surface as the side bar, with a hairline edge so the tile stays visible on dark pages.
    draw.rounded_rectangle(
        (0, 0, CANVAS - 1, CANVAS - 1),
        radius=int(CANVAS * 0.22),
        fill=TILE_BG,
        outline=TILE_EDGE,
        width=max(2, int(CANVAS * 0.004)),
    )

    glyph, (width, height) = text_layer(chr(BOOK), ICON_GREY, FONT_PATH, GLYPH_FRACTION)
    image.alpha_composite(glyph)

    # A short reading line under the book, same grey: geometric, monochrome.
    bar_width = int(CANVAS * 0.30)
    bar_height = int(CANVAS * 0.035)
    bar_top = int((CANVAS + height) / 2 + CANVAS * 0.03)
    draw.rounded_rectangle(
        ((CANVAS - bar_width) // 2, bar_top, (CANVAS + bar_width) // 2, bar_top + bar_height),
        radius=bar_height // 2,
        fill=ICON_GREY,
    )

    image.resize((OUT, OUT), Image.LANCZOS).save("icon.png", optimize=True)
    saved = Image.open("icon.png")
    print("wrote icon.png", saved.size, saved.mode)


if __name__ == "__main__":
    main()
