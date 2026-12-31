import hashlib
import json
import os
import shutil
import sqlite3
import tarfile
from pathlib import Path

os.umask(0o077)
files = {
    p.name: p
    for p in map(
        Path,
        [
            "index/meetings.sqlite",
            "index/meetings.sqlite.status.json",
            "state/control.json",
            "state/session.json",
            "control/requests.sqlite",
            "secrets/ccxp.env",
        ],
    )
}
assert not Path("bridge/ack").exists()
with tarfile.open("bootstrap.gz", "r:gz") as t:
    seen = set()
    for m in t:
        assert m.isfile() and m.name in files and m.name not in seen
        seen.add(m.name)
        p = files[m.name]
        with p.with_suffix(".stage").open("wb") as f:
            shutil.copyfileobj(t.extractfile(m), f)
        p.with_suffix(".stage").replace(p)
    assert set(files) - seen <= {"session.json"}
for name in ("requests.sqlite", "meetings.sqlite"):
    db = sqlite3.connect("file:" + str(files[name]) + "?mode=ro", uri=True)
    assert db.execute("pragma integrity_check").fetchall() == [("ok",)]
    db.close()
status = files["meetings.sqlite.status.json"].read_bytes()
s = json.loads(status)
c = json.loads(files["control.json"].read_bytes())
assert c["fingerprint"] == hashlib.sha256(files["ccxp.env"].read_bytes()).hexdigest()
assert c["scheduleVersion"] == 1
if "session.json" in seen:
    assert json.loads(files["session.json"].read_bytes()).get("token")
assert s["state"] in ("healthy", "auth_required", "unavailable")
print(
    "Integrity and credential match OK. Session present:",
    "session.json" in seen,
    "state:",
    s["state"],
    "running:",
    bool(s.get("running")),
    "next:",
    s.get("nextRunAt"),
)
Path("bridge/ack").write_bytes(status)
