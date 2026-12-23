"""A browser's terminal, as far as the tests of the image and the installer need one. Standard library only."""
import base64
import hashlib
import http.client
import json
import os
import re
import socket
import struct
import time

COOKIE, KEY = "test-cookie", "test-key"


def sign_in_sql():
    """Makes an owner and a browser that is signed in. The passkey of the owner is no real one."""
    digest = lambda text: hashlib.sha256(text.encode()).hexdigest()
    return ("INSERT OR IGNORE INTO users (id, username, created_at) VALUES ('test', 'test', '');"
            "INSERT OR IGNORE INTO web_sessions (token_hash, key_hash, user_id, created_at, last_seen_at, expires_at, user_agent)"
            " VALUES ('%s', '%s', 'test', '', '', '2999-01-01T00:00:00Z', '');" % (digest(COOKIE), digest(KEY)))


def headers(origin):
    return {"Cookie": "portal_web=" + COOKIE, "Origin": origin}


def request(address, origin, method, path):
    connection = http.client.HTTPConnection(*address, timeout=20)
    try:
        connection.request(method, path, headers={**headers(origin), "X-Portal-Key": KEY})
        return json.loads(connection.getresponse().read())
    finally:
        connection.close()


class Terminal:
    def __init__(self, address, origin):
        self.shown = b""
        self.socket = socket.create_connection(address, timeout=20)
        lines = ["GET /api/sessions/terminal HTTP/1.1", "Host: portal", "Connection: Upgrade", "Upgrade: websocket", "Sec-WebSocket-Version: 13",
                 "Sec-WebSocket-Key: " + base64.b64encode(os.urandom(16)).decode(), "Sec-WebSocket-Protocol: portal, " + KEY]
        self.socket.sendall("\r\n".join([*lines, *(name + ": " + value for name, value in headers(origin).items()), "", ""]).encode())
        self.stream = self.socket.makefile("rb")
        status = self.stream.readline()
        assert b" 101 " in status, status
        while self.stream.readline() != b"\r\n":
            pass

    def send(self, message):
        """A dict is a control message, a string is typed."""
        typed = isinstance(message, str)
        body, mask = (message if typed else json.dumps(message)).encode(), os.urandom(4)
        length = bytes([0x80 | len(body)]) if len(body) < 126 else b"\xfe" + struct.pack(">H", len(body))
        self.socket.sendall((b"\x82" if typed else b"\x81") + length + mask + bytes(byte ^ mask[at % 4] for at, byte in enumerate(body)))

    def receive(self):
        """The next control message, or None for output, which is kept. EOFError when the server is gone."""
        head = self.stream.read(2)
        if len(head) < 2:
            raise EOFError()
        length = head[1] & 127
        if length > 125:
            length = struct.unpack(*((">H", self.stream.read(2)) if length == 126 else (">Q", self.stream.read(8))))[0]
        body = self.stream.read(length)
        if head[0] & 15 == 1:
            return json.loads(body)
        if head[0] & 15 == 2:
            self.shown += body
        return None

    def answer(self, kind):
        while True:
            message = self.receive()
            if message and message["type"] == "host_key_verification":
                self.send({"type": "host_key_response", "accepted": True})
            elif message:
                assert message["type"] == kind, message
                return message

    def start(self, session, **more):
        self.send({"cols": 80, "rows": 24, **session, **more})
        self.answer("started")
        return self

    def until(self, pattern, seconds=20):
        """Read until the output holds this, and return everything up to there."""
        deadline = time.monotonic() + seconds
        while not re.search(pattern, self.shown):
            assert time.monotonic() < deadline, "%r is not in %r" % (pattern, self.shown[-500:])
            message = self.receive()
            assert not message or message["type"] not in {"error", "closed"}, "%s after %r" % (message, self.shown[-500:])
        shown, self.shown = self.shown, b""
        return shown

    def assert_dropped(self):
        """The connection ends without a word about the session."""
        try:
            while True:
                message = self.receive()
                assert not message, message
        except (EOFError, ConnectionError):
            pass
