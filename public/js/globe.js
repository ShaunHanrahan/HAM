// The 3D view: camera, satellites, orbit lines and picking. Drawing the Earth is
// in earth.js; deciding which satellites exist is in sats.js.
import { R, KM, GRAVITY, stateAt, gmstAt, toEcef, sunEcef } from "./orbit.js";
import { createEarth } from "./earth.js";

export const BAND_COLORS = ["#8fd3ff", "#ffc76a", "#ff8f7a", "#c3a6ff"];
const DEG = Math.PI / 180, FOV = 50;
const LAT_FIX = 1.00674;     // squashes the slightly flattened Earth onto a round globe, so dots sit over the right place
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const ease = t => t < .5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2;

export function createGlobe(host, sats, on) {
  const small = matchMedia("(max-width: 760px)").matches;
  const calm = matchMedia("(prefers-reduced-motion: reduce)");
  const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: "high-performance" });
  const maxDpr = Math.min(devicePixelRatio || 1, 2);
  let dpr = maxDpr;
  renderer.setPixelRatio(dpr);
  renderer.setClearColor(0x02040a, 1);
  const canvas = renderer.domElement;
  canvas.tabIndex = 0;
  canvas.setAttribute("aria-label", "Globe. Arrow keys turn it, plus and minus zoom.");
  host.prepend(canvas);
  // The imagery is handed over to the graphics card, so if the system takes the
  // card away (phones do this to background tabs) the simplest cure is a reload.
  canvas.addEventListener("webglcontextrestored", () => location.reload());

  const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera(FOV, 1, 1, 6000);
  let W = 1, H = 1, awakeUntil = 0;
  const wake = (ms = 700) => { awakeUntil = Math.max(awakeUntil, performance.now() + ms); };
  const earth = createEarth({ scene, camera, renderer, small, wake });

  // Everything in orbit lives in this group, which turns with the sky. Orbits are
  // then fixed closed loops, exactly as they are in space.
  const space = new THREE.Group(); space.scale.y = LAT_FIX; scene.add(space);

  const pointMat = new THREE.ShaderMaterial({
    uniforms: { uT: { value: 0 }, uDpr: earth.uniforms.uDpr, uBand: { value: BAND_COLORS.map(c => new THREE.Color(c)) } },
    transparent: true, depthWrite: false,
    vertexShader: `
      attribute vec3 aVel; attribute vec4 aMeta; uniform float uT, uDpr; uniform vec3 uBand[4]; varying vec3 vC; varying float vA;
      void main() {
        if (aMeta.z < 0.01) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); gl_PointSize = 0.0; return; }
        float dt = uT - aMeta.x, r = length(position);
        vec3 p = position + aVel * dt - position * (${GRAVITY.toExponential(8)} / (r * r * r)) * 0.5 * dt * dt;
        vec4 mv = modelViewMatrix * vec4(p, 1.0);
        gl_Position = projectionMatrix * mv;
        gl_PointSize = aMeta.w * clamp(pow(200.0 / max(-mv.z, 1.0), 0.3), 0.85, 2.0) * 1.9 * uDpr;
        int b = int(aMeta.y + 0.5); vC = b == 0 ? uBand[0] : b == 1 ? uBand[1] : b == 2 ? uBand[2] : uBand[3]; vA = aMeta.z;
      }`,
    // A crisp dot with a thin dark edge, so it reads over ice as well as ocean.
    fragmentShader: `varying vec3 vC; varying float vA; void main() {
        float d = length(gl_PointCoord - 0.5) * 2.0, core = 1.0 - smoothstep(0.44, 0.56, d), edge = 1.0 - smoothstep(0.62, 0.95, d);
        gl_FragColor = vec4(mix(vec3(0.01, 0.02, 0.05), vC, core), max(core, edge * 0.55) * vA); }`
  });
  const points = new THREE.Points(sats.geometry, pointMat);
  points.frustumCulled = false; points.renderOrder = 6;
  space.add(points);

  // --- lines with real thickness (plain GL lines are stuck at one pixel) ------
  const lineRes = { value: new THREE.Vector2(1, 1) };
  function ribbon(pts, closed, { color, width, tail = 0, opacity = 1, depthTest = true }) {
    const n = pts.length / 3, pos = [], prev = [], next = [], meta = [], idx = [];
    const at = i => { const j = closed ? (i + n) % n : clamp(i, 0, n - 1); return [pts[j * 3], pts[j * 3 + 1], pts[j * 3 + 2]]; };
    const count = closed ? n + 1 : n;
    for (let i = 0; i < count; i++) for (const side of [-1, 1]) { pos.push(...at(i)); prev.push(...at(i - 1)); next.push(...at(i + 1)); meta.push(side, i / (count - 1)); }
    for (let i = 0; i < count - 1; i++) { const a = i * 2; idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2); }
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3)); g.setAttribute("prev", new THREE.Float32BufferAttribute(prev, 3));
    g.setAttribute("next", new THREE.Float32BufferAttribute(next, 3)); g.setAttribute("meta", new THREE.Float32BufferAttribute(meta, 2)); g.setIndex(idx);
    const m = new THREE.Mesh(g, new THREE.ShaderMaterial({
      uniforms: { uRes: lineRes, uW: { value: width }, uC: { value: new THREE.Color(color) }, uHead: { value: 0 }, uTail: { value: tail }, uO: { value: opacity } },
      transparent: true, depthWrite: false, depthTest, side: THREE.DoubleSide,
      vertexShader: `attribute vec3 prev, next; attribute vec2 meta; uniform vec2 uRes; uniform float uW; varying float vS, vL;
        void main() { mat4 m = projectionMatrix * modelViewMatrix; vec4 c = m * vec4(position, 1.0), a = m * vec4(prev, 1.0), b = m * vec4(next, 1.0);
          if (a.w <= 0.0) a = c; if (b.w <= 0.0) b = c;
          vec2 d = (b.xy / b.w - a.xy / a.w) * uRes; float l = length(d); d = l > 1e-4 ? d / l : vec2(1.0, 0.0);
          c.xy += vec2(-d.y, d.x) * meta.x * (uW + 1.0) / uRes * c.w; vS = meta.x * (uW + 1.0); vL = meta.y; gl_Position = c; }`,
      fragmentShader: `uniform vec3 uC; uniform float uW, uHead, uTail, uO; varying float vS, vL;
        void main() { float a = 1.0 - smoothstep(uW - 0.6, uW + 0.8, abs(vS));
          float back = fract(uHead - vL); a *= mix(1.0, 0.22 + 0.78 * pow(1.0 - back, 1.6), uTail); gl_FragColor = vec4(uC, a * uO); }`
    }));
    m.frustumCulled = false;
    return m;
  }
  const scrap = m => { if (m) { m.parent.remove(m); m.geometry.dispose(); m.material.dispose(); } };

  // --- your location ------------------------------------------------------------
  const pinCanvas = document.createElement("canvas"); pinCanvas.width = pinCanvas.height = 96;
  { const g = pinCanvas.getContext("2d"); g.translate(48, 48);
    g.beginPath(); g.arc(0, 0, 30, 0, 7); g.fillStyle = "rgba(2,6,14,.55)"; g.fill();
    g.beginPath(); g.arc(0, 0, 24, 0, 7); g.lineWidth = 7; g.strokeStyle = "#fff"; g.stroke();
    g.beginPath(); g.arc(0, 0, 9, 0, 7); g.fillStyle = "#fff"; g.fill(); }
  const pin = new THREE.Sprite(new THREE.SpriteMaterial({ map: new THREE.CanvasTexture(pinCanvas), depthTest: false, depthWrite: false, transparent: true }));
  pin.visible = false; pin.renderOrder = 5; scene.add(pin);
  let pinOn = false;

  // --- camera ---------------------------------------------------------------------
  const cam = { th: 0.6, ph: 1.15, d: 330, target: new THREE.Vector3(), vt: 0, vp: 0, fly: null, spin: false };
  let followed = null, locked = true, orbitLine = null, foot = null, trackLine = null, trackMode = false, orbitAt = 0;
  const followPos = new THREE.Vector3(), tmp = new THREE.Vector3(), tmp2 = new THREE.Vector3(), Z = new THREE.Vector3(0, 0, 1);
  const pivoting = () => followed && locked;
  const limits = d => pivoting() ? clamp(d, 6, 900) : clamp(d, R + 3.5, 1900);
  const homeDist = () => 330 / Math.min(1, W / H * 1.32);

  function anglesOf(v) { const l = v.length() || 1; return [Math.atan2(v.x, v.z), Math.acos(clamp(v.y / l, -1, 1))]; }
  function flyTo({ th = cam.th, ph = cam.ph, d = cam.d }, ms = 900) {
    cam.vt = cam.vp = 0;
    const turn = ((th - cam.th + Math.PI) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI) - Math.PI;
    if (calm.matches || document.hidden) { cam.th += turn; cam.ph = ph; cam.d = d; cam.fly = null; wake(); return; }
    cam.fly = { t0: performance.now(), ms, a: [cam.th, cam.ph, cam.d], b: [cam.th + turn, ph, d], from: cam.target.clone() };
    wake(ms + 300);
  }
  function placeCamera(now, dt) {
    const goal = pivoting() ? followPos : tmp2.set(0, 0, 0);
    if (cam.fly) {
      const k = clamp((performance.now() - cam.fly.t0) / cam.fly.ms, 0, 1), e = ease(k), { a, b, from } = cam.fly;
      cam.th = a[0] + (b[0] - a[0]) * e; cam.ph = a[1] + (b[1] - a[1]) * e; cam.d = Math.exp(Math.log(a[2]) + (Math.log(b[2]) - Math.log(a[2])) * e);
      cam.target.lerpVectors(from, goal, e);
      if (k >= 1) cam.fly = null;
    } else {
      cam.target.copy(goal);
      if (!ptrs.size && (Math.abs(cam.vt) + Math.abs(cam.vp) > 1e-6)) {          // glide to a stop after a flick
        cam.th += cam.vt * dt; cam.ph += cam.vp * dt; const f = Math.exp(-dt / 160); cam.vt *= f; cam.vp *= f; wake(120);
      }
      if (cam.spin && !followed && !ptrs.size) cam.th += dt * 0.00004;           // by the clock, so it's the same on any screen
    }
    cam.ph = clamp(cam.ph, 0.04, Math.PI - 0.04);
    const s = Math.sin(cam.ph);
    camera.position.set(cam.target.x + cam.d * s * Math.sin(cam.th), cam.target.y + cam.d * Math.cos(cam.ph), cam.target.z + cam.d * s * Math.cos(cam.th));
    // Swinging round a low satellite mustn't take the camera underground.
    const r = camera.position.length(); if (r < R + 1.5) camera.position.multiplyScalar((R + 1.5) / r);
    camera.lookAt(cam.target);
    const alt = camera.position.length() - R;
    camera.near = clamp(Math.min(alt, pivoting() ? cam.d : alt) * 0.08, 0.05, 20); camera.updateProjectionMatrix(); camera.updateMatrixWorld();
  }

  // Dragging moves the ground with your finger: the closer you are, the finer it is.
  function radPerPx() {
    const surface = pivoting() ? cam.d : cam.d - R, unit = 2 * surface * Math.tan(FOV * DEG / 2) / H;
    return clamp(unit / (pivoting() ? cam.d * 0.42 : R) * 1.25, 0.00002, 0.006);
  }
  const zoomBy = f => { cam.fly = null; cam.d = limits(pivoting() ? cam.d * f : R + (cam.d - R) * f); wake(); };

  const ptrs = new Map(); let pinch = null, downAt = null, lastMove = 0;
  const gap = () => { const [a, b] = [...ptrs.values()]; return Math.hypot(a.x - b.x, a.y - b.y); };
  canvas.addEventListener("pointerdown", e => {
    if (e.button > 0) return;
    ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY }); try { canvas.setPointerCapture(e.pointerId); } catch (err) {}
    cam.fly = null; cam.vt = cam.vp = 0; wake();
    if (ptrs.size === 2) { pinch = { gap: gap(), d: cam.d }; downAt = null; } else downAt = ptrs.size === 1 ? { x: e.clientX, y: e.clientY } : null;
  });
  canvas.addEventListener("pointermove", e => {
    const p = ptrs.get(e.pointerId);
    if (!p) { if (e.pointerType !== "touch") hoverAt = { x: e.clientX, y: e.clientY }; return; }
    const dx = e.clientX - p.x, dy = e.clientY - p.y; p.x = e.clientX; p.y = e.clientY; wake();
    if (pinch) { if (ptrs.size === 2) { const f = pinch.gap / Math.max(1, gap()); cam.d = limits(pivoting() ? pinch.d * f : R + (pinch.d - R) * f); } return; }
    if (downAt && Math.hypot(e.clientX - downAt.x, e.clientY - downAt.y) > 6) downAt = null;
    const k = radPerPx(), t = performance.now(), dt = Math.max(8, t - lastMove); lastMove = t;
    cam.th -= dx * k; cam.ph -= dy * k;
    if (!calm.matches) { const v = (was, d) => clamp(was * .5 - d * k / dt * .5, -0.0016, 0.0016); cam.vt = v(cam.vt, dx); cam.vp = v(cam.vp, dy); }
  });
  function lift(e) {
    if (!ptrs.delete(e.pointerId)) return;
    if (ptrs.size < 2) pinch = null;
    if (performance.now() - lastMove > 60) cam.vt = cam.vp = 0;            // paused before letting go: don't fling
    if (e.type === "pointerup" && downAt && !ptrs.size) on.click(e.clientX, e.clientY);
    downAt = null; wake();
  }
  canvas.addEventListener("pointerup", lift); canvas.addEventListener("pointercancel", lift);
  let hoverAt = null; canvas.addEventListener("pointerleave", () => { hoverAt = null; on.hover(null); });
  canvas.addEventListener("wheel", e => { e.preventDefault(); zoomBy(Math.exp(clamp(e.deltaY * (e.deltaMode ? 30 : 1), -240, 240) * 0.0016)); }, { passive: false });
  canvas.addEventListener("keydown", e => {
    const step = clamp(radPerPx() * 70, 0.002, 0.2), k = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[e.key];
    if (k) { cam.fly = null; cam.th += k[0]; cam.ph += k[1]; } else if (e.key === "+" || e.key === "=") zoomBy(0.85); else if (e.key === "-") zoomBy(1 / 0.85); else return;
    e.preventDefault(); wake();
  });

  // --- picking ----------------------------------------------------------------------
  const toScreen = v => { tmp.copy(v).project(camera); return { x: (tmp.x * .5 + .5) * W, y: (-tmp.y * .5 + .5) * H, front: tmp.z < 1 }; };
  // Is the Earth in the way between the camera and this point?
  function hidden(v) {
    tmp.copy(v).sub(camera.position); const l = tmp.length(); tmp.divideScalar(l);
    const b = camera.position.dot(tmp), c = camera.position.lengthSq() - R * R, q = b * b - c;
    return q > 0 && -b - Math.sqrt(q) > 0 && -b - Math.sqrt(q) < l;
  }
  const pv = new THREE.Vector3();
  function pick(clientX, clientY, radius) {
    const box = canvas.getBoundingClientRect(), x = clientX - box.left, y = clientY - box.top, now = Date.now(), hits = [];
    for (const s of sats.list) {
      if (!s.shown || s.fade < .3) continue;
      space.localToWorld(sats.at(s, now, pv));
      const p = toScreen(pv), px = Math.hypot(p.x - x, p.y - y);
      if (p.front && px < radius && !hidden(pv)) hits.push({ sat: s, px });
    }
    return hits.sort((a, b) => a.px - b.px);
  }
  function groundAt(clientX, clientY) {
    const box = canvas.getBoundingClientRect();
    tmp.set((clientX - box.left) / W * 2 - 1, -(clientY - box.top) / H * 2 + 1, .5).unproject(camera).sub(camera.position).normalize();
    const b = camera.position.dot(tmp), q = b * b - camera.position.lengthSq() + R * R;
    if (q < 0) return null;
    tmp.multiplyScalar(-b - Math.sqrt(q)).add(camera.position);
    return { lat: Math.asin(tmp.y / R) / DEG, lng: Math.atan2(-tmp.z, tmp.x) / DEG };
  }

  // --- following ----------------------------------------------------------------------
  function buildOrbit(now) {
    scrap(orbitLine); scrap(trackLine); orbitLine = trackLine = null; orbitAt = now;
    if (!followed) return;
    const { rec, shape } = followed, N = 256, step = shape.periodMin * 60000 / N, pts = [];
    for (let i = 0; i < N; i++) { const s = stateAt(rec, now + i * step); if (s) pts.push(s.position.x * KM, s.position.z * KM, -s.position.y * KM); }
    if (pts.length < 9) return;
    // The Earth's bulge drags an orbit round slightly every lap, so its ends don't
    // quite meet. Share that gap out along the loop instead of leaving a kink at the satellite.
    const end = stateAt(rec, now + N * step), n = pts.length / 3;
    if (end) { const gap = [end.position.x * KM - pts[0], end.position.z * KM - pts[1], -end.position.y * KM - pts[2]];
      for (let i = 0; i < n; i++) for (let k = 0; k < 3; k++) pts[i * 3 + k] -= gap[k] * i / n; }
    orbitLine = ribbon(pts, true, { color: BAND_COLORS[followed.band], width: small ? 1.3 : 1.1, tail: 1, opacity: trackMode ? 0.45 : 0.95 });
    orbitLine.renderOrder = 5; space.add(orbitLine);
    if (trackMode) {                                       // the path over the ground, this orbit and the next
      const g = [], M = 420, span = Math.min(shape.periodMin, 1440) * 60000 * 2;
      for (let i = 0; i <= M; i++) { const t = now + span * i / M, s = stateAt(rec, t); if (!s) continue;
        const e = toEcef(s.position, gmstAt(t)), l = Math.hypot(e.x, e.y, e.z * LAT_FIX) / (R * 1.002); g.push(e.x / l, e.z * LAT_FIX / l, -e.y / l); }
      trackLine = ribbon(g, false, { color: "#ffffff", width: 1, opacity: .8 }); trackLine.renderOrder = 4; scene.add(trackLine);
    }
  }
  function buildFootprint() {
    scrap(foot); foot = null;
    if (!followed) return;
    const p = []; for (let i = 0; i < 128; i++) { const a = i / 128 * 2 * Math.PI; p.push(Math.cos(a), Math.sin(a), 0); }
    foot = ribbon(p, true, { color: BAND_COLORS[followed.band], width: .8, opacity: .55 }); foot.renderOrder = 4; scene.add(foot);
  }

  // --- draw loop ------------------------------------------------------------------------
  let lastFrame = 0, lastDraw = 0, lastCam = "", slow = 0, frames = 0, drawn = 0, lastTick = 0, pace = 0, paced = 0;
  function frame(t) {
    requestAnimationFrame(frame);
    const awake = t < awakeUntil || cam.fly || ptrs.size;
    // How often this screen refreshes when there's nothing to do. Some run at 30 a
    // second (phones saving power do), and that isn't a sign of struggling.
    const tick = t - lastTick; lastTick = t;
    if (!awake && tick > 0 && tick < 50) { pace = paced ? pace + (tick - pace) * 0.1 : tick; paced++; }
    // Nothing on screen moves more than a few pixels a second by itself, so when
    // you're only watching, a third of the frames look identical to all of them.
    const gapMs = awake ? 0 : pivoting() || cam.d < R + 60 || cam.spin ? 31 : 47;
    if (t - lastDraw < gapMs) return;
    const dt = Math.min(100, t - (lastFrame || t)); lastFrame = lastDraw = t; frames++;
    draw(Date.now(), dt);
    // If it can't keep up while you're moving it, trade a little sharpness for speed.
    if (awake && dt > 0 && paced > 20 && !document.hidden) {
      slow = clamp(slow + (dt > Math.max(24, pace * 1.5) ? 1 : -0.5), 0, 60);
      if (slow >= 45 && dpr > 1) { slow = 0; dpr = Math.max(1, dpr - 0.25); applySize(); }
    }
  }
  function draw(now, dt) {
    drawn++;
    const gmst = gmstAt(now);
    space.rotation.y = -gmst; earth.stars.rotation.y = -gmst; space.updateMatrixWorld();
    const sun = sunEcef(now); earth.setSun(tmp.set(sun.x, sun.z, -sun.y));
    if (sats.tick(now)) wake(60);
    pointMat.uniforms.uT.value = sats.epochSeconds(now);

    if (followed) {
      space.localToWorld(sats.at(followed, now, followPos));
      if (now - orbitAt > 600e3) buildOrbit(now);
      if (orbitLine) orbitLine.material.uniforms.uHead.value = ((now - orbitAt) / (followed.shape.periodMin * 60000)) % 1;
      if (foot) {                                         // the ground that can see it right now
        const r = followPos.length(), c = R / r; tmp.copy(followPos).divideScalar(r);
        foot.quaternion.setFromUnitVectors(Z, tmp); foot.position.copy(tmp).multiplyScalar(R * c * 1.0015); foot.scale.setScalar(R * Math.sqrt(1 - c * c) * 1.0015);
      }
    }
    placeCamera(now, dt);
    earth.stars.position.copy(camera.position);
    const key = camera.position.x.toFixed(3) + camera.position.y.toFixed(3) + camera.position.z.toFixed(3), moved = key !== lastCam; lastCam = key;
    earth.update(performance.now(), dt, moved);
    pin.visible = pinOn && tmp.copy(camera.position).sub(pin.position).dot(pin.position) > 0;
    if (pin.visible) pin.scale.setScalar(camera.position.distanceTo(pin.position) * 2 * Math.tan(FOV * DEG / 2) / H * 22);
    renderer.render(scene, camera);
    sats.drawn();

    if (followed) { const p = toScreen(followPos); on.label(p.x, p.y, p.front && !hidden(followPos)); }
    if (hoverAt && !ptrs.size) { const h = hoverAt; hoverAt = null; on.hover(h); } else if (ptrs.size) on.hover(null);
  }
  function applySize() {
    renderer.setPixelRatio(dpr); renderer.setSize(W, H, false); earth.uniforms.uDpr.value = dpr;
    lineRes.value.set(W / 2, H / 2); wake();
  }
  let shiftY = 0;
  function layout() {
    const b = host.getBoundingClientRect(), atHome = !followed && !cam.fly && Math.abs(cam.d - homeDist()) < 2;
    W = Math.max(1, b.width); H = Math.max(1, b.height);
    if (atHome) cam.d = homeDist();                        // still fits when a phone is turned round or a window reshaped
    camera.aspect = W / H;
    if (shiftY) camera.setViewOffset(W, H, 0, shiftY, W, H); else camera.clearViewOffset();
    applySize(); if (!document.hidden) draw(Date.now(), 0);
  }
  new ResizeObserver(layout).observe(host);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) { sats.recheck(); wake(); } });
  requestAnimationFrame(frame);

  return {
    renderer, camera, earth, cam, pick, groundAt, wake, zoomBy, scene,
    draw, stats: () => ({ frames, drawn, dpr, pace: Math.round(pace * 10) / 10, slow, ...earth.stats() }),
    setShift(px) { if (px !== shiftY) { shiftY = px; layout(); } },
    setSpin(v) { cam.spin = v; wake(); },
    setPin(lat, lng) { const c = Math.cos(lat * DEG); pin.position.set(R * c * Math.cos(lng * DEG), R * Math.sin(lat * DEG), -R * c * Math.sin(lng * DEG)); pinOn = true; wake(); },
    // Look straight down at a place.
    goTo(lat, lng, d, ms) { const c = Math.cos(lat * DEG), [th, ph] = anglesOf(tmp.set(c * Math.cos(lng * DEG), Math.sin(lat * DEG), -c * Math.sin(lng * DEG))); flyTo({ th, ph, d: d || homeDist() }, ms); },
    setDistance(d) { flyTo({ d: limits(d) }); },
    follow(sat, keepAngle) {
      if (followed) followed.pinned = false;
      followed = sat;
      if (sat) { sat.pinned = true; sats.recheck(); sats.tick(Date.now()); space.localToWorld(sats.at(sat, Date.now(), followPos)); }
      buildOrbit(Date.now()); buildFootprint();
      if (!sat) { const [th, ph] = anglesOf(camera.position); flyTo({ th, ph, d: homeDist() }); }
      else if (keepAngle) flyTo({});
      else this.frameFollowed();
      wake();
    },
    frameFollowed() {
      const [th, ph] = anglesOf(followPos), h = followPos.length() - R;
      // Stand far enough back that the Earth beneath it is in the picture too.
      flyTo(locked ? { th, ph: clamp(ph + .35, .2, Math.PI - .2), d: clamp(h * 1.4 + 45, 60, 700) } : { th, ph, d: Math.max(homeDist(), followPos.length() * 1.7) });
    },
    setLocked(v) { locked = v; if (followed) this.frameFollowed(); },
    setTrack(v) { trackMode = v; if (followed) buildOrbit(Date.now()); wake(); }
  };
}
