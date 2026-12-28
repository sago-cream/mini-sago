import { sendSubscriptionMessage } from "./subscription-message";
import { managedServices } from "../managed-services";
import {
  collectEventReminders,
  reconcileChapters,
  eventMentionIds,
  sendDueEventReminders,
  type XEventReminder,
} from "./x-event-reminders";
import { createDiscordRequest } from "../api/request";
import {
  deliverToServiceDestinations,
  getServiceSubscriptionStore,
  type ManagedServiceId,
  type ServiceDestination,
} from "../service-subscriptions";
import { readJsonFile, writeJsonFile } from "./job-utils";
import { isXPostAuthoredBy, parseXPosts, type XPost } from "../x-post-feed";
export { isXPostAuthoredBy, parseXPosts, type XPost } from "../x-post-feed";
import {
  buildXPostDigest,
  getXPostDigestSchedule,
  queueXPost,
  summarizeXPosts,
  xPostDigestDueDate,
  type PendingXPost,
  type XPostDigest,
  type XPostDigestSchedule,
} from "./x-post-digest";

const DEFAULT_HANDLE = "thsottiaux";
const DEFAULT_STATE_FILE = ".data/x-post-state.json";
const DEFAULT_ADDITIONAL_PIPES = [
  {
    handle: "thsottiaux",
    service: "x_posts_thsottiaux",
    stateFileName: "x-post-thsottiaux-additional-state.json",
    onlyAuthoredPosts: false,
  },
  {
    handle: "hololive_dreams",
    service: "x_posts_hololive_dreams",
    stateFileName: "x-post-hololive-dreams-state.json",
    onlyAuthoredPosts: true,
  },
] as const satisfies ReadonlyArray<{
  handle: string;
  service: ManagedServiceId;
  stateFileName: string;
  onlyAuthoredPosts: boolean;
}>;
const DEFAULT_CHECK_INTERVAL_MS = 300_000;
const STATE_CHECKPOINT_INTERVAL_MS = 3_600_000;
const USER_AGENT = "MiniSago/0.1";

export type XPostMonitorConfig = {
  service: ManagedServiceId;
  botToken: string;
  handle: string;
  feedUrl: string;
  stateFile: string;
  checkIntervalMs: number;
  onlyAuthoredPosts: boolean;
  digestSchedule?: XPostDigestSchedule;
};

export type XPostState = {
  lastPostId?: string;
  lastPostUrl?: string;
  lastCheckedAt?: string;
  pendingPosts?: PendingXPost[];
  // Sorted IDs. The first is the inclusive no-replay boundary.
  digestSeenIds?: string[];
  pendingReposts?: { post: XPost; deliveredChannelIds: string[] }[];
  digest?: XPostDigest;
  eventReminders?: XEventReminder[];
};

function comparePostIds(a: string, b: string) {
  return BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0;
}

export function shouldCheckpointXPostState(
  lastCheckedAt: string | undefined,
  now: Date,
) {
  if (!lastCheckedAt) {
    return true;
  }

  const lastCheckedTime = Date.parse(lastCheckedAt);

  return (
    !Number.isFinite(lastCheckedTime) ||
    now.getTime() - lastCheckedTime >= STATE_CHECKPOINT_INTERVAL_MS
  );
}

export function buildXPostMessage(post: XPost, handle = DEFAULT_HANDLE) {
  return {
    content: `https://fxtwitter.com/${handle}/status/${post.id}`,
    allowed_mentions: { parse: [] as [] },
  };
}

function parseCheckIntervalMs(value: string | undefined) {
  if (!value) {
    return DEFAULT_CHECK_INTERVAL_MS;
  }

  const parsed = Number(value);

  if (!Number.isFinite(parsed) || parsed < 10_000) {
    throw new Error(
      `X_POST_CHECK_INTERVAL_MS must be at least 10000: ${value}`,
    );
  }

  return parsed;
}

function stateFileBeside(stateFile: string, fileName: string) {
  const separatorIndex = Math.max(
    stateFile.lastIndexOf("/"),
    stateFile.lastIndexOf("\\"),
  );

  return separatorIndex >= 0
    ? `${stateFile.slice(0, separatorIndex + 1)}${fileName}`
    : fileName;
}

