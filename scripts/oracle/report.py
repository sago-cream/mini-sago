"""Publish aggregate workflow evidence to the unprivileged Oracle T3 user."""
import datetime
import json
from pathlib import Path
import re
import subprocess

ROOT = Path(__file__).resolve().parent
T3 = "sago-cloud-t3-t3-1"
CORE = "sago-cloud-bot-core-bot-core-1"
SERVICES = [CORE, "sago-cloud-minisago-worker-worker-1", T3,
            "sago-cloud-ccxp-ccxp-collector-1"]
EVENTS = {
    "feed404": "X feed returned 404",
    "feed500": "X feed returned 500",
    "holodoriCollection": "Failed to collect @hololive_dreams posts",
    "digestWorker": "X digest worker failed",
    "digestDelivery": "Some X digest destinations failed",
    "githubWebhook": "Failed to process GitHub PR webhook",
    "permissions": "Missing Permissions",
    "errors": "error:",
}


def docker(*args, data=None):
    return subprocess.run(["docker", *args], input=data, stdout=subprocess.PIPE,
                          stderr=subprocess.STDOUT, check=True, timeout=20).stdout


def service(name):
    try:
        status = docker("inspect", "--format",
                        "{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{end}} {{.RestartCount}}",
                        name).decode().strip()
        logs = docker("logs", "--since", "24h", "--tail", "10000", "--timestamps", name)
        lines = logs.decode(errors="replace").splitlines()
        events = {}
        for key, marker in EVENTS.items():
            hits = [line for line in lines if marker in line]
            if hits:
                stamp = re.match(r"^[0-9T:.Z-]+Z ", hits[-1])
                events[key] = dict(count=len(hits), last=stamp[0].strip() if stamp else None)
        return dict(statusHealthRestarts=status, events=events, tailLimitReached=len(lines) >= 10000)
    except subprocess.SubprocessError:
        return None


def snapshot():
    result = dict(asOf=datetime.datetime.now(datetime.timezone.utc).isoformat(),
                  services={name: service(name) for name in SERVICES})
    try:
        result["queues"] = json.loads(docker("exec", CORE, "bun", "-e", (ROOT / "queues.js").read_text()))
    except (subprocess.SubprocessError, ValueError):
        result["queues"] = None
    return json.dumps(result, indent=2).encode() + b"\n"


if __name__ == "__main__":
    # Only replace the known bundled symlink. Never follow a writable volume
    # path as root. New containers get the same launcher on the next tick.
    docker("exec", "-i", T3, "sh", "-ec", """
      cd /usr/local/bin
      if [ "$(readlink -f codex)" = /usr/local/install/global/node_modules/@openai/codex/bin/codex.js ]; then
        cat > codex.launcher
        chmod 755 codex.launcher
        mv -Tf codex.launcher codex
      fi
    """, data=(ROOT / "launcher").read_bytes())
    docker("exec", "-i", "-u", "bun", T3, "sh", "-ec",
           'cd "$HOME/.t3"; umask 077; cat > oracle-status.tmp; mv -Tf oracle-status.tmp oracle-status.json',
           data=snapshot())
