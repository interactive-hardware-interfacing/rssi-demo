"""
airsim.py — run several CircuitPython code.py files at once against a fake
ESP-NOW "air", so the firmware's logic can be exercised without hardware.
Used by tests/firmware_test.py; nothing here runs on a board.

Each board runs in its own thread with its own MAC, stdin and stdout. Mocked:
wifi, espnow, board, digitalio, supervisor, keypad, pulseio (minimal), analogio.
Not a CircuitPython emulator: just enough surface for these demos.

    air = Air()
    b = air.board("bridge", "path/to/code.py")
    air.start(); b.write("MAGIC 7\n"); time.sleep(1); print(b.lines())
"""
import builtins, io, queue, sys, threading, time, types

_tls = threading.local()


class Stop(BaseException):
    pass


def wait_for(pred, timeout=5.0, step=0.02):
    """Poll pred() until it is true or the timeout passes; return its last value."""
    end = time.monotonic() + timeout
    while True:
        v = pred()
        if v or time.monotonic() > end:
            return v
        _real_sleep(step)


def json_lines(board):
    """The board's stdout lines that parse as JSON objects."""
    import json
    out = []
    for l in board.lines():
        try:
            o = json.loads(l)
        except ValueError:
            continue
        if isinstance(o, dict):
            out.append(o)
    return out


class Air:
    def __init__(self, loss=0.0, seed=1):
        self.boards = []
        self.lock = threading.Lock()
        self.loss = loss
        self.log = []          # (sender, dest, bytes)
        self.stopping = False
        import random
        self.rng = random.Random(seed)

    def board(self, name, path, patch=None, pins=None):
        b = Board(self, name, path, patch, pins or {})
        self.boards.append(b)
        return b

    def deliver(self, src, dest, msg):
        with self.lock:
            self.log.append((src.name, dest, bytes(msg)))
        ok = False
        for b in self.boards:
            if b is src or b.espnow is None:
                continue
            if dest == b"\xff" * 6 or dest == b.mac:
                if self.rng.random() >= self.loss:
                    b.espnow._rx(src.mac, msg, -40 - 5 * self.boards.index(b))
                    if dest == b.mac:
                        ok = True
        return ok

    def start(self):
        for b in self.boards:
            b.thread.start()
            time.sleep(0.05)

    def stop(self):
        self.stopping = True
        for b in self.boards:
            b.thread.join(2)
        return [f"{b.name}: {b.error}" for b in self.boards if b.error]


class Board:
    def __init__(self, air, name, path, patch, pins):
        self.air, self.name, self.path = air, name, path
        self.mac = bytes([0x7C, 0x9E, 0xBD, 0x00, 0x00, len(air.boards) + 1])
        self.out = io.StringIO()
        self.inq = queue.Queue()
        self.espnow = None
        self.pins = pins            # pin name -> callable() -> bool (input level)
        self.outputs = {}
        self.error = None
        src = open(path).read()
        if patch:
            src = patch(src)
        self.src = src
        self.thread = threading.Thread(target=self._run, daemon=True)

    def write(self, text):
        for ch in text:
            self.inq.put(ch)

    def text(self):
        return self.out.getvalue()

    def lines(self):
        return self.text().splitlines()

    def _run(self):
        _tls.board = self
        g = {"__name__": "__main__"}
        try:
            exec(compile(self.src, self.path, "exec"), g)
        except Stop:
            pass
        except Exception as ex:
            import traceback
            self.error = traceback.format_exc()


def cur():
    b = getattr(_tls, "board", None)
    if b is None:
        raise RuntimeError("mock used outside a board thread")
    if b.air.stopping:
        raise Stop()
    return b


# ---------------- mocks ----------------
class _Stdout:
    def write(self, s):
        b = getattr(_tls, "board", None)
        (b.out if b else sys.__stdout__).write(s)
        return len(s)

    def flush(self):
        pass


class _Stdin:
    def read(self, n=1):
        b = cur()
        out = ""
        for _ in range(n):
            try:
                out += b.inq.get_nowait()
            except queue.Empty:
                break
        return out


_real_print = builtins.print


def _print(*a, **k):
    b = getattr(_tls, "board", None)
    if b is None:
        return _real_print(*a, **k)
    k.setdefault("file", b.out)
    if k["file"] is sys.stdout:
        k["file"] = b.out
    return _real_print(*a, **k)


_real_sleep = time.sleep


def _sleep(s):
    if getattr(_tls, "board", None) is not None:
        cur()
        s = min(s, 0.5)
    _real_sleep(s)


class Packet:
    def __init__(self, mac, msg, rssi):
        self.mac, self.msg, self.rssi = mac, msg, rssi
        self.time = int(time.monotonic() * 1000) & 0xFFFFFFFF


