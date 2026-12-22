import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

import {
  defaultFeatureAvailability,
  featureAvailabilityFile,
  FeatureAvailabilityStore,
} from "./feature-availability";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true })),
  );
});

async function store(environment: NodeJS.ProcessEnv = {}) {
  const directory = await mkdtemp(join(tmpdir(), "minisago-features-"));
  directories.push(directory);
  return {
    directory,
    store: new FeatureAvailabilityStore(
      join(directory, "features.json"),
      environment,
    ),
  };
}

describe("feature availability", () => {
  test("uses persistent state by default in production", () => {
    expect(featureAvailabilityFile({ NODE_ENV: "production" })).toBe(
      "/app/state/feature-availability.json",
    );
    expect(featureAvailabilityFile({ NODE_ENV: "development" })).toBe(
      ".data/feature-availability.json",
    );
    expect(
      featureAvailabilityFile({
        NODE_ENV: "production",
        MINISAGO_FEATURE_AVAILABILITY_FILE: "/custom/features.json",
      }),
    ).toBe("/custom/features.json");
  });

  test("preserves the old environment coverage as initial policy", () => {
    const snapshot = defaultFeatureAvailability({
      MINISAGO_CHATBOT_GUILD_IDS: "917436845187563610",
      MINISAGO_CHATBOT_CHANNEL_IDS: "1517766866964316201",
      MINISAGO_AMBIENT_REACTIONS_ENABLED: "true",
    });

    expect(snapshot.features.chatbot.rules).toEqual([
      { scope: "guild", targetId: "917436845187563610", enabled: true },
      { scope: "channel", targetId: "1517766866964316201", enabled: true },
    ]);
    expect(snapshot.features.ambient_reactions.rules).toEqual(
      snapshot.features.chatbot.rules,
    );
    expect(snapshot.features.trip_planner.defaultEnabled).toBe(false);
    expect(Object.keys(snapshot.features)).toEqual([
      "chatbot",
      "automatic_followups",
      "ambient_reactions",
      "trip_planner",
      "ccxp_meetings",
      "settle_up_mcp",
      "split",
      "calendar",
      "mail",
      "drive",
    ]);
  });

  test("automatic follow-ups require explicit guild opt-in, including after upgrades", async () => {
    const { directory, store: availability } = await store({
      MINISAGO_CHATBOT_GUILD_IDS: "917436845187563610",
      MINISAGO_CHATBOT_CHANNEL_IDS: "1517766866964316201",
    });
    const guildId = "917436845187563610";
    expect(availability.list().features.automatic_followups).toEqual({
      defaultEnabled: false,
      rules: [],
    });
    expect(availability.isEnabled("automatic_followups", { guildId })).toBe(
      false,
    );
    const { automatic_followups, ...legacyFeatures } =
      availability.list().features;
    const legacyFile = join(directory, "legacy.json");
    await writeFile(
      legacyFile,
      JSON.stringify({ version: 1, features: legacyFeatures }),
    );
    const migrated = new FeatureAvailabilityStore(legacyFile, {});
    expect(migrated.list().features).toEqual({
      ...legacyFeatures,
      automatic_followups,
    });
    await expect(
      migrated.configure({
        feature: "automatic_followups",
        scope: "channel",
        targetId: "1517766866964316201",
        action: "enable",
      }),
    ).rejects.toThrow("guild scope");
    await migrated.configure({
      feature: "automatic_followups",
      scope: "guild",
      targetId: guildId,
      action: "enable",
      allowRoleIds: ["1522110684610166907"],
    });
    const reloaded = new FeatureAvailabilityStore(legacyFile, {});
    expect(
      reloaded.isEnabled("automatic_followups", {
        guildId,
        roleIds: ["1522110684610166907"],
      }),
    ).toBe(true);
    expect(
      reloaded.isEnabled("automatic_followups", { guildId, roleIds: [] }),
    ).toBe(false);
    expect(reloaded.isEnabled("automatic_followups", { guildId })).toBe(false);
    expect(
      reloaded.isEnabled("automatic_followups", {
        guildId: "1282936453134815275",
      }),
    ).toBe(false);
    expect(reloaded.isEnabled("automatic_followups", {})).toBe(false);
    await reloaded.configure({
      feature: "automatic_followups",
      scope: "guild",
      targetId: guildId,
      action: "disable",
    });
    expect(
      new FeatureAvailabilityStore(legacyFile, {}).isEnabled(
        "automatic_followups",
        { guildId, roleIds: ["1522110684610166907"] },
      ),
    ).toBe(false);
    const invalidFile = join(directory, "invalid.json");
    const invalid = reloaded.list();
    invalid.features.automatic_followups.defaultEnabled = true;
    await writeFile(invalidFile, JSON.stringify(invalid));
    expect(() => new FeatureAvailabilityStore(invalidFile, {})).toThrow(
      "disabled default",
    );
  });

  test("registers approved CCXP guilds and preserves revocation after restart", async () => {
    const { directory, store: availability } = await store();
    for (const guildId of ["1394943277836402779", "1000249491494019092"])
      expect(availability.isEnabled("ccxp_meetings", { guildId })).toBe(true);
    const guildId = "917436845187563610";
    expect(availability.isEnabled("ccxp_meetings", { guildId })).toBe(false);
    expect(availability.isEnabled("ccxp_meetings", {})).toBe(false);
    await expect(
      availability.configure({
        feature: "ccxp_meetings",
        scope: "channel",
        targetId: guildId,
        action: "enable",
      }),
    ).rejects.toThrow("guild scope");
    await availability.configure({
      feature: "ccxp_meetings",
      scope: "guild",
      targetId: guildId,
      action: "enable",
    });
    expect(
      new FeatureAvailabilityStore(
        join(directory, "features.json"),
        {},
      ).isEnabled("ccxp_meetings", { guildId }),
    ).toBe(true);
    await availability.configure({
      feature: "ccxp_meetings",
      scope: "guild",
      targetId: guildId,
      action: "inherit",
    });
    await availability.configure({
      feature: "ccxp_meetings",
      scope: "guild",
      targetId: "1000249491494019092",
      action: "disable",
    });
    const reloaded = new FeatureAvailabilityStore(
      join(directory, "features.json"),
      {},
    );
    expect(reloaded.isEnabled("ccxp_meetings", { guildId })).toBe(false);
    expect(
      reloaded.isEnabled("ccxp_meetings", { guildId: "1000249491494019092" }),
    ).toBe(false);
  });

  test("drops retired coding steering settings from persisted feature catalogues", async () => {
    const { directory } = await store();
    const file = join(directory, "legacy-steering.json");
    const snapshot = defaultFeatureAvailability({});
    await writeFile(
      file,
      JSON.stringify({
        ...snapshot,
        features: {
          ...snapshot.features,
          developer_steering: { defaultEnabled: false, rules: [] },
        },
      }),
    );
    expect(
      new FeatureAvailabilityStore(file, {}).list().features,
    ).not.toHaveProperty("developer_steering");
  });

  test("migrates existing feature files without replacing saved CCXP decisions", async () => {
    const { directory } = await store();
    const file = join(directory, "legacy.json");
    const snapshot = defaultFeatureAvailability({});
    const { ccxp_meetings, ...legacyFeatures } = snapshot.features;
    await writeFile(
      file,
      JSON.stringify({ version: 1, features: legacyFeatures }),
    );
    const migrated = new FeatureAvailabilityStore(file, {});
    expect(migrated.list().features.ccxp_meetings).toEqual(ccxp_meetings);
    expect(migrated.list().features.chatbot).toEqual(legacyFeatures.chatbot);

    snapshot.features.ccxp_meetings.rules = [];
    await writeFile(file, JSON.stringify(snapshot));
    expect(
      new FeatureAvailabilityStore(file, {}).isEnabled("ccxp_meetings", {
        guildId: "1394943277836402779",
      }),
    ).toBe(false);
    snapshot.features.ccxp_meetings.defaultEnabled = true;
    await writeFile(file, JSON.stringify(snapshot));
    expect(() => new FeatureAvailabilityStore(file, {})).toThrow(
      "explicit guild registrations",
    );
    snapshot.features.ccxp_meetings.defaultEnabled = false;
    snapshot.features.ccxp_meetings.rules = [
      { scope: "channel", targetId: "1000249491494019092", enabled: true },
    ];
    await writeFile(file, JSON.stringify(snapshot));
    expect(() => new FeatureAvailabilityStore(file, {})).toThrow(
      "explicit guild registrations",
    );
  });

  test("uses channel rules before guild rules and persists changes", async () => {
    const { directory, store: availability } = await store();
    const guildId = "917436845187563610";
    const channelId = "1517766866964316201";

    await availability.configure({
      feature: "chatbot",
      scope: "guild",
      targetId: guildId,
      action: "enable",
    });
    await availability.configure({
      feature: "chatbot",
      scope: "channel",
      targetId: channelId,
      action: "disable",
    });

    expect(availability.isEnabled("chatbot", { guildId })).toBe(true);
    expect(availability.isEnabled("chatbot", { guildId, channelId })).toBe(
      false,
    );
    const reloaded = new FeatureAvailabilityStore(
      join(directory, "features.json"),
    );
    expect(reloaded.isEnabled("chatbot", { guildId, channelId })).toBe(false);

    await reloaded.configure({
      feature: "chatbot",
      scope: "channel",
      targetId: channelId,
      action: "inherit",
    });
    expect(reloaded.isEnabled("chatbot", { guildId, channelId })).toBe(true);
  });
});

