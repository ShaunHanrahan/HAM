// Ties the page together: what's above you, the panel, search, favorites.
import * as O from "./orbit.js";
import { createSats } from "./sats.js";
import { createGlobe, BAND_COLORS } from "./globe.js";
import { createSkyPlot } from "./skyplot.js";

const $ = id => document.getElementById(id);
const el = (tag, props = {}, ...kids) => { const n = Object.assign(document.createElement(tag), props); n.append(...kids.filter(k => k != null)); return n; };
const icon = id => { const s = document.createElementNS("http://www.w3.org/2000/svg", "svg"), u = document.createElementNS("http://www.w3.org/2000/svg", "use"); u.setAttribute("href", "#i-" + id); s.append(u); return s; };
const setText = (n, t) => { if (n.textContent !== t) n.textContent = t; };     // skip needless repaints
const getJSON = async (url, opts) => {
  const r = await fetch(url, opts), d = await r.json().catch(() => null);
  if (!r.ok || !d || d.error) throw new Error((d && d.error) || "HAM's server didn't answer properly.");
  return d;
};
let toastTimer;
function toast(msg) { const t = $("toast"); t.textContent = msg; t.classList.add("on"); clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove("on"), 4500); }

// --- what this browser remembers --------------------------------------------------
const store = {
  get(k) { try { return JSON.parse(localStorage.getItem(k)); } catch (e) { return null; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch (e) { return false; } },
  raw(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
};
const consented = () => store.raw("ham:consent") === "accepted";

// Orbits are kept together in one entry for 12 hours. (They used to be one entry
// each and were never cleared out; sweep those up along with stale lookups.)
const TLE_TTL = 12 * 3600e3;
let tles = store.get("ham:orbits") || {}, tleTimer = null;
for (const id in tles) if (!(Date.now() - tles[id][3] < TLE_TTL)) delete tles[id];
try {
  for (const k of Object.keys(localStorage)) {
    if (k.startsWith("tle:")) localStorage.removeItem(k);
    else if (/^(freq|satinfo):/.test(k)) { const o = store.get(k); if (!o || !(Date.now() - o.t < 30 * 86400e3)) localStorage.removeItem(k); }
  }
} catch (e) {}
function keepTLE(id, name, l1, l2) {
  tles[id] = [name, l1, l2, Date.now()];
  tleTimer ||= setTimeout(() => { tleTimer = null; if (!store.set("ham:orbits", tles)) { tles = {}; try { localStorage.removeItem("ham:orbits"); } catch (e) {} } }, 1500);
}

// --- state ---------------------------------------------------------------------------
const GROUPS = [
  ["starlink", "Starlink", /^STARLINK/i], ["oneweb", "OneWeb", /^ONEWEB/i], ["kuiper", "Amazon Kuiper", /^(KUIPER|LEO-)/i],
  ["iridium", "Iridium", /^IRIDIUM/i], ["flock", "Planet Flock", /^FLOCK\b/i], ["gps", "GPS", /^(GPS|NAVSTAR)\b/i],
  ["cosmos", "Cosmos", /^COSMOS\b/i], ["debris", "Debris", /\bDEB\b/i], ["rb", "Rocket bodies", /\bR\/B\b/i]
];
const BANDS = [["Low", "Below 2,000 km"], ["Medium", "GPS and similar"], ["Fixed", "Geostationary: these stay put in your sky"], ["Long", "Long, stretched orbits"]];
const hide = new Set(), hideBands = new Set();
let config = { unlimited: false, ready: true }, observer = null, placeMode = "gps", followed = null, waiting = 0, limited = false;
let passes = null, closest = null, shownPass = null, passJob = 0, freqRows = [], favorites = [], horizon = 2;

const sats = createSats();
let globe;
try {
  globe = createGlobe($("stage"), sats, { click: onGlobeClick, hover: onHover, label: placeTag });
} catch (e) {
  hamFail("This browser couldn't start 3D graphics, which the globe needs. Check that hardware acceleration is turned on.");
  throw e;
}
const sky = createSkyPlot($("sky"), { onPick: s => follow(s.id, s.name), onHover: (s, x, y) => showTip(s && s.name, x, y) });

// --- what's above you --------------------------------------------------------------------
const minEl = () => 90 - +$("radius").value;
const category = () => $("category").value;
function applyRules() {
  const cat = category(), res = GROUPS.filter(g => hide.has(g[0])).map(g => g[2]);
  sats.setRules(s => s.cats.has(cat) && !hideBands.has(s.band) && !res.some(r => r.test(s.name)), minEl());
  globe.wake(); paint();
}
let discoverSeq = 0, discoverTimer = null;
async function discover() {
  clearTimeout(discoverTimer);
  if (!observer) return;
  const seq = ++discoverSeq, cat = category(), rad = $("radius").value;
  try {
    const d = await getJSON(`/api/above/${observer.lat.toFixed(4)}/${observer.lng.toFixed(4)}/0/${rad}/${cat}`);
    if (seq !== discoverSeq) return;                    // you've since moved or changed the filter
    problem("");
    const found = (d.above || []).map(s => ({ id: +s.satid, name: s.satname, alt: s.satalt, el: O.elevationOf(observer, s.satlat, s.satlng, s.satalt) }));
    const need = [];
    for (const f of found) {
      const s = sats.byId.get(f.id), t = tles[f.id];
      if (s) sats.add(f.id, f.name, null, cat);
      else if (t) sats.add(f.id, f.name, O.makeRec(t[1], t[2]), cat);
      else need.push(f);
    }
    sats.trim(followed && followed.id); applyRules();
    const names = new Map(need.map(f => [f.id, f.name])), chosen = O.chooseOrbits(need, config);
    waiting = need.length; limited = false;
    const size = config.unlimited ? 200 : 40;
    for (let i = 0; i < chosen.length; i += size) {
      const r = await getJSON("/api/tles?ids=" + chosen.slice(i, i + size).join(","));
      for (const id in r.tles) { const [n, l1, l2] = r.tles[id]; keepTLE(id, n || names.get(+id), l1, l2); sats.add(+id, names.get(+id) || n, O.makeRec(l1, l2), cat); waiting--; }
      if (seq !== discoverSeq) return;
      applyRules();
      if (r.limited) { limited = true; break; }
    }
    paint();
  } catch (e) { if (seq === discoverSeq) problem(e.message); }
  finally { if (seq === discoverSeq) discoverTimer = setTimeout(discover, config.unlimited ? 60e3 : 300e3); }
}
const discoverSoon = () => { applyRules(); clearTimeout(discoverTimer); discoverSeq++; discoverTimer = setTimeout(discover, 250); };
function problem(msg) { const p = $("problem"); p.hidden = !msg; setText(p, msg); }

// --- painting the panel ---------------------------------------------------------------------
const above = () => sats.list.filter(s => s.shown).sort((a, b) => b.el - a.el);
const plural = (n, w) => `${n.toLocaleString()} ${w}${n === 1 ? "" : "s"}`;
function paint() {
  const up = above(), where = minEl() ? `above ${minEl()}° in your sky` : "above your horizon";
  sky.draw({ sats: up, minEl: minEl(), followed, ready: !!observer, path: followed ? passPath() : null });
  if (!followed) {
    let line = observer ? `${plural(up.length, "satellite")} ${where}` : "Set your location to begin";
    setText($("count"), line + (waiting > 0 && observer && !config.unlimited ? `. ${waiting} more ${limited ? "will appear as n2yo's hourly limit allows" : "aren't shown, to stay within n2yo's limits"}` : ""));
    setText($("grip-text"), line);
    const n = [0, 0, 0, 0], cat = category(), res = GROUPS.filter(g => hide.has(g[0])).map(g => g[2]);
    for (const s of sats.list) if (s.up && s.cats.has(cat) && !res.some(r => r.test(s.name))) n[s.band]++;
    document.querySelectorAll("#bands b").forEach((b, i) => setText(b, String(n[i])));
    if (!$("highest").matches(":hover")) paintHighest(up.slice(0, 7));       // don't shuffle rows under the pointer
  }
}
function paintHighest(list) {
  const ol = $("highest");
  while (ol.children.length > list.length) ol.lastChild.remove();
  while (ol.children.length < list.length) {
    const b = el("button", { type: "button", className: "line" }, el("i", { className: "dot" }), el("span", { className: "grow" }), el("span", { className: "end" }));
    b.onclick = () => follow(+b.dataset.id, b.children[1].textContent); ol.append(el("li", {}, b));
  }
  list.forEach((s, i) => { const b = ol.children[i].firstChild; b.dataset.id = s.id; b.style.setProperty("--c", BAND_COLORS[s.band]); setText(b.children[1], s.name); setText(b.children[2], `${Math.round(s.el)}° ${O.compass(s.az)}`); });
}

// --- location -----------------------------------------------------------------------------------
const fmtPlace = (lat, lng) => `${Math.abs(lat).toFixed(2)}° ${lat < 0 ? "S" : "N"}, ${Math.abs(lng).toFixed(2)}° ${lng < 0 ? "W" : "E"}`;
function openPlace(open) { $("place-form").hidden = !open; $("place").setAttribute("aria-expanded", open); if (open) setSheet(true); }
function setPlace(lat, lng, mode) {
  observer = O.makeObserver(lat, lng); placeMode = mode;
  setText($("place-text"), fmtPlace(lat, lng)); $("place-error").textContent = ""; $("lat").value = +lat.toFixed(4); $("lng").value = +lng.toFixed(4);
  sats.setObserver(observer); globe.setPin(lat, lng);
  if (!followed) globe.goTo(lat, lng, null, globe.cam.d > 1000 ? 2200 : 1100);
  favRise.clear(); openPlace(false); placing(false); saveSettings(); applyRules(); discover(); paintFavs();
  if (followed) loadPasses();
}
function useGPS(asked) {
  const fail = m => { if (!observer || asked) { $("place-error").textContent = m; openPlace(true); } };
  if (!window.isSecureContext) return fail("This browser only shares your location over HTTPS. Type your coordinates or pick a spot on the globe.");
  if (!navigator.geolocation) return fail("This browser can't share a location. Type your coordinates or pick a spot on the globe.");
  setText($("place-text"), "Finding you…");
  navigator.geolocation.getCurrentPosition(p => setPlace(p.coords.latitude, p.coords.longitude, "gps"),
    e => { setText($("place-text"), observer ? fmtPlace(observer.lat, observer.lng) : "Set location"); fail(e.code === 1 ? "Location access is blocked for this page. Type your coordinates or pick a spot on the globe." : "Your location couldn't be found. Type your coordinates or pick a spot on the globe."); },
    { timeout: 8000, maximumAge: 600e3 });
}
// Accepts 51.5, -0.12, and also 51.5N or 0.12 W.
function readCoord(text, max, neg) {
  const m = text.trim().toUpperCase().match(/^([+-−]?\d+(?:[.,]\d+)?)\s*°?\s*([NSEW]?)$/);
  if (!m) return null;
  let v = parseFloat(m[1].replace("−", "-").replace(",", ".")); if (m[2] === neg) v = -Math.abs(v);
  return Math.abs(v) <= max ? v : null;
}
$("coords").onsubmit = e => {
  e.preventDefault();
  const lat = readCoord($("lat").value, 90, "S"), lng = readCoord($("lng").value, 180, "W");
  if (lat == null) { $("place-error").textContent = "Latitude should be a number from -90 to 90."; return $("lat").focus(); }
  if (lng == null) { $("place-error").textContent = "Longitude should be a number from -180 to 180."; return $("lng").focus(); }
  setPlace(lat, lng, "typed");
};
let isPlacing = false;
function placing(on) { isPlacing = on; $("stage").classList.toggle("placing", on); $("hint").hidden = !on; $("hint").textContent = "Click the globe where you are. Drag to turn it."; if (on) setSheet(false); }
$("place").onclick = () => { placing(false); openPlace($("place-form").hidden); };
$("use-gps").onclick = () => useGPS(true);
$("use-globe").onclick = () => placing(true);

// --- hovering and clicking ------------------------------------------------------------------------
const TIED = 9;                                              // dots this close together can't be told apart by eye
function showTip(text, x, y) {
  const t = $("tip"); t.hidden = !text; if (!text) return;
  setText(t, text); const w = t.offsetWidth; t.style.left = Math.min(x + 14, innerWidth - w - 8) + "px"; t.style.top = Math.max(8, y - 34) + "px";
}
function onHover(at) {
  if (!at || isPlacing || !$("picker").hidden) { showTip(null); if (!isPlacing) globe.renderer.domElement.style.cursor = ""; return; }
  const hits = globe.pick(at.x, at.y, 13), more = hits.filter(h => h.px <= hits[0].px + TIED).length - 1;
  globe.renderer.domElement.style.cursor = hits.length ? "pointer" : "";
  showTip(hits.length ? hits[0].sat.name + (more ? ` and ${more} more` : "") : null, at.x, at.y);
}
function onGlobeClick(x, y) {
  if (isPlacing) { const g = globe.groundAt(x, y); if (g) setPlace(g.lat, g.lng, "typed"); return; }
  const hits = globe.pick(x, y, matchMedia("(pointer: coarse)").matches ? 24 : 13);
  if (!hits.length) return;
  const tied = hits.filter(h => h.px <= hits[0].px + TIED);
  tied.length > 1 ? openPicker(tied.map(h => h.sat), x, y) : follow(hits[0].sat.id, hits[0].sat.name);
}
function openPicker(list, x, y) {
  const p = $("picker"); showTip(null);
  p.replaceChildren(...list.slice(0, 20).map(s => { const b = el("button", { type: "button", className: "line" }, el("i", { className: "dot" }), el("span", { className: "grow", textContent: s.name })); b.setAttribute("role", "menuitem"); b.style.setProperty("--c", BAND_COLORS[s.band]); b.onclick = () => { closePicker(); follow(s.id, s.name); }; return b; }));
  p.hidden = false; p.style.left = Math.max(8, Math.min(x + 12, innerWidth - p.offsetWidth - 8)) + "px"; p.style.top = Math.max(8, Math.min(y + 12, innerHeight - p.offsetHeight - 8)) + "px"; p.firstChild.focus();
}
const closePicker = () => { $("picker").hidden = true; };
addEventListener("pointerdown", e => { if (!$("picker").contains(e.target)) closePicker(); if (!$("find").contains(e.target)) closeResults(); if (!$("controls").contains(e.target)) openLayers(false); }, true);
addEventListener("keydown", e => {
  if (e.key === "Escape") { if (isPlacing) return placing(false); if (!$("picker").hidden) return closePicker(); if (!$("layers").hidden) return openLayers(false); if (!$("results").hidden) return closeResults(); if (followed && document.activeElement !== $("search")) unfollow(); }
  if (e.key === "/" && !/INPUT|SELECT/.test(document.activeElement.tagName)) { e.preventDefault(); $("search").focus(); }
});
function placeTag(x, y, visible) { const t = $("tag"); t.hidden = !followed || !visible; if (!t.hidden) t.style.transform = `translate(${x.toFixed(1)}px, ${y.toFixed(1)}px)`; }

// --- search ---------------------------------------------------------------------------------------------
let searchTimer, searchSeq = 0, active = -1;
const closeResults = () => { $("results").hidden = true; $("search").setAttribute("aria-expanded", "false"); $("search").removeAttribute("aria-activedescendant"); active = -1; };
function mark(i) { const li = [...$("results").querySelectorAll("li[data-id]")]; if (!li.length) return; active = (i + li.length) % li.length; li.forEach((n, k) => n.setAttribute("aria-selected", k === active)); li[active].scrollIntoView({ block: "nearest" }); $("search").setAttribute("aria-activedescendant", li[active].id); }
async function search() {
  const q = $("search").value.trim(), seq = ++searchSeq;
  if (!q) return closeResults();
  let rows; try { rows = (await getJSON("/api/search?q=" + encodeURIComponent(q))).results; } catch (e) { rows = null; }
  if (seq !== searchSeq) return;
  // A number the catalogue doesn't know yet may still have an orbit published.
  if (rows && !rows.length && /^\d{1,9}$/.test(q)) rows = [{ id: +q, name: `Track number ${q}`, bare: true }];
  const list = $("results");
  list.replaceChildren(...(rows && rows.length ? rows.map((r, i) => {
    const s = sats.byId.get(r.id), up = s && s.shown, li = el("li", { id: "r" + i }, el("span", { textContent: r.name }), el("small", { textContent: up ? `up now, ${Math.round(s.el)}°` : r.type && r.type !== "Payload" ? r.type.toLowerCase() : "" }), r.alt ? el("small", { className: "also", textContent: r.alt }) : null);
    li.setAttribute("role", "option"); li.dataset.id = r.id; li.onclick = () => { $("search").value = ""; closeResults(); $("search").blur(); follow(r.id, r.bare ? null : r.name); }; return li;
  }) : [el("li", { className: "none", textContent: rows ? `Nothing in orbit matches “${q}”. Try part of the name, or its catalogue number.` : "Search isn't answering. Check that HAM's server is running." })]));
  list.hidden = false; $("search").setAttribute("aria-expanded", "true"); active = -1; if (rows && rows.length) mark(0);
}
$("search").oninput = () => { clearTimeout(searchTimer); searchTimer = setTimeout(search, 120); };
$("search").onfocus = () => { setSheet(true); if ($("search").value) search(); };
$("search").onkeydown = e => {
  if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); mark(active + (e.key === "ArrowDown" ? 1 : -1)); }
  if (e.key === "Enter") { const li = $("results").querySelector("[aria-selected=true]"); if (li) li.click(); else search(); }
};

