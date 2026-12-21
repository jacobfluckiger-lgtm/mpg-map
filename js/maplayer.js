/* global L */
// Canvas overlay that draws every accumulated grid cell as a coloured dot.
// A single canvas scales to tens of thousands of cells, unlike one Leaflet marker per cell.
import { CELL_DEG, cellTotals, mpgOf } from './store.js';

// Red (poor) -> gold -> blue (excellent). Red/blue diverging stays readable for red-green colour blindness.
const STOPS = [
  [0.00, [178, 24, 43]],
  [0.25, [239, 138, 98]],
  [0.50, [242, 193, 78]],
  [0.75, [103, 169, 207]],
  [1.00, [33, 102, 172]],
];

export function mpgColor(mpg, min, max) {
  if (mpg == null) return 'rgb(128,128,128)';
  let t = (Math.min(mpg, max) - min) / (max - min);
  t = Math.max(0, Math.min(1, t));
  for (let i = 1; i < STOPS.length; i++) {
    if (t <= STOPS[i][0]) {
      const [t0, c0] = STOPS[i - 1], [t1, c1] = STOPS[i];
      const u = (t - t0) / (t1 - t0);
      const c = c0.map((v, j) => Math.round(v + (c1[j] - v) * u));
      return `rgb(${c[0]},${c[1]},${c[2]})`;
    }
  }
  return 'rgb(33,102,172)';
}

export function legendGradient() {
  return 'linear-gradient(to right,' + STOPS.map(([t, c]) => `rgb(${c}) ${t * 100}%`).join(',') + ')';
}

export const CellLayer = L.Layer.extend({
  initialize(store, opts) {
    this.store = store;
    this.opts = opts; // {min, max}
  },

  onAdd(map) {
    this._map = map;
    this._canvas = L.DomUtil.create('canvas', 'cell-layer leaflet-zoom-hide');
    map.getPanes().overlayPane.appendChild(this._canvas);
    map.on('moveend zoomend resize viewreset', this.redraw, this);
    this.redraw();
  },

  onRemove(map) {
    map.off('moveend zoomend resize viewreset', this.redraw, this);
    this._canvas.remove();
  },

  redraw() {
    const map = this._map;
    if (!map) return;
    const size = map.getSize();
    const dpr = window.devicePixelRatio || 1;
    const cv = this._canvas;
    cv.width = size.x * dpr; cv.height = size.y * dpr;
    cv.style.width = size.x + 'px'; cv.style.height = size.y + 'px';
    L.DomUtil.setPosition(cv, map.containerPointToLayerPoint([0, 0]));
    const ctx = cv.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, size.x, size.y);

    const b = map.getBounds().pad(0.05);
    const center = map.getCenter();
    // radius in px ~ 0.65 * cell size
    const p0 = map.latLngToContainerPoint(center);
    const p1 = map.latLngToContainerPoint([center.lat + CELL_DEG, center.lng]);
    const cellPx = Math.abs(p1.y - p0.y);
    const r = Math.max(2.5, cellPx * 0.65);
    const stroke = r > 5;
    const { min, max, dir } = this.opts;

    // Draw low-confidence (few samples) first so well-established cells sit on top.
    const visible = [];
    for (const c of this.store.cells.values()) {
      if (c.lat < b.getSouth() || c.lat > b.getNorth() || c.lng < b.getWest() || c.lng > b.getEast()) continue;
      const t = cellTotals(c, dir);
      if (t.miles <= 0 && t.gal <= 0) continue;
      visible.push([c, mpgOf(t.miles, t.gal)]);
    }
    visible.sort((a, b2) => a[0].n - b2[0].n);
    for (const [c, mpg] of visible) {
      const p = map.latLngToContainerPoint([c.lat, c.lng]);
      ctx.beginPath();
      ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
      ctx.fillStyle = mpgColor(mpg, min, max);
      ctx.globalAlpha = c.n < 3 ? 0.55 : 0.92;
      ctx.fill();
      if (stroke) {
        ctx.globalAlpha = 0.35;
        ctx.lineWidth = 1;
        ctx.strokeStyle = '#000';
        ctx.stroke();
      }
    }
    ctx.globalAlpha = 1;
  },

  // Nearest cell to a click, within ~1.5 cell radii.
  cellAt(latlng) {
    const map = this._map;
    const p = map.latLngToContainerPoint(latlng);
    let best = null, bestD = Infinity;
    const c0 = map.latLngToContainerPoint(map.getCenter());
    const c1 = map.latLngToContainerPoint([map.getCenter().lat + CELL_DEG, map.getCenter().lng]);
    const lim = Math.max(14, Math.abs(c1.y - c0.y) * 1.5);
    for (const c of this.store.cells.values()) {
      const q = map.latLngToContainerPoint([c.lat, c.lng]);
      const d = Math.hypot(q.x - p.x, q.y - p.y);
      if (d < bestD) { bestD = d; best = c; }
    }
    return bestD <= lim ? best : null;
  },
});
