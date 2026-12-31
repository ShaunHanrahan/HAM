import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// --- vendor third-party assets locally --------------------------------------
// Downloaded once on first start (needs internet — same as n2yo), then served
// from /vendor so the page has no runtime dependency on any CDN.
// Imported by server.js (every startup) and by docker/prefetch-vendor.mjs
// (Docker build step), so the CDN list and download logic live in one place.
const gibs = (layer, extra = "") =>
  "https://gibs.earthdata.nasa.gov/wms/epsg4326/best/wms.cgi?SERVICE=WMS&REQUEST=GetMap&VERSION=1.3.0" +
  `&LAYERS=${layer}&CRS=EPSG:4326&BBOX=-90,-180,90,180&WIDTH=4096&HEIGHT=2048&FORMAT=image/jpeg${extra}`;

export const VENDOR = [
  { file: "three.min.js",          url: "https://cdnjs.cloudflare.com/ajax/libs/three.js/r128/three.min.js" },
  { file: "satellite.min.js",      url: "https://cdn.jsdelivr.net/npm/satellite.js@5.0.0/dist/satellite.min.js" },
  // Whole-Earth day and night pictures from NASA GIBS (public domain). These are
  // what you see zoomed out; server.js streams matching close-up tiles on demand.
  // NASA draws them on request, which takes a few seconds, hence the longer wait.
  {
    file: "earth-day.jpg",
    urls: [
      gibs("BlueMarble_ShadedRelief_Bathymetry"),
      "https://cdn.jsdelivr.net/npm/three-globe/example/img/earth-blue-marble.jpg"
    ],
    timeoutMs: 60_000
  },
  {
    file: "earth-night.jpg",
    urls: [
      gibs("VIIRS_Black_Marble", "&TIME=2016-01-01"),
      "https://cdn.jsdelivr.net/npm/three-globe/example/img/earth-night.jpg"
    ],
    timeoutMs: 60_000
  },
  // Every star you can see with the naked eye, at its real position (BSD-3).
  { file: "stars.json", url: "https://cdn.jsdelivr.net/gh/ofrohn/d3-celestial@master/data/stars.6.json" },
  // B612, the typeface Airbus commissioned for cockpit displays (OFL).
  { file: "b612-400.woff2", url: "https://cdn.jsdelivr.net/npm/@fontsource/b612@5/files/b612-latin-400-normal.woff2" },
  { file: "b612-700.woff2", url: "https://cdn.jsdelivr.net/npm/@fontsource/b612@5/files/b612-latin-700-normal.woff2" },
  { file: "world-countries-50m.json", url: "https://cdn.jsdelivr.net/npm/world-atlas@2/countries-50m.json" },
  // The satellite catalogue: name, launch date, owner, launch site, size and
  // orbit for every cataloged object. Unlike the rest of these it goes stale —
  // things launch and re-enter — so it's re-fetched when it's a week old.
  //
  // Two sources, tried in order. The bulk file is the one worth having: every
  // object, debris and spent rocket bodies included. CelesTrak throttles it
  // though, and a blocked download would otherwise leave the panel with nothing
  // to say, so the documented query endpoint backs it up — same columns, but
  // active payloads only, so roughly half of what's up there.
  {
    file: "satcat.csv",
    urls: [
      "https://celestrak.org/pub/satcat.csv",
      "https://celestrak.org/satcat/records.php?GROUP=active&FORMAT=csv"
    ],
    maxAgeMs: 7 * 24 * 3600e3,
    timeoutMs: 120_000
  }
];

export async function ensureVendor() {
  const dir = path.join(__dirname, "public", "vendor");
  fs.mkdirSync(dir, { recursive: true });
  let missing = VENDOR.filter(v => {
    const p = path.join(dir, v.file);
    if (!fs.existsSync(p)) return true;
    const st = fs.statSync(p);
    if (st.size < 1000) return true;                                  // truncated/failed download
    return v.maxAgeMs ? Date.now() - st.mtimeMs > v.maxAgeMs : false;  // stale, for the ones that age
  });
  if (!missing.length) return;
  console.log(`  ↓ vendoring ${missing.length} asset(s) locally…`);
  await Promise.all(missing.map(async v => {
    // Most entries have one source; the catalogue lists a couple, so a refused
    // download falls through to the backup rather than leaving the file absent.
    const urls = v.urls || [v.url];
    let lastErr;
    for (const url of urls) {
      try {
        // Still bounded so a dead CDN can't hang startup, but entries can ask
        // for more room — the catalogue is several MB where the rest are small.
        const res = await fetch(url, { signal: AbortSignal.timeout(v.timeoutMs || 15_000) });
        if (!res.ok) throw new Error("HTTP " + res.status);
        const body = Buffer.from(await res.arrayBuffer());
        if (body.length < 1000) throw new Error("suspiciously small response");
        fs.writeFileSync(path.join(dir, v.file), body);
        console.log(`    ✓ ${v.file}${url === urls[0] ? "" : "  (from backup source)"}`);
        lastErr = null;
        break;
      } catch (e) {
        lastErr = e;
      }
    }
    // An existing copy is left alone on failure, so a stale catalogue still
    // beats no catalogue at all.
    if (lastErr) console.warn(`    ⚠ couldn't fetch ${v.file}: ${lastErr.message}`);
  }));
}
