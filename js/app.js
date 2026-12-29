/* global L */
import { Elm327, errText } from './obd.js';
import { ObdSource, SimSource } from './telemetry.js';
import { Store, cellTotals, mpgOf, DIR_NAMES } from './store.js';
import { CellLayer, mpgColor, legendGradient } from './maplayer.js';

const $ = id => document.getElementById(id);
const M_PER_MI = 1609.344;

// ---- settings ---------------------------------------------------------------------
const DEFAULTS = { min: 20, max: 60, calib: 1.0, useLambda: true, includeIdle: true, basemap: 'light', dir: '' };
const settings = { ...DEFAULTS, ...JSON.parse(localStorage.getItem('mpgmap.settings') || '{}') };
const saveSettings = () => localStorage.setItem('mpgmap.settings', JSON.stringify(settings));

// ---- logging ----------------------------------------------------------------------
const logLines = [];
function log(msg) {
  const line = `${new Date().toLocaleTimeString()} ${msg}`;
  logLines.push(line);
  if (logLines.length > 400) logLines.shift();
  $('log').textContent = logLines.join('\n');
  console.log(line);
}
function toast(msg, ms = 3000) {
  const t = $('toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toast._t); toast._t = setTimeout(() => { t.hidden = true; }, ms);
}

// ---- map --------------------------------------------------------------------------
const view = JSON.parse(localStorage.getItem('mpgmap.view') || 'null');
const map = L.map('map', { zoomControl: false, attributionControl: true })
  .setView(view ? [view.lat, view.lng] : [39.5, -98.35], view ? view.z : 4);
const ATTR = '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors';
L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: ATTR }).addTo(map);
const applyBasemap = () => document.body.classList.toggle('dark-map', settings.basemap === 'dark');
applyBasemap();
map.on('moveend', () => {
  const c = map.getCenter();
  localStorage.setItem('mpgmap.view', JSON.stringify({ lat: c.lat, lng: c.lng, z: map.getZoom() }));
});

const store = new Store();
const layerOpts = { min: settings.min, max: settings.max, dir: settings.dir === '' ? null : +settings.dir };
const cellLayer = new CellLayer(store, layerOpts);
const me = L.circleMarker([0, 0], { radius: 8, color: '#fff', weight: 3, fillColor: '#2563eb', fillOpacity: 1 });

let follow = true;
map.on('dragstart', () => setFollow(false));
function setFollow(on) { follow = on; $('btn-follow').classList.toggle('on', on); if (on && fix) map.panTo([fix.lat, fix.lng]); }

map.on('click', e => {
  const c = cellLayer.cellAt(e.latlng);
  if (!c) return;
  const all = cellTotals(c);
  let rows = '';
  c.b.forEach((x, i) => {
    if (x[0] <= 0 && x[1] <= 0) return;
    const t = cellTotals(c, i);
    rows += `<tr><td>${DIR_NAMES[i]}-bound</td><td><b>${fmtMpg(mpgOf(t.miles, t.gal))}</b></td><td>${(t.miles * 5280).toFixed(0)} ft</td></tr>`;
  });
  L.popup().setLatLng([c.lat, c.lng]).setContent(
    `<b>${fmtMpg(mpgOf(all.miles, all.gal))} mpg</b> overall<br>` +
    `<small>${(all.miles * 5280).toFixed(0)} ft driven · ${(all.gal * 128).toFixed(2)} fl oz fuel · ${c.n} samples</small>` +
    `<table>${rows}</table>`).openOn(map);
});

// ---- trip / sampling state --------------------------------------------------------
let fix = null;          // latest GPS fix {lat,lng,accuracy,heading,t}
let prevFix = null;
let prevSample = null;
let trip = null;
let windowBuf = [];      // [{t, d, f}] for the short rolling average
let source = null;
let elm = null;
let wakeLock = null;
let geoWatch = null;
let dirtySinceDraw = false;
const GPS_MAX_AGE_MS = 4000;
const GPS_MAX_ACC_M = 35;

function newTrip(kind) {
  trip = { start: Date.now(), kind, distM: 0, gal: 0 };
  prevSample = null; windowBuf = [];
}

async function endTrip() {
  if (!trip) return;
  const t = trip; trip = null;
  await store.flush();
  if (t.distM > 160) {
    await store.addTrip({ start: t.start, end: Date.now(), kind: t.kind, miles: t.distM / M_PER_MI, gal: t.gal });
  }
  renderTrips();
}

