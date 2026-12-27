import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MarketClosedError } from "./cli-market";
import { cliClient } from "./cli-service";

test("only tagged snapshot failures signal market closure over the Unix socket", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fx-status-"));
  const unix = join(dir, "cli.sock");
  let closed = true;
  const server = Bun.serve({
    unix,
    fetch: () =>
      new Response(null, {
        status: 503,
        headers: closed ? { "x-fx-status": "market-closed" } : {},
      }),
  });
  try {
    const client = cliClient(unix, { login: 1, traderId: 2 });
    const snapshot = () => client.snapshot(undefined, () => new Date());
    await expect(snapshot()).rejects.toBeInstanceOf(MarketClosedError);
    closed = false;
    await expect(snapshot()).rejects.toThrow("FX Lab CLI unavailable");
  } finally {
    await server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});
