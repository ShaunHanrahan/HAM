// The Earth itself: day and night imagery, atmosphere, stars, map styles, and
// the close-up tiles that stream in as you zoom.
import { R } from "./orbit.js";

const V = "/vendor/";
const DEG = Math.PI / 180;

// Photos use v = 0 at the north edge (image order), so nothing has to be flipped.
async function loadTexture(renderer, url, opts = {}) {
  const res = await fetch(url, opts.fetch);
  if (!res.ok) throw new Error(url + " " + res.status);
  const bmp = await createImageBitmap(await res.blob());     // decoded off the main thread
  const tex = new THREE.Texture(bmp);
  tex.flipY = false;
  tex.format = THREE.RGBAFormat;
  tex.anisotropy = Math.min(opts.aniso || 4, renderer.capabilities.getMaxAnisotropy());
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.onUpdate = () => { bmp.close(); tex.onUpdate = null; };   // it's on the graphics card now
  tex.needsUpdate = true;
  return tex;
}
const pixel = (r, g, b) => {
  const t = new THREE.DataTexture(new Uint8Array([r, g, b, 255]), 1, 1, THREE.RGBAFormat);
  t.needsUpdate = true;
  return t;
};

const VERT = `
  attribute vec2 tuv;
  varying vec3 vN; varying vec2 vUv; varying vec2 vT;
  void main() { vN = position / ${R.toFixed(1)}; vUv = uv; vT = tuv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`;

const KINDS = { BASE: 0, FADING: 1, DAYLIT: 2, DARK: 3, DUSK: 4 };
const FRAG = `
  uniform sampler2D uDay, uNight, uMask; uniform vec3 uSun; uniform float uShade, uStyle;
  varying vec3 vN; varying vec2 vUv;
  uniform sampler2D tDay, tNight; uniform float kDay, kNight; varying vec2 vT;
  void main() {
    vec3 n = normalize(vN), v = normalize(cameraPosition - vN * ${R.toFixed(1)});
    float s = dot(n, uSun);
    float day = mix(1.0, smoothstep(-0.12, 0.14, s), uShade);
    vec3 col;
    if (uStyle < 0.5) {
      // Texture reads are what cost, so each kind of surface makes only the ones it needs.
      #if KIND == BASE
        vec3 d = texture2D(uDay, vUv).rgb, ni = texture2D(uNight, vUv).rgb;
      #elif KIND == FADING
        vec3 d = mix(texture2D(uDay, vUv).rgb, texture2D(tDay, vT).rgb, kDay), ni = mix(texture2D(uNight, vUv).rgb, texture2D(tNight, vT).rgb, kNight);
      #elif KIND == DAYLIT
        vec3 d = texture2D(tDay, vT).rgb, ni = vec3(0.0);
      #elif KIND == DARK
        vec3 d = texture2D(uDay, vUv).rgb, ni = texture2D(tNight, vT).rgb;
      #else
        vec3 d = texture2D(tDay, vT).rgb, ni = texture2D(tNight, vT).rgb;
      #endif
      vec3 lin = d * d;
      float water = smoothstep(0.0, 0.04, d.b - d.g * 0.9) * (1.0 - smoothstep(0.5, 0.8, d.g));   // sea is bluer than it is green; ice is just bright
      vec3 lit = vec3(0.0), dark = vec3(0.0);
      #if KIND != DARK
      if (day > 0.0) {
        lit = mix(vec3(dot(lin, vec3(0.3, 0.6, 0.1))), lin, 1.0 - 0.22 * water) * 1.75 * mix(1.0, 0.16 + 1.05 * clamp(s * 1.1 + 0.06, 0.0, 1.0), uShade);
        lit += water * vec3(0.004, 0.012, 0.026) * mix(1.0, day, uShade);
        float off = 1.0 - dot(n, normalize(uSun + v));                        // sun glinting off the sea
        lit += water * uShade * day * (exp2(-260.0 * off) * 0.30 + exp2(-35.0 * off) * 0.05) * vec3(1.0, 0.92, 0.78);
      }
      #endif
      #if KIND != DAYLIT
      if (day < 1.0) {
        ni = max(ni - vec3(0.085, 0.080, 0.105), 0.0) * 1.1;                  // the night photo's haze, so only lights are left
        vec3 glow = ni * ni * vec3(2.1, 1.65, 1.1);
        dark = glow / (1.0 + glow * 0.45) + lin * vec3(0.05, 0.075, 0.13) + water * vec3(0.0008, 0.002, 0.005);
      }
      #endif
      col = mix(dark, lit, day);
      float dusk = max(1.0 - s * s * 55.0, 0.0);
      col += vec3(0.16, 0.055, 0.015) * dusk * dusk * uShade * (0.25 + lin.g);   // dusk and dawn
    } else {
      float land = texture2D(uMask, vUv).r;
      vec3 sea = uStyle < 1.5 ? vec3(0.055, 0.125, 0.190) : vec3(0.075, 0.190, 0.290);
      vec3 gnd = uStyle < 1.5 ? vec3(0.150, 0.225, 0.290) : vec3(0.330, 0.450, 0.300);
      col = mix(sea, gnd, land); col = col * col * mix(0.32, 1.25, day);
    }
    float rim = 1.0 - max(dot(n, v), 0.0);
    col += vec3(0.16, 0.40, 0.95) * (rim * rim * rim) * 0.58 * mix(1.0, smoothstep(-0.25, 0.35, s), uShade);
    gl_FragColor = vec4(sqrt(col), 1.0);
  }`;

