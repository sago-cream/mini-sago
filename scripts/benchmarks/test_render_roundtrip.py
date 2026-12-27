import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


def fixture(count=8, warm=False):
    report = dict(collectedAt="2026-09-20", runs=[], events=[],
                  comparison="optimized-cold-vs-warm" if warm else "original-vs-optimized")
    for i in range(count):
        pair = i // 2 + 1
        report["runs"].append(dict(
            id=str(i), replyId=f"private-{warm}-{i}", pair=pair,
            variant="optimized" if i % 2 else "baseline",
            mode="serial" if pair == 4 else "parallel", startedAt=0, elapsedMs=10,
            answer=dict(reply="same text"), contextCounts=dict(answer=0),
            profiles=dict(answer=dict(model="gpt-5.6-luna", reasoningEffort="high")), prompts={},
        ))
        for name, start in [("host.routing", 2), ("host.answer_dispatch", 6)]:
            for at, phase in enumerate(["start", "end"], start):
                report["events"].append(dict(run=str(i), scope="host", name=name, at=at, phase=phase))
    return report


class ReportTest(unittest.TestCase):
    def render(self, *reports):
        with tempfile.TemporaryDirectory() as folder:
            target = Path(folder) / "report.html"
            args = [sys.executable, Path(__file__).with_name("render-roundtrip.py")]
            for i, report in enumerate(reports):
                path = Path(folder) / f"{i}.json"
                path.write_text(json.dumps(report))
                args.append(path)
                if i == 0:
                    args.append(target)
            subprocess.run(args, check=True, capture_output=True)
            page = target.read_text()
        self.assertNotIn("private-", page)
        data = page.split('<script id="data" type="application/json">')[1].split("</script>")[0]
        return page.split('<script id="data"')[0], json.loads(data)

    def test_partial(self):
        for count in (0, 1, 2):
            with self.subTest(count=count):
                page, _ = self.render(fixture(count))
                self.assertIn(f"{count} measured " + ("reply" if count == 1 else "replies"), page)
                self.assertNotIn("Three concurrent paired runs", page)

    def test_cold_only(self):
        for extra in [(), (fixture(0, warm=True),)]:
            with self.subTest(empty=bool(extra)):
                page, data = self.render(fixture(), *extra)
                self.assertEqual(list(data), ["original"])
                self.assertIn("8 measured replies", page)
                self.assertNotIn('value="warm"', page)
                self.assertNotIn("retained runtime", page)
                self.assertNotIn("experiment 2", page.lower())

    def test_warm_only_without_idle(self):
        page, data = self.render(fixture(warm=True))
        self.assertEqual(list(data), ["warm"])
        self.assertNotIn("idle", data["warm"])
        self.assertNotIn('value="original"', page)
        self.assertIn("8 measured replies", page)

    def test_both_with_zero_idle(self):
        warm = fixture(warm=True)
        warm["idle"] = dict(cpuPercentOfOneCore=0, durationMs=30000,
                            end=dict(rssBytes=0, processes=[]))
        page, data = self.render(fixture(), warm)
        self.assertIn("16 measured replies", page)
        self.assertIn('value="warm"', page)
        self.assertIn('value="original"', page)
        self.assertEqual(data["warm"]["idle"]["cpuPercent"], 0)
        self.assertEqual(data["warm"]["idle"]["rssMiB"], 0)

    def test_same_reply_id(self):
        rows = fixture(2)
        rows["runs"][1]["replyId"] = rows["runs"][0]["replyId"]
        page, _ = self.render(rows)
        self.assertIn("1 measured reply", page)

    def test_repeated_reply_cannot_complete_a_pair(self):
        rows = fixture()
        rows["runs"][1]["replyId"] = rows["runs"][0]["replyId"]
        page, _ = self.render(rows)
        self.assertIn("7 measured replies", page)
        self.assertNotIn("Three concurrent paired runs", page)

    def test_legacy_standalone(self):
        rows = fixture()
        del rows["comparison"]
        page, data = self.render(rows)
        self.assertEqual(list(data), ["original"])
        self.assertIn("8 measured replies", page)
        self.assertNotIn('value="warm"', page)

    def test_cold_cannot_be_supplied_as_warm(self):
        with self.assertRaises(subprocess.CalledProcessError):
            self.render(fixture(), fixture())


if __name__ == "__main__":
    unittest.main()
