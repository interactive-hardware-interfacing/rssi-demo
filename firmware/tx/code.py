# code.py — TX node for rssi-demo
#
# Runs on a XIAO ESP32-C3 in CircuitPython. Broadcasts sequenced ESP-NOW
# packets at a steady rate so the bridge can measure received-signal strength
# and packet loss as a volunteer carries this board away from the bridge.
#
# A button (D1 -> GND) steps the transmit power through a short list — the
# "turn up the volume" control. We SET wifi.radio.tx_power, then READ IT BACK
# and send what the radio reports. That is the configured maximum the radio
# accepted (esp_wifi_get_max_tx_power), not a measured output power.
#
# Timing uses integer milliseconds from time.monotonic_ns(): time.monotonic()
# is a 32-bit float on CircuitPython and loses millisecond precision after a
# few hours of uptime.
#
# Struct format strings must not contain spaces: CircuitPython reads a space
# as a type code and raises "bad typecode" (CPython ignores it).
#
# The ESP32-C3's Wi-Fi radio accepts roughly 2 to 20 dBm; a value outside that
# is refused (and CircuitPython ignores the refusal), so every step here is
# inside it. 6 dB apart is a factor of 4 in power: enough to see on the page.
#
# Payload (20 bytes, little-endian), msg_type 0x20:
#   off 0  1B  magic     MAGIC (0xA5 unless the Firmware tab set another)
#   off 1  1B  version   0x01
#   off 2  1B  node_id   NODE_ID
#   off 3  1B  msg_type  0x20
#   off 4  4B  seq       u32
#   off 8  4B  uptime_ms u32
#   off 12 2B  tx_dbm_x10 s16  configured tx power read back * 10 (80 = 8.0 dBm)
#   off 14 2B  reserved  u16   (0)
#   off 16 4B  crc32     u32   CRC32 of bytes 0..15

import os
import time
import struct
import binascii
import board
import digitalio
import wifi
import espnow

MAGIC = 0xA5                       # first byte of every frame; the Firmware tab sets this
NODE_ID = 1                        # this sender's id; the Firmware tab sets this
MSG_TYPE = 0x20
BROADCAST = b"\xff\xff\xff\xff\xff\xff"
CHANNEL = 6
RATE_HZ = 10                       # steady 10 packets/sec; the page assumes about this
PERIOD_MS = 1000 // RATE_HZ
DEBOUNCE_MS = 30

# Target power steps in dBm, all inside what the C3 accepts (2-20 dBm).
# We report back the value the radio accepted (read back from wifi.radio.tx_power).
POWER_STEPS = [2.0, 8.0, 14.0, 20.0]
power_idx = len(POWER_STEPS) - 1   # start at the top ("loud")

# The access point only pins the radio to CHANNEL; nobody is meant to join it.
# A random WPA2 password (new every boot) and one station slot keep it closed.
AP_PASSWORD = binascii.hexlify(os.urandom(8)).decode()

wifi.radio.enabled = True
try:
    wifi.radio.start_ap(ssid="rssi-demo-tx", password=AP_PASSWORD, channel=CHANNEL, max_connections=1)
except Exception as ex:
    print("warning: could not pin channel", CHANNEL, "-", ex)

def apply_power(idx):
    try:
        wifi.radio.tx_power = POWER_STEPS[idx]
    except Exception as ex:
        print("tx_power set warning:", ex)
    try:
        return float(wifi.radio.tx_power)
    except Exception:
        return POWER_STEPS[idx]

actual_dbm = apply_power(power_idx)
print("tx node ready, magic 0x%02X node %d, power ~ %s dBm" % (MAGIC, NODE_ID, actual_dbm))

# Button on D1 with internal pull-up; press = connect to GND.
button = digitalio.DigitalInOut(board.D1)
button.direction = digitalio.Direction.INPUT
button.pull = digitalio.Pull.UP

def ms():
    return time.monotonic_ns() // 1_000_000

was_down = False
down_since = 0

e = espnow.ESPNow()
peer = espnow.Peer(mac=BROADCAST, channel=CHANNEL)
e.peers.append(peer)

seq = 0
next_send = ms()

while True:
    # Step power once per press: on release, after at least 30 ms held. Contact
    # bounce on either edge lasts a few ms and can't produce a second step.
    now = ms()
    down = not button.value
    if down and not was_down:
        down_since = now
    if not down and was_down and now - down_since > DEBOUNCE_MS:
        power_idx = (power_idx + 1) % len(POWER_STEPS)
        actual_dbm = apply_power(power_idx)
        print("power step ->", actual_dbm, "dBm")
    was_down = down

    if now >= next_send:
        # max(): after a stall, carry on at the normal rate instead of bursting to catch up.
        next_send = max(next_send + PERIOD_MS, now)
        uptime_ms = now & 0xFFFFFFFF
        tx_x10 = int(round(actual_dbm * 10))
        body = struct.pack("<BBBBIIhH", MAGIC & 0xFF, 0x01, NODE_ID & 0xFF, MSG_TYPE,
                           seq & 0xFFFFFFFF, uptime_ms, tx_x10, 0)  # 16 bytes
        crc = binascii.crc32(body) & 0xFFFFFFFF
        packet = body + struct.pack("<I", crc)                     # 20 bytes
        try:
            e.send(packet, peer)
        except Exception as ex:
            print("send error:", ex)
        seq += 1
    else:
        time.sleep(0.003)
