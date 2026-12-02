"""Generate the Marketplace icon: a page with a bookmark ribbon, deep green on cream."""

from PIL import Image, ImageDraw, ImageFilter

SIZE = 1024
OUT = 256


def lerp(a, b, t):
    return tuple(round(a[i] + (b[i] - a[i]) * t) for i in range(3))


def rounded_mask(size, radius):
    mask = Image.new("L", (size, size), 0)
    ImageDraw.Draw(mask).rounded_rectangle((0, 0, size - 1, size - 1), radius=radius, fill=255)
    return mask


def main():
    # Background: deep green gradient, white page, amber bookmark.
    top = (10, 59, 46)
    bottom = (18, 92, 68)
    background = Image.new("RGB", (SIZE, SIZE), top)
    draw = ImageDraw.Draw(background)
    for y in range(SIZE):
        draw.line((0, y, SIZE, y), fill=lerp(top, bottom, y / (SIZE - 1)))

    layer = Image.new("RGBA", (SIZE, SIZE), (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)

    # Soft shadow under the page.
    shadow = Image.new("L", (SIZE, SIZE), 0)
    ImageDraw.Draw(shadow).rounded_rectangle((286, 214, 738, 826), radius=28, fill=110)
    shadow = shadow.filter(ImageFilter.GaussianBlur(26))
    layer.paste(Image.new("RGBA", (SIZE, SIZE), (0, 0, 0, 255)), (0, 0), shadow)

    # Page.
    page = (300, 206, 724, 818)
    d.rounded_rectangle(page, radius=26, fill=(251, 249, 242, 255))

    # Folded corner at the top right.
    fold = [(724 - 132, 206), (724, 206 + 132), (724 - 132, 206 + 132)]
    d.polygon(fold, fill=(226, 221, 205, 255))
    d.line([(724 - 132, 206 + 132), (724 - 132, 206)], fill=(206, 200, 182, 255), width=3)
    d.line([(724 - 132, 206 + 132), (724, 206 + 132)], fill=(206, 200, 182, 255), width=3)

    # Text lines.
    ink = (12, 61, 47, 235)
    for y, width in ((420, 300), (504, 300), (588, 208)):
        d.rounded_rectangle((362, y, 362 + width, y + 30), radius=15, fill=ink)

    # Amber bookmark ribbon hanging over the page's top edge, above the first line.
    ribbon = [(440, 206), (556, 206), (556, 372), (498, 322), (440, 372)]
    d.polygon(ribbon, fill=(242, 180, 65, 255))
    d.line([(440, 206), (440, 372)], fill=(214, 152, 42, 255), width=3)

    icon = Image.alpha_composite(background.convert("RGBA"), layer)

    # Rounded tile so the launcher shows a mark rather than a square photo.
    mask = rounded_mask(SIZE, 224)
    tile = Image.new("RGBA", (SIZE, SIZE), (0, 0, 0, 0))
    tile.paste(icon, (0, 0), mask)

    tile.resize((OUT, OUT), Image.LANCZOS).save("icon.png", optimize=True)
    print("wrote icon.png", Image.open("icon.png").size)


if __name__ == "__main__":
    main()
