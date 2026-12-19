"""Facade-photo experiment, data side. Offline apart from the downloads.

  python runs/ml/photos.py listing   download the listing photos (first MAX_PHOTOS per case) and build one contact sheet per case
  python runs/ml/photos.py facade    download the Cadastre facade photo of each case's top-5 candidates (paced)
  python runs/ml/photos.py match     build one comparison sheet per case from coverage.json (needs both steps above)

Cases: the Idealista and Fotocasa listings that have a candidate dump in runs/ml/. Output: ~/Code/bcn-photos/.
"""
import json, os, sys, time, glob, hashlib, random, urllib.request
from PIL import Image, ImageDraw

HERE = os.path.dirname(os.path.abspath(__file__))
FIX = os.path.join(HERE, "..", "..", "fixtures")
OUT = os.path.expanduser("~/Code/bcn-photos")
MAX_PHOTOS = 12
TOP = 5
UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15"
FACADE = "https://ovc.catastro.meh.es/OVCServWeb/OVCWcfLibres/OVCFotoFachada.svc/RecuperarFotoFachadaGet?ReferenciaCatastral="

def cases():
    urls = {}
    for f, key in (("idealista.cases.json", "idealistaMeta"), ("fotocasa.cases.json", "fotocasaMeta")):
        for c in json.load(open(os.path.join(FIX, f)))["cases"]:
            urls[c["id"]] = (c.get(key) or {}).get("photoUrls") or []
    out = []
    for p in sorted(glob.glob(os.path.join(HERE, "dump-idealista*.json")) + glob.glob(os.path.join(HERE, "dump-fotocasa*.json"))):
        for r in json.load(open(p))["results"]:
            if r["id"] in urls:
                out.append({"id": r["id"], "urls": urls[r["id"]][:MAX_PHOTOS], "cands": [{"ref": c["ref"], "hit": bool(c["hit"])} for c in r["candidates"][:TOP] if c.get("ref")]})
    return out

def fetch(url, path, referer=None):
    if os.path.exists(path) and os.path.getsize(path) > 0: return True
    req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": "image/avif,image/webp,image/*,*/*;q=0.8", **({"Referer": referer} if referer else {})})
    try:
        with urllib.request.urlopen(req, timeout=30) as r: data = r.read()
    except Exception as e:
        return str(e)[:80]
    if len(data) < 2000: return f"too small ({len(data)} bytes)"
    open(path + ".tmp", "wb").write(data); os.replace(path + ".tmp", path); return True

def thumb(path, w, h):
    try: im = Image.open(path).convert("RGB")
    except Exception: return None
    im.thumbnail((w, h)); return im

