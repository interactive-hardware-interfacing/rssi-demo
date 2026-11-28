'use strict';

/*
 * app.js — rssi-demo UI.
 * Shows link strength as a volunteer walks the TX node away from the bridge:
 *  - a live RSSI readout and a success-rate gauge over the last few SECONDS
 *    (time-based, so a dead link reads 0 % instead of freezing)
 *  - a scrolling RSSI time series
 *  - "Mark distance": hold still at a taped floor mark and the page samples a
 *    fresh few seconds there, then plots average RSSI against distance with a
 *    path-loss fit. A mark with no packets is plotted as "no link".
 */

import { Bridge } from './bridge.js';
import { SimBridge } from './sim.js';
import { initViews } from './views.js';
import { initInstall } from './install.js';
import { initPresenter } from './presenter.js';
import { CaptureLogger, bindLogPanel } from './logger.js';
import { createIdent, hex2 } from './ident.js';

const $ = s => document.querySelector(s);
const logEl = $('#log');
function log(t) { logEl.textContent += t; if (logEl.textContent.length > 20000) logEl.textContent = logEl.textContent.slice(-15000); logEl.scrollTop = logEl.scrollHeight; }
function cssVar(n) { return getComputedStyle(document.documentElement).getPropertyValue(n).trim(); }

// Size a canvas bitmap to its on-screen size × devicePixelRatio so lines and
// labels stay crisp; CSS controls the layout size. Returns CSS-pixel W/H and
// leaves the context scaled so drawing code works in CSS pixels.
function fitCanvas(canvas, ctx) {
  const dpr = window.devicePixelRatio || 1;
  const w = Math.max(1, Math.round(canvas.clientWidth * dpr));
  const h = Math.max(1, Math.round(canvas.clientHeight * dpr));
  if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { W: canvas.clientWidth, H: canvas.clientHeight };
}

let bridge = null, simulated = false;
const now = () => performance.now() / 1000;

// ---- packet identity / bridge filter ----
const ident = createIdent('rssi-demo', { anyNode: true });
ident.bind($('#identMagic'), $('#identNode'));
ident.bind($('#fwMagic'), $('#fwNode'));
ident.onChange(async () => {
  if (!bridge) return;
  try { await ident.sendToBridge(bridge); log(`→ MAGIC ${ident.get().magic} / NODE ${ident.get().node}\n`); } catch (e) { log('[error] ' + e.message + '\n'); }
});
let ignored0 = null, overflow0 = null;

// ---- received packets, by time ----
// Success rate = packets received in the last WIN_S seconds ÷ packets the TX
// sent in that time. The TX's rate is estimated from its sequence numbers
// (about 10/s), so a dead link reads 0 % rather than holding its last value.
const WIN_S = 3;
let rx = [];            // {t, seq, rssi, tx} newest last, last 60 s
function pruneRx() { const cut = now() - 60; while (rx.length && rx[0].t < cut) rx.shift(); }
function txRate() {
  const s = rx.filter(p => p.t > now() - 30);
  if (s.length >= 5) {
    const a = s[0], b = s[s.length - 1];
    if (b.t - a.t > 1 && b.seq > a.seq) return Math.min(50, Math.max(1, (b.seq - a.seq) / (b.t - a.t)));
  }
  return 10;
}
function statsBetween(t0, t1) {
  const s = rx.filter(p => p.t >= t0 && p.t <= t1);
  const expected = Math.max(1, txRate() * (t1 - t0));
  return {
    recv: s.length,
    expected: Math.round(expected),
    successPct: Math.min(100, s.length / expected * 100),
    avgRssi: s.length ? s.reduce((a, p) => a + p.rssi, 0) / s.length : null,
    tx: s.length ? s[s.length - 1].tx : lastTxDbm,
  };
}
let lastRssi = null, lastTxDbm = null, connectedAt = 0;

