# code.py — BRIDGE node for rssi-demo
#
# Prints one JSON line per received ESP-NOW packet over USB serial, plus idle
# heartbeats (see PROTOCOL.md). The payload decoder pulls out the TX power
# the sender reported.
#
# It only passes on frames that start with MAGIC, come from node NODE_ID (0 =
# any) and carry msg_type 0x20. Everything else is counted in the `stats`
# line as ignored, so a neighbouring board can't pull the RSSI average around.
# The page sets the filter with:
#   MAGIC <0-255>
#   NODE <0-255>       0 = any node
#
# Struct format strings must not contain spaces: CircuitPython reads a space
# as a type code and raises "bad typecode" (CPython ignores it).
#
# Line format:
#   {"t":"hello","role":"bridge","proto":2,"channel":6,"magic":165,"node":1}
#   {"t":"pkt","seq":<u32>,"mac":"...","rssi":-42,"len":20,
#    "hex":"...","crc_ok":true,"ms":123,"fields":{"tx_dbm":20.0,...},"gap":0}
#   {"t":"cfg",...}  {"t":"idle","ms":123}  {"t":"stats","ignored":0,"overflow":0}

import os
import time
import struct
import binascii
import json
import sys
import supervisor
import wifi
import espnow

PROTO = 2
CHANNEL = 6
IDLE_MS = 750
MAGIC = 0xA5           # the Firmware tab sets this; MAGIC <n> changes it live
NODE_ID = 1            # node to accept, 0 = any; NODE <n> changes it live
MSG_TYPE = 0x20

# The access point only pins the radio to CHANNEL; nobody is meant to join it.
# A random WPA2 password (new every boot) and one station slot keep it closed.
AP_PASSWORD = binascii.hexlify(os.urandom(8)).decode()

wifi.radio.enabled = True
try:
    wifi.radio.start_ap(ssid="rssi-demo-br", password=AP_PASSWORD, channel=CHANNEL, max_connections=1)
except Exception as ex:
    print("warning: could not pin channel", CHANNEL, "-", ex)

e = espnow.ESPNow(buffer_size=2048)

def emit(obj):
    sys.stdout.write(json.dumps(obj, separators=(",", ":")))
    sys.stdout.write("\n")

def cfg(t="cfg"):
    emit({"t": t, "role": "bridge", "proto": PROTO, "channel": CHANNEL, "magic": MAGIC, "node": NODE_ID})

cfg("hello")

def decode(msg):
    """Fields and CRC check of an accepted frame, or None if it isn't one of ours."""
    if len(msg) != 20 or msg[0] != MAGIC or msg[3] != MSG_TYPE:
        return None, False
    if NODE_ID and msg[2] != NODE_ID:
        return None, False
    body, crc_rx = msg[:16], struct.unpack_from("<I", msg, 16)[0]
    crc_ok = (binascii.crc32(body) & 0xFFFFFFFF) == crc_rx
    magic, ver, node_id, msg_type, seq, uptime_ms, tx_x10, _res = struct.unpack_from("<BBBBIIhH", body, 0)
    fields = {"node_id": node_id, "seq": seq, "uptime_ms": uptime_ms, "tx_dbm": tx_x10 / 10.0}
    return fields, crc_ok

def command(line):
    global MAGIC, NODE_ID, last_seq
    parts = line.split()
    try:
        if len(parts) == 2 and parts[0].upper() in ("MAGIC", "NODE"):
            n = int(parts[1], 0)
            if not 0 <= n <= 255:
                raise ValueError
            if parts[0].upper() == "MAGIC":
                MAGIC = n
            else:
                NODE_ID = n
            last_seq = None          # a different sender: don't count a gap across it
            cfg()
        elif len(parts) == 1 and parts[0].upper() == "CFG?":
            cfg()
        else:
            emit({"t": "error", "msg": "commands: MAGIC <0-255> | NODE <0-255> | CFG?"})
    except ValueError:
        emit({"t": "error", "msg": "value must be 0-255"})

last_seq = None
last_rx = time.monotonic_ns() // 1_000_000
idle_sent = False
ignored = 0
STATS_MS = 2000
next_stats = last_rx + STATS_MS
line = ""

while True:
    now = time.monotonic_ns() // 1_000_000
    if e:
        p = e.read()
        if p is not None:
            msg = bytes(p.msg)
            fields, crc_ok = decode(msg)
            if fields is None:
                ignored += 1
            else:
                idle_sent = False
                last_rx = now
                seq = fields["seq"]
                # gap = packets missing since the last one. A seq at or below the
                # last one means the TX rebooted (seq restarts at 0) or a frame
                # was repeated: nothing can be said about loss, so gap = 0. Long
                # outages are counted in full; there is no cap.
                # A frame that fails its CRC has an untrustworthy seq: report it
                # with gap 0 and leave last_seq alone so the next good frame's
                # gap is still right.
                gap = 0
                if crc_ok:
                    if last_seq is not None and seq > last_seq:
                        gap = seq - last_seq - 1
                    last_seq = seq
                emit({
                    "t": "pkt", "seq": seq, "mac": binascii.hexlify(bytes(p.mac)).decode(),
                    "rssi": p.rssi, "len": len(msg), "hex": binascii.hexlify(msg).decode(),
                    "crc_ok": crc_ok, "ms": p.time, "fields": fields, "gap": gap,
                })

    if (now - last_rx) > IDLE_MS and not idle_sent:
        emit({"t": "idle", "ms": now})
        idle_sent = True
    if now >= next_stats:
        next_stats = now + STATS_MS
        emit({"t": "stats", "ignored": ignored, "overflow": e.read_failure})

    while supervisor.runtime.serial_bytes_available:
        c = sys.stdin.read(1)
        if c in "\r\n":
            if line.strip():
                command(line.strip())
            line = ""
        elif len(line) < 80:
            line += c
    if not e:
        time.sleep(0.002)
