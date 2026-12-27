import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ManagedServices, ServiceInputError } from "./managed-services";
import { ServiceSubscriptionStore } from "./service-subscriptions";
import * as subscriptions from "./service-subscriptions";
import { fxLabEnabled } from "./fx-lab/store";

const cleanup: Array<() => void> = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
});
const service = "x_posts_primary";
const channelId = "123456789012345678";
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "managed-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "services.json");
  const create = () =>
    new ManagedServices(new ServiceSubscriptionStore(path, {}));
  const runtime = create();
  return { create, runtime, api: runtime.handlers(async () => channelId) };
}

test("subscriptions use the resolved guild and change only the selected channel", async () => {
  const { api } = setup();
  const before = api.read({ service }).services[0].destinations!;
  await api.configure({ service, action: "subscribe", channelId });
  expect(api.read({ service }).services[0].destinations).toContainEqual(
    expect.objectContaining({ channelId, guildId: channelId }),
  );
  await api.configure({ service, action: "unsubscribe", channelId });
  expect(api.read({ service }).services[0].destinations).toEqual(before);
});

test("persists independent settings and subscriptions and replaces timers", async () => {
  const { runtime, api, create } = setup();
  const intervals: number[] = [];
  const register = (host: ManagedServices) =>
    cleanup.push(
      host.register(
        service,
        { checkIntervalMs: 300000, botToken: "private" },
        async (config) => {
          intervals.push(Number(config.checkIntervalMs));
        },
      ),
    );
  register(runtime);
  await Promise.all([
    api.configure({ service, action: "disable" }),
    api.configure({
      service,
      action: "update_config",
      config: { checkIntervalMs: 25000 },
    }),
    api.configure({ service, action: "subscribe", channelId }),
  ]);
  await expect(api.configure({ service, action: "run_now" })).rejects.toThrow(
    "disabled",
  );
  const second = create();
  register(second);
  const reloaded = second.handlers(async () => channelId);
  const read = () =>
    reloaded.read({ service, include: ["config", "status"] }).services[0]!;
  expect(read()).toMatchObject({
    config: { checkIntervalMs: 25000 },
    status: { enabled: false, nextRunAt: null },
  });
  expect(read()).not.toHaveProperty("destinations");
  expect(read().config).not.toHaveProperty("botToken");
  expect(reloaded.read({ service }).services[0].destinations).toContainEqual(
    expect.objectContaining({ channelId }),
  );
  await reloaded.configure({ service, action: "enable" });
  expect(read().status?.nextRunAt).toBeTruthy();
  await reloaded.configure({ service, action: "run_now" });
  expect(intervals).toEqual([300000, 25000]);
});

test("validates each schedule and refuses unregistered jobs and unrelated fields", async () => {
  const { runtime, api } = setup();
  await expect(api.configure({ service, action: "enable" })).rejects.toThrow(
    "unavailable",
  );
  cleanup.push(
    runtime.register(
      "gamer_forum",
      { checkTimes: ["12:00"], timezone: "UTC" },
      async () => {},
    ),
  );
  cleanup.push(
    runtime.register(
      "toefl_vocab",
      { dailyTime: "08:00", checkIntervalMs: 60000 },
      async () => {},
    ),
  );
  cleanup.push(
    runtime.register(service, { checkIntervalMs: 300000 }, async () => {}),
  );
  for (const config of [
    { checkIntervalMs: 9999 },
    { checkIntervalMs: 10000.5 },
    { dailyTime: "09:00" },
    { checkIntervalMs: 60000, botToken: "secret" },
  ]) {
    await expect(
      api.configure({ service, action: "update_config", config }),
    ).rejects.toThrow("Invalid");
  }
  for (const checkTimes of [[], ["00:03", "00:03"], ["25:00"]]) {
    await expect(
      api.configure({
        service: "gamer_forum",
        action: "update_config",
        config: { checkTimes },
      }),
    ).rejects.toThrow("Invalid");
  }
  await api.configure({
    service: "gamer_forum",
    action: "update_config",
    config: { checkTimes: ["15:30"] },
  });
  await api.configure({
    service: "toefl_vocab",
    action: "update_config",
    config: { dailyTime: "09:00" },
  });
  expect(
    api.read({ service: "toefl_vocab", include: ["config"] }).services[0]
      .config,
  ).toMatchObject({ dailyTime: "09:00" });
  await expect(
    api.configure({ service, action: "disable", channelId }),
  ).rejects.toThrow("channelId");
});

