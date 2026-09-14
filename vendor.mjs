import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// --- vendor third-party assets locally --------------------------------------
// Downloaded once on first start (needs internet — same as n2yo), then served
// from /vendor so the page has no runtime dependency on any CDN.
// Imported by server.js (every startup) and by docker/prefetch-vendor.mjs
// (Docker build step), so the CDN list and download logic live in one place.
export const VENDOR = [
  { file: "three.min.js",          url: "https://cdnjs.cloudflare.com/ajax/libs/three.js/r128/three.min.js" },
  { file: "satellite.min.js",      url: "https://cdn.jsdelivr.net/npm/satellite.js@5.0.0/dist/satellite.min.js" },
  { file: "earth-blue-marble.jpg", url: "https://cdn.jsdelivr.net/npm/three-globe/example/img/earth-blue-marble.jpg" },
  { file: "earth-topology.png",    url: "https://cdn.jsdelivr.net/npm/three-globe/example/img/earth-topology.png" },
  { file: "night-sky.png",         url: "https://cdn.jsdelivr.net/npm/three-globe/example/img/night-sky.png" },
  { file: "world-countries-50m.json", url: "https://cdn.jsdelivr.net/npm/world-atlas@2/countries-50m.json" },
  // The satellite catalogue: name, launch date, owner, launch site, size and
  // orbit for every cataloged object. Unlike the rest of these it goes stale —
  // things launch and re-enter — so it's re-fetched when it's a week old.
  { file: "satcat.csv", url: "https://celestrak.org/pub/satcat.csv", maxAgeMs: 7 * 24 * 3600e3, timeoutMs: 120_000 }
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
  for (const v of missing) {
    try {
      // Still bounded so a dead CDN can't hang startup, but entries can ask for
      // more room — the catalogue is several MB where the rest are small.
      const res = await fetch(v.url, { signal: AbortSignal.timeout(v.timeoutMs || 15_000) });
      if (!res.ok) throw new Error("HTTP " + res.status);
      fs.writeFileSync(path.join(dir, v.file), Buffer.from(await res.arrayBuffer()));
      console.log(`    ✓ ${v.file}`);
    } catch (e) {
      console.warn(`    ⚠ couldn't fetch ${v.file}: ${e.message}`);
    }
  }
}
