import seedList from "./videos.json";

const PLAYLIST = "PL1B627337ED6F55F0";
const EPOCH = Date.UTC(2026, 11, 10); // first cycle starts 2026-12-10 00:00 UTC
const AHEAD = 3; // schedule items returned per /api/now

// ---------- state (KV, cached per isolate) ----------

let cache = { at: 0, list: null, bad: null };

async function load(env, fresh = false) {
  if (!fresh && cache.list && Date.now() - cache.at < 60_000) return cache;
  const [list, bad] = await Promise.all([env.KV.get("list", "json"), env.KV.get("bad", "json")]);
  cache = { at: Date.now(), list: list || seedList, bad: new Set(bad || []) };
  return cache;
}

// ---------- deterministic schedule ----------

function mulberry32(a) {
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const memo = new Map();

// The cycle plays the first n videos of the list (the list only ever grows) in an
// order shuffled by the cycle number, so every isolate computes the same thing.
function order(list, cycle) {
  const key = `${cycle.i}:${cycle.n}`;
  if (memo.has(key)) return memo.get(key);
  const items = list.slice(0, cycle.n);
  const rand = mulberry32(Math.imul(cycle.i + 1, 2654435761) ^ 0x7ded5c);
  for (let k = items.length - 1; k > 0; k--) {
    const j = Math.floor(rand() * (k + 1));
    [items[k], items[j]] = [items[j], items[k]];
  }
  const starts = [];
  let t = 0;
  for (const it of items) {
    starts.push(t);
    t += it.d * 1000;
  }
  const out = { items, starts, total: t };
  if (memo.size > 4) memo.delete(memo.keys().next().value);
  memo.set(key, out);
  return out;
}

// A video that turned out unplayable is swapped for the next playable one in the
// cycle that is at least as long, cut off when the slot ends.
function stand_in(sched, k, bad) {
  const slot = sched.items[k];
  if (!bad.has(slot.id)) return slot;
  const n = sched.items.length;
  let longest = null;
  for (let s = 1; s < n; s++) {
    const it = sched.items[(k + s) % n];
    if (bad.has(it.id)) continue;
    if (it.d >= slot.d) return it;
    if (!longest || it.d > longest.d) longest = it;
  }
  return longest || slot;
}

// A cycle includes every video added at least a day before it starts, so all
// locations agree on it even while a new addition is still propagating.
const DAY = 86_400_000;
let cycles = [];

function sizeAt(list, t) {
  let n = 0;
  while (n < list.length && (list[n].a || 0) <= t - DAY) n++;
  return n;
}

function cycleAt(list, t) {
  if (!cycles.length || cycles[0].n > list.length) {
    cycles = [{ i: 0, start: EPOCH, n: sizeAt(list, EPOCH) }];
  }
  let c = cycles[cycles.length - 1];
  while (t >= c.start + order(list, c).total) {
    const start = c.start + order(list, c).total;
    c = { i: c.i + 1, start, n: sizeAt(list, start) };
    cycles.push(c);
  }
  for (let k = cycles.length - 1; k >= 0; k--) if (cycles[k].start <= t) return cycles[k];
  return cycles[0];
}

function find(sched, offset) {
  let lo = 0;
  let hi = sched.starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (sched.starts[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

async function nowPlaying(env) {
  const now = Date.now();
  const { list, bad } = await load(env);
  let c = cycleAt(list, now);
  let s = order(list, c);
  let k = find(s, now - c.start);
  const out = [];
  for (let q = 0; q < AHEAD; q++) {
    if (k >= s.items.length) {
      c = cycleAt(list, c.start + s.total);
      s = order(list, c);
      k = 0;
    }
    const slot = s.items[k];
    const play = stand_in(s, k, bad);
    out.push({ id: play.id, t: play.t, start: c.start + s.starts[k], len: slot.d * 1000 });
    k++;
  }
  return { now, items: out };
}

// ---------- YouTube lookups ----------

async function embeddable(id) {
  const u = `https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(
    `https://www.youtube.com/watch?v=${id}`,
  )}`;
  const r = await fetch(u);
  if ([401, 403, 404].includes(r.status)) return false;
  return true;
}

async function duration(env, id) {
  if (env.YT_API_KEY) {
    const r = await fetch(
      `https://www.googleapis.com/youtube/v3/videos?part=contentDetails&id=${id}&key=${env.YT_API_KEY}`,
    );
    const iso = (await r.json()).items?.[0]?.contentDetails?.duration || "";
    const m = iso.match(/PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/);
    if (m) return (+m[1] || 0) * 3600 + (+m[2] || 0) * 60 + (+m[3] || 0);
  }
  const r = await fetch("https://www.youtube.com/youtubei/v1/player?prettyPrint=false", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      videoId: id,
      context: { client: { clientName: "WEB", clientVersion: "2.20241126.01.00", hl: "en" } },
    }),
  });
  if (!r.ok) return 0;
  return +((await r.json()).videoDetails?.lengthSeconds || 0);
}

function unescape(s) {
  return s
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

async function refresh(env) {
  const state = await load(env, true);
  const known = new Set(state.list.map((v) => v.id));
  const xml = await (
    await fetch(`https://www.youtube.com/feeds/videos.xml?playlist_id=${PLAYLIST}`)
  ).text();
  const found = [];
  for (const entry of xml.split("<entry>").slice(1)) {
    const id = entry.match(/<yt:videoId>([^<]+)/)?.[1];
    const t = entry.match(/<title>([^<]*)/)?.[1];
    const u = (entry.match(/<published>([^<]+)/)?.[1] || "").slice(0, 10);
    const v = +(entry.match(/<media:statistics views="(\d+)"/)?.[1] || 0);
    if (id && !known.has(id)) found.push({ id, t: unescape(t || ""), u, v });
  }
  const added = [];
  for (const v of found.reverse()) {
    if (!(await embeddable(v.id))) continue;
    const d = await duration(env, v.id);
    if (d > 60) added.push({ id: v.id, t: v.t, d, u: v.u, v: v.v, a: Date.now() });
  }
  if (added.length) {
    await env.KV.put("list", JSON.stringify([...state.list, ...added]));
    cache.at = 0;
  }
  return added;
}

async function report(env, id) {
  const state = await load(env, true);
  if (!/^[\w-]{11}$/.test(id) || state.bad.has(id)) return false;
  const playing = await nowPlaying(env);
  if (!playing.items.some((it) => it.id === id)) return false;
  if (await embeddable(id)) return false;
  state.bad.add(id);
  await env.KV.put("bad", JSON.stringify([...state.bad]));
  cache.at = 0;
  return true;
}

let seedIndex = null;
function seedMeta() {
  if (!seedIndex) seedIndex = new Map(seedList.map((x) => [x.id, x]));
  return seedIndex;
}

// ---------- entry points ----------

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === "/api/now") return json(await nowPlaying(env));
    if (url.pathname === "/api/videos") {
      const { list } = await load(env);
      const seed = seedMeta();
      const body = list.map((x) => ({
        id: x.id,
        t: x.t,
        u: x.u || seed.get(x.id)?.u || "",
        v: x.v || seed.get(x.id)?.v || 0,
      }));
      return new Response(JSON.stringify(body), {
        headers: { "content-type": "application/json", "cache-control": "public, max-age=3600" },
      });
    }
    if (url.pathname === "/api/bad" && req.method === "POST") {
      const { id } = await req.json().catch(() => ({}));
      const marked = await report(env, String(id || ""));
      return json({ marked, ...(await nowPlaying(env)) });
    }
    return env.ASSETS.fetch(req);
  },
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(refresh(env));
  },
};
