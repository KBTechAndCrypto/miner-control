# Changelog

## 1.19.0 – 2026-12-31
Collects all changes since 1.11.4 (the versions in between were not published separately).

**New COOLING page: compare cooling setups**
- Timed test runs with a name and the room temperature, e.g. "front open" / "front with grille". 20 minutes per run, the last 10 are evaluated (both adjustable).
- Stability check: more than 1 °C drift in the evaluated part is shown as "not stable yet"; extend by 10 minutes or accept.
- A run becomes invalid, with the reason, when the miner restarts, goes offline, is paused, or when frequency, voltage or fan % change.
- Red warning, log entry and push from 75 °C (chip) or 85 °C (VR).
- Comparison table, chart with all runs, export as ZIP (report in German and English, raw data as CSV) without IP, pool and wallet addresses.
- Still read-only: nothing is changed on the miner. Guide: chapter 23.

**New DIAGNOSIS page: every ASIC with its domains**
- Shows where hashrate is missing, for miners that report these values (AxeOS with `hashrateMonitor`).
- Works like a dashcam: the last 10 minutes stay in memory. Only when a domain drops below half of the usual value for 3 minutes, a recording is saved (at most 24 hours, the last 20 are kept). Can also be started by hand. CSV export. Guide: chapter 22.

**Pool connections**
- New panel on the MINER page: one row per miner and pool with ping, shares and "connected for". Guide: chapter 21.
- Pool ping on the miner card, when the miner reports it.

**Works with Pool Control (optional)**
- Pool Control is a separate program that sits between miners and pools; it is not published yet and not part of this release. When it is running, Miner Control shows the real pool behind it on the miner card, in the pool connections and in the LOG, marked "via Pool Control".
- Still read-only: pools are switched in Pool Control only. Without it everything stays as before. Guide: chapter 24.

**Restart reason in the LOG**
- After a restart the LOG shows why the miner restarted (power, software, panic, watchdog, brownout, ...), when the firmware reports it, and which pool it is connected to afterwards.
- New LOG filter "Panic resets (n)" with the number for the chosen miner and period.

**Display**
- New app icon.
- Phone: the page buttons fit the screen width with all pages visible.
- Small hashrates are kept with more decimals in the history.
- Custom themes: several local themes can bring their own stylesheet.

**Updating:** `app/cool.js`, `app/diag.js` and `app/poolctl.js` are new. Copy the whole `app` folder, otherwise the program does not start. Settings and data are kept.

## 1.11.4 – 2026-12-13
Collects all changes since 1.7.1 (1.8.0 – 1.11.4 were not published separately).

**Two addresses per miner**
- Enter LAN and Wi-Fi of the same device in the IP field, separated by a comma. Miner Control tries the address that answered last, then the other one – the miner stays online when the cable fails and Wi-Fi takes over.
- The miner card shows the address in use ("2nd address" when it is the second one); "OPEN" links there.
- LOG notes when a miner switches to its second address and back (no push).
- Safety check: on the second address the same hostname must answer, otherwise it counts as not reachable.
- Network scan treats both addresses as known.
- Guide: new chapter 20.

**Shares total survives restarts**
- Overview tile "Shares": the total no longer drops when a miner restarts. AxeOS counts shares only since its last boot; Miner Control now keeps its own total per miner (also across dashboard restarts and while a miner is offline) and shows since when it counts. Large totals as K/M, exact number on hover.

**Push messages**
- The switch "new best difficulty / best share" could not be saved (it shared its id with the Best Share tile on the POOL page and was always stored as off). Fixed.
- All push message types are on by default now, including best share; each can still be switched off. Existing installations get the best-share switch turned on once.

**Display**
- VR temperature -1 ("no reading") is no longer shown as -1.0 °C.
- Status badges no longer wrap on narrow screens.

**Custom themes**
- Optional local themes: a folder `app/public/private/` (ignored by git) can add own themes with their own stylesheet. Without it nothing changes.
- Status badge texts and page names now come from the translation file; the CSV export always uses the normal texts.

