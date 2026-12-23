// HAM — zero-dependency Node server.
// Proxies the n2yo API (adds your key, handles CORS, caches) and serves the page.
// No npm install needed — uses only Node built-ins. Requires Node 18+.

import http from "http";
import fs from "fs";
import zlib from "zlib";
import path from "path";
import { fileURLToPath } from "url";
import { ensureVendor } from "./vendor.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// --- load .env (simple parser, no dependency) -------------------------------
function loadEnv() {
  const file = path.join(__dirname, ".env");
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([\w.-]+)\s*=\s*(.*)\s*$/);
    if (m && !line.trim().startsWith("#")) {
      let v = m[2].trim().replace(/^["']|["']$/g, "");
      if (!(m[1] in process.env)) process.env[m[1]] = v;
    }
  }
}
loadEnv();

const PORT = process.env.PORT || 10489;
const API_KEY = process.env.N2YO_API_KEY;
// Satellite data comes from n2yo.com by default. Set N2YO_BASE to use any
// n2yo-compatible server instead (e.g. a self-hosted SatTrackAPI instance);
// no API key is needed then, and n2yo's rate limits stop applying.
const N2YO_BASE = process.env.N2YO_BASE || "https://api.n2yo.com/rest/v1/satellite";
const usingN2yo = !process.env.N2YO_BASE;
const API_LABEL = usingN2yo ? "n2yo" : "satellite API";
const hasKey = API_KEY && API_KEY !== "PASTE_YOUR_KEY_HERE";

if (usingN2yo && !hasKey) {
  console.warn(
    "\n  ⚠  No N2YO_API_KEY set. Copy .env.example to .env and add your key.\n" +
      "     Get a free key at https://www.n2yo.com/api/\n"
  );
}

// --- tiny in-memory cache to respect n2yo rate limits -----------------------
const cache = new Map(); // key -> { expires, data }
const CACHE_MAX = 500;   // bound memory: distinct request URLs can't grow the cache without limit
async function cachedFetchJSON(url, cacheKey, ttlMs, label, fetchOpts) {
  const hit = cache.get(cacheKey);
  if (hit && hit.expires > Date.now()) return hit.data;
  // 10s cap so a hung upstream can't hang the request with it
  let res = await fetch(url, { ...fetchOpts, signal: AbortSignal.timeout(10_000) });
  if (res.status === 429 || res.status === 503) {
    // Throttled (Wikimedia especially — one wiki click fans out to several
    // calls, and bursts trip their limiter). Honor Retry-After up to 2s,
    // then retry once instead of failing the whole lookup.
    const after = Math.min(2000, (parseInt(res.headers.get("retry-after"), 10) || 1) * 1000);
    await new Promise(r => setTimeout(r, after));
    res = await fetch(url, { ...fetchOpts, signal: AbortSignal.timeout(10_000) });
  }
  if (!res.ok) throw new Error(`${label} responded ${res.status}`);
  const data = await res.json();
  cache.set(cacheKey, { data, expires: Date.now() + ttlMs });
  if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value); // evict oldest (insertion order)
  return data;
}

function n2yo(pathPart, cacheKey, ttlMs) {
  // Only n2yo itself wants the key; a self-hosted backend gets a clean URL.
  const key = usingN2yo ? `&apiKey=${API_KEY}` : "";
  return cachedFetchJSON(`${N2YO_BASE}/${pathPart}${key}`, cacheKey, ttlMs, API_LABEL);
}

// --- transmitter frequencies (merged from several sources, all keyless) ------
// Each source is normalized to the shape the frontend renders:
//   { description, downlink_low, uplink_low, beacon_low?, mode, alive, source }
// and merged in /api/frequencies.

const SATNOGS_BASE = "https://db.satnogs.org/api";

// Normalize a name for fuzzy-but-safe matching (lowercase, strip non-alnum).
const normName = s => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "");

