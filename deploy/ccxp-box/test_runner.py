import json
import os
import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from box import runner


class Relay(unittest.TestCase):
    def setUp(self):
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.addCleanup(os.chdir, Path.cwd())
        os.chdir(root.name)
        for name in ("index", "bridge", "control"):
            Path(name).mkdir()
        runner.ack.write_bytes(b"old")
        self.remote = self.enterContext(patch.object(runner, "remote"))

    def test_retry_before_ack(self):
        runner.status.write_text('{"state":"healthy","running":false}')
        Path("index/meetings.sqlite").write_bytes(b"snapshot")
        self.remote.side_effect = [OSError(), b"", b""]
        with self.assertRaises(OSError):
            runner.flush()
        self.assertEqual(runner.ack.read_bytes(), b"old")
        runner.flush()
        runner.flush()
        self.assertEqual(
            [c.args[0] for c in self.remote.call_args_list],
            ["publish", "publish", "status"],
        )
        self.assertEqual(runner.ack.read_bytes(), runner.status.read_bytes())

    def test_failed_and_running_never_replace_index(self):
        for state in (
            {"state": "healthy", "running": True},
            {"state": "unavailable", "running": False},
        ):
            body = json.dumps(state).encode()
            runner.status.write_bytes(body)
            runner.flush()
            self.remote.assert_called_with("status", data=body)

    def test_lost_finish_ack_does_not_requeue_completed_work(self):
        key = "a" * 64
        self.remote.return_value = json.dumps(
            {"id": key, "state": "queued", "requestedAt": "now"}
        )
        db = sqlite3.connect(runner.queue)
        self.addCleanup(db.close)
        db.executescript(
            "CREATE TABLE requests(id, requestedAt, state); CREATE TABLE request_keys(requestId);"
        )
        self.assertEqual(runner.receive(), key)
        self.remote.assert_called_with("start", key)
        db.execute("UPDATE requests SET state='completed'")
        db.commit()
        self.assertIsNone(runner.receive())
        self.remote.assert_called_with("finish", key, "completed")
        self.assertEqual(
            db.execute("SELECT state FROM requests").fetchall(), [("completed",)]
        )
