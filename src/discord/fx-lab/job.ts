import {
  changes,
  cycleKey,
  drawdown,
  formatReview,
  MINUTE,
  trigger,
  type Mark,
} from "./intraday";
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
import {
  FX_CURRENCIES,
  fxDecisionSchema,
  type FxDecision,
} from "../../../contracts/fx-lab";
import { macAgentBridge } from "../../chatbot/bridge";
import { createDiscordRequest, type DiscordRequest } from "../api/request";
import {
  getServiceSubscriptionStore,
  type ServiceDestination,
} from "../service-subscriptions";
import { hold, INITIAL_USD, type FxJournal } from "./account";
import { isFxLabChannel, verifyPublicChannel } from "./channel";
import {
  ECB_REFERENCE,
  DAY_MS,
  fetchEcbHistory,
  validateFreshFixing,
  type FxFixing,
} from "./rates";
import { fxLabEnabled, getFxLabStore, type FxLabStore } from "./store";

async function propose(
  record: FxJournal,
  destination: ServiceDestination,
): Promise<FxDecision> {
  const requesterUserId = process.env.MINISAGO_CHATBOT_OWNER_USER_ID?.trim();
  if (!requesterUserId) return hold("尚未設定研究服務的身分。");
  const id = randomUUID();
  const dispatch = macAgentBridge.dispatch(
    {
      id,
      purpose: "fx_lab_research",
      requesterUserId,
      channelId: destination.channelId,
      requestMessageId: id,
      request: JSON.stringify({
        research: record.research,
        signals: record.signals,
        account: record.account,
        benchmark: record.benchmark,
      }),
      messages: [],
    },
    ["chat"],
  );
  if (dispatch.status !== "accepted")
    return hold("研究服務忙碌或離線，本次不下單。");
  const result = await dispatch.result;
  if (!result.ok) return hold("研究服務未完成分析，本次不下單。");
  return fxDecisionSchema.parse(JSON.parse(result.content));
}
const usd = (value: number) => value.toFixed(2);
const percent = (value: number) =>
  (value >= 0 ? "+" : "") + value.toFixed(2) + "%";
const safeRationale = (value: string) =>
  value
    .replace(/https?:\/\/\S+/gi, "[link omitted]")
    .replace(/[@<>\u0000-\u001f\u202a-\u202e\u2066-\u2069]/g, " ")
    .replace(/([\\`*_~\[\]])/g, "\\$1")
    .slice(0, 500);

export function formatFxReport(record: FxJournal) {
  const { fixing, fiveDate, twentyDate, fiveChangePct, twentyChangePct } =
    record.research;
  const signals = record.signals;
  const result = (value: number) => percent((value / INITIAL_USD - 1) * 100);
  const action = { buy: "買入", sell: "減碼", hold: "觀望" }[
    record.decision.action
  ];
  const label = signals?.trigger === "move" ? "行情異動" : "市場觀察";
  const change = (x: number | undefined) =>
    x === undefined ? "—" : percent(x);
  const events = signals?.events ?? [];
  const eventNames: Record<string, string> = {
    "policy statement": "貨幣政策聲明",
    "meeting minutes": "會議紀錄",
    "economic update": "經濟動態",
    "scheduled meeting end (US date)": "預定會議結束日（美國日期）",
  };
  return [
    `**FX Lab · ${label}｜${action}${record.decision.currency ? " " + record.decision.currency + "，上限 $" + usd(record.decision.notionalUsd) : ""}**`,
    safeRationale(record.decision.rationale),
    `模擬淨值 $${usd(record.account.nav)}（${result(record.account.nav)}）｜美元現金 0%｜被動外匯組合 ${result(record.benchmark)}`,
    `cTrader 模擬行情 ${record.observedAt}｜美元計價漲跌幅（15 分鐘／1 小時）`,
    ...FX_CURRENCIES.map(
      (c) =>
        `${c}　${change(signals?.change15Pct?.[c])}／${change(signals?.change60Pct?.[c])}　歐央行 5／20 期 ${percent(fiveChangePct[c])}／${percent(twentyChangePct[c])}`,
    ),
    `歐央行參考日 ${fixing.date}（比較日 ${fiveDate}、${twentyDate}）｜<${ECB_REFERENCE}>`,
    ...events.map(
      (e) =>
        `${e.date.slice(0, 10)} ${e.source} ${eventNames[e.event]} <${sources[e.source]}>`,
    ),
    "僅供模擬研究，實際模擬成交以券商回報為準。",
  ].join("\n");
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
  const fanOut = async (key: string, content: string) => {
    for (const destination of destinations()) {
      const deliveryKey = `report:${key}:${destination.channelId}`;
      if (!store.reportDue(deliveryKey, now().getTime())) continue;
      try {
        await deps.preflight?.(destination);
      } catch {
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
        store.finishDelivery(deliveryKey, true);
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
      "**FX Lab · 觀望**｜尚未啟用 cTrader 模擬帳戶，暫停研究與下單。",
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
    const quiet =
      result.status === "hold" &&
      record.decision.action === "hold" &&
      record.signals?.trigger === "hourly";
    const reportKey = quiet
      ? "daily-hold:" + key.slice(0, 10)
      : "practice-research:" + key;
    await fanOut(reportKey, formatFxReport(record));
    if (!quiet)
      await fanOut(
        `practice:${key}:${result.status}`,
        formatPracticeReport(result),
      );
  };
  if (latest) await publish(latest);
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
  } catch {
    await fanOut(
      "practice-unavailable:" + now().toISOString().slice(0, 10),
      "**FX Lab · 暫停下單**｜市場休市、報價過期或模擬帳戶未通過檢查。恢復前不會呼叫模型或下單。",
    );
    console.warn("FX Lab practice account preflight failed.");
    deps.backoff?.();
    return;
  }
  const { mark, account } = observation;
  const observed = new Date(mark.at),
    day = observed.toISOString().slice(0, 10);
  store.mark(mark);
  if (!destinations().length) return;
  if (
    drawdown(mark) >= 10 ||
    mark.gross > Math.min(mark.nav, account.balance, INITIAL_USD) * 0.5
  ) {
    await fanOut(
      "risk:" + day,
      `**FX Lab · 風控提醒**｜淨值回撤 ${drawdown(mark).toFixed(2)}%，總曝險 $${usd(mark.gross)}。已限制新增部位，仍可減碼。`,
    );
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
  const reason = trigger(mark, latest, store.moveCount(day), change15Pct);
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
      "**FX Lab · 觀望**｜歐洲央行參考匯率未更新或無法驗證，暫停下單。",
    );
    deps.delayResearch?.();
    return;
  }
  const events = (await deps.events?.(observed)) ?? [];
  if (!destinations().length || +now() - mark.at > MINUTE) return;
  const record = store.begin(history, observed, account, {
    key: observed.toISOString().slice(0, 16),
    trigger: reason,
    change15Pct,
    change60Pct,
    events,
    previousDay,
    previousWeek,
  });
  if (!record) return;
  let decision = hold("沒有可用的頻道，本次不下單。");
  const destination = destinations()[0];
  if (destination) {
    try {
      decision = fxDecisionSchema.parse(
        await deps.propose(record, destination),
      );
      if (!/\p{Script=Han}/u.test(decision.rationale))
        decision = hold("未取得中文研究摘要，本次觀望。");
    } catch {
      decision = hold("暫時無法取得有效的研究結果，本次觀望。");
      console.warn("FX Lab research failed; recorded HOLD.");
    }
  }
  if (!destinations().length) decision = hold("沒有可用的頻道，本次不下單。");
  const finalized = store.finish(cycleKey(record), decision, now());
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
