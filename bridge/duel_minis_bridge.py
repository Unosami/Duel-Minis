#!/usr/bin/env python3
"""Duel Minis bridge: reads NFC tags on a PC/SC reader (ACR122U) and sends them to Foundry VTT
over a WebSocket. Works on Linux (pcscd) and Windows (built-in Smart Card service).

Messages sent to Foundry (JSON):
  {"type": "status", "reader": "<reader name>" | null}
  {"type": "tag", "uid": "04A1B2C3D4E5F6", "text": "<NDEF text record>" | null}
  {"type": "removed", "uid": "04A1B2C3D4E5F6"}
  {"type": "writeResult", "id": "...", "ok": true|false, "uid": "...", "text": "...", "error": "..."}

Messages accepted from Foundry:
  {"type": "write", "id": "...", "uid": "<only write to this tag>" | null, "text": "<text to store>" | null (erase)}
    The write happens as soon as a matching tag is on the reader (waits up to `timeout` seconds, default 20).

Run with --print to just print what's tapped (no WebSocket server).
"""
import argparse
import asyncio
import json
import logging
import queue
import sys
import threading
import time

import websockets
from smartcard.System import readers as list_readers
from smartcard.Exceptions import CardConnectionException, NoCardException
from smartcard.scard import SCARD_LEAVE_CARD

log = logging.getLogger("duel-minis")

GET_UID = [0xFF, 0xCA, 0x00, 0x00, 0x00]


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
# Reader thread
# ---------------------------------------------------------------------------

class TagReader(threading.Thread):
    def __init__(self, on_event, reader_hint="ACR122", interval=0.2):
        super().__init__(daemon=True)
        self.on_event = on_event
        self.reader_hint = reader_hint.lower()
        self.interval = interval
        self.reader_name = None
        self.current_uid = None
        self.writes = queue.Queue()
        self.pending = []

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
                    log.info("Wrote to %s: %r", uid, req.get("text"))
                    self.on_event({"type": "writeResult", "id": req.get("id"), "ok": True,
                                   "uid": uid, "text": req.get("text")})
                except Exception as e:
                    log.warning("Write to %s failed: %s", uid, e)
                    self.on_event({"type": "writeResult", "id": req.get("id"), "ok": False,
                                   "uid": uid, "error": str(e)})

    def run(self):
        while True:
            reader = self._pick_reader()
            self._set_reader(reader)
            if reader is None:
                time.sleep(1.0)
                continue
            conn = None
            try:
                uid, conn = self._poll(reader)
                if uid != self.current_uid:
                    if self.current_uid:
                        log.info("Tag removed: %s", self.current_uid)
                        self.on_event({"type": "removed", "uid": self.current_uid})
                    if uid:
                        try:
                            text = read_text(conn)
                        except Exception as e:
                            log.debug("No NDEF data on %s: %s", uid, e)
                            text = None
                        log.info("Tag detected: %s%s", uid, f"  text={text!r}" if text else "")
                        self.on_event({"type": "tag", "uid": uid, "text": text})
                    self.current_uid = uid
                self._handle_writes(uid, conn)
            except Exception as e:  # reader unplugged mid-read, service restart, etc.
                log.debug("Poll error: %s", e)
            finally:
                if conn:
                    try:
                        conn.disconnect()
                    except Exception:
                        pass
            time.sleep(self.interval)


# ---------------------------------------------------------------------------
# WebSocket server
# ---------------------------------------------------------------------------

async def serve(host, port, reader_hint):
    clients = set()
    loop = asyncio.get_running_loop()

    async def _safe_send(ws, data):
        try:
            await ws.send(data)
        except Exception:
            clients.discard(ws)

    def broadcast(msg):
        data = json.dumps(msg)
        for ws in list(clients):
            asyncio.ensure_future(_safe_send(ws, data))

    tag_reader = TagReader(lambda m: loop.call_soon_threadsafe(broadcast, m), reader_hint)

    async def handler(ws, path=None):
        clients.add(ws)
        log.info("Foundry client connected (%d total)", len(clients))
        try:
            await ws.send(json.dumps({"type": "status", "reader": tag_reader.reader_name}))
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
        tag_reader.start()
        await asyncio.Future()  # run forever


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--host", default="127.0.0.1",
                   help="interface to listen on (default: localhost only; use 0.0.0.0 when Foundry is opened "
                        "from another machine's address, see README)")
    p.add_argument("--port", type=int, default=8765)
    p.add_argument("--reader", default="ACR122", help="substring of the reader name to use")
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
        TagReader(lambda m: None, args.reader).run()
    else:
        try:
            asyncio.run(serve(args.host, args.port, args.reader))
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