test("serializes manual and scheduled checks and limits redacted history", async () => {
  const { runtime, api } = setup();
  const pending = Promise.withResolvers<void>();
  let count = 0;
  cleanup.push(
    runtime.register(service, { checkIntervalMs: 60000 }, async () => {
      count++;
      if (count === 1) await pending.promise;
      if (count === 22) throw new SyntaxError("secret");
    }),
  );
  await expect(api.configure({ service, action: "run_now" })).rejects.toThrow(
    "running",
  );
  pending.resolve();
  await Bun.sleep(0);
  for (let i = 0; i < 21; i++)
    await api.configure({ service, action: "run_now" });
  const result = api.read({ service, include: ["history", "status"] });
  expect(result.services[0].history).toHaveLength(20);
  expect(result.services[0].history?.[0]).toMatchObject({
    trigger: "manual",
    error: "Invalid data",
  });
  expect(JSON.stringify(result)).not.toContain("secret");
});

for (const status of [403, 404]) {
  test.each([0, 1024, 3072, 3072 + 2 ** 29, 8])(
    `FX subscription keeps permission guidance after a ${status} recheck with permissions %i`,
    async (permissions) => {
      const { runtime, create } = setup();
      const guild = { id: "123456789012345679", name: "Example" };
      const room = {
        id: channelId,
        guild_id: guild.id,
        name: "fx",
        type: 0,
        permission_overwrites: [],
      };
      let reads = 0;
      const api = runtime.handlers(
        async () => guild.id,
        async <T>(path: string, options?: { method?: string }) => {
          expect(options?.method ?? "GET").toBe("GET");
          if (path === "/channels/" + channelId) {
            if (++reads === 1) return room as T;
            throw new Error(
              status === 403 ? "403 Missing Access" : "404 Unknown Channel",
            );
          }
          if (path.endsWith("/roles"))
            return [{ id: guild.id, permissions: "3072" }] as T;
          if (path.endsWith("/members/bot") || path.endsWith("/members/owner"))
            return { user: { id: path.split("/").pop() }, roles: [] } as T;
          if (path === "/guilds/" + guild.id)
            return {
              ...guild,
              roles: [{ id: guild.id, permissions: String(permissions) }],
            } as T;
          throw new Error("Unexpected Discord request " + path);
        },
        { requesterUserId: "owner", botUserId: "bot" },
      );
      const result = await api
        .configure({
          service: "fx_lab",
          action: "subscribe",
          channelId,
          acknowledgeCrossServerVisibility: true,
        })
        .catch((error: unknown) => error);
      expect(result).toBeInstanceOf(ServiceInputError);
      expect(result).toHaveProperty(
        "message",
        "請確認你和 MiniSago 都能查看該公開文字頻道，且 MiniSago 能發送訊息與管理 Webhook。",
      );
      expect(reads).toBe(2);
      for (const handler of [api, create().handlers(async () => guild.id)])
        expect(
          handler.read({ service: "fx_lab" }).services[0].destinations,
        ).toEqual([]);
    },
  );
}

test("owner resolves a named room and subscribes silently only with delivery permissions", async () => {
  const { runtime } = setup();
  const guild = { id: "123456789012345679", name: "Example" };
  const room = {
    id: channelId,
    name: "fx-lab",
    type: 0,
    guild_id: guild.id,
    permission_overwrites: [],
  };
  const roles = [{ id: guild.id, permissions: "3072" }];
  let channelReads = 0;
  let failAt = 0;
  const api = runtime.handlers(
    async () => guild.id,
    async <T>(path: string, options?: { method?: string }) => {
      expect(options?.method ?? "GET").toEqual("GET");
      if (path === "/users/@me/guilds?limit=200") return [guild] as T;
      if (path.endsWith("/members/bot") || path.endsWith("/members/owner"))
        return { user: { id: path.split("/").pop() }, roles: [] } as T;
      if (path === "/channels/" + channelId) {
        channelReads++;
        if (channelReads === failAt) throw Error("connection lost");
        return room as T;
      }
      if (path === "/guilds/" + guild.id) return { ...guild, roles } as T;
      if (path.endsWith("/roles")) return roles as T;
      if (path.endsWith("/channels") && !channelReads) return [room] as T;
      throw Error("Unexpected Discord request");
    },
    { requesterUserId: "owner", botUserId: "bot" },
  );
  expect(
    await api.listChannels({ guild: "example", channel: "#fx-lab" }),
  ).toMatchObject({
    total: 1,
    channels: [{ channelId, canManageWebhooks: false }],
  });
  const input = {
    service: "fx_lab",
    action: "subscribe",
    channelId,
    acknowledgeCrossServerVisibility: true,
  } as const;
  await expect(api.configure(input)).rejects.toThrow("Webhook");
  expect(api.read({ service: "fx_lab" }).services[0].destinations).toEqual([]);
  roles[0]!.permissions = String(3072 + 2 ** 29);
  failAt = channelReads + 2;
  await expect(api.configure(input)).rejects.toThrow("connection lost");
  expect(api.read({ service: "fx_lab" }).services[0].destinations).toEqual([]);
  await api.configure(input);
  expect(channelReads).toBe(6);
  expect(
    api.read({ service: "fx_lab" }).services[0].destinations,
  ).toMatchObject([{ channelId, guildId: guild.id }]);
});

