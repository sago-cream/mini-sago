# Signed Holodori schedule

Box runs the holodori-skills user timer `minisago-chapters.timer` every five
minutes. It signs only the title, chapter numbers, start and end times and
`generatedAt` (Unix seconds). Oracle retains the last verified schedule across
outages. If discovery on Box stops, new events will be missing. Check both
the title and the generation time when investigating stale data.

On Oracle, install `receive.py` under `/usr/local/lib/minisago-chapters/` and
the unit files under `/etc/systemd/system/`. Put a single allowed signers line
`box ssh-ed25519 PUBLIC_KEY_BASE64` in `/etc/minisago-chapters.signers`.
Keep the private key on Box. Run `systemctl daemon-reload` and
`systemctl enable --now minisago-chapters.socket`. The bundled socket path
assumes the operations edge directory is mounted at /etc/caddy.

Add this handler before the catch-all in the bot host's routing template,
regenerate the Caddyfile and reload Caddy.

```caddy
handle /api/holodori/chapters {
    request_body {
        max_size 16KB
    }
    reverse_proxy unix//etc/caddy/minisago-chapters.sock
}
```

POST a JSON object with string fields `payload` (exact signed JSON) and
`signature` (armored SSH signature, namespace `minisago-chapters`). A successful
write returns 204. Unsigned or invalid requests return 400 and replayed
timestamps return 409. The receiver accepts timestamps within ten minutes.
Inspect `journalctl -u minisago-chapters.service` for receipt status.

Mount /var/lib/minisago-chapters read-only in bot-core at /chapters and set
`HOLODORI_CHAPTER_FILE=/chapters/chapters.json`. Configure optional
[reminder mentions](../../docs/configuration.md#optional-holodori-chapter-schedule-and-mentions)
in bot-core only. The receiver has no Discord access.
