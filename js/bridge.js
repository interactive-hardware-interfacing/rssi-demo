'use strict';

/*
 * bridge.js — Web Serial reader for the bridge's line-JSON format.
 *
 * The bridge node prints one compact JSON object per line over USB serial at
 * 115200 baud. This reader opens the port, splits on newlines, parses each
 * line, and calls onLine(obj). It tolerates partial lines and junk. Payload
 * decoding happens on the page, not here.
 *
 * Line types (see PROTOCOL.md): {"t":"hello",...} {"t":"pkt",...} {"t":"idle",...}
 */

export class Bridge {
  constructor({ baudRate = 115200 } = {}) {
    this.baudRate = baudRate;
    this.port = null; this.reader = null; this.writer = null;
    this.keepReading = false;
    this.onLine = () => {};
    this.onRaw = () => {};      // raw text, for the serial log
    this.onClose = () => {};
  }

  get connected() { return !!this.port; }

  async connect() {
    if (!navigator.serial) throw new Error('This browser has no Web Serial. Use Chrome or Edge on a laptop or desktop.');
    if (!isSecureContext) throw new Error('Serve this page over HTTPS or localhost.');
    const port = await navigator.serial.requestPort();
    await port.open({ baudRate: this.baudRate, bufferSize: 65536 });
    this.port = port;
    this.writer = port.writable?.getWriter() ?? null;
    this.keepReading = true;
    this._loop = this._readLoop(); // runs in background; disconnect() waits for it
    return true;
  }

  async _readLoop() {
    const decoder = new TextDecoder();
    let buf = '';
    try {
      while (this.keepReading && this.port?.readable) {
        this.reader = this.port.readable.getReader();
        try {
          for (;;) {
            const { value, done } = await this.reader.read();
            // done with keepReading still set: we didn't cancel, so the port ended
            // its stream (some USB bridges do this on unplug instead of erroring).
            // Treat it like a read error so the page hears about it.
            if (done) { if (this.keepReading) throw new Error('the port closed its read stream'); break; }
            if (!value) continue;
            const text = decoder.decode(value, { stream: true });
            this.onRaw(text);
            buf += text;
            let nl;
            while ((nl = buf.indexOf('\n')) >= 0) {
              const line = buf.slice(0, nl).trim();
              buf = buf.slice(nl + 1);
              if (!line) continue;
              let obj;
              try { obj = JSON.parse(line); } catch { continue; } // skip junk/partials
              this.onLine(obj);
            }
            if (buf.length > 1 << 20) buf = buf.slice(-65536); // runaway guard
          }
        } finally {
          try { this.reader.releaseLock(); } catch {}
          this.reader = null;
        }
      }
    } catch (e) {
      // A read error (board unplugged, buffer overrun) ends the session. Close the
      // port here too, or the next Connect to the same board fails with "already open".
      if (this.keepReading) {
        this.keepReading = false;
        await this._closePort();
        this.onClose(e);
      }
    }
  }

  async _closePort() {
    try { this.writer?.releaseLock(); } catch {}
    this.writer = null;
    try { await this.port?.close(); } catch {}
    // Revoke this site's permission for the port. Web Serial grants are per
    // origin, and every repo's page on this github.io host shares the origin;
    // forgetting the port stops another page there from reopening the board
    // without asking. Connect always shows the chooser anyway.
    try { await this.port?.forget?.(); } catch {}
    this.port = null;
  }

  async send(text) {
    if (!this.writer) return;
    await this.writer.write(new TextEncoder().encode(text.endsWith('\n') ? text : text + '\n'));
  }

  async disconnect() {
    this.keepReading = false;
    try { await this.reader?.cancel(); } catch {}
    // Wait for the read loop to release its lock: port.close() refuses while the
    // readable stream is still locked, which would leave the port open.
    try { await this._loop; } catch {}
    await this._closePort();
  }
}

// rssi-demo doesn't draw a hex dump, so no field map is needed here. The page
// uses obj.rssi, obj.gap and obj.fields.tx_dbm directly. (Payload layout is in
// PROTOCOL.md; msg_type 0x20.)