// Resolve a NORAD id (and optional name) to a SatNOGS sat_id. Filtering
// transmitters by sat_id is more complete than by norad_cat_id (the ISS returns
// far more) and, via the name fallback, reaches satellites SatNOGS stores with a
// null/different norad_cat_id. Returns null when SatNOGS has no matching record.
async function satnogsSatId(noradId, name, cacheKey, ttlMs) {
  const byId = await cachedFetchJSON(
    `${SATNOGS_BASE}/satellites/?format=json&norad_cat_id=${noradId}`,
    cacheKey + ":sid", ttlMs, "SatNOGS satellites");
  const idList = Array.isArray(byId) ? byId : [];
  const idHit = idList.find(s => Number(s.norad_cat_id) === Number(noradId)) || idList[0];
  if (idHit && idHit.sat_id) return idHit.sat_id;
  // Name fallback — bridges entries SatNOGS stores without the NORAD id.
  if (name) {
    const byName = await cachedFetchJSON(
      `${SATNOGS_BASE}/satellites/?format=json&search=${encodeURIComponent(name)}`,
      cacheKey + ":sname", ttlMs, "SatNOGS search");
    const want = normName(name);
    const hit = (Array.isArray(byName) ? byName : []).find(s => {
      const n = normName(s.name);                 // close match only — guards against
      return n && want && (n === want || n.includes(want) || want.includes(n)); // grabbing an unrelated sat
    });
    if (hit && hit.sat_id) return hit.sat_id;
  }
  return null;
}

async function satnogsTransmitters(noradId, name, cacheKey, ttlMs) {
  const satId = await satnogsSatId(noradId, name, cacheKey, ttlMs);
  // Prefer the sat_id query (more complete); fall back to the legacy NORAD filter
  // so we never return less than before if resolution fails.
  const url = satId
    ? `${SATNOGS_BASE}/transmitters/?format=json&sat_id=${encodeURIComponent(satId)}`
    : `${SATNOGS_BASE}/transmitters/?format=json&satellite__norad_cat_id=${noradId}`;
  const data = await cachedFetchJSON(url, cacheKey + ":tx", ttlMs, "SatNOGS");
  const list = Array.isArray(data) ? data : (data && data.results) || [];
  return list.map(t => ({
    description: t.description, downlink_low: t.downlink_low, uplink_low: t.uplink_low,
    mode: t.mode, alive: t.alive === true, norad_cat_id: noradId, source: "satnogs"
  }));
}