function onPosition(p) {
  prevFix = fix;
  let heading = p.heading;
  if ((heading == null || Number.isNaN(heading) || (p.speed ?? 0) < 1.5) && prevFix) {
    const dy = p.lat - prevFix.lat, dx = (p.lng - prevFix.lng) * Math.cos(p.lat * Math.PI / 180);
    if (Math.hypot(dx, dy) * 111000 > 4) heading = (Math.atan2(dx, dy) * 180 / Math.PI + 360) % 360;
    else heading = prevFix.heading;
  }
  fix = { ...p, heading };
  me.setLatLng([p.lat, p.lng]);
  if (!map.hasLayer(me)) { me.addTo(map); map.setView([p.lat, p.lng], Math.max(map.getZoom(), 16)); }
  if (follow) map.panTo([p.lat, p.lng], { animate: true, duration: 0.5 });
  setPill('pill-gps', p.accuracy <= GPS_MAX_ACC_M ? 'ok' : 'warn');
}

function onSample(s) {
  if (!trip) return;
  updateLive(s);
  const prev = prevSample;
  prevSample = s;
  if (!prev || s.gph == null || prev.gph == null) return;
  const dt = (s.t - prev.t) / 1000;
  if (dt <= 0 || dt > 3) return;                       // gap: don't integrate across it
  const distM = (s.speedKph + prev.speedKph) / 2 / 3.6 * dt;
  const gal = (s.gph + prev.gph) / 2 * dt / 3600 * settings.calib;
  trip.distM += distM; trip.gal += gal;
  windowBuf.push({ t: s.t, d: distM, f: gal });
  while (windowBuf.length && s.t - windowBuf[0].t > 3000) windowBuf.shift();

  const fixOk = fix && (s.t - fix.t) < GPS_MAX_AGE_MS && fix.accuracy <= GPS_MAX_ACC_M;
  if (fixOk && (settings.includeIdle || s.speedKph > 1)) {
    // Dead-reckon from the last fix (GPS is ~1 Hz; OBD samples arrive 2-4x faster).
    let lat = fix.lat, lng = fix.lng;
    const ahead = Math.min((s.t - fix.t) / 1000, 2) * s.speedKph / 3.6;
    if (ahead > 0 && fix.heading != null && !Number.isNaN(fix.heading)) {
      const h = fix.heading * Math.PI / 180;
      lat += ahead * Math.cos(h) / 111320;
      lng += ahead * Math.sin(h) / (111320 * Math.cos(lat * Math.PI / 180));
    }
    store.add(lat, lng, fix.heading, distM, gal);
    dirtySinceDraw = true;
  }
  updateTripUi();
}

// ---- UI updates -------------------------------------------------------------------
function fmtMpg(m) {
  if (m == null) return '--';
  if (!Number.isFinite(m)) return 'EV';
  return m >= 99.5 ? '99+' : m.toFixed(m < 10 ? 1 : 0);
}
function setPill(id, state) { $(id).className = 'pill ' + (state || ''); }

function updateLive(s) {
  const mph = s.speedKph / 1.609344;
  $('speed').textContent = mph.toFixed(0);
  if (s.soc != null) $('soc').textContent = s.soc.toFixed(0);
  const engOn = s.rpm == null ? (s.gph > 0.02) : s.rpm > 0;
  $('eng-text').textContent = s.gph == null ? 'no fuel data' : engOn ? 'Engine' : 'EV';
  setPill('pill-eng', s.gph == null ? 'bad' : engOn ? 'warn' : 'ev');

  const d = windowBuf.reduce((a, x) => a + x.d, 0) / M_PER_MI;
  const f = windowBuf.reduce((a, x) => a + x.f, 0);
  let txt, mpg = null;
  if (mph < 1) { txt = f > 0 ? 'idle' : 'stop'; }
  else { mpg = mpgOf(d, f); txt = fmtMpg(mpg); }
  $('mpg-now').textContent = txt;
  $('mpg-unit').hidden = !(mpg != null && Number.isFinite(mpg));
  $('mpg-now-bar').style.background = mpg == null ? '#444' : mpgColor(mpg, settings.min, settings.max);
}

function updateTripUi() {
  const mi = trip.distM / M_PER_MI;
  $('trip-mi').textContent = mi.toFixed(1);
  $('mpg-trip').textContent = mi > 0.05 ? fmtMpg(mpgOf(mi, trip.gal)) : '--';
}

