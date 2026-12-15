# rssi-demo

A browser demo of wireless range: carry one Seeed XIAO ESP32-C3 away from
another and watch the signal strength fall and packets start to drop. Live RSSI
and success-rate gauges, a scrolling RSSI trace, and a chart of signal and loss
vs. distance you build by marking taped floor positions, with a fitted
path-loss exponent. Over Web Serial,
no install, no server.

**Live page:** <https://interactive-hardware-interfacing.github.io/rssi-demo/>
· **Try without hardware** runs the whole page against a built-in simulator.

Part of [Interactive Hardware Interfacing](https://interactive-hardware-interfacing.github.io/).
Self-contained — copies nothing from the other demos at runtime.

## What you see

- **RSSI** (dBm) and **success rate** over the last 3 seconds, plus the sender’s **TX power**.
  The success rate counts the packets that didn't arrive, so a dead link reads 0 %.
- **RSSI over time** — a scrolling trace as the sender moves; a red gap where nothing arrived
  for a quarter of a second (about two packets missed in a row).
- **Signal vs distance** — press *Mark distance* at each floor mark and hold still for 3 seconds.
  Numeric distances (`5`, `2.5 m`, `10 ft`, `30 cm`; a bare number is metres) get a real distance
  axis and a fitted path-loss exponent; a mark with nothing arriving is plotted as *no link*.
  Marks under 50 % success are drawn hollow and left out of the fit (only the strongest packets
  get through there, so their average reads high). Marks taken at different TX powers are shifted
  to the latest power before fitting.
- **Filter** — the magic byte and node ID the bridge accepts, so a neighbouring board can't pull
  the average around. The Firmware tab installs the boards with the same values.

## Hardware

Two XIAO ESP32-C3 boards with u.FL antennas:

- **Bridge** — plugged into the laptop; runs [`firmware/bridge/code.py`](firmware/bridge/code.py).
- **TX** — USB-bank powered, with a pushbutton on D1→GND; runs [`firmware/tx/code.py`](firmware/tx/code.py).

The button steps transmit power through 2, 8, 14 and 20 dBm (“turn up the
volume”); the ESP32-C3 accepts about 2–20 dBm. No wiring between the
boards — they talk over the air. See [`wiring/`](wiring/) and [`PROTOCOL.md`](PROTOCOL.md).

## Putting the firmware on the boards

The page does it. Open the **Firmware** tab, plug in a XIAO ESP32-C3, click
**Install bridge** or **Install TX**, pick the port. The page writes `code.py`
through CircuitPython's raw REPL over Web Serial (the C3 has no `CIRCUITPY`
drive, so this is the only USB path), verifies size and CRC32 on the board,
reboots it, and waits for the firmware to announce itself.

A board that has never run CircuitPython needs it installed once: download
the `.bin` for the XIAO ESP32-C3 from
[circuitpython.org](https://circuitpython.org/board/seeed_xiao_esp32c3/),
pick it on the Firmware tab, click **Flash CircuitPython**. That path uses
[esptool-js](https://github.com/espressif/esptool-js), kept in
[`flasher/`](flasher/) under its own licence.

## What's in the repo

| Path | What it is |
|---|---|
| `index.html`, `css/`, `js/app.js` | The page: instrument, plus Hardware / Firmware / About views (`js/views.js`). |
| `js/bridge.js`, `js/sim.js` | Web Serial reader for the bridge's line-JSON, and a simulator that walks a fake sender away. |
| `js/install.js`, `js/device/` | The Firmware tab: CircuitPython raw REPL over Web Serial (write, verify, reboot). |
| `flasher/` | CircuitPython flashing for a bare board (esptool-js). Apache-2.0, see `LICENSES.md`. |
| `firmware/bridge/code.py`, `firmware/tx/code.py` | One CircuitPython file per role. |
| `tests/`, `.github/workflows/check.yml` | Automated checks; see [Checks](#checks). |
| `fonts/`, `favicon.svg` | Self-hosted fonts (OFL-1.1, see `LICENSES.md`) and the tab icon. |
| `PROTOCOL.md`, `wiring/` | The serial contract and the hookup. |

## Logging data

The **Data logging** panel records while connected (simulator included) and
hands over one `.zip`: `packets.csv` (every packet: seq, RSSI, gap, TX
power, CRC; a packet that fails its CRC is logged with `crc_ok` 0 and counted
as lost), `distance.csv` (every *Mark distance*: avg RSSI, success rate,
counts), and `marks.csv` (labelled events from the **Mark** box — "antenna
off", "door closed"). Nothing touches disk until you click Download; closing
the tab with data that was never downloaded asks first.

**Walk test** marks a distance automatically every 5–20 s and bumps the
label by a fixed step (keeping its unit), so one person can pace the hallway
alone. A manual *Mark distance* leaves the label as typed. The
**free-space path-loss curve** (−20·log₁₀ d, through the closest mark used
in the fit) is drawn over the marks; the gap between it and the measurements
is the room.

**Presenter** (or press `P`) hides the log and settings and enlarges the
charts and numbers for a projector. `Esc` leaves it; the choice is remembered.

**Serial permissions.** Disconnecting (or finishing an install) also *forgets*
the port, revoking this site's Web Serial permission for it. Every repo's page
on `interactive-hardware-interfacing.github.io` shares one origin, so a kept
grant would let any of them reopen the board without asking.

## Run locally

```
python -m http.server 8000
```

then open <http://localhost:8000/>. Web Serial needs HTTPS or localhost; ES
modules won’t load from `file://`.

## Checks

`.github/workflows/check.yml` runs on every push and pull request, and the
Pages deploy (`pages.yml`) only publishes a commit on `main` after these checks
pass on it. Workflow actions are pinned to commit SHAs and Playwright to a
version. None of it needs a board:

| check | runs |
|---|---|
| page files | `node tests/check_imports.mjs`: every module parses, every relative import exists, every `$('#id')` is in `index.html`, every stylesheet and font file is in the repo, nothing loads from another site (no `http(s)://` string in any module under `js/` or `flasher/`, vendored bundle aside) |
| firmware | `python tests/firmware_test.py`: the bridge and TX firmware run together against a simulated ESP-NOW radio (`tests/airsim.py`, CircuitPython modules mocked) and the test checks what the bridge prints: one power step per press through 2/8/14/20 dBm, the node filter, the idle heartbeat |
| page | `python tests/page_test.py`: opens the page in headless Chrome, runs the simulator and clicks through it; fails on any script or console error or any request to another site (`pip install playwright` to run it yourself) |

The hardware test is still you and the boards.

## Browser support

Chrome or Edge on a laptop/desktop. The simulator works anywhere.

## License

GPL-2.0 (see [`LICENSE`](LICENSE)), except `flasher/`, which is Apache-2.0
because it bundles esptool-js — see [`LICENSES.md`](LICENSES.md).
Maintained by [LC Linkous](https://github.com/LC-Linkous).