test("Codex subscriptions persist per user without changing X forwarding", async () => {
  const { api, create } = setup();
  const before = api.read({ service });
  const input = {
    service: "codex_resets",
    action: "subscribe",
    channelId,
  } as const;
  const first = "123456789012345679",
    second = "123456789012345680";
  await expect(api.configure(input)).rejects.toThrow("userId");
  await expect(
    api.configure({ ...input, service, userId: first }),
  ).rejects.toThrow("userId");
  for (const userId of [first, second, first])
    await api.configure({ ...input, userId });
  await api.configure({ ...input, userId: first, action: "unsubscribe" });
  const reloaded = create().handlers(async () => channelId);
  const rows = reloaded.read({ service: input.service }).services[0]
    .destinations!;
  expect(
    rows.filter((d) => d.channelId === channelId).map((d) => d.userId),
  ).toEqual([second]);
  expect(reloaded.read({ service })).toEqual(before);
});

test("status and targeted reads skip the full snapshot and isolate destinations", () => {
  const dir = mkdtempSync(join(tmpdir(), "managed-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const store = new ServiceSubscriptionStore(join(dir, "services.json"), {});
  store.list = () => {
    throw Error("unexpected full snapshot");
  };
  const api = new ManagedServices(store).handlers(async () => channelId);
  const status = api.read({ include: ["status"] });
  expect(
    status.services.every(
      (row) => row.status?.enabled && !("destinations" in row),
    ),
  ).toBe(true);
  const rows = api.read({ service }).services;
  expect(rows.map((row) => row.id)).toEqual([service]);
  const destination = rows[0]!.destinations![0]!;
  const original = destination.channelId;
  destination.channelId = "changed";
  expect(api.read({ service }).services[0]!.destinations![0]!.channelId).toBe(
    original,
  );
});

test("malformed persisted status values cannot mutate the subscription store", () => {
  const dir = mkdtempSync(join(tmpdir(), "managed-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "services.json");
  const controls = { gamer_forum: { enabled: { legacy: true } } };
  writeFileSync(path, JSON.stringify({ version: 1, services: {}, controls }));
  const store = new ServiceSubscriptionStore(path, {});
  const api = new ManagedServices(store).handlers(async () => channelId);
  const row = api.read({ service: "gamer_forum", include: ["status"] })
    .services[0]!;
  Object.assign(row.status!.enabled, { legacy: false });
  expect<unknown>(store.list().controls).toEqual(controls);
});

test("only explicit false disables deployment-enabled FX in saved controls", () => {
  const dir = mkdtempSync(join(tmpdir(), "managed-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "services.json");
  const previous = process.env.MINISAGO_FX_LAB_ENABLED;
  const getStore = spyOn(subscriptions, "getServiceSubscriptionStore");
  try {
    for (const enabled of [false, true, undefined, null, 0, "", {}, []]) {
      const controls = { fx_lab: { enabled } };
      writeFileSync(
        path,
        JSON.stringify({ version: 1, services: {}, controls }),
      );
      getStore.mockReturnValue(new ServiceSubscriptionStore(path, {}));
      process.env.MINISAGO_FX_LAB_ENABLED = "false";
      expect(fxLabEnabled()).toBe(false);
      process.env.MINISAGO_FX_LAB_ENABLED = "true";
      expect(fxLabEnabled()).toBe(enabled !== false);
    }
  } finally {
    getStore.mockRestore();
    if (previous === undefined) delete process.env.MINISAGO_FX_LAB_ENABLED;
    else process.env.MINISAGO_FX_LAB_ENABLED = previous;
  }
});
