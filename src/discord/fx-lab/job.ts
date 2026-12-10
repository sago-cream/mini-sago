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
        equity: record.equity,
        benchmark: record.benchmark,
        execution: record.execution,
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
  const trades = record.execution;
  const result = (value: number) => percent((value / INITIAL_USD - 1) * 100);
  return [
    `**FX Lab · paper only · ECB ${fixing.date}**`,
    `Observed ${record.observedAt} | Reference rates, not live quotes.`,
    `Equity **$${usd(record.equity)}** (${result(record.equity)}) · USD cash $${usd(record.account.cash)} · fees $${usd(record.account.fees)}`,
    `Benchmarks: USD cash $10,000 (0%); passive basket $${usd(record.benchmark)} (${result(record.benchmark)})`,
    `Drawdown: ${percent((record.equity / record.account.peak - 1) * 100)}`,
    `**Research** (USD per unit; change vs ${fiveDate} / ${twentyDate})`,
    ...FX_CURRENCIES.map(
      (currency) =>
        `${currency}: ${fixing.prices[currency].toPrecision(6)} · ${percent(fiveChangePct[currency])} / ${percent(twentyChangePct[currency])} · holding ${record.account.units[currency].toFixed(4)} ($${usd(record.account.units[currency] * fixing.prices[currency])})`,
    ),
    `**Executed:** ${trades.action.toUpperCase()}${trades.currency ? ` ${trades.currency} $${usd(trades.usd!)} (fee $${usd(trades.fee!)})` : ""} — ${trades.reason}`,
    `**Next proposal:** ${record.decision.action.toUpperCase()}${record.decision.currency ? " " + record.decision.currency : ""} (next eligible fixing; host risk checks apply)`,
    `**Proposal rationale:** ${safeRationale(record.decision.rationale)}`,
    `Sources: <${ECB_REFERENCE}> • <${record.research.source}>\nSimulation, not investment advice.`,
  ].join("\n");
}

type Dependencies = {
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
  // A crash after claiming a fixing may have made a model call. Recover as HOLD, never repeat it.
  const interrupted = store.latest();
  if (interrupted?.pending)
    store.finish(interrupted.research.fixing.date, interrupted.decision, now());
  let history: FxFixing[];
  try {
    history = await deps.fetchHistory();
    validateFreshFixing(history[0]!, now());
    const latest = store.latest();
    if (latest && history[0]!.date < latest.research.fixing.date)
      throw new Error("Rate feed regressed.");
  } catch {
    console.warn(
      "FX Lab rate feed unavailable, invalid or stale; no orders executed.",
    );
    await fanOut(
      `rate-error:${now().toISOString().slice(0, 10)}`,
      "**FX Lab · HOLD** — ECB reference rates unavailable, invalid or stale. No orders executed; last valuation is not current. Will check again on the next hourly cycle.",
    );
    return;
  }
  const record = store.begin(history, now());
  if (record) {
    let decision = hold("No active destination; no new order.");
    const destination = destinations()[0];
    if (destination) {
      try {
        decision = fxDecisionSchema.parse(
          await deps.propose(record, destination),
        );
      } catch {
        decision = hold(
          "Research response invalid or unavailable; no new order.",
        );
        console.warn("FX Lab research failed; recorded HOLD.");
      }
    }
    if (!destinations().length)
      decision = hold("Lab no longer has an active destination; no new order.");
    store.finish(record.research.fixing.date, decision, now());
    console.info(`FX Lab journal updated for ${record.research.fixing.date}.`);
  }
  const latest = store.latest();
  if (latest && !latest.pending)
    await fanOut(latest.research.fixing.date, formatFxReport(latest));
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
  if (!token || !fxLabEnabled()) return;
  const request = createDiscordRequest(token);
  let running = false;
  const tick = async () => {
    if (running || !fxLabEnabled()) return;
    running = true;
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
      await runFxCycle({
        store: getFxLabStore(),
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
      running = false;
    }
  };
  // No tight polling or overlapping worker jobs. A new fixing normally arrives once per business day.
  void tick();
  return setInterval(() => void tick(), 60 * 60_000);
}
