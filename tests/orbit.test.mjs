// Run with: npm test   (needs public/vendor, which the first `npm start` downloads)
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInThisContext } from "node:vm";
// Loaded the way a browser does, as a plain script that sets a global.
runInThisContext(readFileSync(new URL("../public/vendor/satellite.min.js", import.meta.url), "utf8"));
const O = await import("../public/js/orbit.js");

const ISS = O.makeRec(
  "1 25544U 98067A   26364.53800415  .00009054  00000+0  16600-3 0  9990",
  "2 25544  51.6326  48.2203 0006411 184.6044 175.4887 15.50065009602192");
const T0 = Date.UTC(2026, 11, 31, 3, 0, 0), LONDON = O.makeObserver(51.5, -0.12), RAD = Math.PI / 180;
const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg}: ${a} vs ${b}`);
const theirs = (rec, ms, lat = 51.5, lng = -0.12) => {        // satellite.js's own route to the same answer
  const d = new Date(ms), pv = satellite.propagate(rec, d);
  return satellite.ecfToLookAngles({ latitude: lat * RAD, longitude: lng * RAD, height: 0 }, satellite.eciToEcf(pv.position, satellite.gstime(d)));
};

test("look angles agree with satellite.js", () => {
  for (let i = 0; i < 500; i++) {
    const t = T0 + i * 171e3, a = O.lookAt(ISS, LONDON, t), b = theirs(ISS, t);
    near(a.el, b.elevation / RAD, 0.01, "elevation"); near(a.range, b.rangeSat, 0.5, "range");
    near(((a.az - b.azimuth / RAD + 540) % 360) - 180, 0, 0.02, "azimuth");
  }
});

test("a brute-force scan finds the same passes", () => {
  const { passes, always } = O.findPasses(ISS, LONDON, T0, 48);
  assert.equal(always, false);
  const brute = []; let up = false, p = null;
  for (let t = T0; t <= T0 + 48 * 3600e3; t += 2000) {
    const l = theirs(ISS, t), el = l.elevation / RAD;
    if (el >= 10 && !up) p = { rise: t, max: el, range: l.rangeSat };
    if (el >= 10) { p.max = Math.max(p.max, el); p.range = Math.min(p.range, l.rangeSat); }
    if (el < 10 && up) brute.push({ ...p, set: t });
    up = el >= 10;
  }
  assert.ok(brute.length >= 6);
  assert.equal(passes.length, brute.length);
  passes.forEach((q, i) => {
    near(q.rise, brute[i].rise, 2500, "rise"); near(q.set, brute[i].set, 2500, "set");
    near(q.maxEl, brute[i].max, 0.1, "peak"); near(q.range, brute[i].range, 3, "closest distance");
  });
});

test("next rise skips the pass already in progress", () => {
  const first = O.findPasses(ISS, LONDON, T0, 48).passes[0];
  const next = O.nextRise(ISS, LONDON, first.peak);
  assert.ok(next > first.set);
});

test("geostationary satellites are 'always up', not 'no pass'", () => {
  // Same shape as a real one: 24 h period, no inclination, parked near 0 E.
  const geo = O.makeRec(
    "1 40000U 14001A   26364.50000000  .00000000  00000+0  00000+0 0  9990",
    "2 40000   0.0100   0.0000 0001000   0.0000 279.0000  1.00270000 10000");
  assert.equal(O.orbitShape(geo).band, 2);
  const sub = O.groundPoint(geo, T0);
  assert.equal(O.findPasses(geo, O.makeObserver(20, sub.lng), T0, 48).always, true);
  const far = O.findPasses(geo, O.makeObserver(20, sub.lng > 0 ? sub.lng - 180 : sub.lng + 180), T0, 48);
  assert.deepEqual(far, { passes: [], always: false });
});

test("sun is overhead where and when the almanac says", () => {
  const at = ms => { const s = O.sunEcef(ms); return [Math.asin(s.z) / RAD, Math.atan2(s.y, s.x) / RAD]; };
  let [lat] = at(Date.UTC(2026, 5, 21, 8, 25)); near(lat, 23.44, 0.02, "June solstice");
  [lat] = at(Date.UTC(2026, 11, 21, 20, 50)); near(lat, -23.44, 0.02, "December solstice");
  const [, lng] = at(Date.UTC(2026, 3, 15, 12, 0)); near(lng, 0, 0.3, "noon at Greenwich, mid April");
});

test("doppler goes the right way", () => {
  assert.ok(O.dopplerDown(145.8e6, -6) > 145.8e6);   // approaching: heard higher
  assert.ok(O.dopplerUp(145.8e6, -6) < 145.8e6);     // so transmit lower
  near(O.dopplerDown(437e6, -7) - 437e6, 10204, 5, "7 km/s at 437 MHz");
});

test("straight-line motion plus gravity stays true between updates", () => {
  // The graphics card moves each dot this way for up to a second or so.
  for (const dt of [1, 3]) {
    const a = O.stateAt(ISS, T0), b = O.stateAt(ISS, T0 + dt * 1000), r = Math.hypot(a.position.x, a.position.y, a.position.z), k = 398600.4418 / r ** 3;
    const err = Math.hypot(...["x", "y", "z"].map(q => a.position[q] + a.velocity[q] * dt - a.position[q] * k * dt * dt / 2 - b.position[q]));
    assert.ok(err < 0.1, `${(err * 1000).toFixed(1)} m off after ${dt}s`);
  }
});

test("n2yo mode favours satellites that stay up", () => {
  const sats = [];
  for (let i = 0; i < 300; i++) sats.push({ id: i, alt: 550, el: i / 4 });
  for (let i = 300; i < 340; i++) sats.push({ id: i, alt: 20200, el: 5 });
  const got = O.chooseOrbits(sats, { unlimited: false });
  assert.equal(got.length, 100);
  assert.equal(got.filter(i => i >= 300).length, 40);
  assert.ok(got.includes(299) && !got.includes(0));
  assert.equal(O.chooseOrbits(sats, { unlimited: true }).length, 340);
});