// JE9PEL amateur-satellite frequency list (Mineo Wakita) — a second source,
// NORAD-keyed, that often covers ham birds SatNOGS lacks. Fetched once, parsed
// into a Map<norad, rows[]>, and cached for the request TTL. The cache holds the
// in-flight promise (not the value) so concurrent requests at TTL expiry share one
// download instead of each re-fetching the whole CSV.
const JE9PEL_URL = "https://www.ne.jp/asahi/hamradio/je9pel/satslist.csv";
let je9pelPromise = null, je9pelAt = 0;
function je9pelHz(cell) {                          // "435.310" / "436.270/10473.350" / "" -> Hz
  if (!cell) return null;
  const mhz = parseFloat(String(cell).split("/")[0].trim());
  return Number.isFinite(mhz) ? Math.round(mhz * 1e6) : null;
}
async function je9pelFetchMap() {
  const res = await fetch(JE9PEL_URL, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error("HTTP " + res.status);
  const text = await res.text();
  const map = new Map();
  for (const line of text.split(/\r?\n/)) {
    const c = line.split(";");                 // Name;NORAD;Uplink;Downlink;Beacon;Mode;Callsign;Status
    if (c.length < 8) continue;
    const norad = parseInt(c[1], 10);
    if (!Number.isInteger(norad)) continue;    // skips the header row too
    if (!map.has(norad)) map.set(norad, []);
    map.get(norad).push({
      description: c[0].trim() || "Transmitter",
      uplink_low: je9pelHz(c[2]), downlink_low: je9pelHz(c[3]), beacon_low: je9pelHz(c[4]),
      mode: c[5].trim() || null, alive: /active/i.test(c[7]), norad_cat_id: norad, source: "je9pel"
    });
  }
  return map;
}
async function je9pelTransmitters(noradId, ttlMs) {
  try {
    if (!je9pelPromise || Date.now() - je9pelAt > ttlMs) {
      je9pelAt = Date.now();
      je9pelPromise = je9pelFetchMap().catch(e => {
        je9pelPromise = null;                       // failed download isn't cached — retry next request
        throw e;
      });
    }
    const map = await je9pelPromise;
    return (map.get(Number(noradId)) || []).filter(t => t.downlink_low || t.uplink_low || t.beacon_low);
  } catch (_) {
    return [];                                      // source down → contribute nothing
  }
}

// Merge: keep every SatNOGS row (the richest), then append rows from the other
// sources only when their downlink isn't already represented (de-dupe across
// sources, never within SatNOGS — many transmitters legitimately share a freq).
function mergeFreqs(primary, ...extra) {
  const out = primary.slice();
  const seen = new Set(primary.filter(t => t.downlink_low != null).map(t => Math.round(t.downlink_low / 1000)));
  for (const list of extra) for (const t of list) {
    const dk = t.downlink_low != null ? Math.round(t.downlink_low / 1000) : null;
    if (dk != null && seen.has(dk)) continue;
    if (dk != null) seen.add(dk);
    out.push(t);
  }
  return out;
}

// Satellite pictures + summaries come from Wikipedia via the Wikimedia REST API
// (no key needed). Wikimedia asks API clients for a User-Agent with a contact
// URL — compliant clients get a friendlier rate-limit class.
const WIKI_UA = { "User-Agent": "HAM/1.0 (+https://github.com/ShaunHanrahan/HAM)", "Accept": "application/json" };

// Full-text search returns the closest *text* match, which is often not a
// spacecraft (a viscount, a railcar…). Only accept a result whose Wikidata
// `description` actually identifies a space object — testing the description
// (not the title/excerpt) keeps precision high.
const SAT_RE = /\b(satellites?|spacecraft|space ?stations?|space telescopes?|space observator(?:y|ies)|space probes?|orbiters?|cube ?sats?|nano-?satellites?|small-?sats?|carrier rockets?|launch vehicles?|rocket (?:stage|family|body)|space capsules?|crewed spacecraft)\b/i;

// Broader than SAT_RE: used to sanity-check a resolved page's own summary
// (extract + description) so a generic title match ("Cosmos" the universe,
// "CSS" the stylesheet language) can't slip through as satellite info. Real
// spacecraft articles always mention something on this list.
const SPACE_RE = /\b(satellit\w*|spacecraft|space ?station|space telescope|orbit\w*|cube ?sat\w*|nanosat\w*|smallsat\w*|launch\w*|rocket\w*|space probe|observator\w*|payload|constellation|amsat|oscar|geostationary|geosynchronous|low[- ]earth orbit|module|NASA|ESA|Roscosmos|JAXA|astronaut\w*|cosmonaut\w*)\b/i;

// "NOAA 19" and "NOAA-19" are the same bird: compare titles with case and
// punctuation stripped so exact matches survive catalog formatting.
const normTitle = s => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "");

// Roundup/index pages ("List of NRO launches", "2021 in spaceflight") pass the
// description gate now and then but are never the right answer for one bird.
const LISTY_RE = /^(?:lists?|timelines?) of |\bin spaceflight$/i;

// Words too generic to prove a search result is about *this* satellite.
const GENERIC_TOKENS = new Set(["sat", "satellite", "satellites", "space", "deb", "debris", "rocket", "body", "rb", "block", "flight", "mission", "the", "of", "and"]);
const meaningfulTokens = s =>
  String(s || "").toLowerCase().split(/[^a-z0-9]+/)
    .filter(w => w.length >= 2 && !/^\d+$/.test(w) && !GENERIC_TOKENS.has(w));

// Satellite names tell siblings apart by number ("COSMOS 2564" vs "Kosmos
// 2553"). When the query and a candidate title both carry numbers but share
// none, they're different birds — showing the sibling's story would be worse
// than showing nothing. Titles without numbers (program/constellation pages)
// are left alone; that fallback is deliberate.
function numbersClash(query, title) {
  const q = query.match(/\d+/g), t = title.match(/\d+/g);
  return !!(q && t && !t.some(n => q.includes(n)));
}