describe("role-filtered feature registrations", () => {
  const guildId = "1394943277836402779";
  const role = "1394944058534920213";
  const blocked = "1394944058534920214";
  test("calendar migration grants only the approved role and preserves later revocation", async () => {
    const { directory, store: availability } = await store();
    expect(availability.isEnabled("calendar", { guildId })).toBe(false);
    expect(availability.isEnabled("calendar", { guildId, roleIds: [] })).toBe(
      false,
    );
    expect(
      availability.isEnabled("calendar", { guildId, roleIds: [role] }),
    ).toBe(true);
    const file = join(directory, "legacy-calendar.json");
    const { calendar, ...features } = availability.list().features;
    await writeFile(file, JSON.stringify({ version: 1, features }));
    const migrated = new FeatureAvailabilityStore(file, {});
    expect(migrated.list().features.calendar).toEqual(calendar);
    await migrated.configure({
      feature: "calendar",
      scope: "guild",
      targetId: guildId,
      action: "disable",
    });
    expect(
      new FeatureAvailabilityStore(file, {}).isEnabled("calendar", {
        guildId,
        roleIds: [role],
      }),
    ).toBe(false);
    expect(availability.isEnabled("calendar", { roleIds: [role] })).toBe(false);
  });
  test("deny wins, unknown roles fail closed, and omitted or empty filters remove restrictions", async () => {
    const { directory, store: availability } = await store();
    const input = {
      feature: "chatbot" as const,
      scope: "guild" as const,
      targetId: guildId,
      action: "enable" as const,
    };
    await availability.configure({
      ...input,
      allowRoleIds: [role],
      denyRoleIds: [blocked],
    });
    expect(
      availability.isEnabled("chatbot", { guildId, roleIds: [role] }),
    ).toBe(true);
    expect(
      availability.isEnabled("chatbot", { guildId, roleIds: [role, blocked] }),
    ).toBe(false);
    expect(availability.isEnabled("chatbot", { guildId, roleIds: [] })).toBe(
      false,
    );
    await availability.configure({ ...input, denyRoleIds: [blocked] });
    expect(availability.isEnabled("chatbot", { guildId })).toBe(false);
    expect(availability.isEnabled("chatbot", { guildId, roleIds: [] })).toBe(
      true,
    );
    expect(
      new FeatureAvailabilityStore(
        join(directory, "features.json"),
        {},
      ).isEnabled("chatbot", { guildId, roleIds: [blocked] }),
    ).toBe(false);
    await availability.configure({
      ...input,
      allowRoleIds: [],
      denyRoleIds: [],
    });
    expect(availability.isEnabled("chatbot", { guildId })).toBe(true);
    await availability.configure({ ...input, allowRoleIds: [role] });
    await availability.configure(input);
    expect(availability.list().features.chatbot.rules[0]).toEqual({
      scope: "guild",
      targetId: guildId,
      enabled: true,
    });
  });
  test("channel filters override guild grants without falling through, and inherit restores them", async () => {
    const { store: availability } = await store();
    const channelId = "1517766866964316201";
    await availability.configure({
      feature: "trip_planner",
      scope: "guild",
      targetId: guildId,
      action: "enable",
    });
    await availability.configure({
      feature: "trip_planner",
      scope: "channel",
      targetId: channelId,
      action: "enable",
      allowRoleIds: [role],
    });
    expect(
      availability.isEnabled("trip_planner", {
        guildId,
        channelId,
        roleIds: [],
      }),
    ).toBe(false);
    expect(
      availability.isEnabled("trip_planner", {
        guildId,
        channelId,
        roleIds: [role],
      }),
    ).toBe(true);
    await availability.configure({
      feature: "trip_planner",
      scope: "channel",
      targetId: channelId,
      action: "inherit",
    });
    expect(availability.isEnabled("trip_planner", { guildId, channelId })).toBe(
      true,
    );
  });
  test("invalid filters are rejected before persistence", async () => {
    const { store: availability } = await store();
    const input = {
      feature: "calendar" as const,
      scope: "guild" as const,
      targetId: guildId,
      action: "enable" as const,
    };
    await expect(
      availability.configure({ ...input, allowRoleIds: ["invalid"] }),
    ).rejects.toThrow("valid Discord role IDs");
    await expect(
      availability.configure({
        ...input,
        action: "disable",
        allowRoleIds: [role],
      }),
    ).rejects.toThrow("only to enabled");
    await expect(
      availability.configure({ ...input, scope: "channel" }),
    ).rejects.toThrow("guild scope");
  });
});

