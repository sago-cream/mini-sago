import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  rmdir,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";

import {
  deliverToServiceDestinations,
  defaultServiceSubscriptions,
  formatManagedServices,
  ServiceSubscriptionStore,
} from "./service-subscriptions";

describe("service subscriptions", () => {
  test("initializes existing service destinations", () => {
    const snapshot = defaultServiceSubscriptions({
      DISCORD_GUILD_ID: "123456789012345678",
      GAMER_FORUM_CHANNEL_ID: "223456789012345678",
      X_POST_CHANNEL_ID: "323456789012345678",
      TOEFL_VOCAB_CHANNEL_ID: "423456789012345678",
    });

    expect(snapshot.services.gamer_forum).toEqual([
      {
        guildId: "123456789012345678",
        channelId: "223456789012345678",
      },
    ]);
    expect(snapshot.services.toefl_vocab[0]?.channelId).toBe(
      "423456789012345678",
    );
    expect(snapshot.services.x_posts_thsottiaux).toHaveLength(1);
  });

  test("persists subscription changes", async () => {
    const directory = await mkdtemp(join(tmpdir(), "minisago-services-"));
    const filePath = join(directory, "subscriptions.json");
    const store = new ServiceSubscriptionStore(filePath, {});

    const destinations = await store.configure({
      service: "gamer_forum",
      action: "subscribe",
      guildId: "523456789012345678",
      channelId: "623456789012345678",
    });
    expect(
      destinations.some((item) => item.channelId === "623456789012345678"),
    ).toBe(true);

    const reloaded = new ServiceSubscriptionStore(filePath, {});
    expect(reloaded.destinations("gamer_forum")).toEqual(destinations);

    await reloaded.configure({
      service: "gamer_forum",
      action: "unsubscribe",
      channelId: "623456789012345678",
    });
    expect(
      JSON.parse(await readFile(filePath, "utf8")).services.gamer_forum,
    ).not.toContainEqual({
      guildId: "523456789012345678",
      channelId: "623456789012345678",
    });
  });

  test("a failed subscription save stays invisible and the next edit survives restart", async () => {
    const directory = await mkdtemp(join(tmpdir(), "minisago-services-"));
    try {
      const path = join(directory, "subscriptions.json");
      const store = new ServiceSubscriptionStore(path, {});
      const before = store.list();
      // A directory at the file path prevents the final rename even as root.
      await mkdir(path);
      const destination = {
        guildId: "123456789012345678",
        channelId: "223456789012345678",
      };
      const subscribe = () =>
        store.configure({
          service: "fx_lab",
          action: "subscribe",
          ...destination,
        });
      await expect(subscribe()).rejects.toThrow();
      expect(store.list()).toEqual(before);

      await rmdir(path);
      await store.setControl("gamer_forum", { enabled: false });
      const reloaded = new ServiceSubscriptionStore(path, {});
      expect(reloaded.enabled("gamer_forum")).toBe(false);
      expect(reloaded.list().services).toEqual(before.services);
      expect(await subscribe()).toEqual([destination]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("adds new managed services to an existing subscription file", async () => {
    const directory = await mkdtemp(join(tmpdir(), "minisago-services-"));
    const filePath = join(directory, "subscriptions.json");
    const legacy = defaultServiceSubscriptions({});
    delete (legacy.services as Partial<typeof legacy.services>)
      .x_posts_thsottiaux;
    await writeFile(filePath, JSON.stringify(legacy));

    const store = new ServiceSubscriptionStore(filePath, {});

    expect(store.destinations("x_posts_thsottiaux")).toEqual(
      defaultServiceSubscriptions({}).services.x_posts_thsottiaux,
    );
  });

  test("FX Lab migrates disabled and permits only one channel per guild", async () => {
    const directory = await mkdtemp(join(tmpdir(), "minisago-services-"));
    const filePath = join(directory, "subscriptions.json");
    const legacy = defaultServiceSubscriptions({});
    delete (legacy.services as Partial<typeof legacy.services>).fx_lab;
    await writeFile(filePath, JSON.stringify(legacy));
    const store = new ServiceSubscriptionStore(filePath, {});
    expect(store.destinations("fx_lab")).toEqual([]);
    const input = {
      service: "fx_lab" as const,
      action: "subscribe" as const,
      guildId: "123456789012345678",
      channelId: "223456789012345678",
    };
    await store.configure(input);
    await store.configure(input);
    await expect(
      store.configure({ ...input, channelId: "323456789012345678" }),
    ).rejects.toThrow("每個伺服器限一個頻道");
    expect(
      new ServiceSubscriptionStore(filePath, {}).destinations("fx_lab"),
    ).toEqual([{ guildId: input.guildId, channelId: input.channelId }]);
    expect(
      formatManagedServices(store.list(), {}).services.find(
        (item) => item.id === "fx_lab",
      )?.enabled,
    ).toBe(false);
    expect(
      formatManagedServices(store.list(), {
        MINISAGO_FX_LAB_ENABLED: "true",
      }).services.find((item) => item.id === "fx_lab")?.enabled,
    ).toBe(true);
  });

  test("formats destinations as clickable Discord channels", () => {
    const listing = formatManagedServices(
      defaultServiceSubscriptions({
        DISCORD_GUILD_ID: "123456789012345678",
        GAMER_FORUM_CHANNEL_ID: "223456789012345678",
      }),
      { X_POST_HANDLE: "example" },
    );
    expect(
      listing.services.find((service) => service.id === "gamer_forum")
        ?.destinations[0],
    ).toMatchObject({
      channelMention: "<#223456789012345678>",
      jumpUrl:
        "https://discord.com/channels/123456789012345678/223456789012345678",
    });
    expect(
      listing.services.find((service) => service.id === "x_posts_primary")
        ?.name,
    ).toBe("@example X subscription (primary)");
  });

  test("keeps healthy destinations running when one delivery fails", async () => {
    const destinations = [
      { guildId: "123456789012345678", channelId: "223456789012345678" },
      { guildId: "123456789012345678", channelId: "323456789012345678" },
    ];
    const result = await deliverToServiceDestinations(
      destinations,
      async ({ channelId }) => {
        if (channelId === "223456789012345678") throw new Error("forbidden");
      },
    );

    expect(result).toEqual({
      delivered: 1,
      failedChannelIds: ["223456789012345678"],
    });
  });
});