// ---- time series ----
const tsCanvas = $('#series'), tsCtx = tsCanvas.getContext('2d');
const tsData = []; const TS_MAX = 240; let tsCount = 0;
const RSSI_LO = -100, RSSI_HI = -10;
function drawSeries() {
  const { W, H } = fitCanvas(tsCanvas, tsCtx);
  tsCtx.clearRect(0, 0, W, H);
  const lo = RSSI_LO, hi = RSSI_HI;
  tsCtx.strokeStyle = cssVar('--grid'); tsCtx.fillStyle = cssVar('--muted'); tsCtx.font = '11px system-ui, sans-serif';
  for (let db = -90; db <= hi; db += 20) {
    const y = H - (db - lo) / (hi - lo) * H;
    tsCtx.globalAlpha = 0.5; tsCtx.beginPath(); tsCtx.moveTo(0, y); tsCtx.lineTo(W, y); tsCtx.stroke(); tsCtx.globalAlpha = 1;
    tsCtx.fillText(db + ' dBm', 4, y - 2);
  }
  // labelled marks from the logging panel
  tsCtx.save(); tsCtx.strokeStyle = cssVar('--magenta'); tsCtx.fillStyle = cssVar('--magenta'); tsCtx.font = '10px system-ui, sans-serif';
  for (const m of markTicks) { const idx = m.at - (tsCount - tsData.length); if (idx < 0 || idx > tsData.length) continue; const x = idx / (TS_MAX - 1) * W; tsCtx.beginPath(); tsCtx.moveTo(x, 0); tsCtx.lineTo(x, H); tsCtx.stroke(); tsCtx.fillText(m.label, x + 3, 10); }
  tsCtx.restore();
  // gaps in the series (no packet for a tick) break the line
  tsCtx.strokeStyle = cssVar('--accent'); tsCtx.lineWidth = 1.5;
  let pen = false;
  tsData.forEach((v, i) => {
    const x = i / (TS_MAX - 1) * W;
    if (v == null) { if (pen) tsCtx.stroke(); pen = false; tsCtx.fillStyle = cssVar('--err'); tsCtx.globalAlpha = 0.35; tsCtx.fillRect(x, 0, Math.max(1, W / TS_MAX), H); tsCtx.globalAlpha = 1; return; }
    const y = H - (Math.max(lo, Math.min(hi, v)) - lo) / (hi - lo) * H;
    if (!pen) { tsCtx.beginPath(); tsCtx.moveTo(x, y); pen = true; } else tsCtx.lineTo(x, y);
  });
  if (pen) tsCtx.stroke();
}

// ---- distance marks + chart ----
let marks = []; // {distance (label), d (number|null), avgRssi|null, successPct, recv, tx}
const barCanvas = $('#bars'), barCtx = barCanvas.getContext('2d');

/** Least-squares fit of rssi = A − 10·n·log10(d) over marks with a link and a numeric distance. */
function fitPathLoss(pts) {
  if (pts.length < 2) return null;
  const xs = pts.map(p => Math.log10(p.d)), ys = pts.map(p => p.avgRssi);
  const mx = xs.reduce((a, b) => a + b) / xs.length, my = ys.reduce((a, b) => a + b) / ys.length;
  let sxx = 0, sxy = 0;
  xs.forEach((x, i) => { sxx += (x - mx) ** 2; sxy += (x - mx) * (ys[i] - my); });
  if (sxx < 1e-6) return null;
  const slope = sxy / sxx;
  return { A: my - slope * mx, n: -slope / 10 };
}