// A fuzzy search result is only trusted when it shares a real word with the
// query, so "IRIDIUM 106" can land on "Iridium satellite constellation" but a
// nonsense name can't grab a generic "CubeSat" page just for sounding spacey.
function shareToken(query, title) {
  const q = new Set(meaningfulTokens(query));
  return meaningfulTokens(title).some(w => q.has(w));
}

// Ordered candidates from one full-text search: exact title matches first, then
// results the description marks as a space object — minus list pages, different-
// numbered siblings, and anything that shares no real word with the query.
async function wikiSearchSat(query, cacheKey, ttlMs) {
  const url = `https://en.wikipedia.org/w/rest.php/v1/search/page?q=${encodeURIComponent(query)}&limit=6`;
  const search = await cachedFetchJSON(url, cacheKey, ttlMs, "Wikipedia search", { headers: WIKI_UA });
  const pages = ((search && search.pages) || []).filter(p => !LISTY_RE.test(p.title || ""));
  const want = normTitle(query);
  const exact = pages.filter(p => want && normTitle(p.title) === want);
  const described = pages.filter(p =>
    SAT_RE.test(p.description || "") && !numbersClash(query, p.title || "") && shareToken(query, p.title || ""));
  return [...new Set([...exact, ...described])].map(p => p.key || p.title);
}

// Wikipedia's "nearmatch" search is its go-to-page lookup: case-insensitive
// and aware of the redirect table, so catalog spellings land on the article
// the same way a Google search does ("BLUEWALKER 3" -> Bluewalker 3,
// "AO-91" -> the Fox-1B redirect). At most one hit; null when there's none.
async function wikiNearMatch(query, cacheKey, ttlMs) {
  const url = `https://en.wikipedia.org/w/api.php?action=query&format=json&list=search&srwhat=nearmatch&srsearch=${encodeURIComponent(query)}`;
  const s = await cachedFetchJSON(url, cacheKey, ttlMs, "Wikipedia nearmatch", { headers: WIKI_UA });
  const title = s?.query?.search?.[0]?.title;
  return title && !LISTY_RE.test(title) ? title : null;
}

// Exact lookup: NORAD catalogue number -> English Wikipedia article title, via
// Wikidata's "SATCAT number" property (P377). An exact match (no fuzzy text), so
// far more reliable than the name search for satellites that have a Wikidata
// entry (ISS, Hubble, NOAA/GOES, amateur birds…). Returns null when none exists
// (most Starlink/CubeSats) so the caller falls back to the name search.
// Swallows errors internally so a Wikidata outage just degrades to that path.
async function wikidataTitleByNorad(noradId, cacheKey, ttlMs) {
  try {
    const q = encodeURIComponent(`haswbstatement:P377=${noradId}`);
    const sUrl = `https://www.wikidata.org/w/api.php?action=query&format=json&list=search&srsearch=${q}&srlimit=1`;
    const s = await cachedFetchJSON(sUrl, cacheKey + ":wd", ttlMs, "Wikidata search", { headers: WIKI_UA });
    const qid = s?.query?.search?.[0]?.title;
    if (!qid || !/^Q\d+$/.test(qid)) return null;           // validate the QID shape
    const eUrl = `https://www.wikidata.org/w/api.php?action=wbgetentities&format=json&ids=${qid}&props=sitelinks&sitefilter=enwiki`;
    const e = await cachedFetchJSON(eUrl, cacheKey + ":wde", ttlMs, "Wikidata entity", { headers: WIKI_UA });
    return e?.entities?.[qid]?.sitelinks?.enwiki?.title || null;
  } catch (_) {
    return null;
  }
}

