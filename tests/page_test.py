#!/usr/bin/env python3
"""
page_test.py — opens index.html in headless Chrome, runs the simulator, and
checks the page the way a visitor would use it. Fails on any script error,
any console error, any request to another site (the page must work offline),
or a failed check below.
    pip install playwright      # uses the installed Google Chrome if there is one
    python tests/page_test.py
"""
import functools, http.server, json, os, sys, threading
from urllib.parse import urlparse
from playwright.sync_api import sync_playwright

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..')


class Quiet(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a):
        pass


def serve():
    srv = http.server.ThreadingHTTPServer(('127.0.0.1', 0), functools.partial(Quiet, directory=ROOT))
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv


def launch(p):
    try:
        return p.chromium.launch(channel='chrome', args=['--no-sandbox'])
    except Exception:
        return p.chromium.launch(args=['--no-sandbox'])


# The scenario runs in the page after "Try without hardware" is clicked. It
# returns [[ok, "what was checked"], ...].
SCENARIO = r"""
(async () => {
const w = ms => new Promise(r => setTimeout(r, ms));
const $ = s => document.querySelector(s);
const until = async (f, ms = 5000) => { const end = Date.now() + ms; while (Date.now() < end) { try { if (f()) return true; } catch {} await w(50); } return false; };
const out = [];
const check = (ok, what) => out.push([!!ok, what]);
const setInput = (sel, v) => { const el = $(sel); el.value = v; el.dispatchEvent(new Event('change')); };
check(await until(() => /%/.test($('#success').textContent)), 'success rate shows');
check(!$('#power').hidden, 'Step power (sim) shows in the simulator');
for (const d of ['1', '4']) {
  $('#distance').value = d; $('#mark').click();
  await until(() => /Hold still/.test($('#mark').textContent), 1000);
  await until(() => /^Mark distance$/.test($('#mark').textContent), 5000);
}
check(/n ≈/.test($('#fitline').textContent), 'two numeric marks give a path-loss fit');
check($('#distance').value === '4', 'a manual mark leaves the distance label as typed');
$('#distance').value = '2 yd'; $('#mark').click();
await until(() => /Hold still/.test($('#mark').textContent), 1000);   // the label changes on the first tick, not on the click
await until(() => /^Mark distance$/.test($('#mark').textContent), 5000);
check(/Type numbers/.test($('#fitline').textContent) && /unknown unit "yd"/.test($('#log').textContent), 'an unknown unit is reported and drops the fit');
setInput('#identNode', '9');
check(await until(() => /node 9/.test($('#identline').textContent)), 'node filter reaches the bridge');
check(await until(() => $('#success').textContent === '0%', 6000), 'with nothing arriving the success rate falls to 0 %');
$('#disconnect').click(); await w(200);
check($('#power').hidden, 'Step power (sim) hides when disconnected');
return out;
})()
"""


def main():
    srv = serve()
    base = 'http://127.0.0.1:%d/' % srv.server_address[1]
    problems = []
    with sync_playwright() as p:
        b = launch(p)
        pg = b.new_page(viewport={'width': 1360, 'height': 1000})
        pg.on('pageerror', lambda e: problems.append('script error: %s' % e))
        pg.on('console', lambda m: m.type == 'error' and problems.append('console error: %s' % m.text))
        pg.on('dialog', lambda d: d.accept())

        def request(r):
            host = urlparse(r.url).hostname
            if host not in ('127.0.0.1', 'localhost', None):
                problems.append('request to another site: %s' % r.url)
        pg.on('request', request)
        pg.on('response', lambda r: r.status >= 400 and not r.url.endswith('/favicon.ico')
              and problems.append('HTTP %d: %s' % (r.status, r.url)))
        pg.goto(base, wait_until='networkidle')
        fonts = pg.evaluate("document.fonts.ready.then(() => [...document.fonts].filter(f => f.status === 'loaded').map(f => f.family + ' ' + f.weight))")
        pg.click('#sim')
        results = pg.evaluate(SCENARIO)
        b.close()
    srv.shutdown()
    print('  %s  fonts loaded locally: %s' % ('ok  ' if fonts else 'FAIL', ', '.join(sorted(set(fonts))) or 'none'))
    if not fonts:
        problems.append('no font loaded from fonts/')
    for ok, what in results:
        print('  %s  %s' % ('ok  ' if ok else 'FAIL', what))
        if not ok:
            problems.append(what)
    for pr in problems:
        print('  FAIL  ' + pr)
    print('\n%d problem(s)' % len(problems) if problems else '\npage checks passed')
    sys.exit(1 if problems else 0)


if __name__ == '__main__':
    main()