class ESPNow:
    def __init__(self, buffer_size=526, phy_rate=0):
        self.board = cur()
        self.board.espnow = self
        self.buf = []
        self.size = buffer_size
        self.used = 0
        self.lock = threading.Lock()
        self.peers = []
        self.send_success = self.send_failure = self.read_success = self.read_failure = 0

    def _rx(self, mac, msg, rssi):
        with self.lock:
            need = 7 + 6 + len(msg)
            if self.used + need > self.size:
                self.read_failure += 1
                return
            self.used += need
            self.buf.append(Packet(mac, bytes(msg), rssi))

    def __len__(self):
        with self.lock:
            return sum(len(p.msg) for p in self.buf)

    def read(self):
        cur()
        with self.lock:
            if not self.buf:
                return None
            p = self.buf.pop(0)
            self.used -= 7 + 6 + len(p.msg)
            self.read_success += 1
            return p

    def send(self, message, peer=None):
        b = cur()
        dest = peer.mac if peer else b"\xff" * 6
        if len(message) > 250:
            raise ValueError("too long")
        ok = b.air.deliver(b, dest, bytes(message))
        if dest == b"\xff" * 6 or ok:
            self.send_success += 1
        else:
            self.send_failure += 1
        _real_sleep(0.0005)


class Peer:
    def __init__(self, mac, lmk=None, channel=0, interface=0, encrypted=False):
        self.mac, self.channel = bytes(mac), channel


class _Radio:
    enabled = True

    def __init__(self):
        self._tx = 20.0

    @property
    def mac_address(self):
        return cur().mac

    def start_ap(self, ssid, password="", *, channel=1, authmode=(), max_connections=4):
        # The argument checks CircuitPython's wifi.Radio.start_ap makes.
        if not 1 <= len(ssid) <= 32:
            raise ValueError("ssid length must be 1-32")
        if password and not 8 <= len(password) <= 64:
            raise ValueError("password length must be 8-64")
        if not 1 <= channel <= 165:
            raise ValueError("channel must be 1-165")
        if not 0 <= max_connections <= 10:
            raise ValueError("max_connections must be 0-10")
        cur().channel = channel

    def stop_ap(self):
        pass

    @property
    def tx_power(self):
        return self._tx

    @tx_power.setter
    def tx_power(self, v):
        q = int(v * 4)
        if q < 8 or q > 84:
            return                 # what esp_wifi_set_max_tx_power does: refuse, error ignored
        self._tx = q / 4


class _Pin:
    def __init__(self, name):
        self.name = name

    def __repr__(self):
        return self.name


class DigitalInOut:
    def __init__(self, pin):
        self.pin = pin
        self.direction = None
        self.pull = None
        self._v = False

    @property
    def value(self):
        f = cur().pins.get(self.pin.name)
        if f is not None:
            return bool(f())
        return self._v if self.direction == "out" else (self.pull == "up")

    @value.setter
    def value(self, v):
        self._v = bool(v)
        cur().outputs[self.pin.name] = self._v

    def deinit(self):
        pass


class PulseIn:
    """pins['D3:pulse'] -> callable returning a pulse length in us, or None for no pulse."""
    def __init__(self, pin, maxlen=2, idle_state=False):
        self.pin, self.buf, self.running = pin, [], True

    def pause(self):
        self.running = False

    def resume(self, trigger_duration=0):
        self.running = True
        f = cur().pins.get(self.pin.name + ':pulse')
        v = f() if f else None
        if v is not None:
            self.buf.append(int(v))

    def clear(self):
        self.buf = []

    def __len__(self):
        cur()
        return len(self.buf)

    def __getitem__(self, i):
        return self.buf[i]


class _Event:
    def __init__(self, n, pressed):
        self.key_number, self.pressed, self.released = n, pressed, not pressed


class _Events:
    def __init__(self, keys):
        self.keys = keys

    def get(self):
        b = cur()
        for i, pin in enumerate(self.keys.pins):
            f = b.pins.get(pin.name)
            level = bool(f()) if f else True
            pressed = level == self.keys.vwp
            if pressed != self.keys.state[i]:
                self.keys.state[i] = pressed
                return _Event(i, pressed)
        return None


class Keys:
    def __init__(self, pins, value_when_pressed=False, pull=True, **k):
        self.pins, self.vwp = list(pins), value_when_pressed
        self.state = [False] * len(self.pins)
        self.events = _Events(self)


class _Runtime:
    @property
    def serial_bytes_available(self):
        return cur().inq.qsize()


def install():
    sys.stdout = _Stdout()
    builtins.print = _print
    time.sleep = _sleep
    m = types.ModuleType
    wifi = m("wifi"); wifi.radio = _Radio()
    espnow = m("espnow"); espnow.ESPNow = ESPNow; espnow.Peer = Peer
    board = m("board")
    for n in ["D0", "D1", "D2", "D3", "D4", "D5", "D6", "D7", "D8", "D9", "D10", "LED", "A0", "A1", "A2"]:
        setattr(board, n, _Pin(n))
    dio = m("digitalio"); dio.DigitalInOut = DigitalInOut
    dio.Direction = types.SimpleNamespace(INPUT="in", OUTPUT="out")
    dio.Pull = types.SimpleNamespace(UP="up", DOWN="down")
    sup = m("supervisor"); sup.runtime = _Runtime()
    pio = m("pulseio"); pio.PulseIn = PulseIn
    kp = m("keypad"); kp.Keys = Keys
    for mod in (wifi, espnow, board, dio, sup, pio, kp):
        sys.modules[mod.__name__] = mod
    sys.stdin = _Stdin()
    return sys.modules
