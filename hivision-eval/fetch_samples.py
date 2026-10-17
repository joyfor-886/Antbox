"""从 Wikimedia Commons 取标定用样张，逐张登记许可。

只用于本地算法标定，不进仓库、不进包。
"""
import json
import urllib.parse
import urllib.request
from pathlib import Path

OUT = Path(__file__).parent / "wikidata"
OUT.mkdir(exist_ok=True)
API = "https://commons.wikimedia.org/w/api.php"

QUERIES = [
    ("elon musk portrait", "musk"),
    ("studio portrait photograph man", "man_studio"),
    ("portrait photograph elderly woman", "elderly_woman"),
    ("portrait photograph child", "child"),
    ("portrait photograph glasses man", "glasses"),
    ("portrait photograph woman natural light", "woman_natural"),
]

WANT = {"CC0", "Public domain", "PD", "CC BY 1.0", "CC BY 2.0", "CC BY 3.0",
        "CC BY 4.0", "CC BY-SA 4.0", "CC BY-SA 3.0"}


def api(params):
    q = urllib.parse.urlencode({"format": "json", **params})
    req = urllib.request.Request(f"{API}?{q}", headers={"User-Agent": "idphoto-calibration/0.1 (local dev)"})
    with urllib.request.urlopen(req, timeout=45) as r:
        return json.load(r)


def search(term, limit=12):
    d = api({"action": "query", "generator": "search",
             "gsrsearch": f"filetype:bitmap {term}", "gsrnamespace": "6", "gsrlimit": str(limit),
             "prop": "imageinfo",
             "iiprop": "url|size|extmetadata",
             "iiextmetadatafilter": "LicenseShortName|Artist|UsageTerms|ImageTitle"})
    return d.get("query", {}).get("pages", {})


picked, manifest = 0, []
for term, tag in QUERIES:
    pages = sorted(search(term).values(), key=lambda p: p.get("index", 0))
    taken = 0
    for p in pages:
        if taken >= 3:
            break
        ii = (p.get("imageinfo") or [{}])[0]
        url = ii.get("url", "")
        w, h = ii.get("width", 0), ii.get("height", 0)
        lic = (ii.get("extmetadata") or {}).get("LicenseShortName", {}).get("value", "")
        use = (ii.get("extmetadata") or {}).get("UsageTerms", {}).get("value", "")
        art = (ii.get("extmetadata") or {}).get("Artist", {}).get("value", "")
        lic_clean = "".join(lic.replace("<br>", " ").split()).replace("&nbsp;", " ") or use
        if not any(k in lic_clean for k in WANT):
            continue
        if not (400 <= w <= 4000 and 400 <= h <= 4000):
            continue
        ext = Path(url).suffix.lower()
        if ext not in (".jpg", ".jpeg", ".png"):
            continue
        name = f"{tag}_{taken+1}{ext}"
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": "idphoto-calibration/0.1"}), timeout=60) as r:
                data = r.read()
        except Exception as e:
            print(f"  跳过 {name}: {e}")
            continue
        if len(data) < 20000:
            continue
        (OUT / name).write_bytes(data)
        manifest.append({"file": name, "source_url": url, "page": p.get("title"),
                         "license": lic_clean, "artist": art[:80], "px": f"{w}x{h}", "bytes": len(data)})
        print(f"取到 {name:24s} {w}x{h} {lic_clean}")
        taken += 1
        picked += 1

(OUT / "MANIFEST.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
print(f"\n共 {picked} 张，清单写在 {OUT/'MANIFEST.json'}")