test("mail upgrades legacy policies disabled, persists registrations, and rejects a global default", async () => {
  const { directory, store: availability } = await store();
  const guildId = "1394943277836402779",
    channelId = "1517766866964316201",
    role = "1394944058534920213";
  expect(availability.isEnabled("mail", { guildId })).toBe(false);
  const { mail, ...features } = availability.list().features;
  const file = join(directory, "legacy-mail.json");
  await writeFile(file, JSON.stringify({ version: 1, features }));
  const migrated = new FeatureAvailabilityStore(file, {});
  expect(migrated.list().features.mail).toEqual({
    defaultEnabled: false,
    rules: [],
  });
  await migrated.configure({
    feature: "mail",
    scope: "guild",
    targetId: guildId,
    action: "enable",
    allowRoleIds: [role],
  });
  await migrated.configure({
    feature: "mail",
    scope: "channel",
    targetId: channelId,
    action: "disable",
  });
  const loaded = new FeatureAvailabilityStore(file, {});
  expect(loaded.isEnabled("mail", { guildId, roleIds: [role] })).toBe(true);
  expect(
    loaded.isEnabled("mail", { guildId, channelId, roleIds: [role] }),
  ).toBe(false);
  const invalid = loaded.list();
  invalid.features.mail.defaultEnabled = true;
  await writeFile(file, JSON.stringify(invalid));
  expect(() => new FeatureAvailabilityStore(file, {})).toThrow(
    "explicit registrations",
  );
});

