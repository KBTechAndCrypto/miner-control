# >_ Miner Control
### The free dashboard for home miners

**A read-only dashboard for AxeOS miners (Bitaxe, NerdQaxe, LuckyAxe, …) and your own ckpool / BTC or BCH node.**
Matrix-green look, German and English, installable as a phone app with push notifications, and no external Node.js libraries at all.

![Miner page](docs/images/miner.png)

> 🚀 **New here? No coding needed** – follow the [Quick start for beginners](docs/Quickstart_EN.md) (Windows, Linux, Raspberry Pi, Docker, CasaOS). 🇩🇪 [Schnellstart auf Deutsch](docs/Schnellstart_DE.md)

> 🇩🇪 Deutsche Kurzbeschreibung weiter unten, ausführliche Anleitung in [`docs/Anleitung_DE.md`](docs/Anleitung_DE.md).

## Features

- **All miners on one page**: hashrate (vs. target), power, J/TH, ASIC and VR temperatures, fans, best difficulty, shares, uptime, pools. Cards fold out for details.
- **Hashrate history** (1 h to 30 days) for every miner and the total.
- **Alerts** for temperature, low hashrate, offline, low input voltage, overheat and stalled fans, with adjustable limits and an event log.
- **Availability per miner**: uptime % for 24 h / 7 / 30 days, outages (offline or not hashing), longest outage and restarts – with a 2-minute grace after a restart.
- **LOG page**: all events of the last 30 days, filter by miner, kind and period, an hour-by-hour overview grid (click an hour to see what happened) and CSV download.
- **COOLING page**: timed test runs to compare cooling setups, with stability check, comparison table, chart and export.
- **DIAGNOSIS page**: every ASIC with its domains, records by itself when one fails (AxeOS with `hashrateMonitor`).
- **Pool connections**: which miner is on which pool, with ping and "connected for".
- **Works with Pool Control** (separate, optional program, not published yet): shows the real pool behind it.
- **Restart reason** in the LOG, with a filter for panic resets.
- **Support export**: one English text report for a support ticket – firmware, board, availability, restarts, hour map and log of the selected period – with IP and pool addresses removed on request.
- **Push notifications** to your phone: block found, new best difficulty, miner offline / back online, warnings, ckpool or node down.
- **POOL page** for your own **ckpool** (solo): pool hashrate, workers, best share vs. block, block chance, current reward, node status. The page only appears when a ckpool is found.
- **Network scan** finds AxeOS miners in your local network.
- **Electricity cost** per day and month in EUR or USD.
- **Widget view** (`/widget`) for phone widgets or small screens.
- **German / English** switch, **4 colour themes**, matrix rain on/off.
- **Read-only**: it never changes anything on your miners. Miner settings are opened directly in AxeOS.
- Runs with **Docker**, **CasaOS / Portainer**, **Linux** (systemd) and **Windows**. Only Node.js 18+ is needed, no `npm install`.

## Screenshots

| Miner details | Pool page (ckpool) |
|---|---|
| ![Miner details](docs/images/miner-details.png) | ![Pool page](docs/images/pool.png) |

| Phone (installed as app) | Settings |
|---|---|
| ![Phone](docs/images/mobile.png) | ![Settings](docs/images/settings.png) |

**Availability**

![Availability](docs/images/availability.png)

**LOG page** – hour grid and all entries of the last 30 days

![LOG page](docs/images/log.png)

**COOLING page** – compare cooling setups with timed test runs (demo data)

![Cooling page](docs/images/cooling.png)

Curves and temperatures of a real test: front open, without grille, with grille, with honeycomb grille

![Real cooling test](docs/images/cooling-test.png)

**DIAGNOSIS page** – every ASIC with its domains, live from a LuckyAxe B401

![Diagnosis page, live](docs/images/diagnosis-live.png)

A saved recording of a failed domain (demo data)

![Diagnosis page, recording](docs/images/diagnosis.png)

**Pool connections**

![Pool connections](docs/images/pool-connections.png)

The real pools behind Pool Control (separate, optional program, not published yet)

![Pools via Pool Control](docs/images/pool-control.png)

**Colour themes**: green, amber, cyan, purple

![Themes](docs/images/themes.png)

**Widget**

![Widget](docs/images/widget.png)

## Quick start

Download the newest release ZIP (or *Code → Download ZIP*) and unpack it. Then open `http://<server-ip>:18090`.