## 1.7.1 – 2026-11-11
- POOL page: two new tiles "Pool Work" (accepted shares as sum of difficulty) and "Rejected" (share of rejected work in %, yellow from 2 %); pool tiles now 4 per row.
- POOL page, worker table: shares are shown short with 2 decimals (K / M / G / T, exact number on hover); the best column is now "Best Diff" and shows only the best share ("ever" removed – it is the same until the pool finds a block).

## 1.7.0 – 2026-11-11
- Support export on the LOG page: one English text report for the selected miner and period (firmware, board revision, current values, pools, availability, boot times, outages, hour map, log entries) with a preview that removes IP and pool addresses; wallet addresses are always removed. Copy or save as .txt. Idea from r/BitAxe – thanks!

## 1.6.0 – 2026-11-10
- Boot time after a restart: time until the miner hashes again, shown in the log ("hashing again after 48 s") and in the availability box (last and average, yellow when clearly slower than usual). Idea by BTC Ledger – thanks!
- Event Log / Pool Event Log: no inner scrollbar any more, they show the newest entries that fit plus a link to the LOG page with the matching filter.
- Miner pool changes in the log: fallback pool active / back on the main pool, dual-pool pool disconnected / back, pool address or mode changed (2 polls in a row needed). Fallback and lost pool are pushed as warnings. New LOG filter "Miner pool changes".
- LOG page: the hour grid fits the phone width without a scrollbar.
- Fix: LOG page could stay empty on slow mobile connections. Requests now time out after 15 s with a "Try again" button, show "loading …", ignore late answers and keep the saved miner filter.
- Fix: block chance on the POOL page was shown as an unformatted number of minutes (name clash with a new helper function in 1.5.0).

## 1.5.0 – 2026-11-09
- Availability per miner: uptime % for 24 h / 7 / 30 days, outages (offline / not hashing), longest outage, restarts, list of recent outages and restarts. Restarts are logged, not pushed. New file `app/uptime.js`. Idea by Rax Mining – thanks!
- New LOG page: all events of the last 30 days, filter by miner / kind / period, 30-day hour grid (click an hour to see its entries), CSV download. Event log kept for 30 days.
- 2-minute grace after a miner restart before "not hashing" counts as an outage; more robust restart detection.


## 1.4.2 – 2026-11-09
- Fix: push notifications for workers whose names differ only by a number (e.g. `Rental` / `Rental2`) were dropped by the cooldown. The cooldown now separates messages by name, only measured values are ignored.

## 1.4.1 – 2026-11-08
- Coin is detected from the node (Bitcoin Cash Node etc. → BCH, Bitcoin Core / Knots → BTC): correct price, label and address display for BTC ckpools. Fallback: `MC_COIN`.

## 1.4.0 – 2026-11-08
- Colour themes: green (default), amber, cyan, purple, chosen per device; widget accepts `?theme=`.

## 1.3.1 – 2026-11-08
- POOL page is hidden when no ckpool is found; settings show the searched folder.
- Guide: how to set the ckpool path on every platform.

## 1.3.0 – 2026-11-08
- Project split into platform folders: `docker/`, `casaos/`, `linux/`, `windows/`, `docs/`.
- README, `.gitignore`.

## 1.2.2 – 2026-11-08
- Notifications when ckpool stops / runs again and when the node is unreachable / reachable again.
- Every new best difficulty / best share now sends its own push message.
- Guide: iPhone push (untested).

## 1.2.0
- Network scan for AxeOS miners.
- Electricity cost per day and month in EUR or USD; coin price in the chosen currency.

## 1.1.0
- Interface switchable between German and English (also push texts and widget).
- Optional Tailscale (HTTPS) as a Docker Compose profile.
- Running without Docker: Linux (start script, systemd installer) and Windows (start script, autostart).

## 1.0.0
- First version: miner page, pool page for ckpool, alerts, event log, PWA, web push, widget.