// A patch of sphere between two longitudes and latitudes (degrees).
function patch(west, east, north, south, nx, ny, R1 = R) {
  const pos = [], uv = [], tuv = [], idx = [];
  for (let j = 0; j <= ny; j++) for (let i = 0; i <= nx; i++) {
    const lng = west + (east - west) * i / nx, lat = north + (south - north) * j / ny;
    const c = Math.cos(lat * DEG);
    pos.push(R1 * c * Math.cos(lng * DEG), R1 * Math.sin(lat * DEG), -R1 * c * Math.sin(lng * DEG));
    uv.push((lng + 180) / 360, (90 - lat) / 180); tuv.push(i / nx, j / ny);
    if (i < nx && j < ny) { const a = j * (nx + 1) + i, b = a + nx + 1; idx.push(a, b, a + 1, b, b + 1, a + 1); }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute("uv", new THREE.Float32BufferAttribute(uv, 2));
  g.setAttribute("tuv", new THREE.Float32BufferAttribute(tuv, 2));
  g.setIndex(idx);
  g.computeBoundingSphere();
  return g;
}

export function createEarth({ scene, camera, renderer, small, wake }) {
  const shared = {
    uDay: { value: pixel(22, 44, 78) }, uNight: { value: pixel(4, 6, 12) }, uMask: { value: pixel(0, 0, 0) },
    uSun: { value: new THREE.Vector3(1, 0, 0) }, uShade: { value: 1 }, uStyle: { value: 0 }, uDpr: { value: renderer.getPixelRatio() }
  };
  const base = new THREE.Mesh(patch(-180, 180, 90, -90, 160, 80),
    new THREE.ShaderMaterial({ defines: { ...KINDS, KIND: "BASE" }, uniforms: shared, vertexShader: VERT, fragmentShader: FRAG }));
  scene.add(base);
  for (const [key, file] of [["uDay", "earth-day.jpg"], ["uNight", "earth-night.jpg"]])
    loadTexture(renderer, V + file, { aniso: 4 }).then(t => { shared[key].value = t; wake(); }).catch(() => {});

  // --- atmosphere: how close each line of sight passes to the ground ---------
  const air = new THREE.Mesh(new THREE.SphereGeometry(R * 1.07, 96, 64), new THREE.ShaderMaterial({
    uniforms: shared, side: THREE.BackSide, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
    vertexShader: `varying vec3 vW; void main() { vW = position; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
    fragmentShader: `
      uniform vec3 uSun; uniform float uShade; varying vec3 vW;
      void main() {
        vec3 d = normalize(vW - cameraPosition), p = cameraPosition - d * dot(cameraPosition, d);
        float r = length(p), h = max(r / ${R.toFixed(1)} - 1.0, 0.0);
        float g = max(exp(-h * 62.0) - 0.013, 0.0);
        float lit = mix(1.0, smoothstep(-0.32, 0.30, dot(p / r, uSun)), uShade);
        gl_FragColor = vec4(mix(vec3(0.10, 0.30, 0.95), vec3(0.50, 0.74, 1.0), g) * g * (0.05 + 0.95 * lit), 1.0);
      }`
  }));
  air.renderOrder = 3;
  scene.add(air);

  // --- stars: the real naked-eye sky, turning with the Earth ------------------
  const stars = new THREE.Group();
  scene.add(stars);
  fetch(V + "stars.json").then(r => r.json()).then(d => {
    const pos = [], mag = [], col = [];
    for (const f of d.features) {
      const [ra, dec] = f.geometry.coordinates, c = Math.cos(dec * DEG), D = 2500;
      pos.push(D * c * Math.cos(ra * DEG), D * Math.sin(dec * DEG), -D * c * Math.sin(ra * DEG));
      const m = +f.properties.mag, bv = Math.max(-0.3, Math.min(1.8, +f.properties.bv || 0.5));
      mag.push(m);
      col.push(Math.min(1, 0.74 + bv * 0.3), 0.86 - Math.abs(bv - 0.5) * 0.12, Math.max(0.55, 1.06 - bv * 0.3));
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute("mag", new THREE.Float32BufferAttribute(mag, 1));
    g.setAttribute("tint", new THREE.Float32BufferAttribute(col, 3));
    const pts = new THREE.Points(g, new THREE.ShaderMaterial({
      uniforms: { uDpr: shared.uDpr }, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
      vertexShader: `attribute float mag; attribute vec3 tint; uniform float uDpr; varying vec4 vC;
        void main() { float b = pow(2.0, (3.2 - mag) * 0.62);
          vC = vec4(tint, clamp(0.22 + b * 0.46, 0.0, 1.0)); gl_PointSize = clamp(1.15 + b * 0.62, 1.2, 5.0) * uDpr;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
      fragmentShader: `varying vec4 vC; void main() { float d = length(gl_PointCoord - 0.5) * 2.0;
          gl_FragColor = vec4(vC.rgb, vC.a * smoothstep(1.0, 0.25, d)); }`
    }));
    pts.frustumCulled = false; pts.renderOrder = -1;
    stars.add(pts); wake();
  }).catch(() => {});

  // --- map styles and borders, built only if somebody asks for them -----------
  let atlas = null, borders = null, maskReady = null;
  const loadAtlas = () => atlas ||= fetch(V + "world-countries-50m.json").then(r => r.json()).then(t => {
    const { scale, translate } = t.transform;
    const arcs = t.arcs.map(a => { let x = 0, y = 0; return a.map(([dx, dy]) => [(x += dx) * scale[0] + translate[0], (y += dy) * scale[1] + translate[1]]); });
    return { t, arcs };
  }).catch(e => { atlas = null; throw e; });

  function buildMask({ t, arcs }) {
    const W = Math.min(renderer.capabilities.maxTextureSize, small ? 4096 : 8192), H = W / 2;
    const c = document.createElement("canvas"); c.width = W; c.height = H;
    const g = c.getContext("2d");
    g.fillStyle = "#000"; g.fillRect(0, 0, W, H); g.fillStyle = "#fff"; g.beginPath();
    for (const geom of t.objects.land.geometries) for (const poly of geom.type === "Polygon" ? [geom.arcs] : geom.arcs) for (const ring of poly) {
      // Follow the coast past the date line instead of jumping back across the map,
      // then draw it again a whole map to each side so both edges are filled.
      const pts = []; let turn = 0, px = null, south = true;
      for (const i of ring) for (const [lng, lat] of i < 0 ? arcs[~i].slice().reverse() : arcs[i]) {
        if (px !== null && Math.abs(lng - px) > 180) turn += lng < px ? 360 : -360;
        px = lng; south &&= lat < -89;
        pts.push([(lng + turn + 180) / 360 * W, (90 - lat) / 180 * H]);
      }
      if (south) continue;
      if (turn) pts.push([pts[pts.length - 1][0], H], [pts[0][0], H]);       // Antarctica goes all the way round: fill to the pole
      for (const dx of pts.some(p => p[0] < 0 || p[0] > W) || turn ? [-W, 0, W] : [0]) { pts.forEach((p, k) => g[k ? "lineTo" : "moveTo"](p[0] + dx, p[1])); g.closePath(); }
    }
    g.fill("evenodd");
    const tex = new THREE.CanvasTexture(c);
    tex.format = THREE.LuminanceFormat;            // one byte per pixel, not four
    tex.flipY = false; tex.anisotropy = 8;
    tex.onUpdate = () => { c.width = c.height = 0; tex.onUpdate = null; };
    return tex;
  }

  // Drawn as real lines rather than painted on, so they stay sharp at any zoom.
  function buildBorders({ arcs }) {
    const pos = [], p = (lng, lat) => { const c = Math.cos(lat * DEG), r = R * 1.0002; pos.push(r * c * Math.cos(lng * DEG), r * Math.sin(lat * DEG), -r * c * Math.sin(lng * DEG)); };
    for (const a of arcs) for (let i = 1; i < a.length; i++) {
      const [x0, y0] = a[i - 1], [x1, y1] = a[i];
      if (Math.abs(x1 - x0) > 180 || (Math.abs(x0) > 179.99 && Math.abs(x1) > 179.99) || (y0 < -89.9 && y1 < -89.9)) continue;
      const n = Math.max(1, Math.ceil(Math.hypot(x1 - x0, y1 - y0) / 1.5));   // long straight borders follow the curve
      for (let k = 0; k < n; k++) { p(x0 + (x1 - x0) * k / n, y0 + (y1 - y0) * k / n); p(x0 + (x1 - x0) * (k + 1) / n, y0 + (y1 - y0) * (k + 1) / n); }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
    const m = new THREE.LineSegments(g, new THREE.ShaderMaterial({
      uniforms: { uA: { value: 0.5 } }, transparent: true, depthTest: false, depthWrite: false,
      vertexShader: `varying float vF; void main() { vF = dot(normalize(position), normalize(cameraPosition - position)); gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
      fragmentShader: `uniform float uA; varying float vF; void main() { if (vF < 0.0) discard; gl_FragColor = vec4(0.88, 0.93, 0.98, uA * smoothstep(0.0, 0.25, vF)); }`
    }));
    m.renderOrder = 2; m.frustumCulled = false;
    return m;
  }

  let style = "satellite", wantBorders = false, borderAlpha = 0.4;
  async function applyStyle() {
    const map = style !== "satellite", lines = wantBorders || style === "outline";
    if (map || lines) {
      const a = await loadAtlas();
      if (map && !maskReady) shared.uMask.value = maskReady = buildMask(a);
      if (lines && !borders) scene.add(borders = buildBorders(a));
    }
    shared.uStyle.value = style === "outline" ? 1 : style === "flat" ? 2 : 0;
    if (borders) { borders.visible = wantBorders || style === "outline"; borderAlpha = style === "satellite" ? 0.38 : 0.62; }
    wake();
  }

  // --- close-up tiles -----------------------------------------------------------
  // Only what's in view, at the detail the screen can actually show, is ever
  // loaded. So sharpness goes up as you zoom but the cost stays about the same.
  const MIN_Z = 4, MAX_Z = 7, MAX_ON = small ? 28 : 48, KEEP = small ? 40 : 90;
  const tiles = new Map(), queue = [];
  let loading = 0, textures = 0, lastPick = 0;
  const frustum = new THREE.Frustum(), mat4 = new THREE.Matrix4(), sphere = new THREE.Sphere(), v1 = new THREE.Vector3();
  const tileGroup = new THREE.Group(); scene.add(tileGroup);
  // Build every variant of the surface shader up front, not in the middle of a zoom.
  {
    const warm = new THREE.Scene(), geo = new THREE.BufferGeometry();
    for (const KIND of ["FADING", "DAYLIT", "DARK", "DUSK"]) warm.add(new THREE.Mesh(geo, new THREE.ShaderMaterial({ defines: { ...KINDS, KIND }, uniforms: shared, vertexShader: VERT, fragmentShader: FRAG })));
    renderer.compile(warm, camera);
  }

  function makeTile(z, y, x) {
    const size = 288 / 2 ** z, west = -180 + x * size, north = 90 - y * size, n = z === 4 ? 14 : z === 5 ? 9 : 6;
    // A hair above the globe, finer levels highest, and drawn first: the graphics
    // card then skips whatever is underneath instead of painting it twice.
    const geo = patch(west, west + size, north, north - size, n, n, R * (1.0001 + (z - 4) * 0.00004));
    const mesh = new THREE.Mesh(geo, new THREE.ShaderMaterial({
      defines: { ...KINDS, KIND: "FADING" }, vertexShader: VERT, fragmentShader: FRAG,
      uniforms: { ...shared, tDay: { value: shared.uDay.value }, tNight: { value: shared.uNight.value }, kDay: { value: 0 }, kNight: { value: 0 } }
    }));
    mesh.renderOrder = -z; mesh.frustumCulled = false; mesh.visible = false;
    tileGroup.add(mesh);
    return { z, y, x, mesh, centre: geo.boundingSphere.center.clone(), radius: geo.boundingSphere.radius, used: 0, day: null, night: null };
  }
  function want(tile, layer) {
    if (tile[layer]) return;
    tile[layer] = { state: "queued" };
    queue.push({ tile, layer });
  }
  const ready = (t, l) => !!t[l] && t[l].k === 1;
  const settled = t => (!t.needDay || ready(t, "day")) && (!t.needNight || ready(t, "night"));
  function setKind(t) {
    const kind = !settled(t) ? "FADING" : !t.needNight ? "DAYLIT" : !t.needDay ? "DARK" : "DUSK", m = t.mesh.material;
    if (m.defines.KIND !== kind) { m.defines.KIND = kind; m.needsUpdate = true; }       // already compiled, so just a switch
  }
  function pump() {
    while (loading < 6 && queue.length) {
      const { tile, layer } = queue.shift();
      if (tile.dead || tile.used < lastPick) { tile[layer] = null; continue; }     // scrolled past before its turn
      loading++;
      loadTexture(renderer, `/tiles/${layer}/${tile.z}/${tile.y}/${tile.x}`, { fetch: { priority: "low" } })
        .then(tex => { if (tile.dead) return tex.image.close(); textures++; tile[layer] = { state: "ready", tex }; wake(); })
        .catch(() => { tile[layer] = { state: "failed" }; setTimeout(() => { if (tile[layer] && tile[layer].state === "failed") tile[layer] = null; }, 60000); })
        .finally(() => { loading--; pump(); });
    }
  }
  function drop(key, tile) {
    tile.dead = true; tileGroup.remove(tile.mesh); tile.mesh.geometry.dispose(); tile.mesh.material.dispose();
    for (const l of ["day", "night"]) if (tile[l] && tile[l].tex) { tile[l].tex.dispose(); textures--; }
    tiles.delete(key);
  }
  function pickTiles(now) {
    lastPick = now;
    const before = [...tiles.values()].filter(t => t.mesh.visible);
    for (const t of before) t.mesh.visible = false;
    if (style !== "satellite") return;
    const d = camera.position.length(), alt = d - R;
    // Detail worth having, in picture pixels per degree. Very dense screens need a
    // bit less than one to one: past that the eye can't tell, but the download can.
    const detail = R * DEG * renderer.domElement.height / (2 * Math.tan(camera.fov * DEG / 2) * alt) * 0.85 / Math.sqrt(renderer.getPixelRatio());
    if (detail < 11.4) return;                                       // the whole-Earth picture is already enough
    let z = MIN_Z; while (z < MAX_Z && 512 * 2 ** z / 288 < detail) z++;
    const size = 288 / 2 ** z, rows = 10 * 2 ** (z - 4), cols = rows * 2;
    const lat = Math.asin(camera.position.y / d) / DEG, lng = Math.atan2(-camera.position.z, camera.position.x) / DEG;
    const cap = Math.acos(R / d) / DEG;
    const y0 = Math.max(0, Math.floor((90 - lat - cap) / size)), y1 = Math.min(rows - 1, Math.floor((90 - lat + cap) / size));
    const polar = Math.abs(lat) + cap > 88, span = polar ? 180 : Math.min(180, Math.asin(Math.min(1, Math.sin(cap * DEG) / Math.cos(lat * DEG))) / DEG);
    frustum.setFromProjectionMatrix(mat4.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
    const cand = [], nx = Math.min(cols, Math.ceil(2 * span / size) + 1), x0 = Math.floor((lng - span + 180) / size);
    for (let y = y0; y <= y1; y++) for (let i = 0; i < nx; i++) {
      const x = ((x0 + i) % cols + cols) % cols, la = (90 - (y + .5) * size) * DEG, lo = (-180 + (x + .5) * size) * DEG;
      v1.set(R * Math.cos(la) * Math.cos(lo), R * Math.sin(la), -R * Math.cos(la) * Math.sin(lo));
      const rad = R * size * DEG * 0.72;
      // Over the horizon, or outside the picture?
      if (v1.dot(camera.position) / d + rad < R * R / d) continue;
      sphere.center.copy(v1); sphere.radius = rad;
      if (frustum.intersectsSphere(sphere)) cand.push({ y, x, q: v1.distanceToSquared(camera.position) });
    }
    cand.sort((a, b) => a.q - b.q);
    let waiting = false;
    for (const { y, x } of cand.slice(0, MAX_ON)) {
      const key = z + "/" + y + "/" + x;
      let t = tiles.get(key);
      if (!t) tiles.set(key, t = makeTile(z, y, x));
      t.used = now;
      const s = v1.copy(t.centre).normalize().dot(shared.uSun.value), m = size * DEG, shade = shared.uShade.value > 0.5;
      t.needDay = !shade || s + m > -0.12; t.needNight = shade && s - m < 0.14;
      if (t.needDay) want(t, "day");
      if (t.needNight) want(t, "night");
      setKind(t);
      t.mesh.visible = !!((t.day && t.day.k) || (t.night && t.night.k));
      waiting ||= !settled(t);
    }
    // Until this level of detail has arrived, leave the last one showing beneath it.
    if (waiting) for (const t of before) if (t.z !== z) { t.mesh.visible = true; t.used = now; }
    pump();
    if (textures > KEEP) for (const [k, t] of [...tiles].sort((a, b) => a[1].used - b[1].used)) { if (textures <= KEEP || t.used === now) break; drop(k, t); }
  }
  // Fade new tiles in, sending at most two a frame to the graphics card so a
  // burst of arrivals never causes a stutter.
  function fadeTiles(dt) {
    let sent = 0, busy = false;
    for (const t of tiles.values()) for (const [l, u, k] of [["day", "tDay", "kDay"], ["night", "tNight", "kNight"]]) {
      const s = t[l];
      if (!s || !s.tex) continue;
      if (s.k === undefined) {
        if (t.used < lastPick) continue;
        if (sent >= 2) { busy = true; continue; }
        renderer.initTexture(s.tex); sent++;
        t.mesh.material.uniforms[u].value = s.tex; s.k = 0; t.mesh.visible = true;
      }
      if (s.k < 1) { s.k = Math.min(1, s.k + dt / 220); t.mesh.material.uniforms[k].value = s.k; busy = true; if (s.k === 1) setKind(t); }
    }
    if (busy) wake();
  }

  return {
    stars, uniforms: shared,
    setSun(v) { shared.uSun.value.copy(v); },
    setShade(on) { shared.uShade.value = on ? 1 : 0; lastPick = 0; wake(); },
    setStyle(s) { const was = style; style = s; return applyStyle().catch(e => { style = was; throw e; }); },
    setBorders(on) { wantBorders = on; return applyStyle(); },
    update(now, dt, moved) {
      if (moved ? now - lastPick > 120 : now - lastPick > 1000) pickTiles(now);
      fadeTiles(dt);
      // From far away the lines crowd together, so let them recede.
      if (borders) borders.material.uniforms.uA.value = borderAlpha * Math.min(1, Math.max(0.22, 300 / camera.position.length()));
    },
    stats: () => ({ tiles: [...tiles.values()].filter(t => t.mesh.visible).length, textures, loading, queued: queue.length })
  };
}
