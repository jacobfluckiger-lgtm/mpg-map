// Turns raw OBD readings into {speed, fuel-rate} samples. Also contains a simulator source.
import { PIDS, decode } from './obd.js';

const L_PER_GAL = 3.785411784;
// E10 pump gasoline: stoichiometric AFR ~14.1, density ~745 g/L (~2820 g/gal).
export const FUEL = { afr: 14.1, gPerGal: 2820 };

// MAF (g/s) + commanded lambda -> gallons/hour
export function mafToGph(maf, lambda) {
  let lam = lambda ?? 1;
  if (lam >= 1.9) return 0;            // decel fuel cut-off reads near max lambda
  lam = Math.min(Math.max(lam, 0.7), 1.6);
  const fuelGps = maf / (FUEL.afr * lam);
  return fuelGps * 3600 / FUEL.gPerGal;
}

// Polls the ELM327 as fast as it answers and emits samples via onSample.
export class ObdSource {
  constructor(elm, log) {
    this.elm = elm;
    this.log = log;
    this.running = false;
    this.onSample = () => {};
    this.useLambda = true;
    this.mode = null;
    this.last = { rpm: null, soc: null };
  }

  start() {
    const e = this.elm;
    if (e.has(PIDS.FUEL_RATE)) this.mode = 'rate';
    else if (e.has(PIDS.MAF)) this.mode = 'maf';
    else this.mode = 'none';
    this.log(`Fuel method: ${{ rate: 'PID 5E engine fuel rate', maf: 'MAF + commanded lambda', none: 'NONE (no MAF or fuel-rate PID!)' }[this.mode]}`);
    this.running = true;
    this._loop();
  }

  stop() { this.running = false; }

  async _loop() {
    const e = this.elm;
    let cycle = 0;
    while (this.running && e.connected) {
      try {
        const sb = await e.pid(PIDS.SPEED, 1);
        let gph = null;
        if (this.mode === 'rate') {
          const b = await e.pid(PIDS.FUEL_RATE, 2);
          if (b) gph = decode.fuelRate(b) / L_PER_GAL;
        } else if (this.mode === 'maf') {
          const b = await e.pid(PIDS.MAF, 2);
          let lam = 1;
          if (this.useLambda && e.has(PIDS.LAMBDA)) {
            const lb = await e.pid(PIDS.LAMBDA, 2);
            if (lb) lam = decode.lambda(lb);
          }
          if (b) gph = mafToGph(decode.maf(b), lam);
        }
        // Slow-changing extras every 4th cycle
        if (cycle % 4 === 0) {
          if (e.has(PIDS.RPM)) {
            const rb = await e.pid(PIDS.RPM, 2);
            if (rb) this.last.rpm = decode.rpm(rb);
          }
          if (e.has(PIDS.SOC)) {
            const s = await e.pid(PIDS.SOC, 1);
            if (s) this.last.soc = decode.soc(s);
          }
        }
        // Hybrid: if the fuel PID didn't answer but the engine is known to be off, fuel is zero.
        if (gph == null && this.last.rpm === 0) gph = 0;
        if (sb) {
          this.onSample({
            t: performance.now(),
            speedKph: decode.speed(sb),
            gph,
            rpm: this.last.rpm,
            soc: this.last.soc,
          });
        }
      } catch (err) {
        if (err.message === 'disconnected') break;
        this.log(`Poll error: ${err.message}`);
        await new Promise(r => setTimeout(r, 500));
      }
      cycle++;
    }
    this.running = false;
  }
}

// Simulated drive: a loop around a rectangle near `center`, with hybrid-like behaviour
// (engine off at low load / decel, heavier fuel on the "uphill" leg).
export class SimSource {
  constructor(center) {
    this.center = center;
    this.running = false;
    this.onSample = () => {};
    this.onPosition = () => {};
    this.s = 0;               // distance along loop, m
    this.speed = 0;           // m/s
    this.soc = 55;
  }

