#!/usr/bin/env python3
"""Build src/videos.json from the Tiny Desk Concerts playlist.

    yt-dlp --flat-playlist -J "https://www.youtube.com/playlist?list=PL1B627337ED6F55F0" > data/raw.json
    python3 scripts/build.py
"""
import json
import sys
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
RAW = ROOT / "data" / "raw.json"
OUT = ROOT / "src" / "videos.json"


def embeddable(vid):
    url = (
        "https://www.youtube.com/oembed?format=json&url="
        f"https%3A%2F%2Fwww.youtube.com%2Fwatch%3Fv%3D{vid}"
    )
    for _ in range(3):
        try:
            with urllib.request.urlopen(url, timeout=15) as r:
                return r.status == 200
        except urllib.error.HTTPError as e:
            if e.code in (401, 403, 404):
                return False
        except Exception:
            pass
    return True  # network trouble: keep it; the runtime check catches real failures


def main():
    entries = json.loads(RAW.read_text())["entries"]
    items = [
        {"id": e["id"], "t": e.get("title") or "", "d": int(e["duration"])}
        for e in entries
        if e.get("id") and e.get("duration") and e["duration"] > 60
    ]
    with ThreadPoolExecutor(16) as pool:
        ok = list(pool.map(lambda it: embeddable(it["id"]), items))
    dropped = [it for it, good in zip(items, ok) if not good]
    items = [it for it, good in zip(items, ok) if good]
    # oldest first, so new uploads append at the end
    items.reverse()
    OUT.parent.mkdir(exist_ok=True)
    OUT.write_text(json.dumps(items, ensure_ascii=False, separators=(",", ":")))
    hours = sum(i["d"] for i in items) / 3600
    print(f"{len(items)} videos, {hours:.1f} h; dropped {len(dropped)}", file=sys.stderr)
    for d in dropped:
        print("  dropped", d["id"], d["t"], file=sys.stderr)


if __name__ == "__main__":
    main()
