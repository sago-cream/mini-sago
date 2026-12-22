import { managedServices } from "../managed-services";
import { cliClient } from "./cli-service";
import { ctraderDemoConfig, ctraderPracticeEnabled } from "./ctrader-transport";
import {
  CTraderDemoClient,
  PracticeAccount,
  formatPracticeReport,
} from "./ctrader-demo";
import type { BrokerRecord, BrokerSnapshot } from "./broker-types";
import { randomUUID } from "node:crypto";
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
  if (!requesterUserId) return hold("No configured research worker identity.");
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
        account: record.account,
        benchmark: record.benchmark,
      }),
      messages: [],
    },
    ["chat"],
  );
  if (dispatch.status !== "accepted")
    return hold(`Research worker ${dispatch.status}; no new order.`);
  const result = await dispatch.result;
  if (!result.ok) return hold("Research worker failed; no new order.");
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
  const result = (value: number) => percent((value / INITIAL_USD - 1) * 100);
  return [
    `**FX Lab · cTrader demo · ECB research ${fixing.date}**`,
    `Observed ${record.observedAt} | Reference rates are research data, not execution quotes.`,
    `Pre-decision broker NAV $${usd(record.account.nav)} (${result(record.account.nav)})`,
    `Benchmarks: USD cash $10,000 (0%); passive reference basket $${usd(record.benchmark)} (${result(record.benchmark)})`,
    `**Research** (USD per unit; change vs ${fiveDate} / ${twentyDate})`,
    ...FX_CURRENCIES.map(
      (currency) =>
        `${currency}: ${fixing.prices[currency].toPrecision(6)} · ${percent(fiveChangePct[currency])} / ${percent(twentyChangePct[currency])}`,
    ),
    `**Proposal:** ${record.decision.action.toUpperCase()}${record.decision.currency ? " " + record.decision.currency + " $" + usd(record.decision.notionalUsd) : ""} (host risk checks apply)`,
    `**Proposal rationale:** ${safeRationale(record.decision.rationale)}`,
    `Sources: <${ECB_REFERENCE}> • <${record.research.source}>\nPractice only, not investment advice.`,
  ].join("\n");
}

type PracticeWorkflow = {
  prepare: () => Promise<BrokerSnapshot>;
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
  fetchHistory: () => Promise<FxFixing[]>;
  propose: (
    record: FxJournal,
    destination: ServiceDestination,
  ) => Promise<FxDecision>;
  deliver: (destination: ServiceDestination, content: string) => Promise<void>;
  preflight?: (destination: ServiceDestination) => Promise<void>;
  now: () => Date;
};