function drawBars() {
  const { W, H } = fitCanvas(barCanvas, barCtx), padL = 34, padR = 12, padT = 22, padB = 26;
  barCtx.clearRect(0, 0, W, H);
  if (!marks.length) {
    barCtx.fillStyle = cssVar('--muted'); barCtx.font = '12px system-ui, sans-serif';
    barCtx.fillText('Stand at a floor mark and press “Mark distance”', padL, H / 2 - 7);
    barCtx.fillText('to build this chart.', padL, H / 2 + 9);
    $('#fitline').textContent = '';
    return;
  }
  const lo = RSSI_LO, hi = RSSI_HI;
  const yOf = r => padT + (1 - (Math.max(lo, Math.min(hi, r)) - lo) / (hi - lo)) * (H - padT - padB);
  // x axis: real distance when every mark is a number, otherwise one slot per mark
  const numeric = marks.every(m => m.d != null && m.d > 0);
  let xOf;
  if (numeric) {
    const dmax = Math.max(...marks.map(m => m.d)) * 1.08;
    xOf = m => padL + m.d / dmax * (W - padL - padR);
    barCtx.fillStyle = cssVar('--muted'); barCtx.font = '10px system-ui, sans-serif'; barCtx.textAlign = 'center';
    const step = [0.5, 1, 2, 5, 10, 20, 50, 100].find(s => dmax / s <= 8) || 200;
    for (let d = 0; d <= dmax; d += step) barCtx.fillText(String(d), padL + d / dmax * (W - padL - padR), H - 8);
    barCtx.textAlign = 'left';
  } else {
    const n = marks.length;
    xOf = m => padL + (marks.indexOf(m) + 0.5) / n * (W - padL - padR);
  }
  // y grid
  barCtx.strokeStyle = cssVar('--grid'); barCtx.fillStyle = cssVar('--muted'); barCtx.font = '10px system-ui, sans-serif';
  for (let db = -90; db <= hi; db += 20) { const y = yOf(db); barCtx.globalAlpha = 0.5; barCtx.beginPath(); barCtx.moveTo(padL, y); barCtx.lineTo(W - padR, y); barCtx.stroke(); barCtx.globalAlpha = 1; barCtx.fillText(String(db), 2, y + 3); }

  // fitted path-loss curve, and free space (n = 2) through the same first point
  const withLink = marks.filter(m => numeric && m.avgRssi != null);
  const fit = $('#showmodel').checked ? fitPathLoss(withLink) : null;
  if (fit) {
    const dmin = Math.min(...withLink.map(m => m.d)), dmax = Math.max(...withLink.map(m => m.d));
    const curve = (n, A, style, color) => {
      barCtx.save(); barCtx.strokeStyle = color; barCtx.setLineDash(style); barCtx.lineWidth = 2; barCtx.beginPath();
      for (let k = 0; k <= 40; k++) { const d = dmin + (dmax - dmin) * k / 40; const m = { d }; const y = yOf(A - 10 * n * Math.log10(d)); k ? barCtx.lineTo(xOf(m), y) : barCtx.moveTo(xOf(m), y); }
      barCtx.stroke(); barCtx.restore();
    };
    const first = withLink.reduce((a, b) => a.d <= b.d ? a : b);
    curve(2, first.avgRssi + 20 * Math.log10(first.d), [2, 4], cssVar('--faint'));
    curve(fit.n, fit.A, [6, 4], cssVar('--yellow'));
    $('#fitline').textContent = `Yellow: fitted path-loss exponent n ≈ ${fit.n.toFixed(1)} over ${withLink.length} marks. Grey: free space (n = 2). Indoors is usually 2.5–4. Red cap: share of packets lost.`;
  } else $('#fitline').textContent = numeric || !marks.length ? '' : 'Type numbers as distances to get a real distance axis and a path-loss fit.';

  // the marks: a dot per mark, a red cap for the share lost, ✕ for no link
  const powers = new Set(marks.map(m => m.tx));
  for (const m of marks) {
    const x = xOf(m);
    barCtx.textAlign = 'center';
    if (m.avgRssi == null) {
      barCtx.strokeStyle = cssVar('--err'); barCtx.lineWidth = 2; const y = yOf(lo) - 8;
      barCtx.beginPath(); barCtx.moveTo(x - 5, y - 5); barCtx.lineTo(x + 5, y + 5); barCtx.moveTo(x + 5, y - 5); barCtx.lineTo(x - 5, y + 5); barCtx.stroke();
      barCtx.fillStyle = cssVar('--err'); barCtx.fillText('no link', x, y - 9);
    } else {
      const y = yOf(m.avgRssi);
      barCtx.fillStyle = cssVar('--accent'); barCtx.beginPath(); barCtx.arc(x, y, 5, 0, Math.PI * 2); barCtx.fill();
      const lossFrac = Math.max(0, Math.min(1, (100 - m.successPct) / 100));
      if (lossFrac > 0.02) { barCtx.fillStyle = cssVar('--err'); barCtx.fillRect(x - 10, y - 12, 20 * lossFrac, 3); }
      barCtx.fillStyle = cssVar('--muted');
      barCtx.fillText(m.avgRssi.toFixed(0) + (powers.size > 1 && m.tx != null ? ` @${m.tx.toFixed(0)}` : ''), x, y - 16);
    }
    if (!numeric) { barCtx.fillStyle = cssVar('--muted'); barCtx.fillText(m.distance, x, H - 8); }
  }
  barCtx.textAlign = 'left';
  barCtx.fillStyle = cssVar('--muted');
  barCtx.fillText('avg RSSI, dBm' + (powers.size > 1 ? ' (@ TX dBm)' : ''), padL, 12);
}

