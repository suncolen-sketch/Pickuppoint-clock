"""Read 盤庫率 from a 菜鳥入庫盤庫 photo.

Output per photo: {path, showsRate, rate, reason}
- showsRate: the photo shows the 盤庫率 label (so a 上架完成 photo may count as the closing photo)
- rate: number such as 0.0 or 96.5, or None when unreadable
"""
import csv
import io
import re
import subprocess

from PIL import Image, ImageOps

LABELS = ("盤庫率", "盘库率", "盤库率", "盘庫率")


def _tsv(image, psm, extra=None):
    cmd = ["tesseract", image, "stdout", "-l", "chi_sim+chi_tra", "--psm", str(psm), "tsv"]
    if extra:
        cmd += extra
    out = subprocess.check_output(cmd, stderr=subprocess.DEVNULL, text=True)
    words = []
    for r in csv.DictReader(io.StringIO(out), delimiter="\t"):
        text = (r.get("text") or "").strip()
        if not text:
            continue
        words.append({
            "text": text,
            "x": int(float(r["left"])),
            "y": int(float(r["top"])),
            "w": int(float(r["width"])),
            "h": int(float(r["height"])),
        })
    return words


def _lines(words, tol):
    rows = []
    for w in sorted(words, key=lambda w: (w["y"], w["x"])):
        placed = False
        for row in rows:
            if abs(row[0]["y"] - w["y"]) <= tol:
                row.append(w)
                placed = True
                break
        if not placed:
            rows.append([w])
    for row in rows:
        row.sort(key=lambda w: w["x"])
    return rows


def find_label(words, scale):
    tol = 18 * scale
    for row in _lines(words, tol):
        # join characters that sit close together
        groups = []
        for w in row:
            if groups and w["x"] - (groups[-1][-1]["x"] + groups[-1][-1]["w"]) <= 30 * scale:
                groups[-1].append(w)
            else:
                groups.append([w])
        for g in groups:
            text = "".join(x["text"] for x in g)
            for label in LABELS:
                idx = text.find(label)
                if idx >= 0:
                    return g
            # partial: 盤庫 followed by 率 somewhere, or 庫率
            if ("盤庫" in text or "盘库" in text) and "率" in text:
                return g
    return None


def parse_rate(text):
    text = text.replace(",", ".").replace("％", "%").replace(" ", "")
    m = re.search(r"(\d{1,3}(?:\.\d{1,2})?)%?", text)
    if not m:
        return None
    try:
        value = float(m.group(1))
    except ValueError:
        return None
    if value > 100:
        return None
    return value


def read_value_below(gray, label, scale):
    left = min(w["x"] for w in label)
    right = max(w["x"] + w["w"] for w in label)
    bottom = max(w["y"] + w["h"] for w in label)
    top_label = min(w["y"] for w in label)
    height = max(8 * scale, bottom - top_label)
    pad = int(height * 1.2)
    box = (
        max(0, left - pad),
        min(gray.height, bottom + int(height * 0.2)),
        min(gray.width, right + pad),
        min(gray.height, bottom + int(height * 3.2)),
    )
    if box[2] <= box[0] or box[3] <= box[1]:
        return None, ""
    crop = gray.crop(box)
    crop = crop.resize((crop.width * 2, crop.height * 2), Image.LANCZOS)
    seen = []
    variants = [crop, crop.point(lambda v: 0 if v < 140 else 255)]
    for variant in variants:
        path = "/tmp/_stock_rate_%d.png" % id(variant)
        variant.save(path)
        for psm in (7, 13, 6):
            try:
                out = subprocess.check_output(
                    ["tesseract", path, "stdout", "--psm", str(psm), "-c", "tessedit_char_whitelist=0123456789.%"],
                    stderr=subprocess.DEVNULL, text=True,
                ).strip()
            except Exception:
                continue
            if out:
                seen.append(out.replace("\n", " "))
    # Prefer a reading that contains a decimal point and a percent sign.
    ranked = sorted(seen, key=lambda s: (("." in s) * 2 + ("%" in s)), reverse=True)
    for text in ranked:
        if "." not in text and "%" not in text:
            continue
        value = parse_rate(text)
        if value is not None:
            return value, text
    return None, " | ".join(seen)


def check(path):
    result = {"showsRate": False, "rate": None, "reason": ""}
    im = Image.open(path)
    im = ImageOps.exif_transpose(im).convert("L")
    scale = 2
    up = im.resize((im.width * scale, im.height * scale), Image.LANCZOS)
    up = ImageOps.autocontrast(up)
    tmp = "/tmp/_stock_up_%d.png" % abs(hash(path))
    up.save(tmp)
    label = None
    for psm in (6, 11, 4):
        try:
            words = _tsv(tmp, psm)
        except Exception:
            continue
        label = find_label(words, scale)
        if label:
            break
    if not label:
        result["reason"] = "相入面未見盤庫率"
        return result
    result["showsRate"] = True
    rate, raw = read_value_below(up, label, scale)
    if rate is None:
        result["reason"] = "相入面有盤庫率，但讀唔到個百分比"
        return result
    result["rate"] = rate
    result["reason"] = "讀到盤庫率 %s%%" % ("%g" % rate)
    return result


if __name__ == "__main__":
    import json
    import sys
    out = []
    for p in sys.argv[1:]:
        try:
            item = check(p)
        except Exception:
            item = {"showsRate": False, "rate": None, "reason": "未能核對相片"}
        item["path"] = p
        out.append(item)
    print(json.dumps(out, ensure_ascii=False))
