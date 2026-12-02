#!/usr/bin/env python3
"""Generate public brand assets from assets/brand/logo-source.png.

Run from the repo root:  python3 assets/brand/build-brand.py
"""
from __future__ import annotations

from collections import deque
from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter, ImageFont

ROOT = Path(__file__).resolve().parents[2]
SRC = Path(__file__).resolve().parent / "logo-source.png"
PUBLIC = ROOT / "public"
INTER = Path("/usr/share/fonts/truetype/sand-box/google/Inter/Inter-VariableFont_opsz,wght.ttf")
SERIF = Path(__file__).resolve().parent / "fonts" / "instrument-serif.ttf"
if not SERIF.exists():
    SERIF = Path("/usr/share/fonts/truetype/liberation/LiberationSerif-Regular.ttf")

BG = (5, 6, 8)


def log(msg: str) -> None:
    print(msg)


def save_png(img: Image.Image, path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    img.save(path, "PNG", optimize=True, compress_level=9)
    log(f"  {path.relative_to(ROOT)}  {img.size} {img.mode}  {path.stat().st_size:,}B")


def save_webp(img: Image.Image, path: Path, quality: int = 86) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    img.save(path, "WEBP", quality=quality, method=6)
    log(f"  {path.relative_to(ROOT)}  {img.size} {img.mode}  {path.stat().st_size:,}B")


def tight_square(im: Image.Image, pad: int = 24) -> Image.Image:
    px = im.load()
    w, h = im.size
    minx, miny, maxx, maxy = w, h, 0, 0
    for y in range(h):
        for x in range(w):
            r, g, b = px[x, y][:3]
            if r > 14 or g > 14 or b > 16 or (g - r) >= 4:
                if x < minx: minx = x
                if y < miny: miny = y
                if x > maxx: maxx = x
                if y > maxy: maxy = y
    minx, miny = max(0, minx - pad), max(0, miny - pad)
    maxx, maxy = min(w - 1, maxx + pad), min(h - 1, maxy + pad)
    cx, cy = (minx + maxx) / 2, (miny + maxy) / 2
    side = max(maxx - minx + 1, maxy - miny + 1)
    half = side / 2
    x0, y0 = int(round(cx - half)), int(round(cy - half))
    x1, y1 = x0 + side, y0 + side
    if x0 < 0: x1 -= x0; x0 = 0
    if y0 < 0: y1 -= y0; y0 = 0
    if x1 > w: x0 -= x1 - w; x1 = w
    if y1 > h: y0 -= y1 - h; y1 = h
    return im.crop((max(0, x0), max(0, y0), min(w, x1), min(h, y1)))


def cutout(rgb: Image.Image) -> Image.Image:
    """Flood-fill the canvas from the edges; keep the mark opaque and the mint glow as alpha."""
    if rgb.mode != "RGB":
        rgb = rgb.convert("RGB")
    cw, ch = rgb.size
    pix = rgb.load()
    outside = [[False] * cw for _ in range(ch)]
    q: deque[tuple[int, int]] = deque()

    def seed(c: tuple[int, int, int]) -> bool:
        r, g, b = c
        return r < 14 and g < 14 and b < 16 and (g - r) < 4

    def traversable(c: tuple[int, int, int]) -> bool:
        r, g, b = c
        lum = 0.2126 * r + 0.7152 * g + 0.0722 * b
        return lum < 70  # white shield ring stops the fill reaching the ape interior

    for x in range(cw):
        for y in (0, ch - 1):
            if seed(pix[x, y]):
                outside[y][x] = True
                q.append((x, y))
    for y in range(ch):
        for x in (0, cw - 1):
            if seed(pix[x, y]) and not outside[y][x]:
                outside[y][x] = True
                q.append((x, y))
    while q:
        x, y = q.popleft()
        for dx, dy in ((1, 0), (-1, 0), (0, 1), (0, -1), (1, 1), (1, -1), (-1, 1), (-1, -1)):
            nx, ny = x + dx, y + dy
            if 0 <= nx < cw and 0 <= ny < ch and not outside[ny][nx] and traversable(pix[nx, ny]):
                outside[ny][nx] = True
                q.append((nx, ny))

    solid = Image.new("L", (cw, ch), 0)
    glow_a = Image.new("L", (cw, ch), 0)
    glow_c = Image.new("RGB", (cw, ch), (0, 0, 0))
    sp, ap, cp = solid.load(), glow_a.load(), glow_c.load()
    for y in range(ch):
        for x in range(cw):
            r, g, b = pix[x, y]
            if not outside[y][x]:
                sp[x, y] = 255
                continue
            pr, pg, pb = max(0, r - BG[0]), max(0, g - BG[1]), max(0, b - BG[2])
            # alpha from green-weighted excess; ignore residual dark noise
            a = int(max(pg * 1.25, pr * 0.7, pb * 0.7))
            if a < 14:
                continue
            a = min(255, a)
            ap[x, y] = a
            # straight mint-forward colour (avoids a muddy dark ring on light surfaces)
            lift = 255 / a
            cp[x, y] = (
                min(255, int(pr * lift * 0.85)),
                min(255, int(max(pg, pr) * lift)),
                min(255, int(pb * lift * 0.95)),
            )

    # Soften only the glow matte; keep the solid mark sharp
    glow_a = glow_a.filter(ImageFilter.GaussianBlur(radius=1.2))
    out = Image.new("RGBA", (cw, ch), (0, 0, 0, 0))
    out.paste(rgb.convert("RGBA"), (0, 0), solid)
    glow_rgba = Image.merge("RGBA", (*glow_c.split(), glow_a))
    out = Image.alpha_composite(glow_rgba, out)

    box = out.getbbox()
    if not box:
        return out
    bx0, by0, bx1, by1 = box
    pad = 8
    bx0, by0 = max(0, bx0 - pad), max(0, by0 - pad)
    bx1, by1 = min(cw, bx1 + pad), min(ch, by1 + pad)
    side = max(bx1 - bx0, by1 - by0)
    cx, cy = (bx0 + bx1) // 2, (by0 + by1) // 2
    x0, y0 = max(0, cx - side // 2), max(0, cy - side // 2)
    cropped = out.crop((x0, y0, min(cw, x0 + side), min(ch, y0 + side)))
    if cropped.size[0] != cropped.size[1]:
        canvas = Image.new("RGBA", (side, side), (0, 0, 0, 0))
        canvas.paste(cropped, ((side - cropped.size[0]) // 2, (side - cropped.size[1]) // 2))
        return canvas
    return cropped


def rounded(img: Image.Image, radius: int) -> Image.Image:
    img = img.convert("RGBA")
    mask = Image.new("L", img.size, 0)
    ImageDraw.Draw(mask).rounded_rectangle((0, 0, img.size[0] - 1, img.size[1] - 1), radius=radius, fill=255)
    out = img.copy()
    # combine with existing alpha
    from PIL import ImageChops
    out.putalpha(ImageChops.multiply(img.split()[-1], mask))
    return out


def make_og(logo: Image.Image) -> Image.Image:
    W, H = 1200, 630
    canvas = Image.new("RGB", (W, H), (14, 14, 16))
    # mint wash behind the mark, plus a faint right-side wash
    wash = Image.new("RGB", (W, H), (14, 14, 16))
    wd = ImageDraw.Draw(wash)
    # approximate radials with ellipses + blur
    overlay = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    od = ImageDraw.Draw(overlay)
    od.ellipse((-80, -80, 720, 720), fill=(20, 180, 110, 70))
    od.ellipse((700, 80, 1400, 800), fill=(16, 50, 90, 50))
    overlay = overlay.filter(ImageFilter.GaussianBlur(radius=80))
    canvas = Image.alpha_composite(canvas.convert("RGBA"), overlay).convert("RGB")

    mark = logo.resize((430, 430), Image.Resampling.LANCZOS)
    if mark.mode != "RGBA":
        mark = mark.convert("RGBA")
    canvas_rgba = canvas.convert("RGBA")
    canvas_rgba.paste(mark, (70, (H - 430) // 2), mark)

    draw = ImageDraw.Draw(canvas_rgba)
    serif = ImageFont.truetype(str(SERIF), 118)
    sans = ImageFont.truetype(str(INTER), 28)
    title = "ApeGuard"
    tag = "A pre-trade risk agent for Solana memecoins"
    # right-hand typography
    tx = 560
    # measure
    tb = draw.textbbox((0, 0), title, font=serif)
    tw, th = tb[2] - tb[0], tb[3] - tb[1]
    gb = draw.textbbox((0, 0), tag, font=sans)
    gw, gh = gb[2] - gb[0], gb[3] - gb[1]
    # wrap tagline if needed — it's one line at 28px, check width
    max_w = W - tx - 64
    if gw > max_w:
        # split
        tag1, tag2 = "A pre-trade risk agent", "for Solana memecoins"
    else:
        tag1, tag2 = tag, ""
    block_h = th + 28 + gh + (gh + 8 if tag2 else 0)
    ty = (H - block_h) // 2 - 8
    draw.text((tx, ty), title, font=serif, fill=(236, 236, 232))
    draw.text((tx, ty + th + 24), tag1, font=sans, fill=(160, 168, 164))
    if tag2:
        draw.text((tx, ty + th + 24 + gh + 6), tag2, font=sans, fill=(160, 168, 164))
    return canvas_rgba.convert("RGB")


def main() -> None:
    raw = Image.open(SRC).convert("RGB")
    square = tight_square(raw, pad=28)
    log(f"tight square {square.size}")
    mark = cutout(square)
    log(f"cutout {mark.size}")

    # master 1024 opaque (for regeneration / Action)
    opaque_1024 = square.resize((1024, 1024), Image.Resampling.LANCZOS)
    cut_1024 = mark.resize((1024, 1024), Image.Resampling.LANCZOS)

    # --- public assets ---
    # Hero: transparent cutout (sits in the page wash). 512 is plenty at ~200 CSS px.
    hero = cut_1024.resize((512, 512), Image.Resampling.LANCZOS)
    save_png(hero, PUBLIC / "logo.png")
    save_webp(hero, PUBLIC / "logo.webp", quality=88)

    # Action / favicon / nav: opaque square on the native black, 512
    icon = opaque_1024.resize((512, 512), Image.Resampling.LANCZOS)
    save_png(icon, PUBLIC / "icon.png")
    save_png(icon, PUBLIC / "icon-512.png")
    save_png(opaque_1024.resize((180, 180), Image.Resampling.LANCZOS), PUBLIC / "apple-touch-icon.png")
    save_png(opaque_1024.resize((32, 32), Image.Resampling.LANCZOS), PUBLIC / "favicon-32.png")

    ico_16 = opaque_1024.resize((16, 16), Image.Resampling.LANCZOS)
    ico_32 = opaque_1024.resize((32, 32), Image.Resampling.LANCZOS)
    ico_48 = opaque_1024.resize((48, 48), Image.Resampling.LANCZOS)
    ico_path = PUBLIC / "favicon.ico"
    ico_16.save(ico_path, sizes=[(16, 16), (32, 32), (48, 48)], append_images=[ico_32, ico_48])
    log(f"  {ico_path.relative_to(ROOT)}  16/32/48  {ico_path.stat().st_size:,}B")

    # README / docs: slightly rounded so it sits cleanly on GitHub's light and dark surfaces
    readme = rounded(opaque_1024.resize((256, 256), Image.Resampling.LANCZOS), radius=48)
    save_png(readme, ROOT / "assets" / "brand" / "logo-rounded.png")

    og = make_og(cut_1024)
    save_png(og, PUBLIC / "og.png")
    save_webp(og, PUBLIC / "og.webp", quality=84)

    # preview comps next to the script for sanity checks
    prev = Path("/tmp/apeguard-logo/comps")
    prev.mkdir(parents=True, exist_ok=True)
    for name, bg in (("cut-dark", (18, 18, 20)), ("cut-light", (249, 249, 250))):
        c = Image.new("RGB", (560, 560), bg)
        m = hero.resize((400, 400), Image.Resampling.LANCZOS)
        c.paste(m, (80, 80), m)
        c.save(prev / f"final-{name}.png")
    og.save(prev / "og-preview.png")
    log("done")


if __name__ == "__main__":
    main()