// ---- line handler ----
function setLink(up) { const el = $('#link'); el.textContent = up ? 'LINK UP' : 'LINK LOST'; el.className = up ? 'ok' : 'bad'; }
function showFilter(o) { $('#identline').textContent = o.magic == null ? '' : `bridge accepts magic ${hex2(o.magic)}, ${o.node ? 'node ' + o.node : 'any node'}`; }

let tickHad = false;     // did a packet arrive since the last series tick?
function onLine(obj) {
  if (obj.t === 'hello') {
    log(`[bridge] channel ${obj.channel}, proto ${obj.proto ?? 1}${obj.simulated ? ' (sim)' : ''}\n`);
    if (!(obj.proto >= 2)) log('[warn] older bridge firmware (no magic/node filter). Reinstall it from the Firmware tab.\n');
    showFilter(obj);
    const v = ident.get();
    if (obj.magic != null && (obj.magic !== v.magic || obj.node !== v.node)) ident.sendToBridge(bridge).catch(() => {});
    return;
  }
  if (obj.t === 'cfg') { showFilter(obj); return; }
  if (obj.t === 'error') { log(`[bridge error] ${obj.msg}\n`); return; }
  if (obj.t === 'stats') {
    if (ignored0 == null) { ignored0 = obj.ignored; overflow0 = obj.overflow; }
    const ig = obj.ignored - ignored0, ov = obj.overflow - overflow0;
    $('#filterstat').textContent = `${ig ? ig + ' frames ignored (other magic byte, node or type)' : ''}${ig && ov ? ' · ' : ''}${ov ? ov + ' lost to a full bridge buffer, not the radio' : ''}`;
    return;
  }
  if (obj.t === 'idle') { setLink(false); return; }
  if (obj.t !== 'pkt' || typeof obj.rssi !== 'number' || obj.crc_ok === false) return;
  setLink(true);
  lastRssi = obj.rssi;
  if (obj.fields && typeof obj.fields.tx_dbm === 'number') lastTxDbm = obj.fields.tx_dbm;
  rx.push({ t: now(), seq: obj.seq, rssi: obj.rssi, tx: lastTxDbm });
  pruneRx();
  tickHad = true;
  logger.push('packets', [new Date().toISOString(), obj.seq, obj.rssi, obj.gap || 0, lastTxDbm, 1]);
  if (sampling) sampling.n++;
}

// Readouts refresh on a clock, not on packets, so a dead link shows as dead.
function refresh() {
  if (!bridge) return;
  const t = now(), s = statsBetween(Math.max(connectedAt, t - WIN_S), t);
  const warming = t - connectedAt < 1;
  $('#rssi').textContent = s.avgRssi == null ? '—' : Math.round(s.avgRssi);
  $('#success').textContent = warming ? '…' : s.successPct.toFixed(0) + '%';
  $('#txpow').textContent = lastTxDbm == null ? '—' : lastTxDbm.toFixed(1);
  $('#succbar').style.width = (warming ? 0 : Math.max(0, Math.min(100, s.successPct))) + '%';
  $('#rssiK').textContent = `RSSI (dBm, ${WIN_S} s avg)`;
}
setInterval(refresh, 250);
// The series ticks at 10 Hz: the latest RSSI, or a gap when nothing arrived.
setInterval(() => {
  if (!bridge) return;
  tsData.push(tickHad ? lastRssi : null); tsCount++; tickHad = false;
  while (tsData.length > TS_MAX) tsData.shift();
  drawSeries();
}, 100);

