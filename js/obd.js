// ELM327-over-BLE driver (Veepeak OBDCheck BLE and similar clones) using Web Bluetooth.
// Works in Bluefy on iOS, and in Chrome on Android/desktop.

// Known GATT services used by BLE ELM327 adapters. Veepeak uses FFF0 (notify FFF1, write FFF2);
// many clones use FFE0 (FFE1 for both). Characteristics are discovered by their properties.
const SERVICES = [
  0xfff0,
  0xffe0,
  0x18f0,
  'e7810a71-73ae-499d-8c15-faa9aef0c3f2',
];

const enc = new TextEncoder();
const dec = new TextDecoder();

export class Elm327 {
  constructor(log = () => {}) {
    this.log = log;
    this.device = null;
    this.rx = null;
    this.tx = null;
    this.buf = '';
    this.pending = null;      // {resolve, reject, timer}
    this.queue = Promise.resolve();
    this.supported = new Set();
    this.onDisconnect = () => {};
    this.useCountSuffix = true; // append " 1" so ELM returns after the first ECU reply (much faster)
  }

  static available() {
    return !!(navigator.bluetooth && navigator.bluetooth.requestDevice);
  }

  async connect() {
    this.device = await navigator.bluetooth.requestDevice({
      acceptAllDevices: true,
      optionalServices: SERVICES,
    });
    this.device.addEventListener('gattserverdisconnected', () => {
      this.log('Adapter disconnected');
      if (this.pending) { this.pending.reject(new Error('disconnected')); this.pending = null; }
      this.onDisconnect();
    });
    this.log(`Connecting to ${this.device.name || 'adapter'}…`);
    const server = await this.device.gatt.connect();

    let svc = null;
    for (const uuid of SERVICES) {
      try { svc = await server.getPrimaryService(uuid); break; } catch { /* try next */ }
    }
    if (!svc) throw new Error('No ELM327 serial service found on this device');

    const chars = await svc.getCharacteristics();
    this.rx = chars.find(c => c.properties.notify || c.properties.indicate);
    this.tx = chars.find(c => c.properties.writeWithoutResponse || c.properties.write);
    if (!this.rx || !this.tx) throw new Error('Adapter characteristics not found');

    await this.rx.startNotifications();
    this.rx.addEventListener('characteristicvaluechanged', e => this._onData(e.target.value));
    this.log('BLE link up, initializing ELM327…');
    await this._init();
  }

  disconnect() {
    try { this.device?.gatt?.disconnect(); } catch { /* ignore */ }
  }

  get connected() { return !!this.device?.gatt?.connected; }

  _onData(dv) {
    this.buf += dec.decode(dv);
    const i = this.buf.indexOf('>');
    if (i >= 0 && this.pending) {
      const text = this.buf.slice(0, i);
      this.buf = this.buf.slice(i + 1);
      const p = this.pending; this.pending = null;
      clearTimeout(p.timer);
      p.resolve(text);
    }
  }

  async _write(str) {
    const bytes = enc.encode(str);
    for (let off = 0; off < bytes.length; off += 20) {
      const chunk = bytes.slice(off, off + 20);
      if (this.tx.properties.writeWithoutResponse && this.tx.writeValueWithoutResponse) {
        await this.tx.writeValueWithoutResponse(chunk);
      } else if (this.tx.writeValueWithResponse) {
        await this.tx.writeValueWithResponse(chunk);
      } else {
        await this.tx.writeValue(chunk);
      }
    }
  }

  // Send one command and resolve with the raw text up to the '>' prompt. Commands are serialized.
  send(cmd, timeoutMs = 2500) {
    const run = () => new Promise((resolve, reject) => {
      this.buf = '';
      const timer = setTimeout(() => {
        this.pending = null;
        reject(new Error(`timeout: ${cmd}`));
      }, timeoutMs);
      this.pending = { resolve, reject, timer };
      this._write(cmd + '\r').catch(err => { clearTimeout(timer); this.pending = null; reject(err); });
    });
    const p = this.queue.then(run, run);
    this.queue = p.catch(() => {});
    return p;
  }

