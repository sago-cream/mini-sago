import fcntl
import json
import re
import sqlite3
import subprocess
import sys
import tempfile
import time
from pathlib import Path

status = Path("index/meetings.sqlite.status.json")
ack = Path("bridge/ack")
queue = Path("control/requests.sqlite")


def remote(*args, data=None, stream=None):
    result = subprocess.run(
        ["venv/bin/python", "-I", "client.py", *args],
        input=data,
        stdin=stream,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        timeout=1800,
        check=True,
    )
    return result.stdout


def flush():
    body = status.read_bytes()
    if body == ack.read_bytes():
        return
    s = json.loads(body)
    if not s.get("running") and s["state"] == "healthy":
        print("Publishing completed index", flush=True)
        with tempfile.TemporaryFile(dir="bridge") as gz:
            subprocess.run(
                ["gzip", "-4c", "index/meetings.sqlite"], stdout=gz, check=True
            )
            gz.seek(0)
            remote("publish", stream=gz)
    remote("status", data=body)
    tmp = ack.with_suffix(".tmp")
    tmp.write_bytes(body)
    tmp.replace(ack)
    print("Status acknowledged", flush=True)


def receive():
    req = json.loads(remote("poll"))
    if req is None:
        return
    key = req["id"]
    if not re.fullmatch("[0-9a-f]{64}", key):
        raise ValueError()
    db = sqlite3.connect("file:" + str(queue) + "?mode=rw", uri=True)
    try:
        with db:
            row = db.execute("select state from requests where id=?", (key,)).fetchone()
            if not row:
                if db.execute(
                    "select 1 from requests where state in ('queued','running')"
                ).fetchone():
                    raise RuntimeError()
                db.execute(
                    "insert into requests(id,requestedAt,state) values (?,?,'queued')",
                    (key, req["requestedAt"]),
                )
                db.execute(
                    "delete from requests where rowid not in (select rowid from requests order by rowid desc limit 100)"
                )
                db.execute(
                    "delete from request_keys where requestId not in (select id from requests)"
                )
            elif row[0] in ("completed", "failed", "auth_required"):
                remote("finish", key, row[0])
                return
    finally:
        db.close()
    if req.get("state") != "running":
        remote("start", key)
    return key


def cycle():
    flush()
    key = receive()
    with subprocess.Popen(
        ["../../bun", "src/main.ts", "--once"],
        cwd="app/ccxp",
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    ) as job:
        while job.poll() is None:
            if status.read_bytes() != ack.read_bytes() and json.loads(
                status.read_bytes()
            ).get("running"):
                try:
                    flush()
                except (OSError, subprocess.SubprocessError):
                    print("Retrying status delivery", flush=True)
            time.sleep(2)
        if job.returncode:
            raise RuntimeError()
    flush()
    if key:
        receive()


if __name__ == "__main__":
    with open("bridge/lock", "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        try:
            cycle()
        except subprocess.CalledProcessError as e:
            print(
                "Transfer failed, retry next cycle:",
                e.cmd[3] if len(e.cmd) > 3 else "gzip",
                flush=True,
            )
            sys.exit(1)
        except (
            OSError,
            ValueError,
            RuntimeError,
            sqlite3.Error,
            subprocess.TimeoutExpired,
        ) as e:
            print("Cycle failed, retry next cycle:", type(e).__name__, flush=True)
            sys.exit(1)
