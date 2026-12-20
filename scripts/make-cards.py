"""Vẽ ảnh phông nền + chữ trắng ở giữa (kiểu bài "nền cảnh" của Facebook) cho 6 bài trong ngày.

Chạy: python -X utf8 scripts/make-cards.py 2026-12-21
Mỗi bài một phông khác, ngày sau xoay sang phông khác. Phông do máy tự vẽ (không tải ảnh ngoài).
"""
import datetime, json, math, random, re, sys
from PIL import Image, ImageDraw, ImageFilter, ImageFont

W = H = 1080
FONT = "C:/Windows/Fonts/segoeuib.ttf"


def gradient(*stops):
    col = Image.new("RGB", (1, H))
    for y in range(H):
        t = y / (H - 1) * (len(stops) - 1)
        i = min(int(t), len(stops) - 2)
        f = t - i
        col.putpixel((0, y), tuple(int(a + (b - a) * f) for a, b in zip(stops[i], stops[i + 1])))
    return col.resize((W, H))


def ridge(d, rnd, base, amp, color):
    pts, y = [(0, H)], base
    for x in range(0, W + 60, 60):
        y = min(max(y + rnd.uniform(-amp, amp), base - 2 * amp), base + 2 * amp)
        pts.append((x, y))
    d.polygon(pts + [(W, H)], fill=color)


def pines(d, rnd, base, height, color, n):
    for _ in range(n):
        x, h = rnd.uniform(-40, W + 40), height * rnd.uniform(0.5, 1.2)
        y = base + rnd.uniform(-30, 40)
        for k in range(9):
            top = y - h + k * h / 10
            half = (k + 1) * h / 34
            d.polygon([(x, top), (x - half, top + h / 6), (x + half, top + h / 6)], fill=color)
        d.rectangle([x - 4, y - h / 8, x + 4, y + 80], fill=color)


def dots(img, rnd, n, rmin, rmax, color, alpha, blur):
    layer = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)
    for _ in range(n):
        x, y, r = rnd.uniform(0, W), rnd.uniform(0, H), rnd.uniform(rmin, rmax)
        d.ellipse([x - r, y - r, x + r, y + r], fill=color + (rnd.randint(*alpha),))
    return Image.alpha_composite(img.convert("RGBA"), layer.filter(ImageFilter.GaussianBlur(blur))).convert("RGB")


def snow_forest(r):
    im = gradient((92, 108, 128), (170, 184, 198), (120, 138, 156))
    d = ImageDraw.Draw(im)
    pines(d, r, 820, 330, (72, 92, 108), 26)
    pines(d, r, 960, 520, (32, 50, 62), 12)
    ridge(d, r, 1000, 25, (150, 166, 182))
    return dots(im, r, 500, 1, 5, (255, 255, 255), (90, 210), 1)


def sunset_hills(r):
    im = gradient((52, 40, 92), (190, 82, 108), (246, 160, 92))
    d = ImageDraw.Draw(im)
    d.ellipse([430, 640, 650, 860], fill=(255, 214, 140))
    for base, c in ((780, (130, 66, 104)), (880, (84, 44, 82)), (990, (42, 24, 52))):
        ridge(d, r, base, 45, c)
    return im


def starry_night(r):
    im = gradient((6, 10, 32), (20, 34, 78), (48, 66, 112))
    im = dots(im, r, 600, 0.6, 2.4, (255, 255, 255), (90, 255), 0.4)
    d = ImageDraw.Draw(im)
    ridge(d, r, 900, 60, (12, 18, 40))
    pines(d, r, 1010, 260, (5, 9, 22), 30)
    return im


def green_morning(r):
    im = gradient((110, 176, 214), (214, 232, 204), (150, 190, 130))
    im = dots(im, r, 12, 60, 150, (255, 250, 220), (30, 80), 40)
    d = ImageDraw.Draw(im)
    for base, c in ((780, (104, 156, 104)), (890, (66, 122, 78)), (1000, (34, 86, 54))):
        ridge(d, r, base, 40, c)
    pines(d, r, 1040, 240, (20, 62, 40), 14)
    return im


