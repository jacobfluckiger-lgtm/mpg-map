// ELM327-over-BLE driver (Veepeak OBDCheck BLE and similar clones) using Web Bluetooth.
// Works in Bluefy on iOS, and in Chrome on Android/desktop.

// Known GATT services used by BLE ELM327 adapters. Veepeak uses FFF0 (notify FFF1, write FFF2);
// many clones use FFE0 (FFE1 for both). Characteristics are discovered by their properties.
const full = n => `0000${n.toString(16).padStart(4, '0')}-0000-1000-8000-00805f9b34fb`;
const SERVICES = [
  full(0xfff0),
  full(0xffe0),
  full(0x18f0),
  'e7810a71-73ae-499d-8c15-faa9aef0c3f2',
];

// Some browsers (Bluefy included) reject with plain strings or objects without .message.
export function errText(e) {
  if (e == null) return String(e);
  if (typeof e === 'string') return e;
  const parts = [e.name, e.message, e.code != null ? `code ${e.code}` : null].filter(Boolean);
  if (parts.length) return parts.join(': ');
  try { return JSON.stringify(e); } catch { return String(e); }
}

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

  // Run one connection step with a timeout. It also fails at once if the adapter drops or the
  // user cancels, so a stalled Bluetooth call can never leave the app stuck "connecting".
  async _step(name, fn, timeoutMs = 10000) {
    this.log(`→ ${name}`);
    let timer;
    const guards = [new Promise((_, rej) => {
      if (timeoutMs) timer = setTimeout(() => rej(new Error(`no response after ${timeoutMs / 1000} s`)), timeoutMs);
    })];
    if (this._abort) guards.push(this._abort);
    try { return await Promise.race([fn(), ...guards]); } catch (e) {
      const err = new Error(`${name} failed (${errText(e)})`);
      err.cause = e;
      throw err;
    } finally { clearTimeout(timer); }
  }

  _newAbort() {
    this._abort = new Promise((_, rej) => { this._abortReject = rej; });
    this._abort.catch(() => {});
  }

  // Stop a connection attempt in progress.
  cancel() {
    this.cancelled = true;
    this._abortReject?.(new Error('cancelled'));
    this.disconnect();
  }

  async connect(attempts = 3) {
    this.cancelled = false;
    this.ready = false;
    this._abort = null;
    this.device = await this._step('Choose Bluetooth device', () => navigator.bluetooth.requestDevice({
      acceptAllDevices: true,
      optionalServices: SERVICES,
    }), 0);
    this.log(`Selected: ${this.device.name || '(no name)'} id=${this.device.id}`);
    this.device.addEventListener('gattserverdisconnected', () => {
      this.log('Adapter disconnected');
      if (this.pending) { this.pending.reject(new Error('disconnected')); this.pending = null; }
      if (this.ready) { this.ready = false; this.onDisconnect(); }
      else this._abortReject?.(new Error('adapter disconnected'));
    });

    // Android's Bluetooth stack sometimes stalls on a GATT call (seen: subscribing to FFF1 hung for
    // 44 minutes). Drop the link and try again with the same device; no need to re-pick it.
    let lastErr;
    for (let i = 1; i <= attempts; i++) {
      if (this.cancelled) break;
      if (i > 1) this.log(`Retrying (attempt ${i} of ${attempts})…`);
      this._newAbort();
      try {
        await this._open();
        this.ready = true;
        return;
      } catch (e) {
        lastErr = e;
        this.log(`Attempt ${i} failed: ${errText(e)}`);
        this.disconnect();
        if (this.cancelled) break;
        await sleep(1500 * i);
      }
    }
    throw this.cancelled ? new Error('Connection cancelled') : lastErr;
  }

  async _open() {
    if (this.device.gatt.connected) { this.device.gatt.disconnect(); await sleep(500); }
    const server = await this._step('Open GATT connection', () => this.device.gatt.connect(), 15000);
    await sleep(600); // let Android finish its post-connect parameter negotiation

    // Find a service with a notify characteristic and a write characteristic.
    const pick = async svc => {
      const chars = await svc.getCharacteristics();
      this.log(`  service ${svc.uuid}: ` + chars.map(c => {
        const p = c.properties || {};
        return `${c.uuid.slice(4, 8)}[${['read', 'write', 'writeWithoutResponse', 'notify', 'indicate'].filter(k => p[k]).join(',')}]`;
      }).join(' '));
      // Rank candidates: known ELM327 serial UUIDs first; 0x29xx UUIDs are GATT *descriptor* IDs
      // that some adapters (e.g. Veepeak) wrongly also expose as characteristics, so try them last.
      const short = c => c.uuid.slice(4, 8).toLowerCase();
      const rank = (c, preferred) => {
        const i = preferred.indexOf(short(c));
        return i >= 0 ? i : short(c).startsWith('29') ? 100 : 50;
      };
      const rxs = chars.filter(c => c.properties?.notify || c.properties?.indicate)
        .sort((a, b) => rank(a, ['fff1', 'ffe1']) - rank(b, ['fff1', 'ffe1']));
      const txs = chars.filter(c => c.properties?.writeWithoutResponse || c.properties?.write)
        .sort((a, b) => rank(a, ['fff2', 'ffe1']) - rank(b, ['fff2', 'ffe1']));
      return rxs.length && txs.length ? { rxs, tx: txs[0] } : null;
    };
    let found = null;
    await this._step('Find serial service', async () => {
      for (const uuid of SERVICES) {
        let svc;
        try { svc = await server.getPrimaryService(uuid); } catch { continue; }
        found = await pick(svc);
        if (found) return;
      }
      // Fall back to listing every service the browser lets us see.
      let all = [];
      try { all = await server.getPrimaryServices(); } catch (e) { this.log(`  getPrimaryServices: ${errText(e)}`); }
      this.log(`  services visible: ${all.map(x => x.uuid).join(', ') || 'none'}`);
      for (const svc of all) { found = await pick(svc); if (found) return; }
      throw new Error('no service with notify + write characteristics');
    });
    this.tx = found.tx;
    // Only the best-ranked notify characteristic gets a timed attempt. If it stalls, the whole link
    // is suspect, so the step fails and connect() reconnects rather than poking the bogus 0x2902.
    await this._step('Enable notifications', async () => {
      let lastErr;
      for (const c of found.rxs) {
        try {
          await c.startNotifications();
          this.rx = c;
          this.log(`Using notify ${c.uuid.slice(4, 8)}, write ${this.tx.uuid.slice(4, 8)}`);
          return;
        } catch (e) {
          lastErr = e;
          this.log(`  notify on ${c.uuid.slice(4, 8)} failed: ${errText(e)}`);
          if (!this.device.gatt.connected) break;
        }
      }
      throw lastErr;
    }, 8000);
    if (!this._listening) {
      this._listening = new Set();
    }
    if (!this._listening.has(this.rx)) {
      this._listening.add(this.rx);
      this.rx.addEventListener('characteristicvaluechanged', e => this._onData(e.target.value));
    }
    this.buf = '';
    await this._step('Initialize ELM327', () => this._init(), 30000);
  }

  disconnect() {
    try { if (this.device?.gatt?.connected) this.device.gatt.disconnect(); } catch { /* ignore */ }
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
    this.supported = new Set();
    this.useCountSuffix = true;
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
