// Regenerates the baked lookup tables in data/. Run by hand now and then:
//
//     node scripts/build-data.mjs
//
// The output is committed so a fresh clone works offline and a flaky Wikidata
// query service can never break an install. Both tables change slowly — new
// articles get written, CelesTrak adds a launch site — so a refresh every few
// months is plenty.
import fs from "fs";
import zlib from "zlib";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, "..", "data");
const UA = { "User-Agent": "HAM/1.0 (+https://github.com/ShaunHanrahan/HAM)" };

// Wikidata records a satellite's NORAD number as property P377, so this pulls
// every object that has one *and* an English article: an exact id -> title map,
// which is what lets the app skip name guessing entirely.
const SPARQL = `SELECT ?satcat ?title WHERE {
  ?item wdt:P377 ?satcat .
  ?article schema:about ?item ; schema:isPartOf <https://en.wikipedia.org/> ; schema:name ?title .
}`;

// Wikidata ties 25544 to Zarya, which is strictly correct — that catalogue
// number is the Zarya module — but anyone clicking it means the station.
const TITLE_OVERRIDES = { "25544": "International Space Station" };

async function getJSON(url, opts) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await fetch(url, { ...opts, signal: AbortSignal.timeout(120_000) });
    if (res.ok) return res.json();
    if (attempt === 2) throw new Error(`${url} responded ${res.status}`);
    await new Promise(r => setTimeout(r, 3000));   // WDQS 502s under load; give it a moment
  }
}

async function buildNoradWiki() {
  const url = "https://query.wikidata.org/sparql?format=json&query=" + encodeURIComponent(SPARQL);
  const data = await getJSON(url, { headers: { ...UA, Accept: "application/sparql-results+json" } });
  const map = {};
  for (const row of data.results.bindings) {
    const id = String(row.satcat.value).trim();
    if (/^\d+$/.test(id)) map[String(parseInt(id, 10))] = row.title.value;
  }
  Object.assign(map, TITLE_OVERRIDES);
  return map;
}

// Place names arrive entity-encoded both ways — numeric ("Ala&#770;cantara")
// and named ("And&oslash;ya", "T&uuml;rkiye") — so decode both. Anything not in
// the table is left as-is rather than mangled.
const NAMED_ENTITIES = {
  nbsp: " ", amp: "&", quot: '"', apos: "'", lt: "<", gt: ">",
  oslash: "ø", Oslash: "Ø", aring: "å", Aring: "Å", aelig: "æ", AElig: "Æ",
  uuml: "ü", Uuml: "Ü", ouml: "ö", Ouml: "Ö", auml: "ä", Auml: "Ä",
  eacute: "é", Eacute: "É", egrave: "è", ecirc: "ê", acirc: "â", agrave: "à",
  ccedil: "ç", Ccedil: "Ç", ntilde: "ñ", Ntilde: "Ñ",
  atilde: "ã", Atilde: "Ã", otilde: "õ", Otilde: "Õ",
  iacute: "í", oacute: "ó", uacute: "ú", aacute: "á"
};
const decodeEntities = s => s
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
  .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
  .replace(/&([A-Za-z]+);/g, (m, name) => NAMED_ENTITIES[name] ?? m);

// CelesTrak publishes its code tables as plain HTML pages. Pull the two-column
// rows out of them rather than hand-maintaining 90 codes.
async function scrapeCodes(page) {
  const res = await fetch(`https://celestrak.org/satcat/${page}.php`, { headers: UA, signal: AbortSignal.timeout(60_000) });
  if (!res.ok) throw new Error(`${page} responded ${res.status}`);
  const html = await res.text();
  const out = {};
  for (const row of html.match(/<tr[^>]*>[\s\S]*?<\/tr>/gi) || []) {
    const cells = [...row.matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)]
      .map(m => decodeEntities(m[1].replace(/<[^>]+>/g, "")).trim());
    const [code, label] = cells;
    if (cells.length >= 2 && code && label && code.length <= 6 && code === code.toUpperCase()) {
      // Nested markup runs the label into its description ("SpareNew satellite
      // awaiting…", "Kazakhstan(Also known as Baikonur…)"). Cut at the first
      // lower-to-upper seam, and at a bracket opening with no space in front of
      // it — a genuine parenthetical like "(former USSR)" keeps its space.
      out[code] = label.split(/(?<=[a-z])(?=[A-Z])/)[0].replace(/(\S)\(.*$/, "$1").trim();
    }
  }
  return out;
}

// A copy of the on-orbit catalogue is committed so object facts are never blank
// (see loadCatalog in server.js). Only the full bulk file is worth baking — the
// active-payloads fallback drops every rocket body and piece of debris — so if
// CelesTrak refuses it, the existing copy is left exactly as it is rather than
// being overwritten with something thinner.
async function buildCatalogue() {
  const res = await fetch("https://celestrak.org/pub/satcat.csv", { headers: UA, signal: AbortSignal.timeout(180_000) });
  if (!res.ok) throw new Error(`bulk catalogue responded ${res.status}`);
  const lines = (await res.text()).split(/\r?\n/).filter(Boolean);
  const decayIdx = lines[0].split(",").indexOf("DECAY_DATE");
  if (decayIdx < 0) throw new Error("unexpected catalogue columns");
  const kept = lines.slice(1).filter(l => !(l.split(",")[decayIdx] || "").trim());
  if (kept.length < 20000) throw new Error(`only ${kept.length} on-orbit rows — that's the reduced feed`);
  fs.writeFileSync(path.join(DATA_DIR, "satcat-onorbit.csv.gz"),
    zlib.gzipSync(Buffer.from([lines[0], ...kept].join("\n") + "\n"), { level: 9 }));
  return kept.length;
}

const noradWiki = await buildNoradWiki();
const [owners, sites] = await Promise.all([scrapeCodes("sources"), scrapeCodes("launchsites")]);
// Only eight of these and the page runs them together with their descriptions,
// so they're spelled out rather than scraped.
const status = {
  "+": "Operational", "-": "Nonoperational", "P": "Partially operational",
  "B": "Backup/standby", "S": "Spare", "X": "Extended mission",
  "D": "Decayed", "?": "Unknown"
};

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.writeFileSync(path.join(DATA_DIR, "norad-wiki.json"), JSON.stringify(noradWiki));
fs.writeFileSync(path.join(DATA_DIR, "satcat-codes.json"), JSON.stringify({ owners, sites, status }, null, 1));

try {
  const n = await buildCatalogue();
  console.log(`  ✓ satcat-onorbit.csv.gz  ${n.toLocaleString()} objects in orbit`);
} catch (e) {
  console.warn(`  ⚠ catalogue not refreshed (${e.message}) — keeping the committed copy`);
}

console.log(`  ✓ norad-wiki.json    ${Object.keys(noradWiki).length} satellites with an article`);
console.log(`  ✓ satcat-codes.json  ${Object.keys(owners).length} owners, ${Object.keys(sites).length} launch sites, ${Object.keys(status).length} statuses`);