// --- following one satellite --------------------------------------------------------------------------------
let followSeq = 0;
async function follow(id, name) {
  const seq = ++followSeq; showTip(null); closePicker();
  try {
    let s = sats.byId.get(id), t = tles[id];
    if (!s || !s.rec) {
      if (!t) { const d = await getJSON("/api/tle/" + id), [l1, l2] = d.tle.split(/\r?\n/); t = [d.info && d.info.satname || name || "", l1, l2]; keepTLE(id, ...t); }
      if (seq !== followSeq) return;                                   // you've picked something else meanwhile
      s = sats.add(id, name || t[0] || `Satellite ${id}`, O.makeRec(t[1], t[2]));
    }
    if (!O.stateAt(s.rec, Date.now())) throw new Error(`${s.name} is no longer in orbit.`);
    const hop = !!followed; followed = s; passes = closest = shownPass = null;
    globe.follow(s, hop && $("lock").checked);
    document.title = `${s.name}: HAM`;
    $("view-all").hidden = $("count").hidden = true; $("view-one").hidden = $("sat-head").hidden = false; $("dock-body").scrollTop = 0;
    setText($("s-name"), s.name); setText($("tag").lastElementChild, s.name); $("wiki-out").hidden = true; $("wiki").hidden = false; $("wiki").disabled = false;
    syncFav(); paintLive(); paint(); loadPasses(); loadFreqs(s); loadFacts(s); setSheet(true);
  } catch (e) { if (seq === followSeq) toast(e.message); }
}
function unfollow() {
  followSeq++; followed = null; passJob++; freqRows = [];
  globe.follow(null); $("tag").hidden = true; document.title = "HAM: satellites above you";
  if (observer) globe.goTo(observer.lat, observer.lng);
  $("view-all").hidden = $("count").hidden = false; $("view-one").hidden = $("sat-head").hidden = true; $("dock-body").scrollTop = 0; paint();
}
$("back").onclick = unfollow;