def sheet(items, cols, cell, path, label_h=26):
    """items: [(label, image path)]. One JPEG grid with the label above each picture."""
    w, h = cell; rows = (len(items) + cols - 1) // cols
    canvas = Image.new("RGB", (cols * w, rows * (h + label_h)), "white"); d = ImageDraw.Draw(canvas)
    for i, (label, p) in enumerate(items):
        x, y = (i % cols) * w, (i // cols) * (h + label_h)
        d.rectangle([x, y, x + w - 1, y + label_h - 1], fill="black"); d.text((x + 8, y + 6), label, fill="white")
        im = thumb(p, w - 4, h - 4) if p else None
        if im: canvas.paste(im, (x + (w - im.width) // 2, y + label_h + (h - im.height) // 2))
        else: d.text((x + 8, y + label_h + 8), "no photo", fill="red")
    canvas.save(path, quality=82)

def listing():
    fails = 0
    for n, c in enumerate(cases()):
        d = os.path.join(OUT, "listing", c["id"]); os.makedirs(d, exist_ok=True)
        got = []
        for i, u in enumerate(c["urls"]):
            p = os.path.join(d, f"{i + 1:02d}.jpg")
            fresh = not os.path.exists(p)
            ok = fetch(u, p, "https://www.idealista.com/" if "idealista" in u else "https://www.fotocasa.es/")
            if ok is True: got.append((str(i + 1), p))
            else: fails += 1; print(c["id"], i + 1, ok)
            if fresh: time.sleep(0.25)
        if got: sheet(got, 4, (400, 300), os.path.join(OUT, "listing", c["id"] + ".sheet.jpg"))
        if n % 25 == 0: print(n, c["id"], len(got), flush=True)
    print("done; failed downloads", fails)

def facade():
    cs = cases()
    if len(sys.argv) > 2 and sys.argv[2] == "exterior":  # only the listings step 1 found an exterior photo for
        cov = json.load(open(os.path.join(OUT, "coverage.json")))
        cs = [c for c in cs if cov.get(c["id"], {}).get("facade") or cov.get(c["id"], {}).get("entrance")]
    refs = sorted({k["ref"][:14] for c in cs for k in c["cands"]})
    os.makedirs(os.path.join(OUT, "facade"), exist_ok=True); bad = 0
    for n, ref in enumerate(refs):
        p = os.path.join(OUT, "facade", ref + ".jpg")
        if os.path.exists(p) or os.path.exists(p + ".none"): continue
        ok = fetch(FACADE + ref, p)
        if ok is not True:
            bad += 1
            if "403" in str(ok): print("Cadastre 403: stopping"); return
            open(p + ".none", "w").write(str(ok))
        time.sleep(1.8)
        if n % 50 == 0: print(n, len(refs), flush=True)
    print("done", len(refs), "refs; without a photo", bad)

def match():
    cov = json.load(open(os.path.join(OUT, "coverage.json")))
    os.makedirs(os.path.join(OUT, "match"), exist_ok=True); key = {}
    for c in cases():
        v = cov.get(c["id"], {})
        ext = (list(v.get("facade", [])) + list(v.get("entrance", [])))[:2]
        if not ext or not c["cands"]: continue
        order = c["cands"][:]; random.Random(int(hashlib.md5(c["id"].encode()).hexdigest(), 16)).shuffle(order)
        items = [(f"LISTING photo {i}", os.path.join(OUT, "listing", c["id"], f"{int(i):02d}.jpg")) for i in ext]
        items += [("", None)] * (2 - len(ext)) if len(ext) < 2 else []
        letters = "ABCDE"
        for j, k in enumerate(order):
            p = os.path.join(OUT, "facade", k["ref"][:14] + ".jpg")
            items.append((f"CANDIDATE {letters[j]}", p if os.path.exists(p) else None))
        code = hashlib.md5(("m" + c["id"]).encode()).hexdigest()[:8]
        sheet(items[:2], 2, (700, 520), os.path.join(OUT, "match", code + ".top.jpg"))
        sheet(items[2:], 3, (520, 400), os.path.join(OUT, "match", code + ".cands.jpg"))
        key[code] = {"id": c["id"], "letters": {letters[j]: {"ref": k["ref"], "hit": k["hit"], "rank": c["cands"].index(k) + 1, "photo": os.path.exists(os.path.join(OUT, "facade", k["ref"][:14] + ".jpg"))} for j, k in enumerate(order)}}
    json.dump(key, open(os.path.join(OUT, "match-key.json"), "w"), indent=1)
    print("match sheets", len(key))

def probe():
    cs = cases(); t = "/private/tmp/claude-502/s/930995829878/scratchpad/"
    print("cases", len(cs), "with urls", sum(1 for c in cs if c["urls"]), "photos", sum(len(c["urls"]) for c in cs),
          "candidate parcels", len({k["ref"][:14] for c in cs for k in c["cands"]}), "truth in top 5:", sum(any(k["hit"] for k in c["cands"]) for c in cs))
    a = cs[0]; b = [c for c in cs if c["id"].startswith("fotocasa")][0]
    print("idealista", fetch(a["urls"][0], t + "t1.jpg", "https://www.idealista.com/"))
    print("fotocasa", fetch(b["urls"][0], t + "t2.jpg", "https://www.fotocasa.es/"))
    print("cadastre", fetch(FACADE + b["cands"][0]["ref"][:14], t + "t3.jpg"))

if __name__ == "__main__":
    {"listing": listing, "facade": facade, "match": match, "probe": probe}[sys.argv[1]]()
