// Orbital maths, with no display code, so it can be tested on its own.
// Uses the global `satellite` (satellite.js, vendored) for SGP4 itself.

export const EARTH_KM = 6371;
export const R = 100;                       // Earth radius in scene units
export const KM = R / EARTH_KM;             // scene units per km
export const MIN_ELEV = 10;                 // a pass counts once it clears this many degrees
const MU = 398600.4418;                     // Earth's gravity, km^3/s^2
export const GRAVITY = MU * KM ** 3;        // the same in scene units
const DEG = Math.PI / 180;
const C_KMS = 299792.458;

export function makeRec(l1, l2) {
  const rec = satellite.twoline2satrec(l1, l2);
  rec.epochMs = (rec.jdsatepoch - 2440587.5) * 86400e3;
  return rec;
}

// Inertial position (km) and velocity (km/s), or null once an orbit has decayed.
export function stateAt(rec, ms) {
  const s = satellite.sgp4(rec, (ms - rec.epochMs) / 60000);
  return s && s.position && Number.isFinite(s.position.x) ? s : null;
}

export const gmstAt = ms => satellite.gstime(new Date(ms));

export function toEcef(p, gmst) {
  const c = Math.cos(gmst), s = Math.sin(gmst);
  return { x: p.x * c + p.y * s, y: -p.x * s + p.y * c, z: p.z };
}

// Shape of the orbit from its elements. Same bands the catalogue facts use.
export const BANDS = ["leo", "meo", "geo", "heo"];
export function orbitShape(rec) {
  const n = rec.no / 60;                                  // rad/s
  const a = Math.cbrt(MU / (n * n));
  const apogee = a * (1 + rec.ecco) - 6378.135, perigee = a * (1 - rec.ecco) - 6378.135;
  const periodMin = 2 * Math.PI / rec.no;
  let band = 1;
  if (apogee - perigee > 5000 || apogee > 40000) band = 3;
  else if (periodMin > 1400 && periodMin < 1472) band = 2;
  else if (apogee < 2000) band = 0;
  return { apogee, perigee, periodMin, band, inclination: rec.inclo / DEG };
}

// Somewhere to stand. Holds the vectors needed to turn a position into
// azimuth/elevation without repeating the trigonometry for every satellite.
export function makeObserver(lat, lng) {
  const la = lat * DEG, lo = lng * DEG, sl = Math.sin(la), cl = Math.cos(la), so = Math.sin(lo), co = Math.cos(lo);
  const a = 6378.137, e2 = 0.00669437999014, N = a / Math.sqrt(1 - e2 * sl * sl);
  return { lat, lng, x: N * cl * co, y: N * cl * so, z: N * (1 - e2) * sl, sl, cl, so, co };
}
export function look(obs, p) {
  const dx = p.x - obs.x, dy = p.y - obs.y, dz = p.z - obs.z;
  const east = -obs.so * dx + obs.co * dy;
  const north = -obs.sl * obs.co * dx - obs.sl * obs.so * dy + obs.cl * dz;
  const up = obs.cl * obs.co * dx + obs.cl * obs.so * dy + obs.sl * dz;
  const range = Math.hypot(dx, dy, dz);
  return { az: (Math.atan2(east, north) / DEG + 360) % 360, el: Math.asin(up / range) / DEG, range };
}
export function lookAt(rec, obs, ms) {
  const s = stateAt(rec, ms);
  return s ? look(obs, toEcef(s.position, gmstAt(ms))) : null;
}

// Where it is over the Earth, plus speed.
export function groundPoint(rec, ms) {
  const s = stateAt(rec, ms);
  if (!s) return null;
  const g = satellite.eciToGeodetic(s.position, gmstAt(ms));
  return {
    lat: g.latitude / DEG, lng: satellite.degreesLong(g.longitude), alt: g.height,
    speed: Math.hypot(s.velocity.x, s.velocity.y, s.velocity.z)
  };
}

// How fast the distance to the satellite is changing, km/s. Negative means it's
// coming closer. This is what shifts the radio frequencies.
export function rangeRate(rec, obs, ms) {
  const a = lookAt(rec, obs, ms - 100), b = lookAt(rec, obs, ms + 100);
  return a && b ? (b.range - a.range) / 0.2 : null;
}
export const dopplerDown = (hz, rr) => hz * (1 - rr / C_KMS);   // what you hear
export const dopplerUp = (hz, rr) => hz * (1 + rr / C_KMS);     // what to transmit

const COMPASS = ["N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE", "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"];
export const compass = deg => COMPASS[Math.round((((deg % 360) + 360) % 360) / 22.5) % 16];

