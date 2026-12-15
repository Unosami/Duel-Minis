#!/usr/bin/env python3
"""Duel Minis bridge: reads NFC tags on a PC/SC reader (ACR122U) and sends them to Foundry VTT
over a WebSocket. Works on Linux (pcscd) and Windows (built-in Smart Card service).

Messages sent to Foundry (JSON):
  {"type": "status", "reader": "<reader name>" | null}
  {"type": "tag", "uid": "04A1B2C3D4E5F6", "text": "<NDEF text record>" | null, "textRead": true|false}
    textRead false: the tag left the reader (or kept failing) before its data could be read; text is unknown.
  {"type": "removed", "uid": "04A1B2C3D4E5F6"}
  {"type": "writeResult", "id": "...", "ok": true|false, "uid": "...", "text": "...", "error": "..."}

Messages accepted from Foundry:
  {"type": "write", "id": "...", "uid": "<only write to this tag>" | null, "text": "<text to store>" | null (erase)}
    The write happens as soon as a matching tag is on the reader (waits up to `timeout` seconds, default 20).

Pairing page: http://localhost:<port+1>/ (this computer only). Foundry's "Find my reader" button opens it; the page
hands Foundry the addresses this bridge can be reached at, so nobody has to type one in.

Run with --print to just print what's tapped (no WebSocket server).
"""
import argparse
import asyncio
import html
import json
import logging
import queue
import socket
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

import websockets
from smartcard.System import readers as list_readers
from smartcard.Exceptions import CardConnectionException, NoCardException
from smartcard.scard import SCARD_LEAVE_CARD

log = logging.getLogger("duel-minis")

GET_UID = [0xFF, 0xCA, 0x00, 0x00, 0x00]
HOLD_TAP_SECONDS = 15


class TagError(Exception):
    pass


# ---------------------------------------------------------------------------
# NTAG21x / MIFARE Ultralight memory access (4-byte pages; user data starts at page 4)
# ---------------------------------------------------------------------------

def _apdu(conn, cmd):
    data, sw1, sw2 = conn.transmit(cmd)
    if (sw1, sw2) != (0x90, 0x00):
        raise TagError(f"reader returned {sw1:02X}{sw2:02X}")
    return data


def read_pages(conn, page, nbytes):
    out = []
    while len(out) < nbytes:
        out += _apdu(conn, [0xFF, 0xB0, 0x00, page, 0x10])  # READ BINARY: 4 pages
        page += 4
    return out[:nbytes]


def user_capacity(conn):
    """Bytes of NDEF user memory, from the Capability Container (page 3)."""
    cc = read_pages(conn, 3, 4)
    if cc[0] != 0xE1:
        raise TagError("tag isn't NDEF-formatted (it may be a MIFARE Classic sticker, which isn't supported)")
    return cc[2] * 8


def read_text(conn):
    """Return the first NDEF Text record on the tag, or None."""
    cap = user_capacity(conn)
    data = []

    def need(n):  # make sure the first n bytes of user memory are loaded
        nonlocal data
        if n > cap:
            raise TagError("NDEF data runs past the end of the tag")
        if n > len(data):
            data = read_pages(conn, 4, min(cap, max(n, len(data) + 16)))

    i = 0
    while i < cap:
        need(i + 1)
        t = data[i]
        if t == 0x00:  # NULL TLV
            i += 1
            continue
        if t == 0xFE:  # terminator
            return None
        need(i + 2)
        length, hdr = data[i + 1], 2
        if length == 0xFF:
            need(i + 4)
            length, hdr = (data[i + 2] << 8) | data[i + 3], 4
        end = i + hdr + length
        if t == 0x03:  # NDEF message TLV
            need(end)
            return parse_text_record(bytes(data[i + hdr:end]))
        i = end  # skip lock/memory-control/proprietary TLVs
    return None


