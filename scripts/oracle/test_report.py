import json
import subprocess
import unittest
from unittest.mock import patch

import report


class ReportTest(unittest.TestCase):
    @patch("report.docker")
    def test_only_aggregates_leave_logs(self, docker):
        docker.side_effect = [
            b"running healthy 0",
            b"2026-12-11T18:03:00Z X digest worker failed: secret\n"
            b"2026-12-11T18:04:00Z X digest worker failed: private\n"
            b"2026-12-11T18:05:00Z X feed returned 404: private\n",
        ]
        result = report.service(report.CORE)
        self.assertEqual(result["events"], {
            "digestWorker": {"count": 2, "last": "2026-12-11T18:04:00Z"},
            "feed404": {"count": 1, "last": "2026-12-11T18:05:00Z"},
        })
        self.assertNotIn("secret", json.dumps(result))
        self.assertNotIn("private", json.dumps(result))

    @patch("report.docker", side_effect=subprocess.TimeoutExpired("docker", 20))
    def test_unavailable_is_not_healthy(self, docker):
        result = json.loads(report.snapshot())
        self.assertIsNone(result["queues"])
        self.assertEqual(result["services"], dict.fromkeys(report.SERVICES))