// Direction of the sun from Earth's centre, Earth-fixed unit vector. Good to
// about a hundredth of a degree, far finer than the edge of night looks.
export function sunEcef(ms) {
  const d = ms / 86400e3 + 2440587.5 - 2451545;
  const g = (357.529 + 0.98560028 * d) * DEG, q = 280.459 + 0.98564736 * d;
  const L = (q + 1.915 * Math.sin(g) + 0.020 * Math.sin(2 * g)) * DEG, e = (23.439 - 3.6e-7 * d) * DEG;
  return toEcef({ x: Math.cos(L), y: Math.cos(e) * Math.sin(L), z: Math.sin(e) * Math.sin(L) }, gmstAt(ms));
}

// --- passes -------------------------------------------------------------------
// Every pass above `minEl` in the window. Written as a generator that pauses
// now and then, so a four-week search doesn't freeze the page.
// Returns { passes, always }: `always` means it never sets (geostationary).
export function* passSearch(rec, obs, from, hours, minEl = MIN_ELEV) {
  const end = from + hours * 3600e3;
  const step = 2 * Math.PI / rec.no > 600 ? 300e3 : 30e3;
  const at = t => lookAt(rec, obs, t);
  const el = t => { const l = at(t); return l ? l.el : -90; };
  const edge = (lo, hi, rising) => {
    while (hi - lo > 500) { const m = (lo + hi) / 2; (el(m) >= minEl) === rising ? hi = m : lo = m; }
    return Math.round(hi);
  };
  // Ternary search: elevation has one peak (and distance one dip) within a pass.
  const extreme = (lo, hi, f) => {
    while (hi - lo > 500) { const a = lo + (hi - lo) / 3, b = hi - (hi - lo) / 3; f(a) > f(b) ? hi = b : lo = a; }
    return Math.round((lo + hi) / 2);
  };
  const passes = [];
  let up = el(from) >= minEl, rise = up ? from : null, partial = up, best = from, bestEl = up ? el(from) : -90, n = 0;
  const finish = (set, open) => {
    const lo = Math.max(rise, best - step), hi = Math.min(set, best + step);
    const peak = extreme(lo, hi, el), near = extreme(rise, set, t => { const l = at(t); return l ? -l.range : -1e9; });
    const p = at(peak), a = at(rise), b = at(set), c = at(near);
    if (p && a && b && c) passes.push({ rise, peak, set, near, maxEl: p.el, range: c.range, azRise: a.az, azPeak: p.az, azSet: b.az, started: partial, open });
  };
  for (let t = from + step; t <= end; t += step) {
    const e = el(t), now = e >= minEl;
    if (now && !up) { rise = edge(t - step, t, true); partial = false; best = t; bestEl = e; }
    else if (now && e > bestEl) { best = t; bestEl = e; }
    else if (!now && up) { finish(edge(t - step, t, false), false); bestEl = -90; }
    up = now;
    if (++n % 1500 === 0) yield;
  }
  if (up && partial) return { passes: [], always: true };
  if (up) finish(end, true);
  return { passes, always: false };
}
export function findPasses(...args) {
  const g = passSearch(...args); let r;
  do r = g.next(); while (!r.done);
  return r.value;
}
// Resolves to null if `stale()` turns true part-way.
export async function findPassesGently(stale, ...args) {
  const g = passSearch(...args);
  for (;;) {
    const r = g.next();
    if (r.done) return r.value;
    await new Promise(ok => setTimeout(ok));
    if (stale()) return null;
  }
}
export const closestPass = passes => passes.reduce((m, p) => (!m || p.range < m.range ? p : m), null);

// Next time it comes up over the horizon mark within a day, or null.
export function nextRise(rec, obs, from) {
  const p = findPasses(rec, obs, from, 24).passes.find(p => !p.started);
  return p ? p.rise : null;
}

// --- which orbits to load -------------------------------------------------------
// With your own backend: all of them. With n2yo, each orbit costs one of 1000
// lookups an hour, and a low satellite is only above you for a few minutes, so
// spend them where they last: everything in high orbits first, then the low
// ones nearest the top of the sky.
export function chooseOrbits(sats, { unlimited, perRefresh = 60, maxHigh = 90 }) {
  if (unlimited) return sats.map(s => s.id);
  const byHeight = [...sats].sort((a, b) => b.el - a.el);
  return [
    ...byHeight.filter(s => s.alt >= 2000).slice(0, maxHigh),
    ...byHeight.filter(s => s.alt < 2000).slice(0, perRefresh)
  ].map(s => s.id);
}
// Elevation of a point given as latitude/longitude/altitude.
export function elevationOf(obs, lat, lng, alt) {
  const la = lat * DEG, lo = lng * DEG, r = 6371 + alt;
  return look(obs, { x: r * Math.cos(la) * Math.cos(lo), y: r * Math.cos(la) * Math.sin(lo), z: r * Math.sin(la) }).el;
}