def parse_text_record(msg):
    if len(msg) < 3:
        return None
    flags, type_len = msg[0], msg[1]
    sr = flags & 0x10
    il = flags & 0x08
    tnf = flags & 0x07
    pos = 2
    if sr:
        plen = msg[pos]; pos += 1
    else:
        plen = int.from_bytes(msg[pos:pos + 4], "big"); pos += 4
    id_len = 0
    if il:
        id_len = msg[pos]; pos += 1
    rtype = msg[pos:pos + type_len]; pos += type_len + id_len
    payload = msg[pos:pos + plen]
    if tnf != 0x01 or rtype != b"T" or not payload:
        return None
    lang_len = payload[0] & 0x3F
    enc = "utf-16" if payload[0] & 0x80 else "utf-8"
    return payload[1 + lang_len:].decode(enc, errors="replace")


def build_text_tlv(text):
    payload = b"\x02en" + text.encode("utf-8")
    if len(payload) <= 255:
        record = bytes([0xD1, 0x01, len(payload)]) + b"T" + payload
    else:
        record = bytes([0xC1, 0x01]) + len(payload).to_bytes(4, "big") + b"T" + payload
    if len(record) < 0xFF:
        tlv = bytes([0x03, len(record)]) + record
    else:
        tlv = bytes([0x03, 0xFF]) + len(record).to_bytes(2, "big") + record
    return tlv + b"\xFE"


