# Box collector and Oracle receiver

Box owns the private Chromium profile, login and collection schedule. Oracle
owns the Discord sync queue and serves the last verified snapshot. Only Box
initiates HTTPS connections. Preserve the existing network profiles.

## Check or resume collection

On the Box desktop, launch **MiniSago CCXP Sign In** with the intended
collector account. The browser allows ten minutes for interactive verification.
The launcher holds the same lock as the timer, checks meeting access and saves
the session locally. The next poll picks it up. To inspect the timer on Box:

```sh
systemctl --user status minisago-ccxp.timer
journalctl --user -u minisago-ccxp.service -n 20
```

Service exit alone does not establish freshness. Check the collector state,
last listing check and pending count in the published status. On Oracle, check
`minisago-ccxp.socket` and `minisago-ccxp.service`. Check the public core health
separately. A failed transfer retries on the next timer tick. An expired session
can require another manual sign-in. Never paste the browser URL, database,
credential file or session into chat or Git.

## Provisioning

1. Use a dedicated private working directory on each machine. Install Python
   3.11 or newer and PyNaCl on each side. Generate independent PyNaCl
   `PrivateKey.generate()` keys locally, saving the raw 32-byte private keys
   with mode 0600. Exchange **only** the hexadecimal public keys through a
   verified management channel. The Oracle key and Box public key belong in
   `/etc/minisago-ccxp/key` and `/etc/minisago-ccxp/peer`. Box uses
   `box.key` and `oracle.pub` in its working directory.
2. Stop the old collector before moving any state. Back up the last verified
   index privately. Install `receive.py` in `/usr/local/lib/minisago-ccxp/`
   on Oracle and the top-level socket and service units in `/etc/systemd/system/`.
   The units assume the existing index and queue volumes use UID/GID 1000.
   The receiver only needs the two bind mounts and its private state directory.
   Run `systemctl daemon-reload` and enable and start `minisago-ccxp.socket`.
   Route only `/api/ccxp/transfer` on the bot host to
   `unix//etc/caddy/minisago-ccxp.sock` with a 9 MB body limit. Keep the public
   hostname in `client.py` aligned with this route. Oracle's release script must
   check the receiver and the bot's read-only snapshot instead of starting a
   local collector. The hosted check requires a matching healthy status and
   a snapshot checked within 25 hours.
3. On Box, use `~/.local/share/minisago-ccxp` with mode 0700 and umask 077.
   Copy `client.py` and the files in `box/` there. Install Bun as `./bun`,
   PyNaCl in `venv`, and the reviewed `ccxp` and `contracts` trees under
   `app/`. Run `bun install --cwd app/ccxp --frozen-lockfile`. Install
   Playwright Chromium with the browser paths from `sandbox` and the
   checksum-verified extension from `deploy/Dockerfile.ccxp` in `extension/`
   with its background worker removed. Install Bubblewrap, gzip and flock.
   Create `state`, `index`, `secrets`, `control` and `bridge` privately.
4. During migration only, prepare a private gzip tar named
   `/var/lib/minisago-ccxp/seed` readable by the receiver. Use the flat names
   in `box/seed.py` and consistent SQLite snapshots. Do not include the browser
   profile, other secrets or unrelated state. Run
   `venv/bin/python -I client.py bootstrap >bootstrap.gz` and
   `python3 -I seed.py` in the Box directory. Remove both temporary archives
   immediately after integrity verification. Retain only the private working
   files. A missing seed disables the bootstrap operation.
5. Install the units from `box/` in `~/.config/systemd/user/`, link the
   executable `sign-in` as `~/.local/bin/minisago-ccxp-sign-in`, enable user
   lingering, create `bridge/enabled` and run `systemctl --user daemon-reload`
   followed by `systemctl --user enable --now minisago-ccxp.timer`.
   Update the Box application separately from Oracle image releases. Stop the
   timer and let the active service finish before replacing the application.

## Delivery and rollback

PyNaCl Box authenticates and encrypts request and reply bodies. The receiver
rejects reused nonces and requests outside a two-minute clock window. Replies
bind to the request nonce. Uploads are ordered 8 MiB chunks with a final SHA-256
check. The receiver checks SQLite integrity, required tables and coverage before
atomic replacement. Limits are 1 GiB compressed and 2 GiB decompressed.
The runner acknowledges a healthy result only after the matching index and
status are published. A repeated finish cannot change a terminal queue entry.

To pause, stop the user timer, let the current service finish and remove
`bridge/enabled`. Keep the read-only snapshot available. Before reverting to
a local writer, disable the transfer route and receiver, reconcile pending
requests and private credentials, and explicitly restore the single-host
deployment configuration. Never run both collectors concurrently.

Run the offline transfer tests from this directory with
`python3 -B -m unittest` in a PyNaCl environment.