async function wikiInfo(name, noradId, cacheKey, ttlMs) {
  // Resolution steps cache for at most an hour so a transient miss (throttle,
  // article created yesterday, odd search ranking) isn't frozen for a day;
  // summaries of *found* pages keep the full TTL — they barely change.
  const lookupTtl = Math.min(ttlMs, 3_600_000);

  // Fetch a title's summary and accept it only if it's a real article (not a
  // disambiguation stub, has an extract). `trusted` skips the space-topic check
  // — reserved for the P377 id match, which is a satellite by definition; every
  // fuzzier title has to prove it's actually about a space object so a generic
  // page ("Cosmos" the universe, "CSS" the language) can't sneak through.
  const summaryFor = async (title, trusted) => {
    try {
      const sum = await cachedFetchJSON(
        `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title)}`,
        cacheKey + ":p:" + title, ttlMs, "Wikipedia summary", { headers: WIKI_UA });
      if (!sum || sum.type === "disambiguation" || !sum.extract) return null;
      if (!trusted && !SPACE_RE.test((sum.extract || "") + " " + (sum.description || ""))) return null;
      return sum;
    } catch (_) { return null; }
  };
  // Walk a list of candidate titles, returning the first that resolves.
  const walk = async (titles, trusted) => {
    for (const t of [...new Set(titles)].slice(0, 4)) {
      const sum = await summaryFor(t, trusted);
      if (sum) return sum;
    }
    return null;
  };

  // 0. The baked id -> article table settles ~3,000 satellites outright: it's
  // keyed on the catalogue number, so there's no name to misread and no fuzzy
  // step below can drag in the wrong article.
  const baked = noradId ? NORAD_WIKI[String(Number(noradId))] : null;
  if (baked) {
    const sum = await summaryFor(baked, true);
    if (sum) return sum;
  }

  // 1. ID-first: an exact Wikidata SATCAT (P377) match. Trusted outright.
  const idTitle = noradId ? await wikidataTitleByNorad(noradId, cacheKey, lookupTtl) : null;
  if (idTitle && !LISTY_RE.test(idTitle)) {
    const sum = await summaryFor(idTitle, true);
    if (sum) return sum;
  }

  // 2. Near-match: resolves catalog spellings through Wikipedia's own redirect
  // table, the way Google finds these. Try the full name; only if that misses,
  // try the parenthetical halves on their own — the inside first (a name like
  // "FUNCUBE-1 (AO-73)" or "CSS (TIANHE)" is often best known by its inner
  // designation, and it's more specific than a generic outer acronym).
  const nmTitles = [];
  try {
    const nm = await wikiNearMatch(name, cacheKey + ":nm1", lookupTtl);
    if (nm) nmTitles.push(nm);
    const paren = name.match(/^([^(]+)\((.+?)\)/);
    if (!nmTitles.length && paren) {
      const inside = await wikiNearMatch(paren[2].trim(), cacheKey + ":nm2", lookupTtl);
      if (inside) nmTitles.push(inside);
      const outside = await wikiNearMatch(paren[1].trim(), cacheKey + ":nm3", lookupTtl);
      if (outside) nmTitles.push(outside);
    }
  } catch (_) { /* degrade to full-text search */ }
  const nmHit = await walk(nmTitles, false);
  if (nmHit) return nmHit;

  // 3. Full-text search. Try the full name first (catches per-satellite pages
  // like NOAA-19); if nothing usable, retry with a simplified name (drop
  // parentheticals + the trailing catalogue number, e.g. STARLINK-1234 ->
  // STARLINK) to catch the constellation/program page.
  let searchTitles = await wikiSearchSat(name, cacheKey + ":s1", lookupTtl);
  if (!searchTitles.length) {
    const simple = name.replace(/\(.*?\)/g, " ").split(/[\s-]*\d/)[0].replace(/[\s\-_/]+$/, "").trim();
    if (simple.length >= 2 && simple.toLowerCase() !== name.toLowerCase())
      searchTitles = await wikiSearchSat(simple, cacheKey + ":s2", lookupTtl);
  }
  return walk(searchTitles, false);
}

// --- satellite catalogue ------------------------------------------------------
// Wikipedia only has an article for about one satellite in twelve. CelesTrak's
// SATCAT has a row for every cataloged object, so this is what lets the app say
// something real about anything you click. Parsed once at startup from the
// vendored CSV into an id -> facts map and answered from memory after that.
function readJSON(rel, fallback) {
  try { return JSON.parse(fs.readFileSync(path.join(__dirname, rel), "utf8")); }
  catch (e) { console.warn(`  ⚠ couldn't read ${rel}: ${e.message}`); return fallback; }
}
// Both baked at build time by scripts/build-data.mjs and committed, so a fresh
// clone works without reaching anything on the network.
const CODES = readJSON("data/satcat-codes.json", { owners: {}, sites: {}, status: {} });
const NORAD_WIKI = readJSON("data/norad-wiki.json", {});
const OBJECT_TYPES = { PAY: "Payload", "R/B": "Rocket body", DEB: "Debris", UNK: "Unknown" };
const SATCAT = new Map();

// Minimal quote-aware CSV split — object names are plain, but a stray quoted
// comma shouldn't shift every later column.
function splitCSV(line) {
  const out = [];
  let cur = "", quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quoted) {
      if (c !== '"') cur += c;
      else if (line[i + 1] === '"') { cur += '"'; i++; }   // escaped quote
      else quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === ",") { out.push(cur); cur = ""; }
    else cur += c;
  }
  out.push(cur);
  return out;
}

