#!/usr/bin/env python3
"""Generate desktop icon / MSIX tile assets from the ARS web app's own mark.

Source of truth: src/web/logo.ts (A2_SVG) — deep-plum rounded square
(#26113f) with a lavender "a" + superscript "a" (#bda5e5). This script
redraws that same mark at MSIX sizes with Pillow (development-only tool;
Pillow is not a shipped dependency). The verbatim SVG is also copied to
desktop/assets/logo-source.svg by hand from src/web/logo.ts — if the web
mark changes, regenerate these assets.

Outputs:
  desktop/build/icon.png                 512x512 (electron-builder)
  desktop/build/appx/*.png               MSIX assets (electron-builder appx set)
  desktop/assets/icon-512.png            copy for docs/listing drafts

Run: python3 desktop/scripts/generate_assets.py   (requires: pip install pillow)
"""
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent.parent
BG = (38, 17, 63)        # #26113f
FG = (189, 165, 229)     # #bda5e5
DARK = (16, 12, 24)      # #100c18

def font(size: int) -> ImageFont.FreeTypeFont:
    for candidate in (
        "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
        "C:/Windows/Fonts/segoeuib.ttf",
        "C:/Windows/Fonts/arialbd.ttf",
    ):
        if Path(candidate).exists():
            return ImageFont.truetype(candidate, size)
    return ImageFont.load_default()

def mark(size: int) -> Image.Image:
    """The app mark at `size`x`size`, transparent outside the rounded square."""
    scale = 4
    s = size * scale
    img = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    radius = int(s * 13 / 48)
    inset = int(s * 1.5 / 48)
    d.rounded_rectangle([inset, inset, s - inset, s - inset], radius=radius, fill=BG + (255,))
    # Main "a" + superscript "a", positioned to echo the SVG (x=10, y=34 on a 48 grid).
    main = font(int(s * 29 / 48))
    sup = font(int(s * 12 / 48))
    d.text((s * 10 / 48, s * 34 / 48), "a", font=main, fill=FG + (255,), anchor="ls")
    main_w = d.textlength("a", font=main)
    main_top = s * 34 / 48 - s * 29 / 48
    d.text((s * 10 / 48 + main_w * 0.96, main_top + s * 11 / 48), "a", font=sup, fill=FG + (255,), anchor="ls")
    return img.resize((size, size), Image.LANCZOS)

def tile(width: int, height: int, name: str) -> None:
    img = Image.new("RGBA", (width, height), BG + (255,))
    m = mark(min(width, height))
    img.alpha_composite(m, ((width - m.width) // 2, (height - m.height) // 2))
    out = ROOT / "build" / "appx" / name
    out.parent.mkdir(parents=True, exist_ok=True)
    img.convert("RGB").save(out)
    print(f"wrote {out.relative_to(ROOT)} {width}x{height}")

def main() -> None:
    icon = mark(512)
    (ROOT / "build").mkdir(parents=True, exist_ok=True)
    icon.save(ROOT / "build" / "icon.png")
    (ROOT / "assets").mkdir(parents=True, exist_ok=True)
    icon.save(ROOT / "assets" / "icon-512.png")
    print("wrote build/icon.png 512x512; assets/icon-512.png")
    # Required + optional MSIX assets (sizes per electron-builder MSIX docs).
    tile(50, 50, "StoreLogo.png")
    tile(150, 150, "Square150x150Logo.png")
    tile(44, 44, "Square44x44Logo.png")
    tile(310, 150, "Wide310x150Logo.png")
    tile(310, 310, "LargeTile.png")
    tile(71, 71, "SmallTile.png")
    tile(24, 24, "BadgeLogo.png")
    # Splash: banner-style, dark surround like the email banner in logo.ts.
    splash = Image.new("RGBA", (620, 300), DARK + (255,))
    m = mark(180)
    splash.alpha_composite(m, ((620 - 180) // 2, (300 - 180) // 2))
    splash.convert("RGB").save(ROOT / "build" / "appx" / "SplashScreen.png")
    print("wrote build/appx/SplashScreen.png 620x300")

if __name__ == "__main__":
    main()
