# Protocol — rssi-demo

Two parts: the **bridge serial format** (line-JSON over USB) that the page
reads, and the **20-byte payload** the TX node sends over ESP-NOW. Everything
the page needs is defined here.

## Link

- USB serial (native USB Serial/JTAG on the XIAO C3), **115200 baud, 8N1**.
- The bridge prints line-JSON and accepts a few one-line commands (below).
- Both boards pin **Wi-Fi channel 6** by starting an access point on it. The
  access point is not meant to be joined: it uses WPA2 with a random password
  generated at every boot and allows one station. If pinning fails a board
  prints a `warning: could not pin channel …` line (not JSON; the page logs it).

## Magic byte, node ID and the bridge's filter

Every frame starts with the kit's **magic byte** (default `0xA5`) and names
its sender in byte 2 (**node ID**, default 1). The Firmware tab writes both
into the `MAGIC = …` / `NODE_ID = …` lines of each file. The bridge passes on
only frames with its magic byte, its node ID (0 = any) and msg_type 0x20; the
rest are counted in `stats.ignored`. That keeps a neighbouring board from
pulling the RSSI average around. It is not security.

## Page → bridge commands

One per line:

```
MAGIC <0-255>     accept frames whose byte 0 is this
NODE <0-255>      ... and whose byte 2 is this; 0 = any node
CFG?              repeat the current settings (a `cfg` line)
```

A bridge that was already running when the page connects never sends its
`hello`, so the page sends `MAGIC` and `NODE` right after connecting.

## Bridge → page: line-JSON

One compact JSON object per line, newline-terminated. The page parses each line
and **ignores unknown `t` values and extra keys**. Partial lines are buffered
until the newline arrives; lines that aren't valid JSON are skipped.

### `hello` — once at startup
```json
{"t":"hello","role":"bridge","proto":2,"channel":6,"magic":165,"node":1}
```

### `cfg` — answer to MAGIC / NODE / CFG?
Same fields as `hello`, with `"t":"cfg"`.

### `stats` — every 2 s
```json
{"t":"stats","ignored":0,"overflow":0}
```
- `ignored` — frames that failed the filter (since boot).
- `overflow` — frames dropped because the bridge's receive buffer was full
  (`espnow.ESPNow.read_failure`). They show up as gaps, but they're not radio loss.

### `pkt` — one per received ESP-NOW packet
```json
{"t":"pkt","seq":1234,"mac":"7c9ebda10f20","rssi":-42,
 "len":20,"hex":"a501...","crc_ok":true,"ms":987654,
 "fields":{"node_id":1,"seq":1234,"uptime_ms":123400,"tx_dbm":8.0},"gap":0}
```
Only frames that pass the filter are sent.

- `seq` — sequence number from the payload.
- `mac` — sender MAC, hex, no separators.
- `rssi` — radio RSSI in **dBm**, from the ESP-NOW packet metadata.
- `len` / `hex` — payload length and the full raw payload as hex.
- `crc_ok` — did the payload's CRC32 check out.
- `ms` — the **bridge's** clock (ms since it booted) when the frame arrived.
- `gap` — packets missing since the last one (seq delta − 1), with no upper cap.
  0 when the seq did not go up (the TX rebooted and restarted at 0, or a frame
  repeated), after a `MAGIC`/`NODE` change, and on a frame that fails its CRC
  (its seq can't be trusted, so it doesn't move the count either). Logged in `packets.csv`; the
  page's success rate is counted by time, not from `gap`.
- `fields` — the decoded payload (below).

### `idle` — heartbeat when nothing arrives
```json
{"t":"idle","ms":987654}
```
Sent after ~750 ms of silence so the page can show **LINK LOST** instead of
freezing.

## Payload (20 bytes, little-endian, msg_type 0x20)

| Off | Len | Field        | Type | Notes                                   |
|-----|-----|--------------|------|-----------------------------------------|
| 0   | 1   | `magic`      | u8   | kit magic byte, default 0xA5            |
| 1   | 1   | `version`    | u8   | 0x01                                    |
| 2   | 1   | `node_id`    | u8   | sender id                               |
| 3   | 1   | `msg_type`   | u8   | 0x20 = rssi-demo                        |
| 4   | 4   | `seq`        | u32  | sequence number                         |
| 8   | 4   | `uptime_ms`  | u32  | ms since sender boot                    |
| 12  | 2   | `tx_dbm_x10` | s16  | tx power read back × 10 (80 = 8.0 dBm)  |
| 14  | 2   | `reserved`   | u16  | 0                                       |
| 16  | 4   | `crc32`      | u32  | CRC32 (zlib) of bytes 0..15             |

The bridge emits the decoded power as `fields.tx_dbm` (a float in dBm).

## What the page uses

- `obj.rssi` — received signal strength (dBm), straight from the ESP-NOW packet.
- `obj.seq` and arrival time — the page estimates the sender's rate from the
  sequence numbers (about 10/s) and reports success as packets received in the
  last 3 s ÷ packets sent in that time. Counting by time, not by arrivals,
  means a dead link reads 0 % instead of keeping its last value.
- `obj.gap` — packets missing since the last one; logged in `packets.csv`.
- `obj.fields.tx_dbm` — the sender’s current transmit power.

## TX power

The sender’s button steps `wifi.radio.tx_power` through `[2, 8, 14, 20]` dBm,
then **reads the value back** and sends whatever the radio accepted. That is
the configured maximum (`esp_wifi_get_max_tx_power`), not a measured output
power: the PHY may transmit below it at some data rates.
The ESP32-C3 accepts about 2–20 dBm (in 0.25 dB units); a value outside that is
refused, and CircuitPython ignores the refusal, so the power just doesn't
change. Before v0.3 the steps were `[-12, -4, 4, 10]` and the two lowest did
nothing.

## Checking it by hand

Plug in the bridge and open the page's serial log — the raw JSON lines stream
past. Or open any serial monitor at 115200 to read them directly.

## Installing (the Firmware tab)

Not part of the demo protocol — this is how the page gets `code.py` onto a
board. Same port, 115200 8N1 (the C3's USB-JTAG/serial ignores the rate).
It is CircuitPython's raw REPL, the exchange Thonny and mpremote use:

| step | page sends | expects |
|---|---|---|
| interrupt | `\r\x03\x03` (up to 4×, with `\r` and `\x02` fallbacks) | `>>> ` |
| enter raw | `\r\x01` | `raw REPL; CTRL-B to exit\r\n>` |
| exec | code in 128-byte chunks, 8 ms apart, then `\x04` | `OK` · stdout · `\x04` · stderr · `\x04` · `>` |
| exit raw | `\r\x02` | `>>> ` |
| soft reboot | `\x04` at the friendly prompt | boot output until the firmware announces itself (15 s max) |

The page sends `firmware/bridge/code.py` or `firmware/tx/code.py`, whichever
role was clicked, with its `MAGIC = …` and `NODE_ID = …` lines set to the
page's values. The write is `f=open('code.py','wb')`, then one
`f.write(b'…')` per 384-byte chunk, `f.close()`, then the board prints
`os.stat` size and `binascii.crc32` of the file read back in 512-byte pieces.
Both must match what was sent. After the reboot the page waits for the
bridge's `{"t":"hello"}` line, or the TX node's `tx node ready` line.

A bare board (no REPL answers) gets CircuitPython first through
`flasher/` — the ROM bootloader protocol, handled by esptool-js.