// A copy of the on-orbit catalogue ships with the code, so object facts are
// never blank: CelesTrak refuses the bulk download often enough that relying on
// it alone left the panel with nothing to say. Anything freshly downloaded is
// layered on top afterwards, so a good download still wins row for row and adds
// the decayed objects the bundled copy leaves out.
function loadCatalog() {
  let loaded = 0;
  try {
    loaded += parseCatalog(zlib.gunzipSync(
      fs.readFileSync(path.join(__dirname, "data", "satcat-onorbit.csv.gz"))).toString("utf8"));
  } catch (e) { /* no bundled copy — a download may still cover it */ }
  try {
    loaded += parseCatalog(fs.readFileSync(path.join(__dirname, "public", "vendor", "satcat.csv"), "utf8"));
  } catch (e) { /* nothing downloaded — the bundled copy stands on its own */ }
  if (!SATCAT.size) return console.warn("  ⚠ no satellite catalogue — object facts will be unavailable");
  console.log(`  🛰  catalogue: ${SATCAT.size.toLocaleString()} objects`);
}

function parseCatalog(text) {
  const lines = text.split(/\r?\n/);
  const col = Object.fromEntries(splitCSV(lines[0]).map((h, i) => [h.trim(), i]));
  let n = 0;
  for (let i = 1; i < lines.length; i++) {
    if (!lines[i]) continue;
    const c = splitCSV(lines[i]);
    const id = (c[col.NORAD_CAT_ID] || "").trim();
    if (!id) continue;
    const at = k => (c[col[k]] || "").trim();
    SATCAT.set(String(Number(id)), {
      name: at("OBJECT_NAME"), intl: at("OBJECT_ID"), type: at("OBJECT_TYPE"),
      owner: at("OWNER"), launched: at("LAUNCH_DATE"), site: at("LAUNCH_SITE"),
      decayed: at("DECAY_DATE"), rcs: at("RCS"), status: at("OPS_STATUS_CODE"),
      period: at("PERIOD"), inclination: at("INCLINATION"),
      apogee: at("APOGEE"), perigee: at("PERIGEE"), center: at("ORBIT_CENTER")
    });
    n++;
  }
  return n;
}

// Most things orbit Earth, but the catalogue also tracks probes out at other
// planets, craft parked at Lagrange points, and modules whose "centre" is
// another catalogued object — the ISS modules orbit 25544, not Earth.
const ORBIT_CENTERS = {
  SU: "Heliocentric orbit", MO: "Lunar orbit", MA: "Mars orbit", VE: "Venus orbit",
  JU: "Jupiter orbit", SS: "Leaving the solar system", EM: "Earth–Moon system",
  EL: "Earth–Moon Lagrange point", EL1: "Sun–Earth L1", EL2: "Sun–Earth L2"
};

