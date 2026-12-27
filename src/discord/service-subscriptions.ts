import { reviewLimit } from "./fx-lab/intraday";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import { TARGET_GUILD_ID } from "./config";

export const MANAGED_SERVICE_DEFINITIONS = {
  codex_resets: "Codex Resets alerts",
  gamer_forum: "Gamer forum reposts",
  x_posts_primary: "Primary X account subscription",
  x_posts_thsottiaux: "@thsottiaux X subscription",
  x_posts_hololive_dreams: "@hololive_dreams X subscription",
  toefl_vocab: "Daily TOEFL vocabulary",
  fx_lab: "FX Lab（cTrader 外匯模擬帳戶與跨服討論）",
} as const;

export type ManagedServiceId = keyof typeof MANAGED_SERVICE_DEFINITIONS;
export type ServiceDestination = {
  guildId: string;
  channelId: string;
  userId?: string;
};
export type ServiceSubscriptionSnapshot = {
  version: 1;
  controls?: Partial<
    Record<
      ManagedServiceId,
      { enabled?: boolean; config?: Record<string, unknown> }
    >
  >;
  services: Record<ManagedServiceId, ServiceDestination[]>;
};
export type ServiceSubscriptionMutation =
  | {
      service: ManagedServiceId;
      action: "subscribe";
      guildId: string;
      channelId: string;
      userId?: string;
    }
  | {
      service: ManagedServiceId;
      action: "unsubscribe";
      channelId: string;
      userId?: string;
    };
export type ManagedServiceListing = {
  services: Array<{
    id: ManagedServiceId;
    name: string;
    enabled?: boolean;
    practiceEnabled?: boolean;
    reviewsPerUtcDay?: number;
    destinations: Array<
      ServiceDestination & {
        channelMention: string;
        jumpUrl: string;
      }
    >;
  }>;
};

const DISCORD_SNOWFLAKE = /^\d{17,20}$/u;
const DEFAULT_GAMER_FORUM_CHANNEL_ID = "1518127531968958558";
const DEFAULT_X_POST_CHANNEL_ID = "1527893157168283668";
const THSOTTIAUX_CHANNEL_ID = "1515569479541854218";
const THSOTTIAUX_GUILD_ID = "917436845187563610";
const HOLOLIVE_DREAMS_CHANNEL_ID = "1290252977621176361";

function configuredId(value: string | undefined, fallback: string) {
  const resolved = value?.trim() || fallback;
  return DISCORD_SNOWFLAKE.test(resolved) ? resolved : fallback;
}

export function defaultServiceSubscriptions(
  environment: NodeJS.ProcessEnv = process.env,
): ServiceSubscriptionSnapshot {
  const guildId = configuredId(environment.DISCORD_GUILD_ID, TARGET_GUILD_ID);
  const toeflChannelId = environment.TOEFL_VOCAB_CHANNEL_ID?.trim();

  return {
    version: 1,
    services: {
      codex_resets:
        guildId === TARGET_GUILD_ID
          ? [
              {
                guildId: TARGET_GUILD_ID,
                channelId: "1527893157168283668",
                userId: "927940363644194847",
              },
            ]
          : [],
      gamer_forum: [
        {
          guildId,
          channelId: configuredId(
            environment.GAMER_FORUM_CHANNEL_ID,
            DEFAULT_GAMER_FORUM_CHANNEL_ID,
          ),
        },
      ],
      x_posts_primary: [
        {
          guildId,
          channelId: configuredId(
            environment.X_POST_CHANNEL_ID,
            DEFAULT_X_POST_CHANNEL_ID,
          ),
        },
      ],
      x_posts_thsottiaux: [
        {
          guildId: THSOTTIAUX_GUILD_ID,
          channelId: THSOTTIAUX_CHANNEL_ID,
        },
      ],
      x_posts_hololive_dreams: [
        { guildId: TARGET_GUILD_ID, channelId: HOLOLIVE_DREAMS_CHANNEL_ID },
      ],
      fx_lab: [],
      toefl_vocab:
        toeflChannelId && DISCORD_SNOWFLAKE.test(toeflChannelId)
          ? [{ guildId, channelId: toeflChannelId }]
          : [],
    },
  };
}

