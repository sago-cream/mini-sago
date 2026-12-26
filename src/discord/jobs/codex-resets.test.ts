import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deliverResetAlerts, resetAlerts } from "./codex-resets";
import type { DiscordRequest } from "../api/request";
import { defaultServiceSubscriptions } from "../service-subscriptions";

const regular = { id: "shared", reset_type: "regular", scheduled_for: null };
const watch = {
  observed_at: "2026-12-26T00:00:00Z",
  expires_at: "2099-01-01T00:00:00Z",
};
const data = {
  latest_reset: regular,
  scheduled_reset: regular,
  active_watch: watch,
};

test("only regular resets and untyped or regular live forecasts qualify", () => {
  expect(resetAlerts(data).map((a) => a.key)).toEqual([
    "latest:shared",
    "scheduled:shared",
    "watch:" + watch.observed_at,
  ]);
  const banked = { ...regular, reset_type: "banked" };
  const other = { latest_reset: banked, scheduled_reset: banked };
  for (const reset_type of ["banked", "unknown", "regular", null]) {
    expect(
      resetAlerts({ ...other, active_watch: { ...watch, reset_type } }),
    ).toHaveLength(reset_type === "regular" || reset_type === null ? 1 : 0);
  }
  expect(
    resetAlerts(
      { ...other, active_watch: watch },
      Date.parse(watch.expires_at),
    ),
  ).toEqual([]);
});

test("baseline, per-user delivery, restart, guild guard and isolated retry", async () => {
  const dir = await mkdtemp(join(tmpdir(), "codex-resets-"));
  try {
    const file = join(dir, "state.json");
    const [a] = defaultServiceSubscriptions({}).services.codex_resets;
    expect(a).toEqual({
      guildId: "1282936453134815275",
      channelId: "1527893157168283668",
      userId: "927940363644194847",
    });
    const b = { ...a, userId: "222222222222222222" };
    const c = { ...a, channelId: "333333333333333333" };
    let mismatch = true;
    const posts: unknown[] = [];
    const request: DiscordRequest = async <T>(
      path: string,
      options?: { body?: unknown },
    ) => {
      if (options?.body) posts.push(options.body);
      return {
        guild_id: mismatch && path.includes(c.channelId) ? "other" : a.guildId,
      } as T;
    };
    const run = (snapshot: unknown) =>
      deliverResetAlerts(snapshot, [a, b, c], file, request);
    await expect(run(data)).rejects.toThrow();
    expect(posts).toHaveLength(2);
    expect(posts[0]).toMatchObject({
      allowed_mentions: { parse: [], users: [a.userId, b.userId] },
    });
    mismatch = false;
    await run(data);
    await run(data);
    expect(posts).toHaveLength(4);
    expect(posts[2]).toMatchObject({
      allowed_mentions: { parse: [], users: [a.userId] },
    });
    await run({ ...data, latest_reset: { ...regular, id: "new" } });
    expect(posts).toHaveLength(6);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