// CelesTrak's own ORBIT_TYPE column is "ORB" for all but a handful of rows, so
// the classification people actually mean by orbit type is worked out here from
// the shape of the orbit itself.
function orbitClass(r) {
  const num = v => (v && !isNaN(parseFloat(v)) ? parseFloat(v) : null);
  const centre = (r.center || "").trim();
  if (centre && centre !== "EA") {
    if (/^\d+$/.test(centre)) {                       // docked to / part of another object
      const host = SATCAT.get(String(Number(centre)));
      return host && host.name ? `Attached to ${host.name}` : "Attached to another object";
    }
    return ORBIT_CENTERS[centre] || null;
  }
  const apo = num(r.apogee), peri = num(r.perigee), period = num(r.period), inc = num(r.inclination);
  if (apo == null || peri == null) return null;
  if (apo - peri > 5000) return "Highly elliptical orbit";   // Molniya, telescopes, transfer orbits
  if (period != null && period > 1400 && period < 1472)
    return inc != null && inc < 25 ? "Geostationary orbit" : "Geosynchronous orbit";
  if (apo < 2000) return "Low Earth orbit";
  if (apo < 35586) return "Medium Earth orbit";
  return "High Earth orbit";
}

// Catalogue row -> the shape the info panel wants, with CelesTrak's short codes
// spelled out ("US" -> United States, "AFWTR" -> the range in California).
function satInfo(id) {
  const r = SATCAT.get(String(Number(id)));
  if (!r) return null;
  const num = v => (v && !isNaN(parseFloat(v)) ? parseFloat(v) : null);
  const rcs = num(r.rcs);
  return {
    name: r.name || null,
    intlDesignator: r.intl || null,
    type: OBJECT_TYPES[r.type] || r.type || null,
    orbit: orbitClass(r),
    country: CODES.owners[r.owner] || r.owner || null,
    launched: r.launched || null,
    launchSite: CODES.sites[r.site] || r.site || null,
    decayed: r.decayed || null,
    status: CODES.status[r.status] || null,
    rcsM2: rcs,
    size: rcs == null ? null
      : rcs < 0.1 ? "Small (under 0.1 m²)" : rcs < 1 ? "Medium (0.1–1 m²)" : "Large (over 1 m²)",
    periodMin: num(r.period),
    inclinationDeg: num(r.inclination),
    apogeeKm: num(r.apogee),
    perigeeKm: num(r.perigee)
  };
}

// --- routing ----------------------------------------------------------------
// Each route: [regex, ttlMs, builder(matchGroups) -> n2yo path part].
// Params are constrained to numbers so nothing can be smuggled into the
// upstream n2yo URL (NUM = signed decimal for coords/alt, INT = id/radius/cat).
const NUM = "(-?\\d+(?:\\.\\d+)?)";
const INT = "(\\d+)";
const API_ROUTES = [
  {
    re: new RegExp(`^/api/above/${NUM}/${NUM}/${NUM}/${INT}/${INT}/?$`),
    ttl: 120_000, // 2 min — /above is limited to 100 calls/hour, so cache hard
    build: ([lat, lng, alt, radius, cat]) =>
      `above/${lat}/${lng}/${alt}/${radius}/${cat}/`
  },
  {
    re: new RegExp(`^/api/tle/${INT}/?$`),
    ttl: 3_600_000,
    build: ([id]) => `tle/${id}`
  }
];

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon"
};

function sendJSON(res, status, obj) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(obj));
}

function serveStatic(req, res) {
  let rel;
  try { rel = decodeURIComponent(req.url.split("?")[0]); }
  catch (e) { res.writeHead(400); return res.end("Bad request"); }  // malformed %-encoding
  if (rel.includes("\0")) { res.writeHead(400); return res.end("Bad request"); }  // fs throws on null bytes
  if (rel === "/") rel = "/index.html";
  const publicDir = path.join(__dirname, "public");
  const filePath = path.join(publicDir, path.normalize(rel));
  // Confine to publicDir: require an exact match or a path beneath it (trailing
  // separator stops a sibling like `public-x` from slipping past startsWith).
  if (filePath !== publicDir && !filePath.startsWith(publicDir + path.sep)) {
    res.writeHead(403); return res.end("Forbidden");
  }
  fs.readFile(filePath, (err, buf) => {
    if (err) { res.writeHead(404); return res.end("Not found"); }
    res.writeHead(200, { "Content-Type": MIME[path.extname(filePath)] || "application/octet-stream" });
    res.end(buf);
  });
}

