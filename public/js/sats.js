// Every satellite the page has an orbit for, and which of them are above you
// right now. Orbits are worked out here about once a second; in between, the
// graphics card carries each dot along, so motion is smooth and nearly free.
import { KM, GRAVITY, stateAt, gmstAt, toEcef, look, orbitShape } from "./orbit.js";

const CYCLE_MS = 1000;       // how often each satellite's true position is recomputed
const MAX = 6000;

export function createSats() {
  let cap = 0, attrs = null;
  const list = [], byId = new Map();
  const geometry = new THREE.BufferGeometry();
  let epoch = Date.now(), cursor = 0, observer = null, last = 0, dirty = true, whole = false;
  let accept = () => true, minEl = 0;

  function grow(n) {
    if (n <= cap) return;
    cap = Math.max(1024, n * 2);
    const old = attrs;
    attrs = { position: new THREE.BufferAttribute(new Float32Array(cap * 3), 3), aVel: new THREE.BufferAttribute(new Float32Array(cap * 3), 3), aMeta: new THREE.BufferAttribute(new Float32Array(cap * 4), 4) };
    for (const k in attrs) { if (old) attrs[k].array.set(old[k].array); attrs[k].setUsage(THREE.DynamicDrawUsage); geometry.setAttribute(k, attrs[k]); }
  }
  grow(1);

  const put = (s, i) => {
    attrs.position.array.set([s.x, s.y, s.z], i * 3); attrs.aVel.array.set([s.vx, s.vy, s.vz], i * 3);
    attrs.aMeta.array.set([(s.t - epoch) / 1000, s.band, s.fade, s.band ? 5.2 : 4.6], i * 4);
  };
  // Scene axes: y is north, and the inertial frame turns with the group it sits in.
  function locate(s, now, gmst) {
    const st = stateAt(s.rec, now);
    if (!st) { s.up = false; s.dead = true; return; }
    const p = st.position, v = st.velocity;
    s.x = p.x * KM; s.y = p.z * KM; s.z = -p.y * KM; s.vx = v.x * KM; s.vy = v.z * KM; s.vz = -v.y * KM; s.t = now;
    if (observer) { const l = look(observer, toEcef(p, gmst)); s.az = l.az; s.el = l.el; s.range = l.range; }
    judge(s);
  }
  function judge(s) {
    s.up = !!observer && !s.dead && s.el >= minEl;
    s.shown = s.up && accept(s);
  }
  function upload(from, count) {
    if (!count) return;
    if (whole) { attrs.position.needsUpdate = attrs.aVel.needsUpdate = true; return; }     // a full refresh hasn't been drawn yet: don't shrink it
    attrs.position.updateRange = { offset: from * 3, count: count * 3 }; attrs.aVel.updateRange = { offset: from * 3, count: count * 3 };
    attrs.position.needsUpdate = attrs.aVel.needsUpdate = true;
  }
  function refreshAll(now) {
    epoch = now; const g = gmstAt(now);
    for (let i = 0; i < list.length; i++) { locate(list[i], now, g); put(list[i], i); }
    for (const k in attrs) { attrs[k].updateRange = { offset: 0, count: -1 }; attrs[k].needsUpdate = true; }
    geometry.setDrawRange(0, list.length); dirty = false; whole = true;
  }

  return {
    geometry, list, byId,
    epochSeconds: now => (now - epoch) / 1000,
    add(id, name, rec, cat) {
      let s = byId.get(id);
      if (!s) { s = { id, name, cats: new Set(), fade: 0, el: -90, az: 0, x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, t: 0 }; byId.set(id, s); list.push(s); grow(list.length); dirty = true; }
      if (name) s.name = name;
      if (cat != null) s.cats.add(String(cat));
      if (rec && s.rec !== rec) { s.rec = rec; s.dead = false; Object.assign(s, { shape: orbitShape(rec) }); s.band = s.shape.band; dirty = true; }
      return s;
    },
    // Forget the longest-gone ones if a very long session piles them up.
    trim(keep) {
      if (list.length <= MAX) return;
      const go = new Set(list.filter(s => !s.up && s.id !== keep).slice(0, list.length - MAX));
      for (const s of go) byId.delete(s.id);
      list.splice(0, list.length, ...list.filter(s => !go.has(s))); dirty = true;
    },
    setObserver(o) { observer = o; dirty = true; },
    setRules(fn, min) { accept = fn; minEl = min; for (const s of list) judge(s); },
    recheck() { dirty = true; },
    // Where a satellite is this instant, in the inertial scene frame. Must match
    // the sum the vertex shader does.
    at(s, now, out) {
      const dt = (now - s.t) / 1000, r = Math.hypot(s.x, s.y, s.z), k = GRAVITY / (r * r * r) * dt * dt / 2;
      return out.set(s.x + s.vx * dt - s.x * k, s.y + s.vy * dt - s.y * k, s.z + s.vz * dt - s.z * k);
    },
    drawn() { whole = false; },
    tick(now) {
      const dt = now - last; last = now;
      if (dirty || dt > 4000 || dt < 0 || now - epoch > 3600e3) refreshAll(now);
      else if (list.length) {
        if (cursor >= list.length) cursor = 0;
        const n = Math.min(list.length - cursor, Math.max(4, Math.ceil(list.length * dt / CYCLE_MS))), g = gmstAt(now);
        for (let i = cursor; i < cursor + n; i++) { locate(list[i], now, g); put(list[i], i); }
        upload(cursor, n); cursor += n;
      }
      // Fade in and out rather than popping as they cross your horizon.
      // (A computer correcting its clock can make time step backwards.)
      let fading = false; const step = Math.max(0, dt) / 350;
      const m = attrs.aMeta.array;
      for (let i = 0; i < list.length; i++) {
        const s = list[i], to = s.shown || s.pinned ? 1 : 0;
        if (s.fade !== to) { s.fade = to > s.fade ? Math.min(1, s.fade + step) : Math.max(0, s.fade - step); m[i * 4 + 2] = s.fade; fading = true; }
      }
      attrs.aMeta.updateRange = { offset: 0, count: list.length * 4 }; attrs.aMeta.needsUpdate = true;
      return fading;
    }
  };
}
