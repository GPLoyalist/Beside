"""Wire-level regression checks; no Firefox process is started."""

import json
from pathlib import Path
import socket
import sys
import threading
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'browser'))
from marionette_client import MarionetteClient, ProtocolError, RemoteError


class ChunkSocket:
    def __init__(self, *chunks):
        self.chunks = iter(chunks)
        self.sent = b""

    def recv(self, _size):
        return next(self.chunks, b"")

    def sendall(self, packet):
        self.sent += packet


class WireTests(unittest.TestCase):
    def test_wrapped_and_direct_command_bodies(self):
        for body, expected in [(["opaque-handle"], ["opaque-handle"]),
                               ({"value": "url"}, "url"), ({"sessionId": "id"}, {"sessionId": "id"})]:
            self.assertEqual(MarionetteClient.value(body), expected)

    def test_multibyte_utf8_length_and_fragmented_packet(self):
        # Independent literal fixture: JSON string containing one Korean syllable.
        client = MarionetteClient(ChunkSocket(b"5", b':"', b"\xed", b"\x95\x9c", b'"'))
        self.assertEqual(client.receive(), "한")
        self.assertEqual(MarionetteClient.encode("한"), b'5:"\xed\x95\x9c"')

    def test_two_packets_in_one_recv(self):
        client = MarionetteClient(ChunkSocket(b'4:true5:false'))
        self.assertIs(client.receive(), True)
        self.assertIs(client.receive(), False)

    def test_invalid_lengths(self):
        for packet in (b":{}", b"x:{}", b"-1:{}", b"0:", b"99999999:", b"11111111111"):
            with self.subTest(packet=packet), self.assertRaises(ProtocolError):
                MarionetteClient(ChunkSocket(packet)).receive()

    def test_truncated_body(self):
        with self.assertRaises(ProtocolError):
            MarionetteClient(ChunkSocket(b'4:tru')).receive()

    def test_invalid_utf8_or_json(self):
        for packet in (b"1:\xff", b"1:{"):
            with self.subTest(packet=packet), self.assertRaises(ProtocolError):
                MarionetteClient(ChunkSocket(packet)).receive()

    def test_response_id_and_shape_validation(self):
        for response in ([1, 2, None, {}], [0, 1, None, {}], [1, True, None, {}], {}):
            raw = json.dumps(response).encode()
            connection = ChunkSocket(str(len(raw)).encode() + b":" + raw)
            with self.subTest(response=response), self.assertRaises(ProtocolError):
                MarionetteClient(connection).request("test")

    def test_remote_error_preserved(self):
        error = {"error": "unsupported operation", "message": "system access required"}
        connection = ChunkSocket(MarionetteClient.encode([1, 1, error, None]))
        with self.assertRaises(RemoteError) as caught:
            MarionetteClient(connection).request("Marionette:SetContext", {"value": "chrome"})
        self.assertEqual(caught.exception.error, error)

    def test_real_socket_fragmentation_and_request_parameters(self):
        left, right = socket.socketpair()
        errors = []

        def server():
            try:
                client = MarionetteClient(right)
                self.assertEqual(client.receive(), [0, 1, "WebDriver:NewSession", {}])
                for fragment in (b"19:", b"[1,1,", b"null,", b'{"ok":1}]'):
                    right.sendall(fragment)
            except BaseException as error:
                errors.append(error)
            finally:
                right.close()

        thread = threading.Thread(target=server)
        thread.start()
        try:
            self.assertEqual(MarionetteClient(left).request("WebDriver:NewSession"), {"ok": 1})
        finally:
            left.close()
            thread.join(2)
        if errors:
            raise errors[0]


if __name__ == "__main__":
    unittest.main()