async function handle(req, res) {
  const urlPath = req.url.split("?")[0];

  if (urlPath.startsWith("/api/")) {
    // Frequencies route (no n2yo key required) — handle first. Optional name
    // segment enables the SatNOGS name fallback for null-NORAD entries.
    const freqMatch = urlPath.match(/^\/api\/frequencies\/(\d+)(?:\/([^/]+))?\/?$/);
    if (freqMatch) {
      const id = freqMatch[1];
      let name;
      try { name = freqMatch[2] ? decodeURIComponent(freqMatch[2]) : null; }
      catch (e) { return sendJSON(res, 400, { error: "Bad request" }); }  // malformed %-encoding
      try {
        // Merge SatNOGS (richest) + JE9PEL + built-in. Each source degrades to []
        // on failure so one being down never blanks the panel.
        const [sat, je9] = await Promise.all([
          satnogsTransmitters(id, name, urlPath, 86_400_000).catch(() => []),  // 24h
          je9pelTransmitters(id, 86_400_000)
        ]);
        return sendJSON(res, 200, mergeFreqs(sat, je9));
      } catch (e) {
        return sendJSON(res, 502, { error: e.message });
      }
    }

    // Catalogue facts for any object. No key, no upstream call — served from
    // the in-memory SATCAT, so it answers instantly and works for the ~87% of
    // satellites that have no Wikipedia article at all.
    const infoMatch = urlPath.match(/^\/api\/satinfo\/(\d+)\/?$/);
    if (infoMatch) {
      const info = satInfo(infoMatch[1]);
      return info
        ? sendJSON(res, 200, info)
        : sendJSON(res, 404, { error: "Not in the satellite catalogue." });
    }

    // Wikipedia info route also needs no n2yo key — handle before the key check.
    // Optional leading numeric NORAD id (constrained to \d+ so nothing else can
    // be smuggled upstream), then the satellite name; name-only URLs still match.
    const wikiMatch = urlPath.match(/^\/api\/wiki\/(?:(\d+)\/)?(.+)$/);
    if (wikiMatch) {
      try {
        const noradId = wikiMatch[1] || null;
        const sum = await wikiInfo(decodeURIComponent(wikiMatch[2]), noradId, urlPath, 86_400_000); // 24h
        if (!sum || sum.type === "disambiguation" || !sum.extract) {
          return sendJSON(res, 404, { error: "No information available." });
        }
        return sendJSON(res, 200, {
          title: sum.title,
          extract: sum.extract,
          thumbnail: sum.thumbnail?.source || sum.originalimage?.source || null,
          url: sum.content_urls?.desktop?.page || null
        });
      } catch (e) {
        return sendJSON(res, 502, { error: e.message });
      }
    }

    if (usingN2yo && !hasKey) {
      return sendJSON(res, 503, {
        error: "Server has no N2YO_API_KEY configured. See README."
      });
    }
    for (const route of API_ROUTES) {
      const m = urlPath.match(route.re);
      if (m) {
        try {
          const data = await n2yo(route.build(m.slice(1)), urlPath, route.ttl);
          return sendJSON(res, 200, data);
        } catch (e) {
          return sendJSON(res, 502, { error: e.message });
        }
      }
    }
    return sendJSON(res, 404, { error: "Unknown API route" });
  }

  serveStatic(req, res);
}

// An async handler that throws becomes an unhandled rejection, which exits the
// process. Catch everything here so one bad request can't take the server down.
const server = http.createServer((req, res) => {
  handle(req, res).catch(e => {
    console.error("request failed:", e);
    if (res.headersSent) return res.destroy();
    sendJSON(res, 500, { error: "Internal error" });
  });
});

await ensureVendor();
loadCatalog();   // after ensureVendor: it's the vendored satcat.csv being read

server.listen(PORT, () => {
  console.log(`\n  🛰  HAM running at  http://localhost:${PORT}\n`);
});

// Exit promptly on SIGTERM/SIGINT. As PID 1 in a container, Node gets no default
// signal handlers, so without this `docker stop` waits its full timeout then SIGKILLs.
for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => {
  server.close(() => process.exit(0));
  server.closeIdleConnections?.();
  setTimeout(() => process.exit(0), 3000).unref();  // don't let a stuck socket block exit
});