function applyLegend() {
  $('leg-bar').style.background = legendGradient();
  $('leg-min').textContent = settings.min;
  $('leg-max').textContent = settings.max + '+';
  layerOpts.min = settings.min; layerOpts.max = settings.max;
  layerOpts.dir = settings.dir === '' ? null : +settings.dir;
  cellLayer.redraw();
}

setInterval(() => { if (dirtySinceDraw) { dirtySinceDraw = false; cellLayer.redraw(); } }, 2000);
setInterval(() => store.flush().catch(e => log('Save failed: ' + e.message)), 15000);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) store.flush();
  else if (source) requestWakeLock();
});
window.addEventListener('pagehide', () => store.flush());

// ---- GPS --------------------------------------------------------------------------
function startGps() {
  if (geoWatch != null || !navigator.geolocation) return;
  geoWatch = navigator.geolocation.watchPosition(
    pos => onPosition({
      lat: pos.coords.latitude, lng: pos.coords.longitude, accuracy: pos.coords.accuracy,
      heading: pos.coords.heading, speed: pos.coords.speed, t: performance.now(),
    }),
    err => { setPill('pill-gps', 'bad'); log('GPS error: ' + err.message); },
    { enableHighAccuracy: true, maximumAge: 0, timeout: 15000 });
}
function stopGps() {
  if (geoWatch != null) navigator.geolocation.clearWatch(geoWatch);
  geoWatch = null;
  setPill('pill-gps', '');
}

async function requestWakeLock() {
  try { wakeLock = await navigator.wakeLock?.request('screen'); } catch { /* unsupported */ }
}

// ---- connect / stop ---------------------------------------------------------------
let connecting = false;
function setConnecting(on) {
  connecting = on;
  const b = $('btn-connect');
  b.textContent = on ? 'Connecting… tap to cancel' : 'Connect OBD';
  b.classList.toggle('primary', !on);
}

async function connectObd() {
  if (connecting) { log('Cancel requested'); elm?.cancel(); return; }
  if (!Elm327.available()) {
    toast('Bluetooth is not available in this browser. On iPhone, open this page in the Bluefy app.', 6000);
    log('navigator.bluetooth missing');
    return;
  }
  setConnecting(true);
  setPill('pill-obd', 'warn');
  startGps();
  const e = new Elm327(log);
  elm = e;
  e.onDisconnect = () => { setPill('pill-obd', 'bad'); toast('OBD adapter disconnected'); stopAll(); };
  try {
    await e.connect();
    if (elm !== e) throw new Error('Connection cancelled');
    setPill('pill-obd', 'ok');
    source = new ObdSource(e, log);
    source.useLambda = settings.useLambda;
    source.onSample = onSample;
    newTrip('obd');
    source.start();
    if (source.mode === 'none') toast('This vehicle does not report MAF or fuel rate; MPG unavailable.', 8000);
    requestWakeLock();
    showRunning(true);
  } catch (err) {
    const msg = errText(err);
    log('Connect failed: ' + msg);
    const hint = /chooser|cancel/i.test(msg) ? '' :
      ' Try: unplug the adapter for 10 s, or turn phone Bluetooth off and on.';
    toast('Connect failed: ' + msg + '.' + hint, 9000);
    setPill('pill-obd', /chooser|cancel/i.test(msg) ? '' : 'bad');
    e.onDisconnect = () => {};
    e.disconnect();
    if (elm === e) elm = null;
  } finally {
    setConnecting(false);
  }
}

function startSim() {
  closeSettings();
  stopGps();
  const sim = new SimSource(map.getCenter());
  sim.onSample = onSample;
  sim.onPosition = onPosition;
  source = sim;
  newTrip('sim');
  sim.start();
  setPill('pill-obd', 'warn'); $('pill-obd').lastChild.textContent = 'SIM';
  map.setZoom(Math.max(map.getZoom(), 15));
  showRunning(true);
  log('Simulator started');
}

async function stopAll() {
  source?.stop(); source = null;
  if (elm) { const e = elm; elm = null; e.onDisconnect = () => {}; e.disconnect(); }
  stopGps();
  wakeLock?.release?.().catch(() => {}); wakeLock = null;
  await endTrip();
  $('pill-obd').lastChild.textContent = 'OBD';
  setPill('pill-obd', '');
  showRunning(false);
  setPill('pill-eng', ''); $('eng-text').textContent = '—';
  cellLayer.redraw();
}

