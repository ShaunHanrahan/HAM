// The view from the ground: a chart of your sky, straight up in the middle and
// the horizon round the edge, north at the top and east on the right.
import { BAND_COLORS } from "./globe.js";
const DEG = Math.PI / 180;

export function createSkyPlot(canvas, { onPick, onHover }) {
  const g = canvas.getContext("2d");
  let S = 0, C = 0, Rr = 0, dots = [], hoverId = null;
  const xy = (az, el) => { const r = Rr * (90 - Math.max(0, el)) / 90; return [C + r * Math.sin(az * DEG), C - r * Math.cos(az * DEG)]; };

  function size() {
    const w = canvas.clientWidth, d = Math.min(devicePixelRatio || 1, 2);
    if (!w) return false;
    if (canvas.width !== Math.round(w * d)) { canvas.width = canvas.height = Math.round(w * d); }
    g.setTransform(d, 0, 0, d, 0, 0); S = w; C = w / 2; Rr = w / 2 - 17;
    return true;
  }
  const font = (px, bold) => { g.font = `${bold ? 700 : 400} ${px}px B612, system-ui, sans-serif`; };

  function draw({ sats, minEl, followed, path, ready }) {
    if (!size()) return;
    g.clearRect(0, 0, S, S);
    g.beginPath(); g.arc(C, C, Rr, 0, 7); g.fillStyle = "#07111f"; g.fill();
    if (minEl > 0) {                                      // the strip you've chosen to leave out
      const r = Rr * (90 - minEl) / 90; g.beginPath(); g.arc(C, C, Rr, 0, 7); g.moveTo(C + r, C); g.arc(C, C, r, 0, 7); g.fillStyle = "rgba(61,96,140,.20)"; g.fill("evenodd");
    }
    g.lineWidth = 1; g.strokeStyle = "#1e3450";
    for (const el of [30, 60]) { g.beginPath(); g.arc(C, C, Rr * (90 - el) / 90, 0, 7); g.stroke(); }
    g.beginPath(); g.moveTo(C - Rr, C); g.lineTo(C + Rr, C); g.moveTo(C, C - Rr); g.lineTo(C, C + Rr); g.stroke();
    g.beginPath(); g.arc(C, C, Rr, 0, 7); g.strokeStyle = "#4b6c94"; g.lineWidth = 1.25; g.stroke();
    g.textAlign = "center"; g.textBaseline = "middle"; font(12, true); g.fillStyle = "#dbe6f1";
    for (const [t, a] of [["N", 0], ["E", 90], ["S", 180], ["W", 270]]) g.fillText(t, C + (Rr + 10) * Math.sin(a * DEG), C - (Rr + 10) * Math.cos(a * DEG) + .5);
    font(10); g.fillStyle = "#7f97b3"; g.textAlign = "left";
    for (const el of [30, 60]) g.fillText(el + "°", C + 4, C - Rr * (90 - el) / 90 + 8);

    if (path && path.points.length > 1) {
      g.beginPath(); path.points.forEach((p, i) => g[i ? "lineTo" : "moveTo"](...xy(p.az, p.el)));
      g.lineJoin = "round"; g.lineWidth = 2; g.strokeStyle = path.color; g.stroke();
      const last = path.points.length - 1, [ax, ay] = xy(path.points[last - 1].az, path.points[last - 1].el), [bx, by] = xy(path.points[last].az, path.points[last].el), a = Math.atan2(by - ay, bx - ax);
      g.beginPath(); g.moveTo(bx + 3 * Math.cos(a), by + 3 * Math.sin(a)); for (const o of [2.5, -2.5]) g.lineTo(bx + 8 * Math.cos(a + o), by + 8 * Math.sin(a + o)); g.closePath(); g.fillStyle = path.color; g.fill();
      font(11); g.fillStyle = "#e8eef4";
      for (const m of path.marks) { const [x, y] = xy(m.az, m.el), left = x > C; g.textAlign = left ? "right" : "left"; g.lineWidth = 3; g.strokeStyle = "#07111f"; g.strokeText(m.text, x + (left ? -9 : 9), y); g.fillText(m.text, x + (left ? -9 : 9), y); }
    }
    dots = [];
    for (const s of sats) {
      const [x, y] = xy(s.az, s.el); dots.push({ s, x, y });
      if (s === followed) continue;
      g.globalAlpha = followed ? .4 : 1; g.fillStyle = BAND_COLORS[s.band];
      g.beginPath(); g.arc(x, y, s.band ? 2.4 : 1.9, 0, 7); g.fill();
    }
    g.globalAlpha = 1;
    const ring = s => { const [x, y] = xy(s.az, s.el); g.beginPath(); g.arc(x, y, 3.4, 0, 7); g.fillStyle = BAND_COLORS[s.band]; g.fill(); g.beginPath(); g.arc(x, y, 7.5, 0, 7); g.lineWidth = 1.75; g.strokeStyle = "#fff"; g.stroke(); };
    if (followed && followed.el >= 0) ring(followed);
    const h = hoverId != null && dots.find(d => d.s.id === hoverId); if (h && h.s !== followed) ring(h.s);
    if (!ready) { font(13); g.textAlign = "center"; g.fillStyle = "#9db0c6"; g.fillText("Set your location to", C, C - 9); g.fillText("see your sky", C, C + 9); }
  }
  const near = e => { const b = canvas.getBoundingClientRect(), x = e.clientX - b.left, y = e.clientY - b.top; let best = null, bd = e.pointerType === "touch" ? 18 : 11; for (const d of dots) { const q = Math.hypot(d.x - x, d.y - y); if (q < bd) { bd = q; best = d.s; } } return best; };
  canvas.addEventListener("pointermove", e => { const s = e.pointerType === "touch" ? null : near(e); hoverId = s ? s.id : null; canvas.style.cursor = s ? "pointer" : ""; onHover(s, e.clientX, e.clientY); });
  canvas.addEventListener("pointerleave", () => { hoverId = null; onHover(null); });
  canvas.addEventListener("click", e => { const s = near(e); if (s) onPick(s); });
  return { draw };
}