def write_text(conn, text):
    """Write `text` as a single NDEF Text record (or erase the NDEF message if text is None)."""
    cap = user_capacity(conn)
    data = build_text_tlv(text) if text else bytes([0x03, 0x00, 0xFE])
    if len(data) > cap:
        raise TagError(f"needs {len(data)} bytes but this tag only holds {cap}")
    data += b"\x00" * (-len(data) % 4)
    for n in range(0, len(data), 4):
        _apdu(conn, [0xFF, 0xD6, 0x00, 4 + n // 4, 0x04] + list(data[n:n + 4]))  # UPDATE BINARY: 1 page
    if read_text(conn) != (text or None):
        raise TagError("verification failed: tag was moved during the write? try again")


# ---------------------------------------------------------------------------
# ACR122U buzzer: by default the reader beeps as soon as a tag enters its field, even if the bridge never manages to
# read it. The bridge turns that off and beeps itself once it has read the tag, so a beep means "Foundry got it".
# (ACS pseudo-APDUs; they need a tag on the reader, so the very first tap after plugging the reader in still beeps
# the old way.)
# ---------------------------------------------------------------------------

def set_detection_beep(conn, on):
    """Turn the reader's own beep-on-detection on or off."""
    conn.transmit([0xFF, 0x00, 0x52, 0xFF if on else 0x00, 0x00])


def beep(conn, times=1):
    """Short beep(s), LEDs left alone. Answers 90 <LED state>, so the status isn't checked."""
    try:
        conn.transmit([0xFF, 0x00, 0x40, 0x00, 0x04, 0x01, 0x01, times, 0x01])  # 100 ms on, 100 ms off, x times
    except Exception as e:
        log.debug("Beep failed: %s", e)


# ---------------------------------------------------------------------------
# Reader thread
# ---------------------------------------------------------------------------

class TagReader(threading.Thread):
    def __init__(self, on_event, reader_hint="ACR122", interval=0.1, hardware_beep=False):
        super().__init__(daemon=True)
        self.hardware_beep = hardware_beep  # True: leave the reader beeping on its own whenever it sees a tag
        self.beep_set = False  # whether this reader's beep-on-detection has been set yet
        self.on_event = on_event
        self.reader_hint = reader_hint.lower()
        self.interval = interval
        self.reader_name = None
        self.current_uid = None
        self.writes = queue.Queue()
        self.pending = []
        self.read_tries = 0  # failed reads of the tag that just arrived (it may still be sliding into place)
        self.reading = None  # UID of a tag whose data we're still trying to read

    def request_write(self, req):
        req.setdefault("deadline", time.time() + float(req.get("timeout") or 20))
        self.writes.put(req)

    def _pick_reader(self):
        try:
            rs = list_readers()
        except Exception:  # smart card service not running / no readers
            return None
        for r in rs:
            if self.reader_hint in str(r).lower():
                return r
        return rs[0] if rs else None

    def _set_reader(self, reader):
        name = str(reader) if reader else None
        if name != self.reader_name:
            self.reader_name = name
            self.beep_set = False  # a replugged reader starts with its own beep on again
            log.info("Reader: %s", name or "none connected")
            self.on_event({"type": "status", "reader": name})

    def _poll(self, reader):
        """One poll: returns (uid, conn) with an open connection, or (None, None) if no tag."""
        conn = reader.createConnection()
        try:
            # LEAVE_CARD: don't power the tag down on every poll (that resets other apps' connections too)
            conn.connect(disposition=SCARD_LEAVE_CARD)
            data, sw1, sw2 = conn.transmit(GET_UID)
        except (NoCardException, CardConnectionException):
            return None, None
        if (sw1, sw2) != (0x90, 0x00) or not data:
            conn.disconnect()
            return None, None
        return "".join(f"{b:02X}" for b in data), conn

    def _handle_writes(self, uid, conn):
        while True:
            try:
                self.pending.append(self.writes.get_nowait())
            except queue.Empty:
                break
        now = time.time()
        for req in list(self.pending):
            if now > req["deadline"]:
                self.pending.remove(req)
                self.on_event({"type": "writeResult", "id": req.get("id"), "ok": False,
                               "error": "timed out waiting for the mini to be placed on the reader"})
            elif conn and req.get("uid") in (None, uid):
                self.pending.remove(req)
                try:
                    write_text(conn, req.get("text"))
                    self._beep(conn, 2)  # double beep: written
                    log.info("Wrote to %s: %r", uid, req.get("text"))
                    self.on_event({"type": "writeResult", "id": req.get("id"), "ok": True,
                                   "uid": uid, "text": req.get("text")})
                except Exception as e:
                    log.warning("Write to %s failed: %s", uid, e)
                    self.on_event({"type": "writeResult", "id": req.get("id"), "ok": False,
                                   "uid": uid, "error": str(e)})

    @property
    def _acs(self):
        return "acr122" in (self.reader_name or "").lower()

    def _setup_beep(self, conn):
        if self.beep_set or not self._acs:
            return
        try:
            set_detection_beep(conn, self.hardware_beep)
            log.info("Reader beeps %s", "whenever it sees a tag (--hardware-beep)" if self.hardware_beep
                     else "only when the bridge has read a mini")
        except Exception as e:
            log.info("Couldn't change the reader's beep: %s", e)
        self.beep_set = True

    def _beep(self, conn, times=1):
        if conn and self._acs and not self.hardware_beep:
            beep(conn, times)

    def _report_tag(self, uid, text, text_read=True):
        log.info("Tag detected: %s%s", uid, f"  text={text!r}" if text else "" if text_read else "  (sticker data not read)")
        # text_read False: the tag left before its data could be read. Foundry still knows the mini by its UID.
        self.on_event({"type": "tag", "uid": uid, "text": text, "textRead": text_read})

    def run(self):
        last_error = None
        while True:
            reader = self._pick_reader()
            self._set_reader(reader)
            if reader is None:
                time.sleep(1.0)
                continue
            conn = None
            try:
                uid, conn = self._poll(reader)
                if conn:
                    self._setup_beep(conn)
                # A quick tap can leave the reader while its data is still being read. Never drop it: the UID is
                # enough for minis assigned in Foundry.
                if self.reading and self.reading != uid:
                    log.info("Tag %s left the reader before its sticker data could be read", self.reading)
                    self._report_tag(self.reading, None, text_read=False)
                    self.reading, self.read_tries = None, 0
                if uid != self.current_uid:
                    if self.current_uid:
                        log.info("Tag removed: %s", self.current_uid)
                        self.on_event({"type": "removed", "uid": self.current_uid})
                        self.current_uid = None
                    if uid:
                        text_read = True
                        try:
                            text = read_text(conn)
                            # A tag that's still sliding into the field can read as blank: check once more.
                            if text is None and self.read_tries == 0:
                                raise TagError("blank on the first read")
                        except Exception as e:
                            # A tag that's still moving into the field often fails its first read: try a few more polls
                            # before deciding it has no data, or a mini that carries its identity looks blank.
                            self.read_tries += 1
                            if self.read_tries < 4:
                                log.debug("Read of %s failed (try %d), retrying: %s", uid, self.read_tries, e)
                                self.reading = uid
                                time.sleep(self.interval)
                                continue
                            log.info("No NDEF data on %s: %s", uid, e)
                            text = None
                            # Only an unformatted sticker is known to be blank; other errors mean we couldn't tell.
                            text_read = "NDEF-formatted" in str(e)
                        self.reading, self.read_tries = None, 0
                        self._report_tag(uid, text, text_read)
                        self._beep(conn)
                    self.current_uid = uid
                self._handle_writes(uid, conn)
                last_error = None
            except Exception as e:  # reader unplugged mid-read, service restart, etc.
                if str(e) != last_error:  # log each new kind of problem once, not every poll
                    log.info("Reader poll error: %s", e)
                last_error = str(e)
            finally:
                if conn:
                    try:
                        conn.disconnect()
                    except Exception:
                        pass
            time.sleep(self.interval)


# ---------------------------------------------------------------------------
# Pairing page (so the GM never has to type the bridge's address)
# ---------------------------------------------------------------------------

def bridge_addresses(host, port):
    """ws:// addresses a browser on this computer could use to reach the bridge, best first."""
    if host not in ("0.0.0.0", "", "::"):
        return [f"ws://{host}:{port}"]
    names = [socket.gethostname()]
    ips = []
    try:  # the address used for outgoing traffic (no packet is actually sent)
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(("192.0.2.1", 9))
            ips.append(s.getsockname()[0])
    except OSError:
        pass
    try:
        ips += [ai[4][0] for ai in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET)]
    except OSError:
        pass
    ips = [ip for ip in dict.fromkeys(ips) if not ip.startswith(("127.", "169.254."))]
    return [f"ws://{h}:{port}" for h in names + ips] + [f"ws://127.0.0.1:{port}"]


PAIR_PAGE = """<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>Duel Minis: connect the reader</title>
<style>
 body { font-family: system-ui, sans-serif; background: #222; color: #eee; margin: 0; padding: 1.5rem; text-align: center; }
 h1 { font-size: 1.3rem; } .from { opacity: .75; word-break: break-all; }
 button { font-size: 1.2rem; padding: .6rem 2rem; border-radius: 8px; border: none; background: #3a3; color: #fff; cursor: pointer; }
 .ok { color: #6d6; font-size: 1.2rem; } .bad { color: #f88; } code { font-size: 1.3rem; background: #333; padding: .2rem .5rem; border-radius: 4px; }
</style></head><body>
<h1>Duel Minis NFC reader</h1>
<div id="main"></div>
<script>
const addresses = __ADDRESSES__;
const from = __FROM__;
const main = document.getElementById("main");
const manual = `<p>Type this into Foundry instead:<br><b>Configure Settings &rarr; Duel Minis &rarr; Reader computer</b></p>
  <p><code>__NAME__</code></p>`;
let done = false;
if (!window.opener || !from) {
  main.innerHTML = `<p>Open this page with the <b>Find my reader</b> button in Foundry (Manage minis).</p>` + manual;
} else {
  main.innerHTML = `<p>Connect Foundry at<br><span class="from"></span><br>to the NFC reader on this computer?</p>
    <button id="go">Connect</button>`;
  main.querySelector(".from").textContent = from;
  document.getElementById("go").onclick = () => {
    main.innerHTML = "<p>Connecting&hellip;</p>";
    window.opener.postMessage({ type: "duel-minis-pair", addresses }, from);
    setTimeout(() => { if (!done) main.innerHTML = `<p class="bad">Foundry didn't answer.</p>` + manual; }, 10000);
  };
}
window.addEventListener("message", ev => {
  if (ev.origin !== from || ev.data?.type !== "duel-minis-paired") return;
  done = true;
  if (ev.data.ok) {
    main.innerHTML = `<p class="ok">&#10004; Connected! You can close this window.</p>`;
    setTimeout(() => window.close(), 2000);
  } else main.innerHTML = `<p class="bad">Foundry couldn't reach the reader from that page.</p>` + manual;
});
</script></body></html>"""


def start_pair_server(port, addresses):
    """Serve the pairing page on localhost only (it's opened in a browser on this computer)."""
    def js(value):
        return json.dumps(value).replace("</", "<\\/")

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            url = urlparse(self.path)
            if url.path not in ("/", "/pair"):
                self.send_error(404)
                return
            origin = parse_qs(url.query).get("from", [""])[0]
            if not origin.startswith(("http://", "https://")):
                origin = ""
            name = addresses[0].removeprefix("ws://").removesuffix(f":{port - 1}") if addresses else "?"
            body = (PAIR_PAGE.replace("__ADDRESSES__", js(addresses)).replace("__FROM__", js(origin))
                    .replace("__NAME__", html.escape(name))).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, fmt, *args):
            log.debug("pair page: " + fmt, *args)

    try:
        server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    except OSError as e:
        log.warning("Pairing page unavailable (port %d: %s). Type the address into Foundry instead.", port, e)
        return
    threading.Thread(target=server.serve_forever, daemon=True).start()
    log.info("Pairing page on http://localhost:%d/  (addresses offered: %s)", port, ", ".join(addresses))