  start() {
    this.running = true;
    const { lat, lng } = this.center;
    const dLat = 0.006, dLng = 0.009;
    this.path = [
      [lat - dLat, lng - dLng], [lat - dLat, lng + dLng],
      [lat + dLat, lng + dLng], [lat + dLat, lng - dLng],
      [lat - dLat, lng - dLng],
    ];
    this.legs = [];
    let acc = 0;
    for (let i = 0; i < 4; i++) {
      const len = distM(this.path[i], this.path[i + 1]);
      this.legs.push({ a: this.path[i], b: this.path[i + 1], start: acc, len });
      acc += len;
    }
    this.total = acc;
    this.lastT = performance.now();
    this.timer = setInterval(() => this._tick(), 250);
  }

  stop() { this.running = false; clearInterval(this.timer); }

  _tick() {
    const now = performance.now();
    const dt = (now - this.lastT) / 1000 * 6; // 6x speed-up
    this.lastT = now;
    const pos = this.s % this.total;
    const leg = this.legs.find(l => pos >= l.start && pos < l.start + l.len) || this.legs[0];
    const f = (pos - leg.start) / leg.len;
    const legIdx = this.legs.indexOf(leg);
    // target speed: leg 1 is a "highway", others suburban with a stop near the end of each leg
    let target = legIdx === 1 ? 29 : 16;
    if (f > 0.9) target = 0;
    const prev = this.speed;
    this.speed += Math.sign(target - this.speed) * Math.min(Math.abs(target - this.speed), 2.5 * dt);
    // At the end of a leg: wait ~20 sim-seconds at the "light", then jump onto the next leg.
    if (f > 0.9 && this.speed < 0.3) {
      this.stopT = (this.stopT || 0) + dt;
      if (this.stopT > 20) { this.stopT = 0; this.s = leg.start + leg.len + 1; }
    }
    const accel = (this.speed - prev) / Math.max(dt, 1e-3);
    this.s += this.speed * dt;

    // crude hybrid fuel model
    const grade = legIdx === 2 ? 0.04 : legIdx === 0 ? -0.03 : 0;
    const powerKw = Math.max(0, (1800 * (accel + 9.81 * grade) * this.speed + 0.5 * 1.2 * 0.9 * 3 * this.speed ** 3 + 150 * this.speed) / 1000);
    let gph;
    let rpm;
    if (powerKw < 3.5 && this.speed < 15 && this.soc > 40) {
      gph = 0; rpm = 0; this.soc -= powerKw * dt * 0.002;
    } else if (powerKw <= 0.5) {
      gph = 0; rpm = 0; this.soc = Math.min(70, this.soc + 0.01 * dt);
    } else {
      gph = 0.18 + powerKw * 0.075 + (Math.random() - 0.5) * 0.05;
      rpm = 1200 + powerKw * 40;
      this.soc = Math.min(70, this.soc + 0.003 * dt);
    }
    const lat = leg.a[0] + (leg.b[0] - leg.a[0]) * f + (Math.random() - 0.5) * 0.00003;
    const lng = leg.a[1] + (leg.b[1] - leg.a[1]) * f + (Math.random() - 0.5) * 0.00003;
    const heading = (Math.atan2((leg.b[1] - leg.a[1]) * Math.cos(lat * Math.PI / 180), leg.b[0] - leg.a[0]) * 180 / Math.PI + 360) % 360;
    // Sample timestamps are compressed by the 4x speed-up so integration matches the motion.
    this._simT = (this._simT ?? now) + dt * 1000;
    this.onPosition({ lat, lng, accuracy: 5, heading, speed: this.speed, t: this._simT });
    this.onSample({ t: this._simT, speedKph: this.speed * 3.6, gph, rpm, soc: this.soc });
  }
}

export function distM(a, b) {
  const R = 6371000, toR = Math.PI / 180;
  const dLat = (b[0] - a[0]) * toR, dLng = (b[1] - a[1]) * toR;
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(a[0] * toR) * Math.cos(b[0] * toR) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
}
