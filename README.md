# MPG Map

A phone web app that reads live fuel data from a **Veepeak OBDCheck BLE** adapter. It paints a map with the
MPG you get on every ~17 m stretch of road, and keeps adding to it over weeks of driving.
It's built for a **2025 Ford Maverick Hybrid** but works with any OBD-II car that reports MAF or fuel rate.

## How it works

| Piece | What it does |
|---|---|
| `js/obd.js` | ELM327-over-Bluetooth-LE driver (Web Bluetooth). Initializes the adapter, detects supported PIDs. |
| `js/telemetry.js` | Polls speed + fuel at ~2–4 Hz. Fuel = PID `5E` (fuel rate) if supported, otherwise MAF (`10`) ÷ (14.1 × commanded lambda `44`). Also reads RPM (EV vs. engine) and hybrid battery % (`5B`). Includes a driving simulator. |
| `js/store.js` | Splits the world into ~17 m grid cells. Each cell totals **miles driven and gallons burned** in 8 heading buckets, and saves them in IndexedDB on the phone. |
| `js/maplayer.js` | Draws the cells on an OpenStreetMap base map, red (poor) → gold → blue (excellent). |
| `js/app.js` | UI, GPS, trip tracking, settings, export/import. |

**Averaging is distance-weighted.** A spot's MPG is *total miles ÷ total gallons* across all your passes, not
an average of MPG readings. This is the same way the truck's own trip computer averages.
A spot where the engine was off on every pass shows as **EV** (top of the color scale).

**Hybrid notes.** When the gas engine is off, fuel flow is 0, so that stretch counts as free miles. The
battery energy was paid for with gas somewhere else, such as on the climb before it. Over weeks this evens
out on the map, but single trips will show strong blue/red contrast. Fuel cut during deceleration
(lambda ≥ 1.9) also counts as zero fuel.

Tap any dot to see its overall MPG plus a per-direction breakdown. Uphill and downhill on the same road differ
a lot, and **Settings → Show direction** filters the whole map to one direction of travel.

## Running it on your iPhone

iOS Safari has no Bluetooth API, so the app runs in **Bluefy – Web BLE Browser** (free, App Store).

1. The files must be served over **HTTPS** (Web Bluetooth requires it). See *Hosting* below.
2. On the iPhone, install **Bluefy** and open the app's URL in it. Allow Location ("While Using") and Bluetooth.
3. Plug the Veepeak into the OBD port (under the dash, left of the steering column) and start the truck.
   **Don't** pair it in iOS Settings. The app connects to it directly.
4. Tap **Connect OBD**, then pick the adapter (usually named `VEEPEAK` or `OBDBLE`). The OBD pill turns green
   once the adapter has initialized, which can take 5–10 s the first time.
5. Mount the phone and drive. Keep the app on screen: Bluefy only runs while it's in front, and the app
   asks iOS to keep the screen awake. Tap **Stop** when parked, or just turn the truck off.

### Hosting (one-time)

Any static HTTPS host works, since the app is just these files with no build step. The easiest free options:

- **GitHub Pages**: push this folder to a GitHub repo, then Settings → Pages → deploy from `main` / root.
  URL: `https://<user>.github.io/<repo>/`.
- **Netlify Drop**: drag this folder onto <https://app.netlify.com/drop>.

Your driving data never leaves the phone. The host only serves the app's code.

### Testing on a PC

```powershell
python -m http.server 8765 --bind 127.0.0.1
```

Open <http://localhost:8765>, then **⚙ → Run simulator**. It drives a loop around the current map center at 6×
speed. Chrome/Edge on desktop also supports Web Bluetooth (localhost counts as secure), so with a Bluetooth
PC you can even connect to the real adapter from a laptop in the truck.

## Calibration

MAF-based fuel estimates are usually within ±5%. To tighten them:

1. Fill the tank and note the trips logged after that (⚙ → Recent trips).
2. At the next fill-up, add up those trips' gallons and compare them to the gallons the pump says it put in.
3. Set **Calibration × = pump gallons ÷ logged gallons**. This applies to new data from then on.

## Backups

Data lives in Bluefy's storage on the phone. Use **⚙ → Export backup** now and then and save the file to
iCloud Drive or Files. **Import backup** merges a file back in. You can also merge exports from two phones.
Deleting Bluefy or clearing its website data erases the map.

## Troubleshooting

⚙ → **Diagnostics log** shows every adapter command and reply. **Copy log** puts it on the clipboard so you can share it.

- *"No ELM327 serial service found"*: you picked the wrong Bluetooth device, or the adapter is paired in
  iOS Settings. Forget it there and try again.
- *Engine pill says "no fuel data"*: the truck didn't answer the MAF/fuel-rate PID. Check the log for the
  "Supported PIDs" line and the "Fuel method" line.
- *Stuck on "Connecting…" / OBD pill stays yellow*: Android's Bluetooth stack sometimes stalls on a
  connection step. The app now gives up on a stalled step after a few seconds and retries automatically
  (up to 3 times). You can also tap the button again to cancel. If every retry fails, unplug the
  adapter for ~10 s (or toggle phone Bluetooth off/on) to reset it. Also make sure no other phone
  (e.g. Bluefy on the iPhone) is still connected to it, since the adapter accepts only one connection.
- *Dots are sparse or missing*: GPS accuracy is worse than 35 m or the fix is stale. Check the GPS pill color.
