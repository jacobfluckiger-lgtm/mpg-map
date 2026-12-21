// Spatial MPG accumulation + IndexedDB persistence.
//
// The world is cut into ~17 m grid cells. Each cell keeps, per 45° heading bucket,
// the total distance driven (m) and total fuel burned (gal) while in that cell.
// Cell MPG = total miles / total gallons, which is the correct (distance-weighted)
// way to average fuel economy across many passes.

export const CELL_DEG = 0.00015;     // ~16.7 m north-south
const DIRS = 8;
const M_PER_MI = 1609.344;

export function cellKey(lat, lng) {
  const row = Math.floor(lat / CELL_DEG);
  const latC = (row + 0.5) * CELL_DEG;
  const lonStep = CELL_DEG / Math.cos(latC * Math.PI / 180);
  const col = Math.floor(lng / lonStep);
  return { k: `${row}:${col}`, lat: latC, lng: (col + 0.5) * lonStep };
}

export function dirBucket(headingDeg) {
  return Math.round((((headingDeg % 360) + 360) % 360) / (360 / DIRS)) % DIRS;
}

export const DIR_NAMES = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];

export function cellTotals(cell, dir = null) {
  let d = 0, f = 0;
  cell.b.forEach((x, i) => { if (dir == null || i === dir) { d += x[0]; f += x[1]; } });
  return { miles: d / M_PER_MI, gal: f };
}

export function mpgOf(miles, gal) {
  if (miles <= 0) return gal > 0 ? 0 : null;
  if (gal <= 1e-6) return Infinity;
  return miles / gal;
}

// ---------------------------------------------------------------------------------
const DB_NAME = 'mpgmap';
const DB_VER = 1;

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VER);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('cells')) db.createObjectStore('cells', { keyPath: 'k' });
      if (!db.objectStoreNames.contains('trips')) db.createObjectStore('trips', { keyPath: 'id', autoIncrement: true });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function reqP(req) {
  return new Promise((res, rej) => { req.onsuccess = () => res(req.result); req.onerror = () => rej(req.error); });
}
function txDone(tx) {
  return new Promise((res, rej) => { tx.oncomplete = res; tx.onerror = () => rej(tx.error); tx.onabort = () => rej(tx.error); });
}

export class Store {
  constructor() {
    this.cells = new Map();   // k -> cell
    this.dirty = new Set();
    this.db = null;
  }

  async open() {
    this.db = await openDb();
    if (navigator.storage?.persist) navigator.storage.persist().catch(() => {});
    const all = await reqP(this.db.transaction('cells').objectStore('cells').getAll());
    for (const c of all) this.cells.set(c.k, c);
  }

  add(lat, lng, heading, distM, fuelGal) {
    const { k, lat: cl, lng: cg } = cellKey(lat, lng);
    let c = this.cells.get(k);
    if (!c) {
      c = { k, lat: cl, lng: cg, b: Array.from({ length: DIRS }, () => [0, 0]), n: 0, ts: 0 };
      this.cells.set(k, c);
    }
    const b = c.b[dirBucket(heading ?? 0)];
    b[0] += distM;
    b[1] += fuelGal;
    c.n++;
    c.ts = Date.now();
    this.dirty.add(k);
    return c;
  }

  async flush() {
    if (!this.dirty.size || !this.db) return;
    const keys = [...this.dirty];
    this.dirty.clear();
    const tx = this.db.transaction('cells', 'readwrite');
    const os = tx.objectStore('cells');
    for (const k of keys) os.put(this.cells.get(k));
    await txDone(tx);
  }

  async addTrip(trip) {
    const tx = this.db.transaction('trips', 'readwrite');
    tx.objectStore('trips').add(trip);
    await txDone(tx);
  }

  async trips() {
    return reqP(this.db.transaction('trips').objectStore('trips').getAll());
  }

  async clearAll() {
    const tx = this.db.transaction(['cells', 'trips'], 'readwrite');
    tx.objectStore('cells').clear();
    tx.objectStore('trips').clear();
    await txDone(tx);
    this.cells.clear();
    this.dirty.clear();
  }

  async exportJson() {
    await this.flush();
    return JSON.stringify({
      app: 'mpgmap', version: 1, cellDeg: CELL_DEG, exported: new Date().toISOString(),
      cells: [...this.cells.values()], trips: await this.trips(),
    });
  }

  // Merge an export into the current data (sums distance/fuel per cell+direction).
  async importJson(text) {
    const data = JSON.parse(text);
    if (data.app !== 'mpgmap' || data.cellDeg !== CELL_DEG) throw new Error('Not a compatible MPG Map export');
    for (const c of data.cells) {
      const cur = this.cells.get(c.k);
      if (!cur) { this.cells.set(c.k, c); }
      else {
        c.b.forEach((x, i) => { cur.b[i][0] += x[0]; cur.b[i][1] += x[1]; });
        cur.n += c.n; cur.ts = Math.max(cur.ts, c.ts);
      }
      this.dirty.add(c.k);
    }
    await this.flush();
    const tx = this.db.transaction('trips', 'readwrite');
    for (const t of data.trips || []) { const { id, ...rest } = t; tx.objectStore('trips').add(rest); }
    await txDone(tx);
    return data.cells.length;
  }
}
