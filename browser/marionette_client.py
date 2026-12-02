"""Original, synchronous Marionette v3 TCP client using only Python stdlib.

Protocol source pin: Firefox 157.0.1, 0c469c2352451630bc69fc328c9f0c589c6c534d.
No WebDriver HTTP server, third-party client, browser download, or installation.
"""

import json
import socket


class ProtocolError(Exception):
    pass


class RemoteError(Exception):
    def __init__(self, error):
        self.error = error
        super().__init__(json.dumps(error, ensure_ascii=False))


class MarionetteClient:
    MAX_PACKET = 8 * 1024 * 1024

    def __init__(self, connection):
        self.socket = connection
        self.buffer = bytearray()
        self.sequence = 0
        self.greeting = None

    @classmethod
    def connect(cls, port, timeout=25):
        client = cls(socket.create_connection(("127.0.0.1", port), timeout))
        try:
            greeting = client.receive()
            if not isinstance(greeting, dict) or greeting.get("applicationType") != "gecko" \
                    or greeting.get("marionetteProtocol") != 3:
                raise ProtocolError("Expected Gecko Marionette protocol 3 greeting")
            client.greeting = greeting
            return client
        except BaseException:
            client.close()
            raise

    @staticmethod
    def encode(packet):
        body = json.dumps(packet, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        return str(len(body)).encode("ascii") + b":" + body

    def _read(self):
        chunk = self.socket.recv(65536)
        if not chunk:
            raise ProtocolError("EOF while reading a Marionette packet")
        self.buffer.extend(chunk)

    def receive(self):
        while b":" not in self.buffer:
            if len(self.buffer) > 10:
                raise ProtocolError("Length prefix exceeds 10 digits")
            self._read()
        prefix, _, _ = self.buffer.partition(b":")
        if not prefix or len(prefix) > 10 or not all(48 <= n <= 57 for n in prefix):
            raise ProtocolError("Invalid decimal byte length")
        length = int(prefix)
        if not 0 < length <= self.MAX_PACKET:
            raise ProtocolError("Packet length outside bounded range")
        start = len(prefix) + 1
        while len(self.buffer) < start + length:
            self._read()
        body = bytes(self.buffer[start:start + length])
        del self.buffer[:start + length]
        try:
            return json.loads(body.decode("utf-8"))
        except (UnicodeError, ValueError) as error:
            raise ProtocolError("Invalid UTF-8 JSON") from error

    def request(self, name, parameters=None):
        self.sequence += 1
        self.socket.sendall(self.encode([0, self.sequence, name, parameters or {}]))
        response = self.receive()
        if not isinstance(response, list) or len(response) != 4 or response[0] != 1 \
                or type(response[1]) is not int or response[1] != self.sequence:
            raise ProtocolError("Unexpected response type, shape, or command ID")
        if response[2] is not None:
            raise RemoteError(response[2])
        return response[3]

    def execute(self, script, args=None, asynchronous=False):
        result = self.request("WebDriver:ExecuteAsyncScript" if asynchronous else "WebDriver:ExecuteScript", {
            "script": script, "args": args or [], "newSandbox": True,
            "filename": "beside-firefox-runtime", "line": 1,
        })
        return self.value(result)

    @staticmethod
    def value(body):
        # Command bodies differ: scripts/primitives use {value:...}, handles
        # can be a direct array. Keep request() available for raw protocol data.
        return body["value"] if isinstance(body, dict) and "value" in body else body

    def close(self):
        self.socket.close()
