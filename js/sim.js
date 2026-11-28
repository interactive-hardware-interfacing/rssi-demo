'use strict';

/*
 * sim.js — fake bridge for rssi-demo. Emits the bridge's line-JSON (proto 2).
 * Nobody is walking a board around, so the simulator slowly sweeps a
 * simulated distance out to ~25 m and back, with RSSI following a log-distance
 * path-loss model (n = 2.8, plus a few dB of jitter), and drops more packets
 * as the signal weakens, including stretches with no link at all. The
 * power-step button moves the whole curve, as the real TX's button does.
 *
 * The simulated TX was "installed" with the magic byte and node ID the page
 * had when the simulator started; change the filter afterwards and the
 * bridge ignores it, as real hardware would.
 */

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, i) => {
  let c = i; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0;
});
function crc32(bytes) { let c = 0xffffffff; for (const b of bytes) c = CRC_TABLE[(c ^ b) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }

const POWER_STEPS = [2.0, 8.0, 14.0, 20.0];   // inside what the C3 accepts, like the firmware

function buildPayload(magic, node, seq, txDbm) {
  const b = new Uint8Array(20), dv = new DataView(b.buffer);
  b[0] = magic; b[1] = 1; b[2] = node; b[3] = 0x20;
  dv.setUint32(4, seq >>> 0, true);
  dv.setUint32(8, (seq * 100) >>> 0, true);
  dv.setInt16(12, Math.round(txDbm * 10), true);
  dv.setUint16(14, 0, true);
  dv.setUint32(16, crc32(b.subarray(0, 16)), true);
  return b;
}
const hex = b => Array.from(b, x => x.toString(16).padStart(2, '0')).join('');

export class SimBridge {
  constructor({ magic = 0xa5, node = 1 } = {}) {
    this.onLine = () => {}; this.onRaw = () => {}; this.onClose = () => {}; this._t = null; this.connected = false;
    this.powerIdx = POWER_STEPS.length - 1;
    this.tx = { magic, node };              // what the simulated TX was installed with
    this.magic = magic; this.node = node;   // the bridge's filter
    this.ignored = 0;
  }

  async connect() {
    this.connected = true; this.seq = 0; this.lastSeq = null; this.phase = 0;
    this._emit(this._cfg('hello'));
    this._t = setInterval(() => this._tick(), 100); // 10 Hz like the TX node
    this._s = setInterval(() => this._emit({ t: 'stats', ignored: this.ignored, overflow: 0 }), 2000);
    return true;
  }
  _cfg(t) { return { t, role: 'bridge', proto: 2, channel: 6, magic: this.magic, node: this.node, simulated: true }; }
  _emit(o) { if (!this.connected) return; this.onRaw(JSON.stringify(o) + '\n'); this.onLine(o); }

  stepPower() { this.powerIdx = (this.powerIdx + 1) % POWER_STEPS.length; }

  _tick() {
    this.seq++;
    this.phase += 0.004;                                    // one walk out and back ≈ 2.5 min
    const txDbm = POWER_STEPS[this.powerIdx];
    const d = 1 + 24 * (0.5 - 0.5 * Math.cos(this.phase * 2 * Math.PI)) ;   // 1 → 25 → 1 m
    // log-distance path loss: −40 dBm at 1 m and 20 dBm TX, exponent 2.8, a few dB of jitter
    let rssi = -40 + (txDbm - 20) - 28 * Math.log10(d) + (Math.random() * 6 - 3);
    rssi = Math.round(Math.max(-100, Math.min(-15, rssi)));
    // Near the sensitivity floor packets start to go, and below about −92 dBm none arrive.
    const lossP = rssi < -92 ? 1 : Math.max(0.01, Math.min(0.95, (-78 - rssi) / 16));
    if (Math.random() < lossP) return;                 // dropped packet
    if (this.tx.magic !== this.magic || (this.node && this.tx.node !== this.node)) { this.ignored++; return; }
    let gap = 0;
    if (this.lastSeq !== null) gap = this.seq - this.lastSeq - 1;
    this.lastSeq = this.seq;
    const b = buildPayload(this.tx.magic, this.tx.node, this.seq, txDbm);
    this._emit({
      t: 'pkt', seq: this.seq, mac: '7c9ebda10f20', rssi,
      len: 20, hex: hex(b), crc_ok: true, ms: this.seq * 100,
      fields: { node_id: this.tx.node, seq: this.seq, uptime_ms: this.seq * 100, tx_dbm: txDbm }, gap,
    });
  }

  async send(text) {
    const line = text.trim();
    if (/^CFG\?$/i.test(line)) { this._emit(this._cfg('cfg')); return; }
    const m = /^(MAGIC|NODE)\s+(\S+)$/i.exec(line);
    if (!m) { this._emit({ t: 'error', msg: 'commands: MAGIC <0-255> | NODE <0-255> | CFG?' }); return; }
    const n = Number(m[2]);
    if (!Number.isInteger(n) || n < 0 || n > 255) { this._emit({ t: 'error', msg: 'value must be 0-255' }); return; }
    if (m[1].toUpperCase() === 'MAGIC') this.magic = n; else this.node = n;
    this.lastSeq = null;
    setTimeout(() => this._emit(this._cfg('cfg')), 15);
  }
  async disconnect() { this.connected = false; clearInterval(this._t); clearInterval(this._s); this._t = null; }
}
