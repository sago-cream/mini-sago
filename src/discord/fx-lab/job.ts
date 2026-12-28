import { MarketClosedError } from "./cli-market";
import {
  changes,
  cycleKey,
  formatReview,
  formatRisk,
  MINUTE,
  reviewLimit,
  trigger,
  type Mark,
} from "./intraday";
import { openFxResearch } from "./research";
import { macroEvents, sources } from "./macro";
import { managedServices } from "../managed-services";
import { cliClient } from "./cli-service";
import { ctraderDemoConfig, ctraderPracticeEnabled } from "./ctrader-transport";
import {
  CTraderDemoClient,
  PracticeAccount,
  formatPracticeReport,
} from "./ctrader-demo";
import type { BrokerRecord, BrokerSnapshot } from "./broker-types";
import { createHash, randomUUID } from "node:crypto";
import { fxDecisionSchema, type FxDecision } from "../../../contracts/fx-lab";
import { macAgentBridge } from "../../chatbot/bridge";
import { createDiscordRequest, type DiscordRequest } from "../api/request";
import {
  getServiceSubscriptionStore,
  type ServiceDestination,
} from "../service-subscriptions";
import { paused } from "./strategy";
import { hold, type FxJournal } from "./account";
import { isFxLabChannel, verifyPublicChannel } from "./channel";
import {
  ECB_REFERENCE,
  DAY_MS,
  fetchEcbHistory,
  validateFreshFixing,
  type FxFixing,
} from "./rates";
import { fxLabEnabled, getFxLabStore, type FxLabStore } from "./store";

export function researchInput(record: FxJournal, store: FxLabStore) {
  const { signals, research, account, benchmark } = record;
  const { positions: _, ...summary } = account;
  const experience = store
    .experience(account)
    .filter((item) => item.status !== "hold");
  const memories = store.recall("", 2);
  const lastAnnouncement = store
    .announcements(1)
    .map((a) => ({ at: a.at, content: a.content.slice(0, 240) }));
  // A sampled price history gives the model context beyond fixed return windows.
  const activity = store.buyActivity(Date.parse(record.observedAt));
  const recent = (
    record.strategy?.lookbackMinutes ?? [
      5, 15, 30, 60, 120, 240, 480, 720, 1440,
    ]
  ).flatMap((minutes) => {
    const target = Date.parse(record.observedAt) - minutes * MINUTE;
    const mark = store.markBefore(target);
    return mark && target - mark.at <= 2 * MINUTE
      ? [{ at: new Date(mark.at).toISOString(), usdPerUnit: mark.prices }]
      : [];
  });
  // Article links are host-only. Cap the whole request even for highly
  // escaped excerpts, dropping older notes before shrinking current data.
  const events = signals?.events.map(({ date, source, event, excerpt }) => ({
    date,
    source,
    event,
    excerpt,
  }));
  const serialize = () =>
    JSON.stringify({
      research,
      account: summary,
      strategy: record.strategy ?? {},
      buyActivity: activity,
      benchmark,
      signals: { ...signals, events },
      experience,
      memories,
      lastAnnouncement,
      recent,
    });
  while (serialize().length > 16000 && experience.length > 4) experience.pop();
  while (serialize().length > 16000 && recent.length) recent.pop();
  while (serialize().length > 16000 && events?.length) events.pop();
  while (serialize().length > 16000 && memories.length) memories.pop();
  if (serialize().length > 16000) lastAnnouncement.pop();
  while (serialize().length > 16000 && experience.length) experience.pop();
  return serialize();
}

async function propose(
  record: FxJournal,
  destination: ServiceDestination,
): Promise<FxDecision> {
  const requesterUserId = process.env.MINISAGO_CHATBOT_OWNER_USER_ID?.trim();
  if (!requesterUserId) return hold("我的研究服務還沒設定好，先不下單。");
  const id = randomUUID();
  const store = getFxLabStore();
  const session = openFxResearch(store, record);
  try {
    const dispatch = macAgentBridge.dispatch(
      {
        id,
        guildId: destination.guildId,
        purpose: "fx_lab_research",
        requesterUserId,
        channelId: destination.channelId,
        requestMessageId: id,
        request: researchInput(record, store),
        fxResearchToken: session.token,
        fxTurns: store.conversation(),
        messages: [],
      },
      ["chat"],
    );
    if (dispatch.status !== "accepted")
      return hold("我這邊暫時用不了研究服務，先不下單。");
    const result = await dispatch.result;
    if (!result.ok) return hold("我這次沒能完成分析，先不下單。");
    const decision = fxDecisionSchema.parse(JSON.parse(result.content));
    Object.assign(record, session.draft);
    return decision;
  } finally {
    session.revoke();
  }
}

