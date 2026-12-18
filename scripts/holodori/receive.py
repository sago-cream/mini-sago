"""Receive a signed Box schedule on the private edge bridge."""
import json
import os
import socket
import subprocess
import tempfile
import time
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

schedule = Path("chapters.json")


class Receiver(BaseHTTPRequestHandler):
    def address_string(self):
        return "edge"

    def do_POST(self):
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if self.path != "/api/holodori/chapters" or not 0 < size <= 16384:
                raise ValueError()
            envelope = json.loads(self.rfile.read(size))
            payload = envelope["payload"].encode()
            with tempfile.NamedTemporaryFile() as signature:
                signature.write(envelope["signature"].encode())
                signature.flush()
                subprocess.run(
                    ["ssh-keygen", "-Y", "verify", "-f", "/etc/minisago-chapters.signers",
                     "-I", "box", "-n", "minisago-chapters", "-s", signature.name],
                    input=payload, check=True, timeout=3, capture_output=True)
            data = json.loads(payload)
            stamp = data["generatedAt"]
            if (set(data) != {"title", "chapters", "generatedAt"}
                    or type(stamp) is not int or abs(time.time() - stamp) > 600
                    or not isinstance(data["title"], str) or not data["title"].strip()
                    or len(data["title"]) > 200 or not 1 <= len(data["chapters"]) <= 64):
                raise ValueError()
            previous = 0
            for index, row in enumerate(data["chapters"], 1):
                if (set(row) != {"chapter", "startsAt", "endsAt"}
                        or any(type(v) is not int for v in row.values())
                        or row["chapter"] != index
                        or not previous <= row["startsAt"] < row["endsAt"] < stamp + 90 * 86400):
                    raise ValueError()
                previous = row["endsAt"]
            if schedule.exists() and stamp <= json.loads(schedule.read_bytes())["generatedAt"]:
                self.send_error(409)
                return
        except (ValueError, TypeError, KeyError, AttributeError, subprocess.SubprocessError):
            self.send_error(400)
            return
        tmp = schedule.with_suffix(".tmp")
        tmp.write_bytes(payload)
        os.chmod(tmp, 0o644)
        tmp.replace(schedule)
        self.send_response(204)
        self.end_headers()


class Server(HTTPServer):
    def get_request(self):
        sock, addr = super().get_request()
        sock.settimeout(5)
        return sock, addr


server = Server(("localhost", 0), Receiver, bind_and_activate=False)
server.socket.close()
server.socket = socket.socket(fileno=3)
server.server_name = "edge"
server.server_port = 0
server.serve_forever()
