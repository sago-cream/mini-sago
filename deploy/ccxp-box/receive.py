"""Socket-activated Oracle receiver. Only Box can submit commands."""

import gzip
import hashlib
import json
import os
import re
import socket
import socketserver
import sqlite3
import time
from contextlib import closing
from datetime import UTC, datetime
from http.server import BaseHTTPRequestHandler
from pathlib import Path

from nacl.public import Box, PrivateKey, PublicKey

CHUNK = 8 << 20
INDEX = Path("/index/meetings.sqlite")
QUEUE = Path("/control/requests.sqlite")
STATUS = INDEX.with_suffix(".sqlite.status.json")
UPLOAD = Path("upload")


def require(condition):
    if not condition:
        raise ValueError("Invalid transfer")


def coverage(path):
    with closing(sqlite3.connect(f"file:{path}?mode=ro&immutable=1", uri=True)) as db:
        db.execute("PRAGMA trusted_schema=OFF")
        row = db.execute("SELECT value FROM metadata WHERE key='coverage'").fetchone()
        return json.loads(row[0])


def publish(upload, digest):
    require(Path("current").read_text() == upload)
    with UPLOAD.open("rb") as source:
        require(hashlib.file_digest(source, "sha256").hexdigest() == digest)
    candidate = INDEX.with_suffix(".incoming")
    try:
        with gzip.open(UPLOAD, "rb") as src, candidate.open("xb") as dst:
            while block := src.read(1 << 20):
                require(dst.tell() + len(block) <= 2 << 30)
                dst.write(block)
            dst.flush()
            os.fsync(dst.fileno())
        with closing(
            sqlite3.connect(f"file:{candidate}?mode=ro&immutable=1", uri=True)
        ) as db:
            db.execute("PRAGMA trusted_schema=OFF")
            require(db.execute("PRAGMA quick_check").fetchone() == ("ok",))
            for table in ("documents", "pages", "pages_fts"):
                require(db.execute(f"SELECT 1 FROM {table} LIMIT 1").fetchone())
        new = coverage(candidate)
        old = coverage(INDEX)
        require(new["checkedAt"] >= old["checkedAt"] and new["listed"] > 0)
        candidate.chmod(0o640)
        candidate.replace(INDEX)
    finally:
        candidate.unlink(missing_ok=True)


def queue(command):
    require(QUEUE.exists())
    with closing(sqlite3.connect(QUEUE)) as db, db:
        db.row_factory = sqlite3.Row
        if command == "poll":
            row = db.execute(
                "SELECT * FROM requests WHERE state IN ('queued','running') ORDER BY rowid LIMIT 1"
            ).fetchone()
            return json.dumps(dict(row) if row else None).encode()
        now = datetime.now(UTC).isoformat()
        if match := re.fullmatch(r"start ([0-9a-f]{64})", command):
            db.execute(
                "UPDATE requests SET state='running', startedAt=? WHERE id=? AND state='queued'",
                (now, match[1]),
            )
        elif match := re.fullmatch(
            r"finish ([0-9a-f]{64}) (completed|auth_required|failed)", command
        ):
            db.execute(
                "UPDATE requests SET state=?, finishedAt=? WHERE id=? AND state IN ('queued','running')",
                (match[2], now, match[1]),
            )
        else:
            raise ValueError("Unknown operation")
        return b""


def dispatch(command, body):
    if match := re.fullmatch(r"bootstrap ([0-9]+)", command):
        with Path("seed").open("rb") as seed:
            seed.seek(int(match[1]))
            return seed.read(CHUNK)
    if match := re.fullmatch(r"put ([0-9a-f]{32}) ([0-9]+)", command):
        offset = int(match[2])
        require(0 < len(body) <= CHUNK and offset + len(body) <= 1 << 30)
        if offset == 0:
            Path("current").write_text(match[1])
            UPLOAD.write_bytes(b"")
        require(
            Path("current").read_text() == match[1] and UPLOAD.stat().st_size == offset
        )
        with UPLOAD.open("ab") as f:
            f.write(body)
    elif match := re.fullmatch(r"commit ([0-9a-f]{32}) ([0-9a-f]{64})", command):
        publish(*match.groups())
    elif command == "status":
        require(len(body) <= 65536)
        status = json.loads(body)
        require(status["state"] in ("healthy", "unavailable", "auth_required"))
        if status["state"] == "healthy" and not status.get("running"):
            require(status["coverage"] == coverage(INDEX))
        temp = STATUS.with_suffix(".tmp")
        temp.write_bytes(body)
        temp.chmod(0o640)
        temp.replace(STATUS)
    else:
        return queue(command)
    return b""


def handle(box, packet):
    header, body = box.decrypt(packet).split(b"\n", 1)
    timestamp, command = header.decode().split(" ", 1)
    now = int(time.time())
    require(abs(int(timestamp) - now) <= 120)
    nonce = packet[:24]
    with closing(sqlite3.connect("seen.sqlite")) as db, db:
        db.execute(
            "CREATE TABLE IF NOT EXISTS seen(nonce BLOB PRIMARY KEY, at INTEGER)"
        )
        db.execute("DELETE FROM seen WHERE at < ?", (now - 300,))
        db.execute("INSERT INTO seen VALUES (?, ?)", (nonce, now))
    return box.encrypt(b"reply " + nonce + dispatch(command, body))


class Handler(BaseHTTPRequestHandler):
    timeout = 30

    def log_message(self, *args):
        pass

    def do_POST(self):
        try:
            require(self.path == "/api/ccxp/transfer")
            size = int(self.headers["Content-Length"])
            require(40 <= size <= CHUNK + 256)
            packet = self.rfile.read(size)
            reply = handle(self.server.box, packet)
        except Exception as error:  # noqa: BLE001 - never forward private exception text
            print("Transfer rejected:", type(error).__name__, flush=True)
            self.send_error(400)
            return
        self.send_response(200)
        self.send_header("Content-Length", str(len(reply)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(reply)


if __name__ == "__main__":
    keys = Path(os.environ["CREDENTIALS_DIRECTORY"])
    server = socketserver.UnixStreamServer("", Handler, bind_and_activate=False)
    server.socket.close()
    server.socket = socket.socket(fileno=3)
    server.box = Box(
        PrivateKey((keys / "key").read_bytes()),
        PublicKey(bytes.fromhex((keys / "peer").read_text().strip())),
    )
    server.serve_forever()