// ---- controls ----
function setStatus(t, c) {
  if (!c && logger.recording) logger.stop();
  paintLog(logger);
  $('#status').textContent = t; $('#status').className = c ? 'ok' : '';
  $('#connect').disabled = c; $('#sim').disabled = c; $('#disconnect').disabled = !c;
  $('#mark').disabled = !c;
  $('#power').hidden = !(c && simulated);
  if (!c) { showFilter({}); $('#filterstat').textContent = ''; }
}

async function start(useSim) {
  simulated = useSim;
  bridge = useSim ? new SimBridge(ident.get()) : new Bridge();
  bridge.onLine = onLine;
  bridge.onRaw = t => { if (!useSim) log(t); };
  bridge.onClose = e => { log(`\n[closed] ${e?.message || ''}\n`); bridge = null; setStatus('Disconnected', false); setLink(false); };
  ignored0 = overflow0 = null; rx = []; connectedAt = now();
  try {
    log(useSim ? '[sim] starting\n' : '[serial] requesting port\n');
    await bridge.connect();
    connectedAt = now();
    setStatus(useSim ? 'Simulator running' : 'Bridge connected', true);
    // A bridge that was already running never says hello; send the filter now.
    await ident.sendToBridge(bridge);
  } catch (e) { log(`[error] ${e.message}\n`); bridge = null; setStatus(e.message, false); }
}
async function stop() { walkStop(); sampleCancel(); if (bridge) { try { await bridge.disconnect(); } catch {} } bridge = null; setStatus('Not connected', false); setLink(false); log('[disconnected]\n'); }

$('#connect').addEventListener('click', () => start(false));
$('#sim').addEventListener('click', () => start(true));
$('#disconnect').addEventListener('click', stop);

// ---- marking a distance ----
// Manual: stand still at the mark, press, and the page samples a FRESH
// SAMPLE_S seconds there (not the walk that got you there).
// Walk test: marks itself every N seconds from the last SAMPLE_S seconds.
const SAMPLE_S = 3;
let sampling = null;      // {dist, t0, timer, n}
function recordMark(dist, t0, t1) {
  const s = statsBetween(t0, t1);
  const d = parseFloat(dist);
  const m = { distance: dist, d: Number.isFinite(d) && /^\s*[\d.]+\s*[a-z]*\s*$/i.test(dist) ? d : null, avgRssi: s.avgRssi, successPct: s.successPct, recv: s.recv, tx: s.tx };
  marks.push(m);
  log(s.avgRssi == null
    ? `[mark] ${dist}: no packets in ${(t1 - t0).toFixed(0)} s — no link\n`
    : `[mark] ${dist}: avg ${s.avgRssi.toFixed(1)} dBm, ${s.successPct.toFixed(0)}% (${s.recv}/${s.expected}) at ${s.tx ?? '?'} dBm TX\n`);
  logger.push('distance', [new Date().toISOString(), dist, s.avgRssi, s.successPct, s.recv, Math.max(0, s.expected - s.recv), s.tx]);
  drawBars();
}
function bumpDistance(dist, step) { const num = parseFloat(dist); if (!Number.isNaN(num)) $('#distance').value = String(+(num + step).toFixed(3)); }
function sampleCancel() { if (sampling) { clearInterval(sampling.timer); sampling = null; $('#mark').textContent = 'Mark distance'; } }
$('#mark').addEventListener('click', () => {
  if (!bridge) return;
  if (sampling) { sampleCancel(); log('[mark] cancelled\n'); return; }
  const dist = $('#distance').value.trim() || String(marks.length + 1);
  const t0 = now();
  sampling = { dist, t0, n: 0, timer: setInterval(() => {
    const left = SAMPLE_S - (now() - t0);
    if (left > 0) { $('#mark').textContent = `Hold still… ${left.toFixed(1)} s (cancel)`; return; }
    const s = sampling; sampleCancel();
    recordMark(s.dist, s.t0, now());
    bumpDistance(s.dist, Number($('#walkstep').value) || 5);
  }, 100) };
});
$('#showmodel').addEventListener('change', drawBars);