const safeRationale = (value: string) =>
  value
    .replace(/https?:\/\/\S+/gi, "[link omitted]")
    .replace(/[@<>\u0000-\u0009\u000b-\u001f\u202a-\u202e\u2066-\u2069]/g, " ")
    .replace(/([\\`*_~\[\]])/g, "\\$1")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

export function formatFxReport(record: FxJournal) {
  const note = safeRationale(record.decision.rationale);
  const references = new Map<string, string>();
  const patterns = {
    Fed: /Fed|聯準|美聯儲/i,
    ECB: /ECB|歐央|歐洲央行/i,
    BEA: /BEA|經濟分析局/i,
    BBC: /BBC/i,
    FOMC: /FOMC|公開市場委員會/i,
  };
  for (const { source, url, date } of record.signals?.events ?? []) {
    if (!patterns[source].test(note)) continue;
    const link = url ?? sources[source];
    references.set(link, `[${source} ${date.slice(0, 10)}](<${link}>)`);
  }
  if (/定盤|參考匯率|fixing/i.test(note))
    references.set(
      ECB_REFERENCE,
      `[歐央行匯率 ${record.research.fixing.date}](<${ECB_REFERENCE}>)`,
    );
  const links = [...references.values()].slice(0, 4);
  return links.length ? note + "\n-# " + links.join(" · ") : note;
}

type PracticeWorkflow = {
  observe: () => Promise<{ account: BrokerSnapshot; mark: Mark }>;
  execute: (
    record: FxJournal,
    canSubmit: () => boolean,
  ) => Promise<BrokerRecord>;
  reconcile: () => Promise<BrokerRecord | undefined>;
};
type Dependencies = {
  broker?: PracticeWorkflow;
  store: FxLabStore;
  destinations: () => ServiceDestination[];
  events?: typeof macroEvents;
  researchReady?: () => boolean;
  delayResearch?: () => void;
  backoff?: () => void;
  fetchHistory: () => Promise<FxFixing[]>;
  propose: (
    record: FxJournal,
    destination: ServiceDestination,
  ) => Promise<FxDecision>;
  deliver: (
    destination: ServiceDestination,
    content: string,
    nonce: string,
  ) => Promise<void>;
  preflight?: (destination: ServiceDestination) => Promise<void>;
  now: () => Date;
};

// One bounded cycle, independent of Discord chat. Each decision window is claimed before calling the model.
export async function runFxCycle(deps: Dependencies) {
  const { store, now, destinations } = deps;
  if (
    !destinations().length &&
    !store.brokerBinding() &&
    !store.pendingBrokerRecord()
  )
    return;
  const fanOut = async (key: string, content: string, onlyChannel?: string) => {
    for (const destination of destinations()) {
      if (onlyChannel !== undefined && destination.channelId !== onlyChannel)
        continue;
      const deliveryKey = `report:${key}:${destination.channelId}`;
      if (!store.reportDue(deliveryKey, now().getTime())) continue;
      try {
        await deps.preflight?.(destination);
      } catch {
        if (key.startsWith("commentary:"))
          store.deferCommentary(deliveryKey, now().getTime());
        console.warn(
          `FX Lab report preflight failed for ${destination.channelId}; will retry.`,
        );
        continue;
      }
      if (!store.claimReport(deliveryKey, now().getTime())) continue;
      try {
        await deps.deliver(
          destination,
          content,
          createHash("sha256").update(deliveryKey).digest("hex").slice(0, 24),
        );
        store.finishDelivery(deliveryKey, true, {
          event: key,
          at: now().getTime(),
          content,
        });
      } catch {
        store.finishDelivery(deliveryKey, false);
        console.warn(
          `FX Lab report delivery failed for ${destination.channelId}.`,
        );
      }
    }
  };
  store.pruneRelayClaims(now().getTime());
  const broker = deps.broker;
  if (!broker) {
    await fanOut(
      `practice-config:${now().toISOString().slice(0, 10)}`,
      "我的 cTrader 模擬帳戶還沒啟用，研究和下單都先等等。",
    );
    return;
  }
  // Reconcile first. The durable cycle key is independent of the ECB fixing.
  const reconciled = await broker.reconcile();
  if (reconciled) {
    await fanOut(
      `practice:${reconciled.date}:${reconciled.status}`,
      formatPracticeReport(reconciled),
    );
    if (reconciled.status === "pending") {
      deps.backoff?.();
      return;
    }
  }
  let latest = store.latest();
  if (latest?.pending)
    latest = store.finish(cycleKey(latest), latest.decision, now()) ?? latest;
  if (latest && !store.brokerRecord(cycleKey(latest))) {
    store.claimBroker({
      date: cycleKey(latest),
      status: "skipped",
      reason: "研究中斷，為避免重複交易，本次不補單。",
      observedAt: now().toISOString(),
      snapshot: latest.account,
    });
  }
  const publish = async (record: FxJournal) => {
    const key = cycleKey(record),
      result = store.brokerRecord(key);
    if (record.pending || !result) return;
    const held = result.status === "hold" && record.decision.action === "hold";
    if (record.commentary) {
      const content = safeRationale(record.commentary);
      if (content) await fanOut("commentary:" + key, content);
      if (held) return;
    }
    if (held && record.decision.shareHold === false) return;
    const quiet =
      held &&
      record.decision.shareHold === undefined &&
      record.signals?.trigger === "hourly";
    const reportKey = quiet
      ? "daily-hold:" + key.slice(0, 10)
      : "practice-research:" + key;
    await fanOut(reportKey, formatFxReport(record));
    if (!held)
      await fanOut(
        `practice:${key}:${result.status}`,
        formatPracticeReport(result),
      );
  };
  if (latest) {
    for (const { channelId } of destinations()) {
      for (const missed of store.missedCommentary(
        channelId,
        cycleKey(latest),
        now().getTime(),
      )) {
        const content = safeRationale(missed.content);
        if (content)
          await fanOut(
            "commentary:" + missed.date,
            `補發（${missed.date} UTC）\n${content}`,
            channelId,
          );
      }
    }
    await publish(latest);
  }
  // Close out completed UTC periods even when the market is shut.
  const reviewTime = now(),
    reviewDay = reviewTime.toISOString().slice(0, 10);
  const monday =
    Date.parse(reviewDay) - ((reviewTime.getUTCDay() + 6) % 7) * DAY_MS;
  const date = (at: number) => new Date(at).toISOString().slice(0, 10);
  const previousDay = store.review(
    date(Date.parse(reviewDay) - DAY_MS),
    reviewDay,
  );
  const previousWeek = store.review(date(monday - 7 * DAY_MS), date(monday));
  if (previousDay)
    await fanOut("daily:" + reviewDay, formatReview("每日", previousDay));
  if (previousWeek)
    await fanOut("weekly:" + date(monday), formatReview("每週", previousWeek));
  let observation;
  try {
    observation = await broker.observe();
  } catch (error) {
    if (error instanceof MarketClosedError) {
      await fanOut(
        "market-closed:" + now().toISOString().slice(0, 10),
        "券商回報休市中，我先暫停看盤和下單，等開市並確認最新報價後再繼續。",
      );
      console.info("FX Lab market closed. Will retry automatically.");
      deps.backoff?.();
      return;
    }
    await fanOut(
      "practice-unavailable:" + now().toISOString().slice(0, 10),
      "我還沒辦法確認模擬帳戶和最新報價。等兩邊都確認好了，我再繼續看盤，這段時間先不下單。",
    );
    console.warn("FX Lab practice account preflight failed.");
    deps.backoff?.();
    return;
  }
  const { mark, account } = observation;
  const observed = new Date(mark.at),
    day = observed.toISOString().slice(0, 10);
  store.mark({ ...mark, account });
  if (!destinations().length) return;
  const strategy = latest?.strategy ?? {};
  const dip = paused(mark.nav, mark.peak, strategy);
  if (
    dip ||
    (strategy.maxGrossPct !== undefined &&
      mark.gross > mark.nav * (strategy.maxGrossPct / 100))
  ) {
    await fanOut("risk:" + day, formatRisk(mark, dip));
  }
  const change15Pct = changes(
    mark,
    store.markBefore(mark.at - 15 * MINUTE),
    15,
  );
  const change60Pct = changes(
    mark,
    store.markBefore(mark.at - 60 * MINUTE),
    60,
  );
  const remaining = reviewLimit() - store.reviewCount(day);
  if (remaining <= 0) return;
  const reason = trigger(
    mark,
    latest,
    latest?.decision.nextReview ? 0 : store.moveCount(day),
    change15Pct,
  );
  if (!reason || deps.researchReady?.() === false) return;
  let history: FxFixing[];
  try {
    history = await deps.fetchHistory();
    validateFreshFixing(history[0]!, observed);
    if (
      (latest && history[0]!.date < latest.research.fixing.date) ||
      Date.parse(day) - Date.parse(history[0]!.date) > DAY_MS
    )
      throw Error("Invalid fixing");
  } catch {
    console.warn("FX Lab reference rates unavailable or stale.");
    await fanOut(
      "rate-error:" + day,
      "歐洲央行最新的參考匯率我還沒核對到，先等等，確認後再考慮下單。",
    );
    deps.delayResearch?.();
    return;
  }
  const events = (await deps.events?.(observed)) ?? [];
  if (!destinations().length || +now() - mark.at > MINUTE) return;
  const record = store.begin(history, observed, account, {
    key: observed.toISOString().slice(0, 16),
    trigger: reason,
    usdPerUnit: mark.prices,
    previousPlan: latest?.decision.nextReview,
    reviewsRemainingToday: remaining - 1,
    change15Pct,
    change60Pct,
    events,
    previousDay,
    previousWeek,
    reflectDay: !!previousDay && latest?.observedAt.slice(0, 10) !== day,
    reflectWeek:
      !!previousWeek && (!latest || Date.parse(latest.observedAt) < monday),
  });
  if (!record) return;
  let decision = hold("沒有可用的頻道，本次不下單。");
  const destination = destinations()[0];
  let draft: FxJournal | undefined;
  if (destination) {
    try {
      decision = fxDecisionSchema.parse(
        await deps.propose(record, destination),
      );
      if (!/\p{Script=Han}/u.test(decision.rationale))
        decision = hold("這次沒能把分析整理成中文，我先觀望。");
      else draft = record;
    } catch {
      decision = hold("這次分析沒能順利完成，我先不動。");
      console.warn("FX Lab research failed; recorded HOLD.");
    }
  }
  if (!destinations().length) decision = hold("沒有可用的頻道，本次不下單。");
  const finalized = store.finish(
    cycleKey(record),
    decision,
    now(),
    destinations().length ? draft : undefined,
  );
  if (!finalized) return;
  await broker.execute(finalized, () => destinations().length > 0);
  console.info("FX Lab practice journal updated", cycleKey(record), reason);
  await publish(finalized);
}

async function deliverReport(
  request: DiscordRequest,
  destination: ServiceDestination,
  content: string,
  nonce: string,
) {
  await verifyPublicChannel(request, destination);
  if (
    !fxLabEnabled() ||
    !isFxLabChannel(destination.guildId, destination.channelId)
  )
    throw new Error("FX Lab destination removed or disabled.");
  await request(`/channels/${destination.channelId}/messages`, {
    method: "POST",
    body: {
      content,
      nonce,
      enforce_nonce: true,
      flags: 4,
      allowed_mentions: { parse: [] },
    },
  });
}

export function startFxLab() {
  const token = process.env.DISCORD_BOT_TOKEN?.trim();
  if (!token || process.env.MINISAGO_FX_LAB_ENABLED !== "true") return;
  const request = createDiscordRequest(token);

  let researchAfter = 0,
    nextCheck = 0,
    failures = 0;
  const tick = async () => {
    if (Date.now() < nextCheck) return;
    if (!fxLabEnabled()) return;
    let broker: PracticeAccount | undefined;
    try {
      const configured = () =>
        fxLabEnabled()
          ? getServiceSubscriptionStore().destinations("fx_lab")
          : [];
      // Discord availability gates publishing only. Unsubscribing the last
      // room stops new decisions while bound accounts continue to reconcile.
      const destinations = configured;
      const store = getFxLabStore();
      try {
        if (ctraderPracticeEnabled()) {
          const socket = process.env.MINISAGO_FX_LAB_CTRADER_SOCKET?.trim();
          const client = socket
            ? cliClient(socket)
            : new CTraderDemoClient(ctraderDemoConfig()!);
          if (
            store.brokerBinding() &&
            store.brokerBinding() !== client.fingerprint
          )
            throw new Error("Practice account differs from bound journal.");
          broker = new PracticeAccount(client, store, () => new Date());
        }
      } catch {
        console.warn("FX Lab practice configuration incomplete.");
      }
      await runFxCycle({
        store,
        broker,
        destinations,
        events: macroEvents,
        researchReady: () => Date.now() >= researchAfter,
        delayResearch: () => {
          researchAfter = Date.now() + 15 * MINUTE;
        },
        backoff: () => {
          nextCheck = Date.now() + Math.min(15, 2 ** failures) * MINUTE;
          failures = Math.min(4, failures + 1);
        },
        fetchHistory: fetchEcbHistory,
        propose,
        preflight: (destination) => verifyPublicChannel(request, destination),
        deliver: (destination, content, nonce) =>
          deliverReport(request, destination, content, nonce),
        now: () => new Date(),
      });
      if (nextCheck <= Date.now()) failures = 0;
    } catch {
      console.error("FX Lab cycle failed; no further transactions this cycle.");
    } finally {
      broker?.close();
    }
  };
  // The managed scheduler skips overlapping ticks. Only claimed windows dispatch AI.
  return managedServices().register(
    "fx_lab",
    { checkIntervalMs: MINUTE },
    tick,
  );
}
