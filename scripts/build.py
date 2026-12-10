#!/usr/bin/env python3
"""Build src/videos.json from the Tiny Desk Concerts playlist.

    yt-dlp --flat-playlist -J "https://www.youtube.com/playlist?list=PL1B627337ED6F55F0" > data/raw.json
    python3 scripts/build.py
"""
import json
import subprocess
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


def meta(vid):
    """Upload date (YYYY-MM-DD) and view count from YouTube's player endpoint."""
    body = json.dumps({
        "videoId": vid,
        "context": {"client": {"clientName": "WEB", "clientVersion": "2.20241126.01.00", "hl": "en"}},
    }).encode()
    for _ in range(3):
        try:
            req = urllib.request.Request(
                "https://www.youtube.com/youtubei/v1/player?prettyPrint=false",
                data=body, headers={"content-type": "application/json"},
            )
            with urllib.request.urlopen(req, timeout=20) as r:
                d = json.load(r)
            m = d.get("microformat", {}).get("playerMicroformatRenderer", {})
            date = (m.get("publishDate") or m.get("uploadDate") or "")[:10]
            views = int(d.get("videoDetails", {}).get("viewCount") or 0)
            if date:
                return date, views
        except Exception:
            pass
    # YouTube sometimes answers with a bot check; yt-dlp gets past it
    try:
        out = subprocess.run(
            ["yt-dlp", "--skip-download", "--no-warnings", "--print", "%(upload_date)s %(view_count)s",
             f"https://www.youtube.com/watch?v={vid}"],
            capture_output=True, text=True, timeout=120,
        ).stdout.split()
        if len(out) == 2 and len(out[0]) == 8:
            d = out[0]
            return f"{d[:4]}-{d[4:6]}-{d[6:]}", int(out[1]) if out[1].isdigit() else 0
    except Exception:
        pass
    return "", 0


def main():
    entries = json.loads(RAW.read_text())["entries"]
    items = [
        {"id": e["id"], "t": e.get("title") or "", "d": int(e["duration"])}
        for e in entries
        if e.get("id") and e.get("duration") and e["duration"] > 60
    ]
    with ThreadPoolExecutor(16) as pool:
        ok = list(pool.map(lambda it: embeddable(it["id"]), items))
    with ThreadPoolExecutor(6) as pool:
        metas = list(pool.map(lambda it: meta(it["id"]), items))
    by_id = {e["id"]: e for e in entries}
    for it, (date, views) in zip(items, metas):
        it["u"] = date
        it["v"] = views or int(by_id[it["id"]].get("view_count") or 0)
    missing = sum(1 for it in items if not it["u"])
    print(f"{missing} without upload date", file=sys.stderr)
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