def calm_sea(r):
    im = gradient((28, 92, 140), (130, 190, 214), (20, 96, 128), (8, 48, 78))
    d = ImageDraw.Draw(im)
    for _ in range(260):
        x, y = r.uniform(0, W), r.uniform(730, H)
        d.line([x, y, x + r.uniform(20, 110), y], fill=(150, 208, 222), width=2)
    return dots(im, r, 10, 80, 160, (255, 255, 255), (30, 70), 45)


def warm_bokeh(r):
    im = gradient((58, 30, 22), (112, 62, 34), (48, 28, 24))
    return dots(im, r, 90, 20, 85, (255, 190, 100), (25, 110), 9)


def misty_mountain(r):
    im = gradient((186, 196, 214), (232, 214, 204), (170, 180, 196))
    d = ImageDraw.Draw(im)
    for base, c in ((700, (138, 150, 176)), (810, (104, 120, 148)), (920, (70, 90, 118)), (1020, (40, 60, 86))):
        ridge(d, r, base, 70, c)
    return im


def leaves(r):
    im = gradient((14, 66, 48), (26, 104, 70), (10, 52, 40))
    for blur, n, size, col in ((14, 90, 90, (60, 150, 90)), (4, 60, 70, (100, 180, 100)), (1, 30, 55, (40, 128, 76))):
        layer = Image.new("RGBA", (W, H), (0, 0, 0, 0))
        for _ in range(n):
            leaf = Image.new("RGBA", (size * 3, size * 3), (0, 0, 0, 0))
            ImageDraw.Draw(leaf).ellipse([size * 0.5, size * 1.1, size * 2.5, size * 1.9], fill=col + (190,))
            leaf = leaf.rotate(r.uniform(0, 360))
            x, y = int(r.uniform(-size, W)), int(r.choice([r.uniform(-size, 250), r.uniform(760, H)]))
            layer.paste(leaf, (x - size, y - size), leaf)
        im = Image.alpha_composite(im.convert("RGBA"), layer.filter(ImageFilter.GaussianBlur(blur))).convert("RGB")
    return im


STYLES = [snow_forest, sunset_hills, starry_night, green_morning, calm_sea, warm_bokeh, misty_mountain, leaves]


def wrap(d, text, font, width):
    lines, cur = [], ""
    for word in text.split():
        t = f"{cur} {word}".strip()
        if d.textlength(t, font=font) <= width or not cur:
            cur = t
        else:
            lines.append(cur)
            cur = word
    return lines + [cur]


def card(text, style, seed, path):
    rnd = random.Random(seed)
    im = STYLES[style](rnd)
    shade = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    ImageDraw.Draw(shade).rectangle([-100, 250, W + 100, 830], fill=(0, 0, 0, 75))
    im = Image.alpha_composite(im.convert("RGBA"), shade.filter(ImageFilter.GaussianBlur(90))).convert("RGB")
    d = ImageDraw.Draw(im)
    # Phông chữ không có biểu tượng cảm xúc nên bỏ ra khỏi ảnh.
    clean = re.sub(r"[\U00010000-\U0010FFFF☀-➿️]", "", text).strip()
    for size in range(72, 33, -2):
        font = ImageFont.truetype(FONT, size)
        lines = wrap(d, clean, font, 920)
        step = int(size * 1.38)
        if len(lines) * step <= 620:
            break
    y = (H - len(lines) * step) / 2
    for line in lines:
        x = (W - d.textlength(line, font=font)) / 2
        d.text((x + 2, y + 3), line, font=font, fill=(0, 0, 0))
        d.text((x, y), line, font=font, fill=(255, 255, 255))
        y += step
    im.save(path, quality=86, optimize=True)


def main(date):
    path = "content/dailyposts.json"
    data = json.load(open(path, encoding="utf-8"))
    day = datetime.date.fromisoformat(date).toordinal()
    for n, post in enumerate(data[date], 1):
        name = f"{date}-{n}.jpg"
        card(post["message"], (day * 6 + n) % len(STYLES), f"{date}-{n}", f"public/posts/{name}")
        post["image"], post["card"] = name, True
    with open(path, "w", encoding="utf-8", newline="\n") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
        f.write("\n")
    print(f"Đã vẽ {len(data[date])} ảnh cho {date}")


if __name__ == "__main__":
    main(sys.argv[1])