  async _init() {
    try { await this.send('ATZ', 4000); } catch { /* some clones are slow to answer ATZ */ }
    await sleep(500);
    for (const c of ['ATE0', 'ATL0', 'ATS0', 'ATH0', 'ATAT1', 'ATSP0']) {
      const r = await this.send(c);
      this.log(`${c} → ${clean(r)}`);
    }
    // First real request triggers the protocol search; allow it a long timeout.
    const r = await this.send('0100', 10000);
    this.log(`0100 → ${clean(r)}`);
    this._parseSupported(r, 0x00);
    for (const base of [0x20, 0x40]) {
      if (!this.supported.has(base)) break;
      try { this._parseSupported(await this.send('01' + hex2(base)), base); } catch { break; }
    }
    this.log(`Supported PIDs: ${[...this.supported].sort((a, b) => a - b).map(hex2).join(' ')}`);

    // Verify the count suffix works on this clone; if not, fall back.
    try {
      const t = await this.send('010D 1', 1500);
      if (!/410D/.test(clean(t))) this.useCountSuffix = false;
    } catch { this.useCountSuffix = false; }
    this.log(`Response-count suffix: ${this.useCountSuffix ? 'on' : 'off'}`);
  }

  _parseSupported(text, base) {
    // Multiple ECUs may answer (hybrids have several); union all bitmaps.
    for (const line of lines(text)) {
      const m = line.match(new RegExp('41' + hex2(base) + '([0-9A-F]{8})'));
      if (!m) continue;
      const bits = parseInt(m[1], 16) >>> 0;
      for (let i = 0; i < 32; i++) {
        if (bits & (1 << (31 - i))) this.supported.add(base + i + 1);
      }
    }
  }

  has(pid) { return this.supported.has(pid); }

  // Query a mode-01 PID; returns the data bytes array or null.
  async pid(pid, nBytes) {
    const cmd = '01' + hex2(pid) + (this.useCountSuffix ? ' 1' : '');
    let text;
    try { text = await this.send(cmd, 1500); } catch (e) {
      if (e.message === 'disconnected') throw e;
      return null;
    }
    const want = '41' + hex2(pid);
    for (const line of lines(text)) {
      const i = line.indexOf(want);
      if (i < 0) continue;
      const data = line.slice(i + 4, i + 4 + nBytes * 2);
      if (data.length < nBytes * 2) continue;
      const out = [];
      for (let k = 0; k < nBytes; k++) out.push(parseInt(data.substr(k * 2, 2), 16));
      return out;
    }
    return null;
  }
}

function hex2(n) { return n.toString(16).toUpperCase().padStart(2, '0'); }
function clean(t) { return t.replace(/\s+/g, ' ').trim(); }
function lines(t) {
  return t.split(/[\r\n]+/)
    .map(l => l.replace(/\s+/g, '').toUpperCase())
    .filter(l => l && !l.startsWith('SEARCHING'));
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

// --- PID decoders --------------------------------------------------------------
export const PIDS = {
  RPM: 0x0c,     // (256A+B)/4 rpm
  SPEED: 0x0d,   // A km/h
  MAF: 0x10,     // (256A+B)/100 g/s
  LAMBDA: 0x44,  // commanded equivalence ratio (lambda) = (256A+B)*2/65536
  SOC: 0x5b,     // hybrid battery remaining life, A*100/255 %
  FUEL_RATE: 0x5e, // (256A+B)/20 L/h
};

export const decode = {
  rpm: b => ((b[0] << 8) | b[1]) / 4,
  speed: b => b[0],
  maf: b => ((b[0] << 8) | b[1]) / 100,
  lambda: b => ((b[0] << 8) | b[1]) * 2 / 65536,
  soc: b => b[0] * 100 / 255,
  fuelRate: b => ((b[0] << 8) | b[1]) / 20,
};
