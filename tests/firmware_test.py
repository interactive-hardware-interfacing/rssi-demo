#!/usr/bin/env python3
"""
firmware_test.py — runs the bridge and node firmware together against a fake
ESP-NOW radio (tests/airsim.py) and checks what the bridge prints.
CircuitPython modules are mocked; this checks logic, not the radio.
    python tests/firmware_test.py
"""
import os, re, sys, time
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import airsim
airsim.install()
from airsim import Air, wait_for, json_lines

FW = os.path.join(HERE, '..', 'firmware')
failures = []


def check(cond, msg):
    print(('  ok    ' if cond else '  FAIL  ') + msg)
    if not cond:
        failures.append(msg)


def of(board, t):
    return [o for o in json_lines(board) if o.get('t') == t]


def setline(name, value):
    """Rewrite a `NAME = ...` line the way the page's installer does."""
    return lambda s: re.sub(r'^%s\s*=\s*\S+' % name, '%s = %s' % (name, value), s, count=1, flags=re.M)


def chain(*fs):
    def f(s):
        for g in fs:
            s = g(s)
        return s
    return f

print('rssi: bridge + TX with the power button on D1')
btn = {'down': False}
air = Air()
br = air.board('bridge', FW + '/bridge/code.py')
tx = air.board('tx', FW + '/tx/code.py', pins={'D1': lambda: not btn['down']})
air.start()
check(wait_for(lambda: len(of(br, 'pkt')) >= 5), 'bridge decodes packets')
check(of(br, 'pkt')[0]['fields']['tx_dbm'] == 20.0, 'starts at 20 dBm')
seen = set()
for _ in range(4):
    btn['down'] = True; time.sleep(0.08); btn['down'] = False
    n = len(of(br, 'pkt'))
    wait_for(lambda: len(of(br, 'pkt')) > n + 3, 3)
    seen.add(of(br, 'pkt')[-1]['fields']['tx_dbm'])
check(seen == {2.0, 8.0, 14.0, 20.0}, 'four presses visit four different powers: %s' % sorted(seen))
check(sum(1 for l in tx.lines() if l.startswith('power step')) == 4, 'one step per press (no bounce)')
check(all(o['crc_ok'] for o in of(br, 'pkt')), 'CRC ok')
br.write('NODE 9\n')
check(wait_for(lambda: of(br, 'cfg') and of(br, 'cfg')[-1]['node'] == 9), 'NODE 9 answered')
n = len(of(br, 'pkt')); time.sleep(0.6)
check(len(of(br, 'pkt')) <= n + 1, 'another node ID filters the TX out')
check(wait_for(lambda: of(br, 'idle'), 3), 'idle heartbeat')
errs = air.stop()
check(not errs, 'no board raised: %s' % errs)

print('rssi: struct format strings CircuitPython can parse')
# CPython ignores spaces in struct formats; CircuitPython reads a space as a type
# code and raises "bad typecode". airsim runs the firmware on CPython, so the
# simulated run above cannot catch this: check the source instead.
STRUCT_CALL = re.compile(r'struct\.(?:pack|pack_into|unpack|unpack_from|calcsize)\(\s*([\'"])(.*?)\1')
for role in ('bridge', 'tx'):
    src = open(FW + '/%s/code.py' % role).read()
    fmts = [m.group(2) for m in STRUCT_CALL.finditer(src)]
    check(fmts, '%s: found its struct calls' % role)
    bad = [f for f in fmts if re.search(r'\s', f)]
    check(not bad, '%s: no whitespace in struct formats: %s' % (role, bad or 'none'))

print('rssi: power steps are ones the ESP32-C3 accepts')
src = open(FW + '/tx/code.py').read()
steps = eval(re.search(r'^POWER_STEPS\s*=\s*(\[[^\]]*\])', src, re.M).group(1))
check(all(2 <= s <= 20 for s in steps), 'every POWER_STEPS value is within 2-20 dBm: %s' % steps)
check(len(set(steps)) == len(steps), 'and no two are the same')

print('\n%d failure(s)' % len(failures) if failures else '\nall firmware checks passed')
sys.exit(1 if failures else 0)
