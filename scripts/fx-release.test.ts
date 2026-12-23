import { expect, test } from "bun:test";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("FX release requires a SHA and restores the previous image after failed health checks", () => {
  const root = mkdtempSync(join(tmpdir(), "fx-release-"));
  try {
    const dir = join(root, "minisago-fx-cli/deploy");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(root, "minisago-fx.env"), "enabled");
    writeFileSync(join(dir, "release.yaml"), "previous");
    writeFileSync(
      join(root, "docker"),
      `#!/bin/sh
echo "$@" >> "$STATE_ROOT/log"
case "$*" in *./release.*) [ "$FAIL" != yes ];; esac
`,
      { mode: 0o700 },
    );
    const run = (tag: string, fail = false) =>
      Bun.spawnSync(["bash", "deploy/release-fx-cli"], {
        env: {
          PATH: root + ":" + process.env.PATH,
          STATE_ROOT: root,
          SECRETS_ROOT: root,
          BOT_CORE_IMAGE_TAG: tag,
          FAIL: fail ? "yes" : "no",
        },
      }).exitCode;
    const tag = "sha-" + "a".repeat(40);
    expect(run("main")).toBe(64);
    expect(run(tag, true)).toBe(1);
    expect(readFileSync(join(dir, "release.yaml"), "utf8")).toBe("previous");
    expect(readFileSync(join(root, "log"), "utf8")).toContain(
      "-f release.yaml up --wait",
    );
    expect(run(tag)).toBe(0);
    expect(readFileSync(join(dir, "release.yaml"), "utf8")).toContain(
      "minisago-fx-cli:" + tag,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