const clock = ms => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
function day(ms) { const a = new Date(ms), n = Math.round((new Date(a).setHours(0, 0, 0, 0) - new Date().setHours(0, 0, 0, 0)) / 86400e3); return n === 0 ? "Today" : n === 1 ? "Tomorrow" : a.toLocaleDateString([], { weekday: "short", day: "numeric", month: "short" }); }
function until(ms) { const s = Math.max(0, Math.round(ms / 1000)), d = Math.floor(s / 86400), h = Math.floor(s % 86400 / 3600), m = Math.floor(s % 3600 / 60); return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : m >= 10 ? `${m} min` : m ? `${m} min ${s % 60}s` : `${s}s`; }

function paintLive() {
  const s = followed; if (!s) return;
  const now = Date.now(), g = O.groundPoint(s.rec, now), look = observer && O.lookAt(s.rec, observer, now);
  if (!g) return;
  let lead = "Set your location to see when it passes over";
  if (look) {
    const next = passes && passes.find(p => p.rise > now);
    if (look.el >= 0) lead = look.el > 80 ? `Straight up, ${Math.round(look.el)}° high` : `Look ${O.compass(look.az)}, ${Math.round(look.el)}° up`;
    else lead = "Below your horizon" + (next ? `, back in ${until(next.rise - now)}` : "");
  }
  setText($("s-look"), lead); setText($("grip-text"), `${s.name}: ${lead.charAt(0).toLowerCase() + lead.slice(1)}`);
  const rows = [["Height", `${Math.round(g.alt).toLocaleString()} km`], ["Speed", `${g.speed.toFixed(2)} km/s`], ["Over", fmtPlace(g.lat, g.lng)], ["Distance from you", look ? `${Math.round(look.range).toLocaleString()} km` : "–"],
    ["Direction", look ? `${String(Math.round(look.az) % 360).padStart(3, "0")}° ${O.compass(look.az)}` : "–"], ["Elevation", look ? `${look.el.toFixed(1).replace("-", "−")}°` : "–"], ["One orbit takes", s.shape.periodMin > 120 ? `${(s.shape.periodMin / 60).toFixed(1)} hours` : `${s.shape.periodMin.toFixed(1)} min`], ["Tilt to equator", `${s.shape.inclination.toFixed(1)}°`]];
  const dl = $("live"); if (dl.children.length !== rows.length) dl.replaceChildren(...rows.map(([k]) => el("div", {}, el("dt", { textContent: k }), el("dd"))));
  rows.forEach(([, v], i) => setText(dl.children[i].lastChild, v));
  tuneFreqs(look && look.el >= 0 ? O.rangeRate(s.rec, observer, now) : null);
}

