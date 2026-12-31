"""Box-only client. Pipe bootstrap to a private file and publish from gzip stdin."""

import hashlib
import os
import sys
import time
from pathlib import Path
from urllib.request import Request, urlopen

from nacl.public import Box, PrivateKey, PublicKey

ROOT = Path(__file__).resolve().parent
CHUNK = 8 << 20


def call(box, command, payload=b""):
    data = box.encrypt(f"{int(time.time())} {command}\n".encode() + payload)
    request = Request(
        "https://bot.hsichen.dev/api/ccxp/transfer",
        data=bytes(data),
        headers={
            "User-Agent": "MiniSago-CCXP/1.0",
            "Content-Type": "application/octet-stream",
        },
    )
    with urlopen(request, timeout=110) as response:
        reply = box.decrypt(response.read(CHUNK + 128))
    if not reply.startswith(b"reply " + data.nonce):
        raise ValueError("Unexpected acknowledgement")
    return reply[6 + len(data.nonce) :]


def main(args):
    box = Box(
        PrivateKey((ROOT / "box.key").read_bytes()),
        PublicKey(bytes.fromhex((ROOT / "oracle.pub").read_text().strip())),
    )
    if args == ["bootstrap"]:
        offset = 0
        while True:
            part = call(box, f"bootstrap {offset}")
            sys.stdout.buffer.write(part)
            offset += len(part)
            if len(part) < CHUNK:
                break
    elif args == ["publish"]:
        upload = os.urandom(16).hex()
        digest = hashlib.sha256()
        offset = 0
        while part := sys.stdin.buffer.read(CHUNK):
            digest.update(part)
            call(box, f"put {upload} {offset}", part)
            offset += len(part)
        call(box, f"commit {upload} {digest.hexdigest()}")
    else:
        body = sys.stdin.buffer.read(65537) if args == ["status"] else b""
        sys.stdout.buffer.write(call(box, " ".join(args), body))


if __name__ == "__main__":
    main(sys.argv[1:])