test("split seeds only the requested channel and preserves owner re-registration", async () => {
  const { directory } = await store();
  const file = join(directory, "legacy-split.json");
  const { split, ...features } = defaultFeatureAvailability({}).features;
  const targetId = "1584446409782988910";
  const other = "1584956519865254063";
  expect(split).toEqual({
    defaultEnabled: false,
    rules: [{ scope: "channel", targetId, enabled: true }],
  });
  await writeFile(file, JSON.stringify({ version: 1, features }));
  const current = new FeatureAvailabilityStore(file, {});
  const rule = { feature: "split", scope: "channel", targetId } as const;
  expect(
    current.isEnabled("split", {
      guildId: "1521168712579682567",
      channelId: targetId,
    }),
  ).toBe(true);
  expect(
    current.isEnabled("split", {
      guildId: "1521168712579682567",
      channelId: other,
    }),
  ).toBe(false);
  await current.configure({ ...rule, action: "disable" });
  const restarted = new FeatureAvailabilityStore(file, {});
  expect(
    restarted.isEnabled("split", {
      guildId: "1521168712579682567",
      channelId: targetId,
    }),
  ).toBe(false);
  await restarted.configure({
    ...rule,
    action: "enable",
    allowRoleIds: [other],
  });
  await restarted.configure({ ...rule, action: "enable" });
  expect(new FeatureAvailabilityStore(file, {}).list().features.split).toEqual(
    split,
  );
  await restarted.configure({ ...rule, action: "inherit" });
  await restarted.configure({ ...rule, action: "enable", targetId: other });
  const moved = new FeatureAvailabilityStore(file, {});
  expect(
    moved.isEnabled("split", {
      guildId: "1521168712579682567",
      channelId: targetId,
    }),
  ).toBe(false);
  expect(
    moved.isEnabled("split", {
      guildId: "1521168712579682567",
      channelId: other,
    }),
  ).toBe(true);
});
