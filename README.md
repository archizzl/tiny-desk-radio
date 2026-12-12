# tiny desk radio

https://rfr.org.uk — every Tiny Desk concert from NPR Music's YouTube playlist, shuffled, on loop.
Everyone who opens the site hears the same video at the same second.

- `src/videos.json`: the playlist (id, title, seconds, upload date, views), oldest first. Rebuild from scratch:
  `yt-dlp --flat-playlist -J "https://www.youtube.com/playlist?list=PL1B627337ED6F55F0" > data/raw.json && python3 scripts/build.py`
- `src/worker.js`: `/api/now` returns the current and next items with start times and the server clock.
  The schedule depends only on time: cycles start 2026-12-10 00:00 UTC, each cycle plays every video
  added at least a day before it starts, shuffled with the cycle number as the seed.
- `/api/videos`: every video's id, title, upload date and views (for the favorites sidebar).
- Nothing the viewer does may move, resize, cover or scroll the video. The favorites sidebar only fills the empty space right of the page (1400px+ windows); otherwise it renders below the page with no auto-scroll.
- Clicking a favorite plays it in place of the stream, with YouTube controls (a new player is made, since controls can only be set at creation). The `×` by its title, or the video ending, returns to the live stream; the line under it shows what is live.
- Favorites, sort choice, subtitles (off by default, `c` toggles) and light/dark (light by default, ignores the system setting) live in the viewer's browser storage.
- Daily cron (06:17 UTC) reads the playlist feed and appends new videos to KV `list` (never removes).
- A video that fails to embed is reported by the page, checked with oEmbed, added to KV `bad`, and
  replaced in its slot by the next playable video that is at least as long.
- Optional secret `YT_API_KEY` (YouTube Data API) for durations; without it the Worker uses YouTube's player endpoint.

Run locally: `npx wrangler dev --port 8132 --local` (launch config `tiny-desk-radio`).
Deploy: `npx wrangler deploy` (Cloudflare account: Reaction Future Institute; domains rfr.org.uk, www.rfr.org.uk).