function assertSnapshot(
  value: unknown,
  environment: NodeJS.ProcessEnv,
): ServiceSubscriptionSnapshot {
  if (!value || typeof value !== "object") {
    throw new Error("Service subscriptions must be a JSON object.");
  }
  const snapshot = value as Partial<ServiceSubscriptionSnapshot>;
  if (snapshot.version !== 1 || !snapshot.services) {
    throw new Error("Unsupported service subscription format.");
  }
  const defaults = defaultServiceSubscriptions(environment);
  for (const service of Object.keys(
    MANAGED_SERVICE_DEFINITIONS,
  ) as ManagedServiceId[]) {
    const destinations =
      snapshot.services[service] ?? defaults.services[service];
    if (
      !Array.isArray(destinations) ||
      destinations.some(
        (destination) =>
          !DISCORD_SNOWFLAKE.test(destination.guildId) ||
          !DISCORD_SNOWFLAKE.test(destination.channelId) ||
          (service === "codex_resets" &&
            !DISCORD_SNOWFLAKE.test(destination.userId ?? "")),
      )
    ) {
      throw new Error(
        `Service subscriptions have invalid ${service} destinations.`,
      );
    }
    if (
      service === "fx_lab" &&
      (destinations.length > 10 ||
        new Set(destinations.map((d) => d.guildId)).size !==
          destinations.length ||
        new Set(destinations.map((d) => d.channelId)).size !==
          destinations.length)
    )
      throw new Error("FX Lab 每個伺服器限一個頻道，最多可加入十個伺服器。");
    snapshot.services[service] = destinations;
  }
  return snapshot as ServiceSubscriptionSnapshot;
}

function copySnapshot(snapshot: ServiceSubscriptionSnapshot) {
  return structuredClone(snapshot);
}

export function formatManagedServices(
  snapshot: ServiceSubscriptionSnapshot,
  environment: NodeJS.ProcessEnv = process.env,
  options: { service?: ManagedServiceId; subscriptions?: boolean } = {},
): ManagedServiceListing {
  return {
    services: (
      Object.entries(MANAGED_SERVICE_DEFINITIONS) as Array<
        [ManagedServiceId, string]
      >
    )
      .filter(([id]) => !options.service || options.service === id)
      .map(([id, name]) => ({
        id,
        name:
          id === "x_posts_primary"
            ? `@${environment.X_POST_HANDLE?.trim() || "thsottiaux"} X subscription (primary)`
            : name,
        ...(id === "fx_lab"
          ? {
              enabled: environment.MINISAGO_FX_LAB_ENABLED === "true",
              reviewsPerUtcDay: reviewLimit(environment),
              practiceEnabled:
                environment.MINISAGO_FX_LAB_PRACTICE_ENABLED === "true",
            }
          : {}),
        destinations:
          options.subscriptions === false
            ? []
            : structuredClone(snapshot.services[id]).map((destination) => ({
                ...destination,
                channelMention: `<#${destination.channelId}>`,
                jumpUrl: `https://discord.com/channels/${destination.guildId}/${destination.channelId}`,
              })),
      })),
  };
}

export async function deliverToServiceDestinations(
  destinations: readonly ServiceDestination[],
  deliver: (destination: ServiceDestination) => Promise<unknown>,
) {
  const outcomes = await Promise.allSettled(destinations.map(deliver));
  const failures = outcomes.flatMap((outcome, index) =>
    outcome.status === "rejected"
      ? [{ destination: destinations[index]!, error: outcome.reason }]
      : [],
  );
  if (failures.length === destinations.length) {
    throw new AggregateError(
      failures.map((failure) => failure.error),
      "Every service destination failed.",
    );
  }
  return {
    delivered: destinations.length - failures.length,
    failedChannelIds: failures.map((failure) => failure.destination.channelId),
  };
}

