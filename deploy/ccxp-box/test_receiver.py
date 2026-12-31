import gzip
import hashlib
import json
import os
import sqlite3
import tempfile
import time
import unittest
from contextlib import closing
from pathlib import Path
from unittest.mock import patch

from nacl.exceptions import CryptoError
from nacl.public import Box, PrivateKey

import receive


def create(path, date):
    with closing(sqlite3.connect(path)) as db, db:
        db.executescript("""
        CREATE TABLE metadata(key, value);
        CREATE TABLE documents(id);
        INSERT INTO documents VALUES (1);
        CREATE TABLE pages(id);
        INSERT INTO pages VALUES (1);
        CREATE VIRTUAL TABLE pages_fts USING fts5(tokens);
        INSERT INTO pages_fts VALUES ('hello');
        """)
        db.execute(
            "INSERT INTO metadata VALUES ('coverage',?)",
            (json.dumps({"checkedAt": date, "listed": 1}),),
        )


class Transfer(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.addCleanup(os.chdir, Path.cwd())
        os.chdir(temp.name)
        self.enterContext(
            patch.multiple(
                receive, INDEX=Path("live"), STATUS=Path("status"), QUEUE=Path("queue")
            )
        )
        create("live", "2026-01-02")

    def test_authentication_and_replay(self):
        sender, receiver = PrivateKey.generate(), PrivateKey.generate()
        client = Box(sender, receiver.public_key)
        server = Box(receiver, sender.public_key)
        Path("seed").write_bytes(b"test")
        packet = client.encrypt(f"{int(time.time())} bootstrap 0\n".encode())
        with self.assertRaises(CryptoError):
            receive.handle(server, packet[:-1] + bytes([packet[-1] ^ 1]))
        reply = receive.handle(server, packet)
        self.assertEqual(client.decrypt(reply), b"reply " + packet.nonce + b"test")
        with self.assertRaises(sqlite3.IntegrityError):
            receive.handle(server, packet)
        with self.assertRaises(ValueError):
            receive.handle(server, client.encrypt(b"1 bootstrap 0\n"))

    def test_snapshot(self):
        key = "c" * 32
        for date in ("2026-01-01", "2026-01-03"):
            create(date, date)
            data = gzip.compress(Path(date).read_bytes())
            receive.dispatch(f"put {key} 0", data[:123])
            with self.assertRaises(ValueError):
                receive.dispatch(f"put {key} 124", data[123:])
            receive.dispatch(f"put {key} 123", data[123:])
            with self.assertRaises(ValueError):
                receive.dispatch(f"commit {key} " + "0" * 64, b"")
            cmd = f"commit {key} " + hashlib.sha256(data).hexdigest()
            if date == "2026-01-01":
                with self.assertRaises(ValueError):
                    receive.dispatch(cmd, b"")
                self.assertEqual(
                    receive.coverage(receive.INDEX)["checkedAt"], "2026-01-02"
                )
            else:
                status = json.dumps(
                    {"state": "healthy", "coverage": receive.coverage(date)}
                ).encode()
                with self.assertRaises(ValueError):
                    receive.dispatch("status", status)
                receive.dispatch(cmd, b"")
                receive.dispatch(cmd, b"")
                receive.dispatch("status", status)
                self.assertEqual(receive.coverage(receive.INDEX)["checkedAt"], date)

    def test_sync_request(self):
        key = "a" * 64
        with closing(sqlite3.connect("queue")) as db, db:
            db.execute("CREATE TABLE requests(id, state, startedAt, finishedAt)")
            db.execute("INSERT INTO requests VALUES (?, 'queued', NULL, NULL)", (key,))
        self.assertEqual(json.loads(receive.queue("poll"))["id"], key)
        receive.queue(f"start {key}")
        self.assertEqual(json.loads(receive.queue("poll"))["state"], "running")
        receive.queue(f"finish {key} completed")
        receive.queue(f"finish {key} failed")
        self.assertIsNone(json.loads(receive.queue("poll")))
        with closing(sqlite3.connect("queue")) as db:
            self.assertEqual(
                db.execute("SELECT state FROM requests").fetchone()[0], "completed"
            )