// --- passes --------------------------------------------------------------------------------------------------------
const HOURS = [0, 12, 24, 48, 168, 336, 672];
async function loadPasses() {
  const job = ++passJob, s = followed; if (!s) return;
  if (!observer) { $("passes").replaceChildren(el("p", { className: "soft", textContent: "Set your location to see passes." })); $("closest").replaceChildren(); return; }
  if (!passes) $("passes").replaceChildren(el("p", { className: "soft", textContent: "Working out passes…" }));
  await new Promise(r => setTimeout(r, 30));
  const now = Date.now(), stale = () => job !== passJob;
  const soon = await O.findPassesGently(stale, s.rec, observer, now, 48); if (!soon || stale()) return;
  passes = soon.passes; $("horizon").closest("label").hidden = soon.always;
  if (soon.always) { closest = null; $("passes").replaceChildren(el("p", { className: "soft", textContent: "It's always in your sky, so it never rises or sets." })); $("closest").replaceChildren(); paint(); return; }
  if (!shownPass || !passes.some(p => Math.abs(p.peak - shownPass.peak) < 60e3)) shownPass = passes[0] || null;
  paintPasses(); paint(); paintLive();
  let wide = passes; const h = HOURS[horizon];
  if (h > 48) { $("closest").replaceChildren(el("p", { className: "soft", textContent: "Searching…" })); const r = await O.findPassesGently(stale, s.rec, observer, now, h); if (!r || stale()) return; wide = r.passes; }
  closest = O.closestPass(wide.filter(p => p.rise < now + h * 3600e3));
  $("closest").replaceChildren(closest ? passRow(closest, true) : el("p", { className: "soft", textContent: "No pass gets above 10° in that time." }));
}
function passRow(p, dist) {
  const mins = Math.max(1, Math.round((p.set - p.rise) / 60000)), now = p.rise <= Date.now();
  const b = el("button", { type: "button", className: "line pass" },
    el("span", { textContent: now ? `Now, until ${clock(p.set)}` : `${day(p.rise)} ${clock(p.rise)}` }), el("span", { className: "up", textContent: `${Math.round(p.maxEl)}° high` }),
    el("small", { textContent: `${O.compass(p.azRise)} to ${O.compass(p.azSet)}, ${mins > 120 ? Math.round(mins / 60) + " hours" : mins + " min"}` }), el("small", { className: "up", textContent: dist ? `${Math.round(p.range).toLocaleString()} km away` : "" }));
  b.pass = p; b.setAttribute("aria-pressed", p === shownPass); b.onclick = () => { shownPass = p; markPass(); paint(); if (phone.matches) $("dock-body").scrollTo({ top: 0, behavior: "smooth" }); }; return b;
}
const markPass = () => document.querySelectorAll(".pass").forEach(b => b.setAttribute("aria-pressed", b.pass === shownPass));
function paintPasses() { $("passes").replaceChildren(...(passes.length ? passes.slice(0, 5).map(p => passRow(p)) : [el("p", { className: "soft", textContent: "It doesn't get above 10° from here in the next 2 days." })])); }
let pathFor = null, pathCache = null;
function passPath() {
  if (!shownPass || !followed || !observer) return null;
  if (pathFor === shownPass) return pathCache;
  const p = shownPass, pts = [], N = 48, at = t => { const l = O.lookAt(followed.rec, observer, t); return l && { az: l.az, el: l.el }; };
  // Carry the line down to the real horizon at both ends, not just the 10° mark.
  let a = p.rise, b = p.set; const step = 15e3;
  for (let i = 0; i < 80 && !p.started; i++) { const l = at(a - step); if (!l || l.el < 0) break; a -= step; }
  for (let i = 0; i < 80 && !p.open; i++) { const l = at(b + step); if (!l || l.el < 0) break; b += step; }
  for (let i = 0; i <= N; i++) { const l = at(a + (b - a) * i / N); if (l) pts.push(l); }
  const marks = [[p.rise, p.azRise], [p.peak], [p.set]].map(([t]) => ({ ...at(t), text: clock(t) }));
  pathFor = shownPass; return pathCache = { points: pts, color: BAND_COLORS[followed.band], marks: b - a > 90e3 ? marks : [marks[1]] };
}
$("horizon").onchange = () => { horizon = +$("horizon").value; saveSettings(); loadPasses(); };

