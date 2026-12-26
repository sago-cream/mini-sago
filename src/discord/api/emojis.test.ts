import { describe, expect, test } from "bun:test";

import type { DiscordRequest } from "../../chatbot/chatbot";
import {
  addGuildEmojiFromMedia,
  addGuildStickerFromMedia,
  copyGuildEmoji,
  deleteGuildSticker,
  expressionRequestForMember,
  listGuildEmojis,
  listGuildStickers,
  listSharedEmojiGuilds,
  renameGuildEmoji,
} from "./emojis";

const CREATE_EXPRESSIONS = (1n << 43n).toString();
const MANAGE_EXPRESSIONS = (1n << 30n).toString();

describe("guild sticker deletion", () => {
  const stickers = [
    {
      id: "123456789012345678",
      name: "WHAT",
      tags: "❓",
      format_type: 1,
      available: false,
    },
    { id: "234567890123456789", name: "你好 世界", tags: "👋", format_type: 2 },
  ];
  const guild = {
    id: "target",
    name: "Target",
    permissions: MANAGE_EXPRESSIONS,
  };

  test("lists exact IDs and metadata, including unavailable stickers", async () => {
    const result = await listGuildStickers({
      guild: "target",
      discordRequest: async (path) =>
        (path === "/users/@me/guilds" ? [guild] : stickers) as never,
    });
    expect(result.stickers).toContainEqual({
      id: stickers[0]!.id,
      name: "WHAT",
      description: "",
      tags: "❓",
      formatType: 1,
      available: false,
    });
  });

  test.each([" what ", "123456789012345678", "你好 世界"])(
    "deletes only the exact resolved sticker: %s",
    async (sticker) => {
      const calls: unknown[] = [];
      const result = await deleteGuildSticker({
        guild: "Target",
        sticker,
        discordRequest: async (path, options) => {
          calls.push([path, options]);
          if (path === "/users/@me/guilds") return [guild] as never;
          if (options?.method === "DELETE") return undefined as never;
          return stickers as never;
        },
      });
      const target = stickers[sticker === "你好 世界" ? 1 : 0]!;
      expect(calls).toEqual([
        ["/users/@me/guilds", undefined],
        ["/guilds/target/stickers", undefined],
        [`/guilds/target/stickers/${target.id}`, { method: "DELETE" }],
      ]);
      expect(result).toMatchObject({
        kind: "sticker",
        id: target.id,
        name: target.name,
        guild: { id: "target" },
      });
    },
  );

  test.each(["WHA", "missing", "999999999999999999", "WHAT"])(
    "rejects missing or ambiguous names without a write: %s",
    async (sticker) => {
      const writes: string[] = [];
      await expect(
        deleteGuildSticker({
          guild: "Target",
          sticker,
          discordRequest: async (path, options) => {
            if (options?.method) writes.push(path);
            return (
              path === "/users/@me/guilds"
                ? [guild]
                : [
                    ...stickers,
                    { ...stickers[0], id: "345678901234567890", name: "what" },
                  ]
            ) as never;
          },
        }),
      ).rejects.toThrow(
        sticker === "WHAT" ? "use the sticker ID" : "No guild sticker matched",
      );
      expect(writes).toEqual([]);
    },
  );

  test.each(["0", CREATE_EXPRESSIONS])(
    "requires bot Manage Expressions before fetching stickers: %s",
    async (permissions) => {
      const paths: string[] = [];
      await expect(
        deleteGuildSticker({
          guild: "Target",
          sticker: "WHAT",
          discordRequest: async (path) => {
            paths.push(path);
            return [{ ...guild, permissions }] as never;
          },
        }),
      ).rejects.toThrow("Manage Expressions");
      expect(paths).toEqual(["/users/@me/guilds"]);
    },
  );

  test("accepts bot administrator permission but propagates Discord deletion failure", async () => {
    await expect(
      deleteGuildSticker({
        guild: "Target",
        sticker: stickers[0]!.id,
        discordRequest: async (path, options) => {
          if (path === "/users/@me/guilds")
            return [{ ...guild, permissions: "8" }] as never;
          if (options?.method === "DELETE")
            throw new Error("Discord 403 Missing Permissions");
          return stickers as never;
        },
      }),
    ).rejects.toThrow("Discord 403 Missing Permissions");
  });

  test.each(["not-a-member", "membership-unavailable"])(
    "cannot list or delete in an unshared guild: %s",
    async (requester) => {
      const paths: string[] = [];
      const discordRequest = expressionRequestForMember(async (path) => {
        paths.push(path);
        if (path === "/users/@me/guilds") return [guild] as never;
        if (requester === "membership-unavailable")
          throw new Error("Discord unavailable");
        return { user: { id: "other-member" } } as never;
      }, requester);
      await expect(
        listGuildStickers({ guild: "Target", discordRequest }),
      ).rejects.toThrow("not in a guild");
      await expect(
        deleteGuildSticker({
          guild: "Target",
          sticker: "WHAT",
          discordRequest,
        }),
      ).rejects.toThrow("not in a guild");
      expect(
        paths.every(
          (path) => path === "/users/@me/guilds" || path.includes("/members/"),
        ),
      ).toBe(true);
    },
  );

  test("duplicate guild names require an exact guild ID", async () => {
    await expect(
      deleteGuildSticker({
        guild: "Target",
        sticker: "WHAT",
        discordRequest: async () => [guild, { ...guild, id: "other" }] as never,
      }),
    ).rejects.toThrow("use its guild ID");
  });

  test("an exact sticker ID disambiguates names within the selected shared guild", async () => {
    const writes: string[] = [];
    await deleteGuildSticker({
      guild: "target",
      sticker: stickers[0]!.id,
      discordRequest: async (path, options) => {
        if (path === "/users/@me/guilds")
          return [guild, { ...guild, id: "source", name: "Source" }] as never;
        if (options?.method === "DELETE") {
          writes.push(path);
          return undefined as never;
        }
        expect(path).toBe("/guilds/target/stickers");
        return [
          ...stickers,
          { ...stickers[0], id: "345678901234567890" },
        ] as never;
      },
    });
    expect(writes).toEqual(["/guilds/target/stickers/123456789012345678"]);
  });
});