export function getXPostMonitorConfigs(
  env: NodeJS.ProcessEnv = process.env,
): XPostMonitorConfig[] {
  if (env.X_POST_MONITOR_DISABLED === "true") {
    return [];
  }

  const botToken = env.DISCORD_BOT_TOKEN?.trim();

  if (!botToken) {
    console.warn("X post monitor disabled: DISCORD_BOT_TOKEN is missing.");
    return [];
  }

  const handle = env.X_POST_HANDLE?.trim() || DEFAULT_HANDLE;
  if (!/^[A-Za-z0-9_]{1,15}$/.test(handle))
    throw new Error("X_POST_HANDLE must be a valid X handle.");
  const mode = env.X_POST_DELIVERY_MODE?.trim() || "daily_digest";
  if (mode !== "daily_digest" && mode !== "instant")
    throw new Error("X_POST_DELIVERY_MODE must be daily_digest or instant.");
  const digestSchedule = getXPostDigestSchedule(env);
  const digestServices =
    env.X_POST_DIGEST_SERVICES === undefined
      ? ["x_posts_hololive_dreams"]
      : env.X_POST_DIGEST_SERVICES.split(",")
          .map((value) => value.trim())
          .filter(Boolean);
  if (
    digestServices.some(
      (service) =>
        ![
          "x_posts_primary",
          "x_posts_thsottiaux",
          "x_posts_hololive_dreams",
        ].includes(service),
    )
  ) {
    throw new Error("X_POST_DIGEST_SERVICES contains an unknown X service.");
  }
  const stateFile = env.X_POST_STATE_FILE?.trim() || DEFAULT_STATE_FILE;
  const sharedConfig = {
    botToken,
    checkIntervalMs: parseCheckIntervalMs(env.X_POST_CHECK_INTERVAL_MS),
  };
  const primaryConfig: XPostMonitorConfig = {
    ...sharedConfig,
    service: "x_posts_primary",
    handle,
    feedUrl:
      env.X_POST_FEED_URL?.trim() ||
      `https://fxtwitter.com/${handle}/feed.xml?count=20`,
    stateFile,
    onlyAuthoredPosts: false,
  };

  const configs: XPostMonitorConfig[] = [
    primaryConfig,
    ...DEFAULT_ADDITIONAL_PIPES.map(
      ({
        handle,
        service,
        stateFileName,
        onlyAuthoredPosts,
      }): XPostMonitorConfig => ({
        ...sharedConfig,
        service,
        handle,
        feedUrl: `https://fxtwitter.com/${handle}/feed.xml?count=20`,
        stateFile: stateFileBeside(stateFile, stateFileName),
        onlyAuthoredPosts,
      }),
    ),
  ];
  return configs.map((config) => ({
    ...config,
    ...(mode === "daily_digest" && digestServices.includes(config.service)
      ? { digestSchedule }
      : {}),
  }));
}

async function fetchLatestXPosts(feedUrl: string, timeout = 30_000) {
  const response = await fetch(feedUrl, {
    headers: { "User-Agent": USER_AGENT },
    signal: AbortSignal.timeout(timeout),
  });

  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`X feed returned ${response.status}`);
  }

  return parseXPosts(await response.text());
}

export async function fetchHolodoriPosts(feedUrl: string) {
  // The short and full feeds can fail independently. Keep both attempts
  // within the original polling timeout so saved reminders still run.
  try {
    const posts = await fetchLatestXPosts(feedUrl, 15_000);
    if (posts.length) return posts;
  } catch (error) {
    console.warn("Holodori short feed unavailable, trying full feed:", error);
  }
  const full = new URL(feedUrl);
  full.searchParams.delete("count");
  const posts = await fetchLatestXPosts(full.href, 15_000);
  if (!posts.length) throw new Error("Holodori feed contained no posts.");
  return posts;
}

async function sendXPayload(
  config: XPostMonitorConfig,
  destination: ServiceDestination,
  content: string,
  suppressEmbeds = false,
  users: string[] = [],
) {
  const discordRequest = createDiscordRequest(config.botToken);
  await sendSubscriptionMessage(discordRequest, config.service, destination, {
    content: [...users.map((id) => `<@${id}>`), content].join(" "),
    allowed_mentions: users.length ? { parse: [], users } : { parse: [] },
    ...(suppressEmbeds ? { flags: 4 } : {}),
  });
}

async function sendXPost(
  config: XPostMonitorConfig,
  destination: ServiceDestination,
  post: XPost,
) {
  await sendXPayload(
    config,
    destination,
    buildXPostMessage(post, config.handle).content,
  );
}

type DigestDependencies = {
  fetchPosts: (url: string) => Promise<XPost[]>;
  readState: () => Promise<XPostState>;
  saveState: (state: XPostState) => Promise<void>;
  analyzeEvents: typeof summarizeXPosts;
  summarize: (
    posts: XPost[],
    destination: ServiceDestination,
  ) => Promise<string>;
  send: (destination: ServiceDestination, content: string) => Promise<void>;
};