// --- frequencies --------------------------------------------------------------------------------------------------------
const mhz = hz => (hz / 1e6).toFixed(hz % 100 ? 4 : 3).replace(/(\.\d{3})0$/, "$1") + " MHz";
const shift = hz => `${hz >= 0 ? "+" : "−"}${(Math.abs(hz) / 1e3).toFixed(1)} kHz`;
async function loadFreqs(s) {
  const key = "freq:" + s.id, had = store.get(key), old = had && Array.isArray(had.list) ? had.list : null;
  freqRows = []; $("freqs").replaceChildren(); setText($("freq-note"), "Looking up transmitters…");
  if (old) paintFreqs(old);
  try {
    const list = await getJSON(`/api/frequencies/${s.id}/${encodeURIComponent(s.name)}`);
    if (followed !== s) return;
    store.set(key, { list, t: Date.now() });
    if (!old || JSON.stringify(old) !== JSON.stringify(list)) paintFreqs(list);
  } catch (e) { if (followed === s && !old) setText($("freq-note"), "The frequency lists aren't answering right now."); }
}
function paintFreqs(list) {
  freqRows = [];
  if (!list.length) { $("freqs").replaceChildren(); return setText($("freq-note"), "Neither SatNOGS nor JE9PEL lists a transmitter for this one."); }
  setText($("freq-note"), "Corrected for Doppler while it's above your horizon.");
  $("freqs").replaceChildren(...[...list].sort((a, b) => (b.alive === true) - (a.alive === true)).map(t => {
    const row = (label, hz, up) => { if (hz == null) return null; const b = el("b"), e = el("em"); freqRows.push({ hz, up, b, e }); return el("p", {}, el("span", { textContent: label }), b, e); };
    return el("div", { className: "freq" + (t.alive === true ? "" : " off") },
      el("header", {}, el("span", { textContent: (t.description || "Transmitter") + (t.mode ? `, ${t.mode}` : "") }), el("small", { textContent: (t.alive === true ? "" : "Inactive, ") + ({ satnogs: "SatNOGS", je9pel: "JE9PEL" }[t.source] || "") })),
      row("Downlink", t.downlink_low), row("Uplink", t.uplink_low, true), row("Beacon", t.beacon_low));
  }));
  tuneFreqs(null); paintLive();
}
// Rewritten in place so the list keeps its scroll position during a pass.
function tuneFreqs(rr) { for (const r of freqRows) { const f = rr == null ? r.hz : r.up ? O.dopplerUp(r.hz, rr) : O.dopplerDown(r.hz, rr); setText(r.b, rr == null ? mhz(r.hz) : (f / 1e6).toFixed(4) + " MHz"); setText(r.e, rr == null ? "" : shift(f - r.hz)); } }