export class ServiceSubscriptionStore {
  private snapshot: ServiceSubscriptionSnapshot;
  private version = 0;
  private mutationQueue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly filePath: string,
    environment: NodeJS.ProcessEnv = process.env,
  ) {
    this.snapshot = existsSync(filePath)
      ? assertSnapshot(JSON.parse(readFileSync(filePath, "utf8")), environment)
      : defaultServiceSubscriptions(environment);
  }

  get revision() {
    return this.version;
  }

  list() {
    return copySnapshot(this.snapshot);
  }

  listing(service: ManagedServiceId | undefined, subscriptions: boolean) {
    return formatManagedServices(this.snapshot, process.env, {
      service,
      subscriptions,
    });
  }

  enabled(service: ManagedServiceId) {
    const value = this.snapshot.controls?.[service]?.enabled ?? true;
    // Older files may contain unvalidated JSON. Keep reads isolated.
    return typeof value === "boolean" ? value : structuredClone(value);
  }

  config(service: ManagedServiceId) {
    return structuredClone(this.snapshot.controls?.[service]?.config);
  }

  destinations(service: ManagedServiceId) {
    return structuredClone(this.snapshot.services[service]);
  }

  configure(input: ServiceSubscriptionMutation): Promise<ServiceDestination[]> {
    if (!DISCORD_SNOWFLAKE.test(input.channelId)) {
      return Promise.reject(new Error("channelId must be a Discord ID."));
    }
    if (
      input.action === "subscribe" &&
      !DISCORD_SNOWFLAKE.test(input.guildId)
    ) {
      return Promise.reject(new Error("guildId must be a Discord ID."));
    }

    if (
      input.service === "codex_resets"
        ? !DISCORD_SNOWFLAKE.test(input.userId ?? "")
        : input.userId !== undefined
    )
      return Promise.reject(
        new Error("Only Codex Resets subscriptions require a userId."),
      );

    return this.update((next) => {
      const destinations = next.services[input.service].filter(
        (destination) =>
          destination.channelId !== input.channelId ||
          (input.service === "codex_resets" &&
            destination.userId !== input.userId),
      );
      if (input.action === "subscribe") {
        if (
          input.service === "fx_lab" &&
          (destinations.length >= 10 ||
            destinations.some((d) => d.guildId === input.guildId))
        )
          throw new Error(
            "FX Lab 每個伺服器限一個頻道，最多可加入十個伺服器。請先取消訂閱舊頻道。",
          );
        destinations.push({
          guildId: input.guildId,
          channelId: input.channelId,
          ...(input.userId ? { userId: input.userId } : {}),
        });
      }
      destinations.sort((left, right) =>
        left.channelId.localeCompare(right.channelId),
      );
      next.services[input.service] = destinations;
      return structuredClone(destinations);
    });
  }

  setControl(
    service: ManagedServiceId,
    patch: { enabled?: boolean; config?: Record<string, unknown> },
  ) {
    return this.update((next) => {
      const controls = (next.controls ??= {});
      controls[service] = { ...controls[service], ...patch };
    });
  }

  private update<T>(change: (next: ServiceSubscriptionSnapshot) => T) {
    const mutation = this.mutationQueue.then(async () => {
      const next = copySnapshot(this.snapshot);
      const result = change(next);
      await this.persist(next);
      this.snapshot = next;
      this.version++;
      return result;
    });
    this.mutationQueue = mutation.catch(() => undefined);
    return mutation;
  }

  private async persist(snapshot: ServiceSubscriptionSnapshot) {
    await mkdir(dirname(this.filePath), { recursive: true });
    const temporaryPath = `${this.filePath}.${randomUUID()}.tmp`;
    await writeFile(temporaryPath, `${JSON.stringify(snapshot, null, 2)}\n`, {
      mode: 0o600,
    });
    await rename(temporaryPath, this.filePath);
  }
}

let sharedStore: ServiceSubscriptionStore | undefined;

export function getServiceSubscriptionStore() {
  sharedStore ??= new ServiceSubscriptionStore(
    process.env.MINISAGO_SERVICE_SUBSCRIPTIONS_FILE?.trim() ||
      ".data/service-subscriptions.json",
  );
  return sharedStore;
}