describe("guild expression tools", () => {
  test("members can use the suite without expression roles, only in shared guilds", async () => {
    const writes: string[] = [];
    const request = expressionRequestForMember(async (path, options) => {
      if (path === "/users/@me/guilds") {
        return [
          { id: "source", name: "Source", permissions: "0" },
          {
            id: "target",
            name: "Target",
            permissions: (
              BigInt(CREATE_EXPRESSIONS) | BigInt(MANAGE_EXPRESSIONS)
            ).toString(),
          },
          { id: "private", name: "Private", permissions: CREATE_EXPRESSIONS },
          { id: "failed", name: "Failed", permissions: CREATE_EXPRESSIONS },
        ] as never;
      }
      if (path.endsWith("/members/member-1")) {
        if (path.includes("/failed/"))
          throw new Error("membership unavailable");
        return {
          user: {
            id: path.includes("/private/") ? "other-member" : "member-1",
          },
          roles: [],
        } as never;
      }
      if (options?.method) {
        writes.push(path);
        return { id: "123456789012345678", name: "wave" } as never;
      }
      return [{ id: "123456789012345678", name: "wave" }] as never;
    }, "member-1");

    expect(
      (await listSharedEmojiGuilds(request)).map((guild) => guild.name),
    ).toEqual(["Source", "Target"]);
    expect(
      (await listGuildEmojis({ guild: "Source", discordRequest: request }))
        .emojis[0]?.name,
    ).toBe("wave");
    await addGuildEmojiFromMedia({
      destinationGuild: "Target",
      media: { filename: "wave.png", bytes: new Uint8Array([1]) },
      discordRequest: request,
    });
    await addGuildStickerFromMedia({
      destinationGuild: "Target",
      media: { filename: "wave.png", bytes: new Uint8Array([1]) },
      name: "Wave",
      tags: "👋",
      discordRequest: request,
    });
    await copyGuildEmoji({
      sourceGuild: "Source",
      destinationGuild: "Target",
      emoji: "wave",
      discordRequest: request,
      fetchEmoji: async () => new Response(new Uint8Array([1])),
    });
    await renameGuildEmoji({
      guild: "Target",
      emoji: "wave",
      name: "hello",
      discordRequest: request,
    });
    expect(writes).toEqual([
      "/guilds/target/emojis",
      "/guilds/target/stickers",
      "/guilds/target/emojis",
      "/guilds/target/emojis/123456789012345678",
    ]);

    await expect(
      addGuildEmojiFromMedia({
        destinationGuild: "Private",
        media: { filename: "wave.png", bytes: new Uint8Array([1]) },
        discordRequest: request,
      }),
    ).rejects.toThrow("not in a guild");
    await expect(
      copyGuildEmoji({
        sourceGuild: "Private",
        destinationGuild: "Target",
        emoji: "wave",
        discordRequest: request,
      }),
    ).rejects.toThrow("not in a guild");
    await expect(
      renameGuildEmoji({
        guild: "Failed",
        emoji: "wave",
        name: "hello",
        discordRequest: request,
      }),
    ).rejects.toThrow("not in a guild");
    expect(writes).toHaveLength(4);
  });

  test("lists every shared guild and reports expression permissions", async () => {
    const guilds = await listSharedEmojiGuilds(
      async () =>
        [
          { id: "2", name: "Zulu", permissions: "0" },
          { id: "1", name: "Alpha", permissions: CREATE_EXPRESSIONS },
        ] as never,
    );

    expect(guilds).toEqual([
      {
        id: "1",
        name: "Alpha",
        canCreateExpressions: true,
        canManageExpressions: false,
      },
      {
        id: "2",
        name: "Zulu",
        canCreateExpressions: false,
        canManageExpressions: false,
      },
    ]);
  });

  test("lists emojis by an exact shared guild name", async () => {
    const result = await listGuildEmojis({
      guild: "Source",
      discordRequest: async (path) =>
        (path === "/users/@me/guilds"
          ? [{ id: "source", name: "Source", permissions: "0" }]
          : [
              {
                id: "123456789012345678",
                name: "wave",
                animated: false,
              },
            ]) as never,
    });

    expect(result).toEqual({
      guild: {
        id: "source",
        name: "Source",
        canCreateExpressions: false,
        canManageExpressions: false,
      },
      emojis: [
        {
          id: "123456789012345678",
          name: "wave",
          animated: false,
          available: true,
        },
      ],
    });
  });

  test("copies an emoji by name between any two exact shared guilds", async () => {
    const requests: Array<{ path: string; body?: unknown }> = [];
    const discordRequest: DiscordRequest = async (path, options) => {
      requests.push({ path, body: options?.body });
      if (path === "/users/@me/guilds") {
        return [
          { id: "source", name: "Source", permissions: "0" },
          { id: "target", name: "Target", permissions: CREATE_EXPRESSIONS },
        ] as never;
      }
      if (path === "/guilds/source/emojis") {
        return [
          { id: "123456789012345678", name: "wave", animated: false },
        ] as never;
      }
      return {
        id: "987654321098765432",
        name: "hello",
        animated: false,
      } as never;
    };

    const result = await copyGuildEmoji({
      sourceGuild: "Source",
      destinationGuild: "Target",
      emoji: "WAVE",
      name: "hello",
      discordRequest,
      fetchEmoji: async (url) => {
        expect(String(url)).toBe(
          "https://cdn.discordapp.com/emojis/123456789012345678.webp?size=128",
        );
        return new Response(new Uint8Array([1, 2, 3]));
      },
    });

    expect(result).toMatchObject({
      id: "987654321098765432",
      name: "hello",
      sourceGuild: { id: "source", name: "Source" },
      guild: { id: "target", name: "Target" },
    });
    expect(requests.at(-1)).toEqual({
      path: "/guilds/target/emojis",
      body: {
        name: "hello",
        image: "data:image/webp;base64,AQID",
      },
    });
  });

  test("rejects a destination where Sago cannot create expressions", async () => {
    await expect(
      copyGuildEmoji({
        sourceGuild: "Source",
        destinationGuild: "Target",
        emoji: "<:wave:123456789012345678>",
        discordRequest: async () =>
          [
            { id: "source", name: "Source", permissions: "0" },
            { id: "target", name: "Target", permissions: "0" },
          ] as never,
      }),
    ).rejects.toThrow("Create Expressions permission in Target");
  });

  test("adds image media to a guild and derives its name", async () => {
    const requests: Array<{ path: string; body?: unknown }> = [];
    const result = await addGuildEmojiFromMedia({
      destinationGuild: "Target",
      media: {
        filename: "party-parrot.png",
        contentType: "image/png",
        bytes: new Uint8Array([1, 2, 3]),
      },
      discordRequest: async (path, options) => {
        requests.push({ path, body: options?.body });
        return (
          path === "/users/@me/guilds"
            ? [
                {
                  id: "target",
                  name: "Target",
                  permissions: CREATE_EXPRESSIONS,
                },
              ]
            : {
                id: "987654321098765432",
                name: "party_parrot",
                animated: false,
              }
        ) as never;
      },
    });

    expect(result).toMatchObject({
      kind: "emoji",
      name: "party_parrot",
      guild: { id: "target", name: "Target" },
    });
    expect(requests.at(-1)).toEqual({
      path: "/guilds/target/emojis",
      body: {
        name: "party_parrot",
        image: "data:image/png;base64,AQID",
      },
    });
  });

  test.each([
    ["party-parrot.png", "party_parrot"],
    ["a".repeat(31) + ".png", "a".repeat(30)],
  ])(
    "adds sticker media with multipart metadata for %s",
    async (filename, expectedName) => {
      let uploaded: FormData | undefined;
      const result = await addGuildStickerFromMedia({
        destinationGuild: "Target",
        media: {
          filename,
          contentType: "image/png",
          bytes: new Uint8Array([1, 2, 3]),
        },
        description: "A parrot celebrates.",
        tags: "🎉",
        discordRequest: async (path, options) => {
          if (path === "/users/@me/guilds") {
            return [
              {
                id: "target",
                name: "Target",
                permissions: CREATE_EXPRESSIONS,
              },
            ] as never;
          }
          uploaded = options?.formData;
          return {
            id: "987654321098765432",
            name: expectedName,
            description: "A parrot celebrates.",
            tags: "🎉",
            format_type: 1,
          } as never;
        },
      });

      expect(result).toMatchObject({
        kind: "sticker",
        name: expectedName,
        description: "A parrot celebrates.",
        tags: "🎉",
        formatType: 1,
        guild: { id: "target", name: "Target" },
      });
      expect(uploaded?.get("name")).toBe(expectedName);
      expect(uploaded?.get("description")).toBe("A parrot celebrates.");
      expect(uploaded?.get("tags")).toBe("🎉");
      const file = uploaded?.get("file") as File;
      expect(file.name).toBe(filename);
      expect(file.type).toBe("image/png");
      expect([...new Uint8Array(await file.arrayBuffer())]).toEqual([1, 2, 3]);
    },
  );

  test("renames an emoji by exact name", async () => {
    const requests: Array<{
      path: string;
      method?: string;
      body?: unknown;
    }> = [];
    const result = await renameGuildEmoji({
      guild: "Target",
      emoji: "fan_avatar",
      name: "FrierenSleep",
      discordRequest: async (path, options) => {
        requests.push({ path, method: options?.method, body: options?.body });
        if (path === "/users/@me/guilds") {
          return [
            {
              id: "target",
              name: "Target",
              permissions: MANAGE_EXPRESSIONS,
            },
          ] as never;
        }
        if (path === "/guilds/target/emojis") {
          return [
            {
              id: "123456789012345678",
              name: "fan_avatar",
              animated: false,
            },
          ] as never;
        }
        return {
          id: "123456789012345678",
          name: "FrierenSleep",
          animated: false,
        } as never;
      },
    });

    expect(result).toMatchObject({
      kind: "emoji",
      id: "123456789012345678",
      name: "FrierenSleep",
      guild: { id: "target", name: "Target" },
    });
    expect(requests.at(-1)).toEqual({
      path: "/guilds/target/emojis/123456789012345678",
      method: "PATCH",
      body: { name: "FrierenSleep" },
    });
  });

  test("rejects renaming without Manage Expressions", async () => {
    await expect(
      renameGuildEmoji({
        guild: "Target",
        emoji: "fan_avatar",
        name: "FrierenSleep",
        discordRequest: async () =>
          [
            {
              id: "target",
              name: "Target",
              permissions: CREATE_EXPRESSIONS,
            },
          ] as never,
      }),
    ).rejects.toThrow("Manage Expressions permission in Target");
  });
});