// One bounded cycle, independent of Discord chat. Each fixing is claimed before calling the model.
export async function runFxCycle(deps: Dependencies) {
  const { store, now, destinations } = deps;
  if (!destinations().length) return;
  const fanOut = async (key: string, content: string) => {
    for (const destination of destinations()) {
      const deliveryKey = `report:${key}:${destination.channelId}`;
      if (store.hasDelivery(deliveryKey)) continue;
      try {
        await deps.preflight?.(destination);
      } catch {
        console.warn(
          `FX Lab report preflight failed for ${destination.channelId}; will retry.`,
        );
        continue;
      }
      if (!store.claimDelivery(deliveryKey, now().getTime())) continue;
      try {
        await deps.deliver(destination, content);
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
      "**FX Lab · HOLD** — cTrader demo account is not enabled or configured. No broker orders or model calls.",
    );
    return;
  }
  // Reconcile ambiguous broker orders before ever starting new research.
  const reconciled = await broker.reconcile();
  if (reconciled) {
    await fanOut(
      `practice:${reconciled.date}:${reconciled.status}`,
      formatPracticeReport(reconciled),
    );
    if (reconciled.status === "pending") {
      const current = store.latest();
      if (current && !current.pending)
        await fanOut(
          `practice-research:${current.research.fixing.date}`,
          formatFxReport(current),
        );
      return;
    }
  }
  // Claiming a fixing precedes a model call. An interrupted cycle never replays a proposal or order.
  let latest = store.latest();
  if (latest?.pending)
    latest =
      store.finish(latest.research.fixing.date, latest.decision, now()) ??
      latest;
  if (latest && !store.brokerRecord(latest.research.fixing.date)) {
    store.claimBroker({
      date: latest.research.fixing.date,
      status: "skipped",
      reason: "Research cycle interrupted before broker submission; no replay.",
      observedAt: now().toISOString(),
      snapshot: latest.account,
    });
  }
  let history: FxFixing[];
  try {
    history = await deps.fetchHistory();
    validateFreshFixing(history[0]!, now());
    if (latest && history[0]!.date < latest.research.fixing.date)
      throw new Error("Rate feed regressed.");
    // A new proposal must use a current or previous UTC-date fixing; no weekend catch-up trades.
    if (
      Date.parse(now().toISOString().slice(0, 10)) -
        Date.parse(history[0]!.date) >
      DAY_MS
    )
      throw new Error("Rate feed too old for a new proposal.");
  } catch {
    console.warn(
      "FX Lab reference rates unavailable, invalid or stale; no orders submitted.",
    );
    await fanOut(
      `rate-error:${now().toISOString().slice(0, 10)}`,
      "**FX Lab · HOLD** — ECB reference rates unavailable, invalid or stale. No new orders submitted; will check again hourly.",
    );
    return;
  }
  if (!latest || latest.research.fixing.date < history[0]!.date) {
    let account: BrokerSnapshot;
    try {
      account = await broker.prepare();
    } catch {
      await fanOut(
        `practice-unavailable:${now().toISOString().slice(0, 10)}`,
        "**FX Lab · HOLD** — Practice account or live quotes unavailable, or dedicated-account checks failed. No research call or order; will check again hourly.",
      );
      console.warn("FX Lab practice account preflight failed.");
      return;
    }
    if (!destinations().length) return;
    const record = store.begin(history, now(), account);
    if (record) {
      let decision = hold("No active destination; no order.");
      const destination = destinations()[0];
      if (destination) {
        try {
          decision = fxDecisionSchema.parse(
            await deps.propose(record, destination),
          );
        } catch {
          decision = hold(
            "Research response invalid or unavailable; no order.",
          );
          console.warn("FX Lab research failed; recorded HOLD.");
        }
      }
      if (!destinations().length)
        decision = hold("Lab has no active destination; no order.");
      latest = store.finish(record.research.fixing.date, decision, now());
      if (latest) {
        // Broker result is journaled before delivery. Only this newly finalized cycle may submit.
        await broker.execute(latest, () => destinations().length > 0);
        console.info(
          `FX Lab practice journal updated for ${record.research.fixing.date}.`,
        );
      }
    }
  }
  latest = store.latest();
  if (latest && !latest.pending) {
    await fanOut(
      `practice-research:${latest.research.fixing.date}`,
      formatFxReport(latest),
    );
    const result = store.brokerRecord(latest.research.fixing.date);
    if (result)
      await fanOut(
        `practice:${result.date}:${result.status}`,
        formatPracticeReport(result),
      );
  }
}

async function deliverReport(
  request: DiscordRequest,
  destination: ServiceDestination,
  content: string,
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
      flags: 4,
      allowed_mentions: { parse: [] },
    },
  });
}

export function startFxLab() {
  const token = process.env.DISCORD_BOT_TOKEN?.trim();
  if (!token || process.env.MINISAGO_FX_LAB_ENABLED !== "true") return;
  const request = createDiscordRequest(token);

  const tick = async () => {
    if (!fxLabEnabled()) return;
    let broker: PracticeAccount | undefined;
    try {
      const configured = () =>
        fxLabEnabled()
          ? getServiceSubscriptionStore().destinations("fx_lab")
          : [];
      const valid = new Set<string>();
      for (const destination of configured()) {
        try {
          await verifyPublicChannel(request, destination);
          valid.add(destination.channelId);
        } catch {
          console.warn(
            `FX Lab destination ${destination.channelId} is unavailable or no longer public.`,
          );
        }
      }
      const destinations = () =>
        configured().filter((d) => valid.has(d.channelId));
      if (!destinations().length) return;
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
        fetchHistory: fetchEcbHistory,
        propose,
        preflight: (destination) => verifyPublicChannel(request, destination),
        deliver: (destination, content) =>
          deliverReport(request, destination, content),
        now: () => new Date(),
      });
    } catch {
      console.error("FX Lab cycle failed; no further transactions this cycle.");
    } finally {
      broker?.close();
    }
  };
  // No tight polling or overlapping worker jobs. A new fixing normally arrives once per business day.
  return managedServices().register(
    "fx_lab",
    { checkIntervalMs: 60 * 60_000 },
    tick,
  );
}
