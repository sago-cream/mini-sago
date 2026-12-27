import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deliverResetAlerts, resetAlerts } from "./codex-resets";
import { createDiscordRequest, type DiscordRequest } from "../api/request";
import {
  ServiceSubscriptionStore,
  defaultServiceSubscriptions,
} from "../service-subscriptions";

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
    const path = join(dir, "services.json");
    await writeFile(
      path,
      JSON.stringify({ version: 1, services: { codex_resets: [a, b, c] } }),
    );
    const store = new ServiceSubscriptionStore(path, {});
    const run = (snapshot: unknown) =>
      deliverResetAlerts(snapshot, store, file, request);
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

test.each(["unsubscribe", "disable"])(
  "honors %s while verifying a room and between batches",
  async (action) => {
    const dir = await mkdtemp(join(tmpdir(), "codex-resets-"));
    try {
      const path = join(dir, "services.json");
      const snapshot = defaultServiceSubscriptions({});
      const [room] = snapshot.services.codex_resets;
      const users = Array.from({ length: 77 }, (_, i) =>
        String(200000000000000000n + BigInt(i)),
      );
      snapshot.services.codex_resets = users.map((userId) => ({
        ...room,
        userId,
      }));
      await writeFile(path, JSON.stringify(snapshot));
      const store = new ServiceSubscriptionStore(path, {});
      const posts: string[][] = [];
      const change = (userId: string) =>
        action === "disable"
          ? store.setControl("codex_resets", { enabled: false })
          : store.configure({
              service: "codex_resets",
              action: "unsubscribe",
              channelId: room.channelId,
              userId,
            });
      let first = true;
      const request: DiscordRequest = async <T>(
        _: string,
        options?: Parameters<DiscordRequest>[1],
      ) => {
        if (!options?.body) {
          if (first && action === "unsubscribe") await change(users[0]!);
        } else {
          const body = options.body as {
            content: string;
            allowed_mentions: { users: string[] };
          };
          posts.push(body.allowed_mentions.users);
          if (first && posts.length === 1) {
            expect(body.content).toContain(`<@${users[1]}>`);
            if (action === "unsubscribe")
              expect(body.content).not.toContain(`<@${users[0]}>`);
            await change(users[76]!);
          }
        }
        return { guild_id: room.guildId } as T;
      };
      const run = () =>
        deliverResetAlerts(
          { ...data, active_watch: null },
          store,
          join(dir, "state.json"),
          request,
        );
      await run();
      expect(posts.flat()).toEqual(
        action === "disable" ? users.slice(0, 75) : users.slice(1, 76),
      );
      first = false;
      await store.setControl("codex_resets", { enabled: true });
      await run();
      expect(posts.flat()).toEqual(
        action === "disable" ? users : users.slice(1, 76),
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test.each(["mixed", "pause", "empty", "read failure", "exhausted", "lost ack"])(
  "rate-limited reset delivery handles %s",
  async (scenario) => {
    const dir = await mkdtemp(join(tmpdir(), "reset-retry-"));
    const fetchBefore = globalThis.fetch;
    try {
      const path = join(dir, "services.json");
      const state = join(dir, "state.json");
      const room = {
        guildId: "100000000000000001",
        channelId: "200000000000000001",
      };
      const users = Array.from(
        { length: scenario === "mixed" ? 77 : 2 },
        (_, i) => String(300000000000000000n + BigInt(i)),
      );
      await writeFile(
        path,
        JSON.stringify({
          version: 1,
          services: {
            codex_resets: users.map((userId) => ({ ...room, userId })),
          },
        }),
      );
      const store = new ServiceSubscriptionStore(path, {});
      const change = (userId: string, action: "subscribe" | "unsubscribe") =>
        store.configure({ service: "codex_resets", ...room, action, userId });
      const attempts: string[][] = [];
      let resumed = false;
      const request = createDiscordRequest("", (event) => {
        if (
          scenario === "read failure" &&
          event.name === "http.rate_limit_wait" &&
          event.phase === "end"
        )
          store.enabled = () => {
            throw Error("unavailable");
          };
      });
      globalThis.fetch = (async (_, init) => {
        if (init?.method === "GET")
          return Response.json({ guild_id: room.guildId });
        const { content, allowed_mentions } = JSON.parse(String(init?.body));
        const ids = [...content.matchAll(/<@(\d+)>/g)].map((m) => m[1]);
        expect(allowed_mentions).toEqual({ parse: [], users: ids });
        attempts.push(allowed_mentions.users);
        if (!resumed) {
          if (attempts.length === 1) {
            if (scenario === "pause")
              await store.setControl("codex_resets", { enabled: false });
            if (scenario === "empty")
              for (const user of users) await change(user, "unsubscribe");
            if (scenario === "mixed") await change(users[0]!, "unsubscribe");
          }
          if (scenario === "mixed" && attempts.length === 2) {
            await change(users[0]!, "subscribe");
            await change(users[1]!, "unsubscribe");
            await change(users[76]!, "unsubscribe");
          }
          if (
            scenario === "exhausted" ||
            attempts.length <= (scenario === "mixed" ? 2 : 1)
          )
            return Response.json({ retry_after: 0 }, { status: 429 });
          if (scenario === "lost ack") throw Error("lost response");
        }
        return new Response(null, { status: 204 });
      }) as typeof fetch;
      const run = (source: ServiceSubscriptionStore) =>
        deliverResetAlerts(
          { ...data, active_watch: null },
          source,
          state,
          request,
        );
      if (["read failure", "exhausted", "lost ack"].includes(scenario))
        await expect(run(store)).rejects.toThrow(AggregateError);
      else await run(store);
      if (scenario === "mixed") {
        expect(attempts).toEqual([
          users.slice(0, 75),
          users.slice(1, 75),
          [users[0], ...users.slice(2, 75)],
          [users[75]],
        ]);
      } else {
        const count =
          scenario === "exhausted" ? 4 : scenario === "lost ack" ? 2 : 1;
        expect(attempts).toEqual(Array(count).fill(users));
      }
      // Restore membership and restart. Only successful recipients have receipts.
      resumed = true;
      attempts.length = 0;
      const restarted = new ServiceSubscriptionStore(path, {});
      if (scenario === "pause")
        await restarted.setControl("codex_resets", { enabled: true });
      if (scenario === "empty" || scenario === "mixed")
        for (const user of scenario === "mixed"
          ? [users[1]!, users[76]!]
          : users)
          await restarted.configure({
            service: "codex_resets",
            ...room,
            userId: user,
            action: "subscribe",
          });
      await run(restarted);
      expect(attempts).toEqual(
        scenario === "mixed" ? [[users[1], users[76]]] : [users],
      );
    } finally {
      globalThis.fetch = fetchBefore;
      await rm(dir, { recursive: true, force: true });
    }
  },
);