export async function runXPostDigestTick(
  config: XPostMonitorConfig,
  destinations: ServiceDestination[],
  now = new Date(),
  dependencies: Partial<DigestDependencies> = {},
) {
  if (!config.digestSchedule || !destinations.length) return;
  const deps: DigestDependencies = {
    fetchPosts:
      config.service === "x_posts_hololive_dreams"
        ? fetchHolodoriPosts
        : fetchLatestXPosts,
    readState: () => readJsonFile<XPostState>(config.stateFile, () => ({})),
    saveState: (state) => writeJsonFile(config.stateFile, state),
    summarize: summarizeXPosts,
    analyzeEvents: summarizeXPosts,
    send: (destination, content) =>
      sendXPayload(
        config,
        destination,
        content,
        !/^https:\/\/fxtwitter\.com\//mu.test(content),
      ),
    ...dependencies,
  };
  const state = await deps.readState();
  if (state.pendingReposts?.length) {
    // Finish instant receipts in their original format, preserving channel progress.
    rememberInstantPosts(
      state,
      state.pendingReposts.map(({ post }) => post.id),
    );
    await deliverReposts(
      config,
      destinations,
      state,
      {
        saveState: deps.saveState,
        send: (dest, post) =>
          deps.send(dest, buildXPostMessage(post, config.handle).content),
      },
      true,
    );
  }
  let posts: XPost[] | undefined;
  try {
    posts = await deps.fetchPosts(config.feedUrl);
  } catch (error) {
    console.warn(
      `Failed to collect @${config.handle} posts; attempting saved digest:`,
      error,
    );
  }
  if (posts?.length) {
    const sorted = posts.sort((a, b) => comparePostIds(a.id, b.id));
    const latest = sorted.at(-1)!;
    const pending = state.pendingPosts ?? [];
    const previousCount = pending.length;
    const previousId = state.lastPostId;
    // A newer post can appear before an older one on a partial feed.
    // Seed from the existing checkpoint to avoid replaying delivered history.
    const recent =
      config.service === "x_posts_hololive_dreams"
        ? (state.digestSeenIds ?? [state.lastPostId ?? latest.id])
        : undefined;
    if (state.lastPostId) {
      const knownIds = new Set([
        ...(recent ?? []),
        ...pending.map(({ post }) => post.id),
      ]);
      for (const post of sorted) {
        if (
          comparePostIds(post.id, recent?.[0] ?? state.lastPostId) > 0 &&
          !knownIds.has(post.id) &&
          (!config.onlyAuthoredPosts || isXPostAuthoredBy(post, config.handle))
        ) {
          pending.push(queueXPost(post, now, config.digestSchedule));
          knownIds.add(post.id);
        }
      }
    }
    if (recent && pending.length > previousCount) {
      state.digestSeenIds = [
        ...recent,
        ...pending.slice(previousCount).map(({ post }) => post.id),
      ]
        .sort(comparePostIds)
        .slice(-101);
    }
    // Seed new installations without replaying historical feed items.
    if (!state.lastPostId || comparePostIds(latest.id, state.lastPostId) > 0) {
      state.lastPostId = latest.id;
      state.lastPostUrl = latest.url;
    }
    if (
      pending.length !== previousCount ||
      state.lastPostId !== previousId ||
      shouldCheckpointXPostState(state.lastCheckedAt, now)
    ) {
      state.pendingPosts = pending;
      state.lastCheckedAt = now.toISOString();
      await deps.saveState(state);
    }
  }
  if (config.service === "x_posts_hololive_dreams") {
    // Deadlines are independent of the daily digest cutoff. Check saved reminders
    // even during feed/worker outages, then classify each newly observed post.
    const file = process.env.HOLODORI_CHAPTER_FILE;
    if (file) {
      try {
        state.eventReminders = reconcileChapters(
          state.eventReminders ?? [],
          await Bun.file(file).json(),
          now,
        );
      } catch {
        console.warn(
          "Cannot read Holodori chapter schedule, retaining saved reminders.",
        );
      }
    }
    const sendReminder =
      dependencies.send ??
      ((destination: ServiceDestination, content: string) =>
        sendXPayload(
          config,
          destination,
          content,
          true,
          eventMentionIds(destination.channelId),
        ));
    await sendDueEventReminders(state, destinations, now, sendReminder, () =>
      deps.saveState(state),
    );
    const batch = (state.pendingPosts ?? [])
      .filter((entry) => !entry.eventsAnalyzed)
      .slice(0, 10);
    if (batch.length) {
      const source = batch.map(({ post }) => post);
      const result = await deps.analyzeEvents(source, destinations[0]!);
      // Reuse the digest validator before trusting model IDs or summaries.
      buildXPostDigest(source, batch[0]!.dateKey, config.handle, result);
      state.eventReminders = collectEventReminders(
        state.eventReminders ?? [],
        source,
        result,
        now,
      );
      for (const entry of batch) entry.eventsAnalyzed = true;
      await deps.saveState(state);
    }
  }
  if (!state.digest) {
    const dueDate = xPostDigestDueDate(now, config.digestSchedule);
    const eligible = (state.pendingPosts ?? [])
      .filter(
        (entry) =>
          config.service !== "x_posts_hololive_dreams" || entry.eventsAnalyzed,
      )
      .filter(({ dateKey }) => dateKey <= dueDate)
      .sort(
        (a, b) =>
          a.dateKey.localeCompare(b.dateKey) ||
          comparePostIds(a.post.id, b.post.id),
      );
    const dateKey = eligible[0]?.dateKey;
    if (!dateKey) return;
    // Bound each worker call; remaining posts drain on subsequent polling ticks.
    const batch = eligible
      .filter((entry) => entry.dateKey === dateKey)
      .slice(0, 10)
      .map(({ post }) => post);
    state.digest = buildXPostDigest(
      batch,
      dateKey,
      config.handle,
      await deps.summarize(batch, destinations[0]!),
    );
    await deps.saveState(state);
  }
  const digest = state.digest;
  const failures: unknown[] = [];
  for (const destination of destinations) {
    try {
      for (
        let index = digest.delivered[destination.channelId] ?? 0;
        index < digest.messages.length;
        index++
      ) {
        await deps.send(destination, digest.messages[index]!);
        digest.delivered[destination.channelId] = index + 1;
        await deps.saveState(state);
      }
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length)
    throw new AggregateError(
      failures,
      "Some X digest destinations failed; saved for retry.",
    );
  const sentIds = new Set(digest.postIds);
  state.pendingPosts = (state.pendingPosts ?? []).filter(
    ({ post }) => !sentIds.has(post.id),
  );
  delete state.digest;
  await deps.saveState(state);
}

async function sendXPostAlertsIfNeeded(
  config: XPostMonitorConfig,
  now = new Date(),
  collect = true,
) {
  const destinations = getServiceSubscriptionStore().destinations(
    config.service,
  );
  if (destinations.length === 0) return;
  if (config.digestSchedule) {
    await runXPostDigestTick(
      config,
      destinations,
      now,
      collect ? {} : { fetchPosts: async () => [] },
    );
    return;
  }

  await runXPostRepostTick(config, destinations, now);
}

type RepostDependencies = Omit<
  DigestDependencies,
  "summarize" | "send" | "analyzeEvents"
> & {
  send: (destination: ServiceDestination, post: XPost) => Promise<void>;
};

export async function runXPostRepostTick(
  config: XPostMonitorConfig,
  destinations: ServiceDestination[],
  now = new Date(),
  dependencies: Partial<RepostDependencies> = {},
) {
  if (!destinations.length) return;
  const deps: RepostDependencies = {
    fetchPosts: fetchLatestXPosts,
    readState: () => readJsonFile<XPostState>(config.stateFile, () => ({})),
    saveState: (state) => writeJsonFile(config.stateFile, state),
    send: (destination, post) => sendXPost(config, destination, post),
    ...dependencies,
  };
  const state = await deps.readState();
  let feedPosts: XPost[] = [];
  try {
    feedPosts = await deps.fetchPosts(config.feedUrl);
    if (!feedPosts.length) throw new Error("X feed did not contain any posts.");
  } catch (error) {
    if (!state.pendingReposts?.length) throw error;
    console.warn(
      `Failed to collect @${config.handle} posts; retrying saved reposts:`,
      error,
    );
  }
  const latestPost = feedPosts
    .sort((a, b) => comparePostIds(a.id, b.id))
    .at(-1);

  if (!state.lastPostId) {
    if (!latestPost) return;
    await deps.saveState({
      ...state,
      lastPostId: latestPost.id,
      lastPostUrl: latestPost.url,
      lastCheckedAt: now.toISOString(),
    });
    console.log(
      `Initialized @${config.handle} X post monitor at ${latestPost.id}; future posts will be sent.`,
    );
    return;
  }

  const pending = (state.pendingReposts ??= []);
  const knownIds = new Set(pending.map(({ post }) => post.id));
  const newPosts = feedPosts
    .filter(
      (post) =>
        !config.onlyAuthoredPosts || isXPostAuthoredBy(post, config.handle),
    )
    .filter(
      (post) =>
        comparePostIds(post.id, state.lastPostId ?? "0") > 0 &&
        !knownIds.has(post.id),
    )
    .sort((a, b) => comparePostIds(a.id, b.id));

  for (const post of newPosts) {
    if (knownIds.has(post.id)) continue;
    pending.push({ post, deliveredChannelIds: [] });
    knownIds.add(post.id);
  }
  rememberInstantPosts(
    state,
    pending.map(({ post }) => post.id),
  );
  const advanced =
    latestPost && comparePostIds(latestPost.id, state.lastPostId) > 0;
  if (advanced) {
    state.lastPostId = latestPost.id;
    state.lastPostUrl = latestPost.url;
  }
  if (
    newPosts.length ||
    advanced ||
    (feedPosts.length && shouldCheckpointXPostState(state.lastCheckedAt, now))
  ) {
    state.lastCheckedAt = now.toISOString();
    // Preserve collected contents before advancing the checkpoint or sending.
    await deps.saveState(state);
  }

  await deliverReposts(config, destinations, state, deps);
}

function rememberInstantPosts(state: XPostState, ids: string[]) {
  if (!state.digestSeenIds || !ids.length) return;
  state.digestSeenIds = [...new Set([...state.digestSeenIds, ...ids])]
    .sort(comparePostIds)
    .slice(-101);
}

async function deliverReposts(
  config: XPostMonitorConfig,
  destinations: ServiceDestination[],
  state: XPostState,
  deps: Pick<RepostDependencies, "send" | "saveState">,
  continueDigest = false,
) {
  const pending = state.pendingReposts ?? [];
  const blockedChannels = new Set<string>();
  let failure: unknown;
  let delivered = 0;
  for (const receipt of [...pending]) {
    const { post } = receipt;
    const remaining = destinations.filter(
      ({ channelId }) =>
        !receipt.deliveredChannelIds.includes(channelId) &&
        !blockedChannels.has(channelId),
    );
    let delivery;
    try {
      delivery = remaining.length
        ? await deliverToServiceDestinations(remaining, (destination) =>
            deps.send(destination, post),
          )
        : { delivered: 0, failedChannelIds: [] };
    } catch (error) {
      failure = error;
      for (const { channelId } of remaining) blockedChannels.add(channelId);
      continue;
    }
    delivered += delivery.delivered;
    receipt.deliveredChannelIds.push(
      ...remaining
        .filter(
          ({ channelId }) => !delivery.failedChannelIds.includes(channelId),
        )
        .map(({ channelId }) => channelId),
    );
    if (delivery.failedChannelIds.length) {
      for (const channelId of delivery.failedChannelIds)
        blockedChannels.add(channelId);
      console.warn(
        `@${config.handle} X post ${post.id} failed for channels ${delivery.failedChannelIds.join(", ")}.`,
      );
    }
    if (
      destinations.every(({ channelId }) =>
        receipt.deliveredChannelIds.includes(channelId),
      )
    ) {
      pending.splice(pending.indexOf(receipt), 1);
    }
    if (!pending.length) delete state.pendingReposts;
    await deps.saveState(state);
    console.log(
      `Sent @${config.handle} X post ${post.id} to ${delivery.delivered} Discord channel(s).`,
    );
  }
  if (failure && !delivered) {
    if (!continueDigest) throw failure;
    console.warn("Could not finish saved instant reposts", failure);
  }
}

export function startXPostMonitor() {
  const configs = getXPostMonitorConfigs();

  if (configs.length === 0) {
    return null;
  }

  return configs.map((config) => {
    let lastCollection = 0;
    return managedServices().register(
      config.service,
      {
        handle: config.handle,
        checkIntervalMs: config.checkIntervalMs,
        digestSchedule: config.digestSchedule ?? null,
        onlyAuthoredPosts: config.onlyAuthoredPosts,
      },
      async ({ checkIntervalMs }, manual) => {
        const now = new Date();
        const collect =
          manual ||
          !config.digestSchedule ||
          now.getTime() - lastCollection >= Number(checkIntervalMs);
        if (collect) lastCollection = now.getTime();
        await sendXPostAlertsIfNeeded(config, now, collect);
      },
    );
  });
}