| Running on | How |
|---|---|
| **Docker** (Linux) | `cd docker && cp .env.example .env && docker compose up -d` |
| **CasaOS / Portainer** | copy the `app` folder to `/DATA/AppData/minerdash/app`, paste `casaos/docker-compose.yml` into a new stack |
| **Linux** without Docker | `./linux/start.sh`, or as a service: `sudo ./linux/install.sh` |
| **Windows** | install Node.js 18+, double-click `windows\start.bat` |

Add your miners under **Settings** (by IP, or use **Scan network**).

Full guide: [`docs/Guide_EN.md`](docs/Guide_EN.md) · [`docs/Anleitung_DE.md`](docs/Anleitung_DE.md)

## Folders

| Folder | Content |
|---|---|
| `app/` | the program (same for every platform) |
| `docker/` | Docker Compose with relative paths, optional Tailscale profile |
| `casaos/` | stack with absolute paths for CasaOS and the Portainer web editor |
| `linux/` | start script, systemd installer and unit |
| `windows/` | start script, autostart on/off |
| `docs/` | guides (DE/EN) and screenshots |

## Phone app and push notifications

The page can be installed as an app (PWA). Installing and push both need **HTTPS**. The easiest way is [Tailscale](https://tailscale.com) with `tailscale serve`, which keeps everything inside your private network. See the guide, chapter Tailscale.

- **Android** (Chrome): tested.
- **iPhone** (iOS 16.4+, installed through Safari): **not tested**, see guide chapter 14.

## ckpool and other pools

The MINER page works with **any pool**, because the data comes straight from the miners. The POOL page reads a local **ckpool** folder (read-only) and asks your node through the RPC login in `ckpool.conf`. Other pool software is not supported there. How to set your ckpool path: guide chapter 15.

## Security

- The settings have **no password**. Run it only in your home network or inside a VPN such as Tailscale.
- **Never** expose it to the internet: use `tailscale serve`, **not** `tailscale funnel`, and no port forwarding.
- The dashboard only reads: AxeOS `/api/system/info`, ckpool files, read-only node RPC calls and a public coin price.

## Not tested yet

Windows autostart, the systemd service on a real system, the Docker Tailscale profile, iPhone push. Feedback is welcome.

---

## 🇩🇪 Kurz auf Deutsch

**Miner Control** ist ein Dashboard nur zum Anschauen für AxeOS-Miner (Bitaxe, NerdQaxe, LuckyAxe, …) und einen eigenen ckpool / BCH-Node. Es zeigt alle Miner auf einer Seite mit Verlauf, Warnungen, Push-Meldungen aufs Handy, Verfügbarkeit pro Miner (Uptime), Seite LOG mit allen Einträgen der letzten 30 Tage, Stromkosten, Netzwerk-Scan, Widget, Deutsch/Englisch und vier Farben. Es läuft mit Docker, CasaOS/Portainer, Linux und Windows und braucht nur Node.js 18+.

- Anleitung: [`docs/Anleitung_DE.md`](docs/Anleitung_DE.md)
- Die Einstellungen haben **kein Passwort**: nur im Heimnetz oder per Tailscale (`serve`, nicht `funnel`) nutzen, nie ins Internet stellen.
- Die Seite POOL gibt es nur mit eigenem ckpool. Die Seite MINER funktioniert mit jedem Pool.

## FAQ

**Do I need to code?** No. Download, unzip, start – see the [Quick start](docs/Quickstart_EN.md).

**Does it run on my phone?** The program runs on a computer in your home network that stays on (PC, mini PC, server, Raspberry Pi). Your phone is the display – in the browser or installed as an app.

**Does it change anything on my miners?** No, it only reads. Miner settings stay in AxeOS.

**Is it free?** Yes, free and open source (GPL-3.0).

## Support

Miner Control is free and stays free. If it is useful to you and you want to say thanks, a small tip is welcome – no obligation:

| BTC | BCH |
|:---:|:---:|
| <img src="docs/images/donate-btc.png" width="160" alt="BTC donation QR code"> | <img src="docs/images/donate-bch.png" width="160" alt="BCH donation QR code"> |
| `bc1q34jw68wwt20qkn09swl23wa6amhma6jekuxk48` | `bitcoincash:qz9x4xc0089v2g9f2l78n2kgftumdjqtmyeuyms2wm` |

⭐ A star on GitHub or feedback in the Issues helps too!

## License

Copyright (C) 2026 Miner Control contributors

This program is free software: you can redistribute it and/or modify it under the terms of the **GNU General Public License** as published by the Free Software Foundation, either **version 3** of the License, or (at your option) any later version. It is distributed in the hope that it will be useful, but **without any warranty**. See [`LICENSE`](LICENSE).

Not affiliated with Bitaxe, AxeOS, ckpool or Tailscale.