# ---------------------------------------------------------------------------
# WebSocket server
# ---------------------------------------------------------------------------

async def serve(host, port, reader_hint, hardware_beep=False):
    clients = set()
    loop = asyncio.get_running_loop()

    async def _safe_send(ws, data):
        try:
            await ws.send(data)
        except Exception:
            clients.discard(ws)

    held = {}  # a tap made while no Foundry page was connected, delivered when one connects soon after

    async def deliver_held(ws):
        # Wait a moment: "Find my reader" opens test connections that close right after the hello.
        await asyncio.sleep(1.5)
        if ws in clients and held and time.time() - held["at"] < HOLD_TAP_SECONDS:
            log.info("Delivering the held tap %s", held["msg"]["uid"])
            msg = held["msg"]
            held.clear()
            await _safe_send(ws, json.dumps(msg))

    def broadcast(msg):
        if not clients and msg.get("type") == "tag":
            held.update(msg=msg, at=time.time())
            log.info("No Foundry page connected yet: holding this tap for %ds", HOLD_TAP_SECONDS)
        data = json.dumps(msg)
        for ws in list(clients):
            asyncio.ensure_future(_safe_send(ws, data))

    tag_reader = TagReader(lambda m: loop.call_soon_threadsafe(broadcast, m), reader_hint, hardware_beep=hardware_beep)

    async def handler(ws, path=None):
        clients.add(ws)
        log.info("Foundry client connected (%d total)", len(clients))
        try:
            await ws.send(json.dumps({"type": "status", "reader": tag_reader.reader_name}))
            if held:
                asyncio.ensure_future(deliver_held(ws))
            async for raw in ws:
                try:
                    msg = json.loads(raw)
                except ValueError:
                    continue
                if msg.get("type") == "write":
                    tag_reader.request_write(msg)
        except websockets.ConnectionClosed:
            pass
        finally:
            clients.discard(ws)
            log.info("Foundry client disconnected (%d total)", len(clients))

    async with websockets.serve(handler, host, port):
        log.info("Listening on ws://%s:%d", host, port)
        start_pair_server(port + 1, bridge_addresses(host, port))
        tag_reader.start()
        await asyncio.Future()  # run forever


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--host", default="127.0.0.1",
                   help="interface to listen on (default: localhost only; use 0.0.0.0 when Foundry is opened "
                        "from another machine's address, see README)")
    p.add_argument("--port", type=int, default=8765)
    p.add_argument("--reader", default="ACR122", help="substring of the reader name to use")
    p.add_argument("--hardware-beep", action="store_true",
                   help="let the reader beep by itself whenever a tag comes near it (its factory behaviour), instead of "
                        "beeping only once the bridge has read the mini")
    p.add_argument("--print", action="store_true", help="just print what's tapped; don't start the WebSocket server")
    p.add_argument("--log-file", help="also write the log to this file")
    p.add_argument("-v", "--verbose", action="store_true")
    args = p.parse_args()

    handlers = [logging.FileHandler(args.log_file, encoding="utf-8")] if args.log_file else []
    if sys.stderr is not None:  # pythonw on Windows has no console
        handlers.append(logging.StreamHandler())
    logging.basicConfig(level=logging.DEBUG if args.verbose else logging.INFO,
                        format="%(asctime)s %(levelname)s %(message)s", handlers=handlers or None)

    if args.print:
        TagReader(lambda m: None, args.reader, hardware_beep=args.hardware_beep).run()
    else:
        try:
            asyncio.run(serve(args.host, args.port, args.reader, args.hardware_beep))
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