// --- about ------------------------------------------------------------------------------------------------------------------
async function loadFacts(s) {
  const dl = $("facts"), key = "satinfo:" + s.id; dl.replaceChildren();
  let d = store.get(key); d = d && d.v === 2 && Date.now() - d.t < 30 * 86400e3 ? d.info : null;
  if (!d) try { d = await getJSON("/api/satinfo/" + s.id); store.set(key, { info: d, t: Date.now(), v: 2 }); } catch (e) {}
  if (followed !== s) return;
  const date = v => new Date(v + "T00:00:00").toLocaleDateString([], { day: "numeric", month: "short", year: "numeric" }), km = v => Math.round(v).toLocaleString();
  const rows = [["Catalogue number", String(s.id)], ["Launched", d && d.launched && date(d.launched)], ["Owner", d && d.country], ["Type", d && d.type], ["Orbit", d && d.orbit],
    ["Highest and lowest", d && d.apogeeKm != null && d.perigeeKm != null ? `${km(d.apogeeKm)} and ${km(d.perigeeKm)} km` : null], ["Launch site", d && d.launchSite], ["Status", d && d.status], ["Radar size", d && d.size], ["International number", d && d.intlDesignator]];
  dl.replaceChildren(...rows.filter(r => r[1]).map(([k, v]) => el("div", {}, el("dt", { textContent: k }), el("dd", { textContent: v }))));
}
$("wiki").onclick = async () => {
  const s = followed, b = $("wiki"); b.disabled = true;
  try {
    const d = await getJSON(`/api/wiki/${s.id}/${encodeURIComponent(s.name)}`); if (followed !== s) return;
    const img = $("wiki-img"), link = $("wiki-link");
    // Only https pictures and http(s) links from the answer are used.
    img.hidden = !(typeof d.thumbnail === "string" && /^https:\/\//i.test(d.thumbnail)); if (!img.hidden) img.src = d.thumbnail; else img.removeAttribute("src"); img.onerror = () => { img.hidden = true; };
    link.hidden = !(typeof d.url === "string" && /^https?:\/\//i.test(d.url)); if (!link.hidden) link.href = d.url;
    $("wiki-text").textContent = d.extract; $("wiki-out").hidden = false; b.hidden = true;
  } catch (e) { if (followed === s) toast("Wikipedia has no article that matches this satellite."); }
  finally { b.disabled = false; }
};

// --- favorites and reminders -----------------------------------------------------------------------------------------------------
const favRise = new Map(), notified = new Map();
const isFav = id => favorites.some(f => f.id === id), lead = () => Math.min(1440, Math.max(1, Math.round(+$("lead").value || 10)));
const saveFavs = () => { if (consented()) store.set("ham:favorites", favorites); };
function syncFav() { const on = followed && isFav(followed.id), b = $("fav"); b.setAttribute("aria-pressed", !!on); b.title = b.ariaLabel = on ? "Remove from favorites" : "Add to favorites"; }
$("fav").onclick = () => { if (!followed) return; const { id, name } = followed; favorites = isFav(id) ? favorites.filter(f => f.id !== id) : [...favorites, { id, name, remind: false }]; saveFavs(); syncFav(); paintFavs(); };
// The search for a next rise is only repeated once the last answer has passed.
function riseOf(f, now) {
  if (!observer) return undefined;
  const have = favRise.get(f.id); if (have && (have.rise ? have.rise > now : now - have.at < 600e3)) return have.rise;
  const s = sats.byId.get(f.id), t = tles[f.id], rec = s && s.rec || (t && O.makeRec(t[1], t[2]));
  if (!rec) return undefined;
  const rise = O.nextRise(rec, observer, now); favRise.set(f.id, { rise, at: now }); return rise;
}
function paintFavs() {
  const now = Date.now(), box = $("favs"); $("lead-row").hidden = !favorites.some(f => f.remind);
  if (!favorites.length) return box.replaceChildren(el("p", { className: "soft", textContent: "Open a satellite and press the star to keep it here." }));
  if (box.matches(":focus-within") && box.children.length === favorites.length) return box.querySelectorAll(".end").forEach((n, i) => setText(n, eta(favorites[i], now)));
  box.replaceChildren(...favorites.map(f => {
    const open = el("button", { type: "button", className: "line" }, el("span", { className: "grow", textContent: f.name }), el("span", { className: "end", textContent: eta(f, now) })); open.onclick = () => follow(f.id, f.name);
    const bell = el("button", { type: "button", className: "icon", title: f.remind ? "Stop reminding me" : "Remind me before it passes" }, icon("bell")); bell.ariaLabel = `${bell.title}: ${f.name}`; bell.setAttribute("aria-pressed", f.remind); bell.onclick = () => remind(f);
    const x = el("button", { type: "button", className: "icon", title: "Remove" }, icon("x")); x.ariaLabel = `Remove ${f.name}`; x.onclick = () => { favorites = favorites.filter(q => q !== f); saveFavs(); syncFav(); paintFavs(); };
    return el("div", { className: "fav" }, open, bell, x);
  }));
}
function eta(f, now) { const r = riseOf(f, now); return r === undefined ? "" : r === null ? "no pass today" : `in ${until(r - now).replace(/ \d+s$/, "")}`; }
async function remind(f) {
  if (!f.remind) {
    if (!("Notification" in window) || !window.isSecureContext) return toast("Reminders need HTTPS, or HAM opened on the computer it runs on.");
    if (Notification.permission === "default") await Notification.requestPermission();
    if (Notification.permission !== "granted") return toast("Notifications are blocked for this page. Allow them in your browser's settings.");
  }
  f.remind = !f.remind; notified.delete(f.id); saveFavs(); paintFavs();
}
function checkReminders() {
  if (!followed) paintFavs();
  if (!observer || !("Notification" in window) || Notification.permission !== "granted") return;     // never guess from a made-up location
  const now = Date.now();
  for (const f of favorites) {
    if (!f.remind) continue;
    const rise = riseOf(f, now); if (!rise || rise - now > lead() * 60e3 || Math.abs(rise - (notified.get(f.id) || 0)) < 120e3) continue;
    notified.set(f.id, rise);
    const s = sats.byId.get(f.id), t = tles[f.id], l = O.lookAt(s && s.rec || O.makeRec(t[1], t[2]), observer, rise);
    try { const n = new Notification(f.name, { body: `Rises in about ${Math.max(1, Math.round((rise - now) / 60e3))} min${l ? `. Look ${O.compass(l.az)}` : ""}.`, tag: "ham-pass-" + f.id }); n.onclick = () => { focus(); follow(f.id, f.name); n.close(); }; } catch (e) {}
  }
}
$("lead").onchange = () => { $("lead").value = lead(); saveSettings(); };

// --- filters and globe settings ----------------------------------------------------------------------------------------------------------
$("bands").replaceChildren(...BANDS.map(([name, title], i) => { const b = el("button", { type: "button", title }, el("b", { textContent: "0" }), name); b.style.setProperty("--c", BAND_COLORS[i]); b.setAttribute("aria-pressed", "true"); b.onclick = () => { hideBands.has(i) ? hideBands.delete(i) : hideBands.add(i); syncFilters(); applyRules(); saveSettings(); }; return b; }));
$("hide-list").replaceChildren(...GROUPS.map(([key, name]) => { const c = el("input", { type: "checkbox" }); c.dataset.key = key; c.onchange = () => { c.checked ? hide.add(key) : hide.delete(key); syncFilters(); applyRules(); saveSettings(); }; return el("label", { className: "switch" }, c, name); }));
function syncFilters() {
  document.querySelectorAll("#hide-list input").forEach(c => { c.checked = hide.has(c.dataset.key); });
  document.querySelectorAll("#bands button").forEach((b, i) => b.setAttribute("aria-pressed", !hideBands.has(i)));
  setText($("hide-count"), hide.size ? `(${hide.size} hidden)` : "");
}
$("category").onchange = $("radius").onchange = () => { saveSettings(); discoverSoon(); };
const styleOf = () => document.querySelector("input[name=style]:checked").value;
function applyLook() {
  $("borders").closest("label").hidden = styleOf() === "outline";              // that style is borders
  globe.earth.setShade($("shade").checked); globe.setSpin($("spin").checked);
  globe.earth.setBorders($("borders").checked).then(() => globe.earth.setStyle(styleOf())).catch(() => { document.querySelector("input[name=style][value=satellite]").checked = true; $("borders").checked = false; globe.earth.setBorders(false); toast("The map outlines haven't downloaded yet. Restart HAM while it's online."); });
}
for (const n of [...document.querySelectorAll("input[name=style]"), $("shade"), $("borders"), $("spin")]) n.onchange = () => { applyLook(); saveSettings(); };
$("lock").onchange = () => { globe.setLocked($("lock").checked); saveSettings(); };
$("track").onchange = () => { globe.setTrack($("track").checked); saveSettings(); };
function openLayers(open) { $("layers").hidden = !open; $("layers-btn").setAttribute("aria-expanded", open); }
$("layers-btn").onclick = () => openLayers($("layers").hidden);
$("zin").onclick = () => globe.zoomBy(0.62); $("zout").onclick = () => globe.zoomBy(1 / 0.62);
$("home").onclick = () => followed ? globe.frameFollowed() : observer ? globe.goTo(observer.lat, observer.lng) : openPlace(true);

function saveSettings() {
  if (!consented()) return;
  const ok = store.set("ham:settings", { hide: [...hide], bands: [...hideBands], category: category(), radius: $("radius").value, lock: $("lock").checked, groundtrack: $("track").checked, passHorizon: horizon, remindLead: lead(), globeStyle: styleOf(), shade: $("shade").checked, borders: $("borders").checked, spin: $("spin").checked, place: observer && placeMode === "typed" ? [+observer.lat.toFixed(4), +observer.lng.toFixed(4)] : null });
  if (!ok) toast("Settings weren't saved because this browser's storage is full.");
}
function loadSettings() {
  const s = consented() && store.get("ham:settings"); if (!s) return null;
  for (const k of Array.isArray(s.hide) ? s.hide : []) if (GROUPS.some(g => g[0] === k)) hide.add(k);
  for (const b of Array.isArray(s.bands) ? s.bands : []) if (BANDS[b]) hideBands.add(b);
  for (const [id, v] of [["category", s.category], ["radius", s.radius]]) if ([...$(id).options].some(o => o.value === String(v))) $(id).value = v;
  for (const [id, v] of [["lock", s.lock], ["track", s.groundtrack], ["shade", s.shade], ["borders", s.borders], ["spin", s.spin]]) if (typeof v === "boolean") $(id).checked = v;
  if (HOURS[s.passHorizon]) horizon = s.passHorizon;
  if (Number.isFinite(s.remindLead)) $("lead").value = s.remindLead;
  const r = document.querySelector(`input[name=style][value="${s.globeStyle === "outline" || s.globeStyle === "flat" ? s.globeStyle : "satellite"}"]`); r.checked = true;
  return Array.isArray(s.place) && s.place.length === 2 && s.place.every(Number.isFinite) ? s.place : null;
}
$("consent").hidden = !!store.raw("ham:consent");
$("yes").onclick = () => { try { localStorage.setItem("ham:consent", "accepted"); } catch (e) {} $("consent").hidden = true; saveSettings(); saveFavs(); };
$("no").onclick = () => { try { localStorage.setItem("ham:consent", "declined"); for (const k of ["ham:settings", "ham:favorites"]) localStorage.removeItem(k); } catch (e) {} $("consent").hidden = true; };

// --- the sheet on phones --------------------------------------------------------------------------------------------------------------------------
const phone = matchMedia("(max-width: 760px)");
function setSheet(open) { $("dock").classList.toggle("open", open); $("grip").setAttribute("aria-expanded", open); if (!open) $("dock-body").scrollTop = 0; }
const fit = () => globe.setShift(phone.matches ? Math.round(innerHeight * 0.09) : 0); phone.addEventListener("change", fit);
let gripY = null, swiped = false;
$("grip").onpointerdown = e => { gripY = e.clientY; swiped = false; $("grip").setPointerCapture(e.pointerId); };
$("grip").onpointerup = e => { if (gripY == null) return; const d = e.clientY - gripY; gripY = null; if (Math.abs(d) > 20) { swiped = true; setSheet(d < 0); setTimeout(() => { swiped = false; }, 300); } };
$("grip").onclick = () => { if (!swiped) setSheet(!$("dock").classList.contains("open")); swiped = false; };

// --- start --------------------------------------------------------------------------------------------------------------------------------------------
const place = loadSettings();
if (consented()) { const f = store.get("ham:favorites"); if (Array.isArray(f)) favorites = f.filter(x => x && Number.isFinite(+x.id) && typeof x.name === "string").map(x => ({ id: +x.id, name: x.name, remind: !!x.remind })); }
$("horizon").value = horizon; syncFilters(); fit(); globe.setLocked($("lock").checked); globe.setTrack($("track").checked); applyLook(); paintFavs(); paint();

(async () => {
  try { config = await getJSON("/api/config"); if (!config.ready) problem("HAM has no n2yo key yet, so it can't find satellites. Add N2YO_API_KEY to the .env file and restart it."); } catch (e) { problem("HAM's server isn't answering."); }
  if (place) { globe.cam.d = 1500; setPlace(...place, "typed"); } else     // arrive from beyond the highest orbits
    useGPS(false);
  const lost = favorites.map(f => f.id).filter(id => !tles[id]);
  if (lost.length && config.ready) try { const r = await getJSON("/api/tles?ids=" + lost.join(",")); for (const id in r.tles) keepTLE(id, ...r.tles[id]); paintFavs(); } catch (e) {}
})();
setInterval(() => {
  if (document.hidden) return;
  if (followed) {
    paintLive();
    if (passes && passes.length && Date.now() > passes[0].set) { if (shownPass === passes[0]) shownPass = null; pathFor = null; loadPasses(); }
  }
  paint();
}, 500);
setInterval(checkReminders, 30e3);
addEventListener("visibilitychange", () => { if (!document.hidden && observer) discoverSoon(); });
addEventListener("error", e => { if (e.message) problem("Something went wrong: " + e.message); });

window.ham = { globe, sats, follow, unfollow, setPlace, paint };       // for poking at from the console