function showRunning(on) { $('btn-connect').hidden = on; $('btn-stop').hidden = !on; }

// ---- settings sheet ---------------------------------------------------------------
function openSettings() {
  $('set-min').value = settings.min; $('set-max').value = settings.max;
  $('set-calib').value = settings.calib; $('set-lambda').checked = settings.useLambda;
  $('set-idle').checked = settings.includeIdle; $('set-basemap').value = settings.basemap;
  $('set-dir').value = settings.dir;
  $('data-stats').textContent = `${store.cells.size.toLocaleString()} map cells stored.`;
  renderTrips();
  $('settings').hidden = false;
}
function closeSettings() { $('settings').hidden = true; }

async function renderTrips() {
  if (!store.db) return;
  const trips = (await store.trips()).sort((a, b) => b.start - a.start).slice(0, 15);
  $('trips').innerHTML = trips.length ? trips.map(t =>
    `<div><span>${new Date(t.start).toLocaleDateString()} ${new Date(t.start).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}${t.kind === 'sim' ? ' <span class="muted">(sim)</span>' : ''}</span>` +
    `<span>${t.miles.toFixed(1)} mi · ${t.gal.toFixed(3)} gal · <b>${fmtMpg(mpgOf(t.miles, t.gal))}</b> mpg</span></div>`).join('')
    : '<span class="muted">No trips yet.</span>';
}

function bindSetting(id, key, parse, after) {
  $(id).addEventListener('change', e => {
    const el = e.target;
    const v = parse(el.type === 'checkbox' ? el.checked : el.value);
    if (v === undefined || (typeof v === 'number' && !Number.isFinite(v))) return;
    settings[key] = v; saveSettings(); after?.();
  });
}
bindSetting('set-min', 'min', Number, applyLegend);
bindSetting('set-max', 'max', Number, applyLegend);
bindSetting('set-dir', 'dir', String, applyLegend);
bindSetting('set-calib', 'calib', Number);
bindSetting('set-lambda', 'useLambda', Boolean, () => { if (source instanceof ObdSource) source.useLambda = settings.useLambda; });
bindSetting('set-idle', 'includeIdle', Boolean);
bindSetting('set-basemap', 'basemap', String, applyBasemap);

$('btn-settings').onclick = openSettings;
$('btn-close').onclick = closeSettings;
$('settings').addEventListener('click', e => { if (e.target.id === 'settings') closeSettings(); });
$('btn-connect').onclick = connectObd;
$('btn-stop').onclick = stopAll;
$('btn-follow').onclick = () => setFollow(!follow);
$('btn-sim').onclick = startSim;
$('btn-copylog').onclick = () => navigator.clipboard?.writeText(logLines.join('\n')).then(() => toast('Log copied'));

$('btn-export').onclick = async () => {
  const blob = new Blob([await store.exportJson()], { type: 'application/json' });
  const name = `mpgmap-${new Date().toISOString().slice(0, 10)}.json`;
  const file = new File([blob], name, { type: 'application/json' });
  if (navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file], title: 'MPG Map backup' }); return; } catch { /* fall through */ }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
};
$('file-import').onchange = async e => {
  const f = e.target.files[0]; if (!f) return;
  try { const n = await store.importJson(await f.text()); toast(`Imported ${n} cells`); cellLayer.redraw(); openSettings(); }
  catch (err) { toast('Import failed: ' + err.message, 5000); }
  e.target.value = '';
};
$('btn-clear').onclick = async () => {
  if (!confirm('Erase ALL accumulated map data and trips? This cannot be undone. (Export a backup first.)')) return;
  await store.clearAll(); cellLayer.redraw(); openSettings(); toast('All data erased');
};

// ---- boot -------------------------------------------------------------------------
(async () => {
  setFollow(true);
  try {
    await store.open();
    log(`Loaded ${store.cells.size} cells`);
  } catch (e) { log('Storage error: ' + e.message); toast('Storage unavailable: ' + e.message, 6000); }
  cellLayer.addTo(map);
  applyLegend();
  log('Browser: ' + navigator.userAgent);
  if (!Elm327.available()) log('Web Bluetooth not available here (use Bluefy on iPhone). Simulator still works.');
  startGps(); // show position on the map right away
})();