// ---- walk test: one person, no helper. Marks itself every N seconds. ----
let walkTimer = null, walkLeft = 0;
function walkStop() { clearInterval(walkTimer); walkTimer = null; $('#walkcount').textContent = ''; $('#walkauto').checked = false; }
$('#walkauto').addEventListener('change', () => {
  if (!$('#walkauto').checked) { walkStop(); return; }
  if (!bridge) { log('[walk] connect first\n'); $('#walkauto').checked = false; return; }
  const every = Number($('#walkevery').value);
  walkLeft = every;
  log(`[walk] auto-marking every ${every} s — start walking\n`);
  walkTimer = setInterval(() => {
    walkLeft--;
    $('#walkcount').textContent = walkLeft + 's';
    if (walkLeft <= 0) {
      const dist = $('#distance').value.trim() || String(marks.length + 1);
      recordMark(dist, now() - SAMPLE_S, now());
      bumpDistance(dist, Number($('#walkstep').value) || 5);
      walkLeft = every;
    }
  }, 1000);
});

$('#resetrun').addEventListener('click', () => {
  walkStop(); sampleCancel();
  marks = []; tsData.length = 0; tsCount = 0; markTicks.length = 0;
  drawBars(); drawSeries();
  log('[run reset]\n');
});

$('#power').addEventListener('click', () => {
  if (simulated && bridge?.stepPower) { bridge.stepPower(); log('[sim] power stepped\n'); }
});

async function sendRaw() {
  const cmd = $('#logcmd').value.trim(); if (!cmd) return;
  if (!bridge) { log('(not connected)\n'); return; }
  $('#logcmd').value = '';
  try { await bridge.send(cmd); log('→ ' + cmd + '\n'); } catch (e) { log('[error] ' + e.message + '\n'); }
}
$('#logsend').addEventListener('click', sendRaw);
$('#logcmd').addEventListener('keydown', e => { if (e.key === 'Enter') sendRaw(); });

// ---- doc views + firmware install ----
initViews(
  $('#instrument'),
  { hardware: $('#hardware'), firmware: $('#firmware'), about: $('#about') },
  [...document.querySelectorAll('nav a[data-view]')],
);
initInstall({
  ident,
  installBridge: $('#fwInstallBridge'), installTx: $('#fwInstallTx'), status: $('#fwStatus'), bar: $('#fwBar'), log: $('#fwLog'), noRepl: $('#fwNoRepl'),
  cpFile: $('#cpFile'), cpLoad: $('#cpLoad'), cpName: $('#cpName'), cpFlash: $('#cpFlash'),
}, { releaseSerial: async () => { if (bridge && !simulated) await stop(); } });
const ro = new ResizeObserver(() => { drawSeries(); drawBars(); });
ro.observe(tsCanvas); ro.observe(barCanvas);

if (!navigator.serial) $('#nowebserial').hidden = false;

// ---- presenter mode + data logging ----
initPresenter($('#presenter'));
const logger = new CaptureLogger({
  packets:  ['iso_time', 'seq', 'rssi_dbm', 'gap', 'tx_dbm', 'crc_ok'],
  distance: ['iso_time', 'distance', 'avg_rssi_dbm', 'success_pct', 'received', 'lost', 'tx_dbm'],
}, 'rssi-demo');
const paintLog = bindLogPanel(logger, $, {
  isConnected: () => !!bridge,
  meta: () => ({ source: simulated ? 'simulator' : 'board', notes: `packets.csv: one row per received packet; gap = packets missing before it.\ndistance.csv: one row per distance mark. A manual mark samples ${SAMPLE_S} s after the button press; a walk-test mark covers the ${SAMPLE_S} s before it. avg_rssi_dbm is empty when nothing arrived (no link).` }),
  log,
});
// marks also show on the time series as a tick
const markTicks = [];
window.addEventListener('logmark', e => { markTicks.push({ at: tsCount, label: e.detail.label }); drawSeries(); });

setStatus('Not connected', false); setLink(false);
drawBars(); drawSeries();
log('Ready. "Try without hardware" for the simulator, or "Connect bridge".\n');
