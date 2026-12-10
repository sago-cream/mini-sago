import { createHash } from "node:crypto";
import { z } from "zod";
import {
  FX_CURRENCIES,
  MAX_FX_TRADE_USD,
  fxDecisionSchema,
  type FxCurrency,
} from "../../../contracts/fx-lab";
import { INITIAL_USD, type FxJournal } from "./account";
import { currencyMap } from "./rates";
import type {
  BrokerIntent,
  BrokerRecord,
  BrokerSnapshot,
} from "./broker-types";
import type { FxLabStore } from "./store";

// No live endpoint, host override, redirects, or generic order API.
const PRACTICE_ORIGIN = "https://api-fxpractice.oanda.com";
const TRADE_TAG = "minisago-fx-lab";
const pairs = {
  EUR: { instrument: "EUR_USD", direction: 1, decimals: 5 },
  GBP: { instrument: "GBP_USD", direction: 1, decimals: 5 },
  JPY: { instrument: "USD_JPY", direction: -1, decimals: 3 },
  CHF: { instrument: "USD_CHF", direction: -1, decimals: 5 },
} as const;
const money = z
  .string()
  .regex(/^-?\d+(?:\.\d+)?$/)
  .transform(Number)
  .pipe(z.number().finite());
const integerUnits = money.pipe(z.number().int().safe());
const transactionId = z.string().regex(/^\d+$/);
const extensions = z.object({
  id: z.string().optional(),
  tag: z.string().optional(),
});
const accountResponse = z.object({
  account: z.object({
    id: z.string(),
    currency: z.literal("USD"),
    hedgingEnabled: z.literal(false),
    NAV: money,
    balance: money,
    unrealizedPL: money,
    pl: money,
    financing: money,
    commission: money,
    pendingOrderCount: z.literal(0),
    openTradeCount: z.number().int().nonnegative(),
    trades: z
      .array(
        z.object({
          instrument: z.string(),
          currentUnits: integerUnits,
          clientExtensions: extensions.optional(),
        }),
      )
      .max(1000),
  }),
});
const priceResponse = z.object({
  prices: z.array(
    z.object({
      instrument: z.string(),
      time: z.string(),
      tradeable: z.literal(true),
      asks: z
        .array(z.object({ price: money.pipe(z.number().positive()) }))
        .min(1),
      bids: z
        .array(z.object({ price: money.pipe(z.number().positive()) }))
        .min(1),
    }),
  ),
});
type Quote = { bid: number; ask: number; time: string };
type Quotes = Record<FxCurrency, Quote>;
const orderResponse = z.object({
  order: z.object({
    id: transactionId,
    instrument: z.string(),
    units: integerUnits,
    type: z.literal("MARKET"),
    state: z.enum(["FILLED", "CANCELLED", "PENDING", "TRIGGERED"]),
    clientExtensions: extensions,
    fillingTransactionID: transactionId.optional(),
    cancellingTransactionID: transactionId.optional(),
  }),
});

const fillResponse = z.object({
  transaction: z.object({
    id: transactionId,
    accountID: z.string(),
    orderID: transactionId,
    clientOrderID: z.string(),
    instrument: z.string(),
    units: integerUnits,
    type: z.literal("ORDER_FILL"),
    time: z.string(),
    fullVWAP: money.pipe(z.number().positive()),
    pl: money,
    commission: money,
    financing: money,
    halfSpreadCost: money,
  }),
});

export function oandaPracticeEnabled(env = process.env) {
  return env.MINISAGO_FX_LAB_PRACTICE_ENABLED === "true";
}
type PracticeConfig = { accountId: string; token: string };
export function oandaPracticeConfig(
  env = process.env,
): PracticeConfig | undefined {
  if (!oandaPracticeEnabled(env)) return;
  const accountId = env.MINISAGO_FX_LAB_OANDA_ACCOUNT_ID?.trim();
  const token = env.MINISAGO_FX_LAB_OANDA_TOKEN?.trim();
  if (
    !accountId ||
    !/^\d{3}-\d{3}-\d{5,12}-\d{3}$/.test(accountId) ||
    !token ||
    /[\s\u0000-\u001f]/.test(token)
  )
    throw new Error("Practice account configuration is incomplete.");
  return { accountId, token };
}

export class OandaPracticeClient {
  readonly fingerprint: string;
  constructor(
    private readonly config: PracticeConfig,
    private readonly fetcher: typeof fetch = fetch,
  ) {
    if (
      !/^\d{3}-\d{3}-\d{5,12}-\d{3}$/.test(config.accountId) ||
      !config.token ||
      /[\s\u0000-\u001f]/.test(config.token)
    )
      throw new Error("Invalid practice account configuration.");
    this.fingerprint = createHash("sha256")
      .update("oanda-practice:" + config.accountId)
      .digest("hex");
  }
  private async request(path: string, body?: unknown) {
    const response = await this.fetcher(
      `${PRACTICE_ORIGIN}/v3/accounts/${this.config.accountId}${path}`,
      {
        method: body === undefined ? "GET" : "POST",
        redirect: "error",
        signal: AbortSignal.timeout(12_000),
        headers: {
          Authorization: `Bearer ${this.config.token}`,
          "Content-Type": "application/json",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
    );
    if (!response.ok) {
      // No broker response bodies, account IDs, or tokens in logs/errors.
      let rejected = false;
      if (body !== undefined && response.status === 400) {
        try {
          const json = (await response.json()) as {
            orderRejectTransaction?: {
              type?: string;
              clientExtensions?: { id?: string };
              rejectReason?: string;
            };
          };
          const order = (
            body as { order?: { clientExtensions?: { id?: string } } }
          ).order;
          const rejection = json.orderRejectTransaction;
          rejected =
            rejection?.type === "MARKET_ORDER_REJECT" &&
            rejection.clientExtensions?.id === order?.clientExtensions?.id &&
            typeof rejection.rejectReason === "string" &&
            !rejection.rejectReason.includes("CLIENT_ORDER_ID_ALREADY_EXISTS");
        } catch {
          /* Ambiguous outcome. */
        }
      }
      throw new PracticeHttpError(response.status, rejected);
    }
    return response.json() as Promise<unknown>;
  }
  async snapshot(previous: BrokerSnapshot | undefined, now: () => Date) {
    const { account } = accountResponse.parse(await this.request(""));
    if (
      account.id !== this.config.accountId ||
      account.openTradeCount !== account.trades.length ||
      account.NAV <= 0 ||
      account.balance <= 0 ||
      Math.abs(account.balance + account.unrealizedPL - account.NAV) > 0.1 ||
      Math.abs(
        INITIAL_USD +
          account.pl +
          account.financing -
          account.commission -
          account.balance,
      ) > 0.1
    )
      throw new Error("Invalid dedicated practice account.");
    const units = currencyMap(() => 0);
    for (const trade of account.trades) {
      const currency = FX_CURRENCIES.find(
        (c) => pairs[c].instrument === trade.instrument,
      );
      if (
        !currency ||
        trade.clientExtensions?.tag !== TRADE_TAG ||
        trade.currentUnits * pairs[currency].direction <= 0
      )
        throw new Error(
          "Unexpected position in the dedicated practice account.",
        );
      units[currency] += Math.abs(trade.currentUnits);
    }
    const prices = await this.quotes(now);
    const grossUsd = FX_CURRENCIES.reduce(
      (sum, c) => sum + units[c] * usdPerBase(c, prices),
      0,
    );
    return {
      snapshot: {
        observedAt: now().toISOString(),
        nav: account.NAV,
        balance: account.balance,
        unrealizedPl: account.unrealizedPL,
        realizedPl: account.pl,
        financing: account.financing,
        commission: account.commission,
        grossUsd,
        peakNav: Math.max(previous?.peakNav ?? INITIAL_USD, account.NAV),
        units,
      } satisfies BrokerSnapshot,
      prices,
    };
  }
  async quotes(now: () => Date): Promise<Quotes> {
    const query = new URLSearchParams({
      instruments: FX_CURRENCIES.map((c) => pairs[c].instrument).join(","),
    });
    const result = priceResponse.parse(await this.request(`/pricing?${query}`));
    const quotes = {} as Quotes;
    for (const currency of FX_CURRENCIES) {
      const price = result.prices.find(
        (p) => p.instrument === pairs[currency].instrument,
      );
      if (!price) throw new Error("Missing practice quote.");
      const age = now().getTime() - Date.parse(price.time);
      const bid = Math.max(...price.bids.map((x) => x.price));
      const ask = Math.min(...price.asks.map((x) => x.price));
      if (
        !Number.isFinite(age) ||
        age < -5_000 ||
        age > 60_000 ||
        bid > ask ||
        bid < 0.01 ||
        ask > 1000 ||
        (ask - bid) / bid > 0.005
      )
        throw new Error("Practice quote stale or spread too wide.");
      quotes[currency] = { bid, ask, time: price.time };
    }
    return quotes;
  }
  async submit(intent: BrokerIntent) {
    await this.request("/orders", {
      order: {
        type: "MARKET",
        instrument: intent.instrument,
        units: String(intent.units),
        timeInForce: "FOK",
        positionFill: intent.positionFill,
        priceBound: intent.priceBound,
        clientExtensions: { id: intent.clientId, tag: TRADE_TAG },
        ...(intent.positionFill === "OPEN_ONLY"
          ? { tradeClientExtensions: { id: intent.clientId, tag: TRADE_TAG } }
          : {}),
      },
    });
  }
  async order(intent: BrokerIntent) {
    const { order } = orderResponse.parse(
      await this.request(`/orders/@${encodeURIComponent(intent.clientId)}`),
    );
    if (
      order.clientExtensions.id !== intent.clientId ||
      order.clientExtensions.tag !== TRADE_TAG ||
      order.instrument !== intent.instrument ||
      order.units !== intent.units
    )
      throw new Error("Practice order identity mismatch.");
    return order;
  }
  async fill(
    intent: BrokerIntent,
    orderId: string,
    id: string,
  ): Promise<NonNullable<BrokerRecord["fill"]>> {
    const { transaction } = fillResponse.parse(
      await this.request(`/transactions/${id}`),
    );
    if (
      transaction.id !== id ||
      transaction.accountID !== this.config.accountId ||
      transaction.orderID !== orderId ||
      transaction.clientOrderID !== intent.clientId ||
      transaction.instrument !== intent.instrument ||
      transaction.units !== intent.units ||
      !Number.isFinite(Date.parse(transaction.time))
    )
      throw new Error("Practice fill identity mismatch.");
    return {
      time: transaction.time,
      units: transaction.units,
      vwap: transaction.fullVWAP,
      usdNotional:
        Math.abs(transaction.units) *
        (pairs[intent.currency].direction === 1 ? transaction.fullVWAP : 1),
      realizedPl: transaction.pl,
      commission: transaction.commission,
      financing: transaction.financing,
      halfSpreadCost: transaction.halfSpreadCost,
    };
  }
}
class PracticeHttpError extends Error {
  constructor(
    readonly status: number,
    readonly rejected: boolean,
  ) {
    super("Practice API request failed.");
  }
}

// USD exposure of one base-instrument unit; inverse pairs already use USD base.
function usdPerBase(currency: FxCurrency, prices: Quotes) {
  return pairs[currency].direction === 1 ? prices[currency].ask * 1.001 : 1;
}
const sameUnits = (a: BrokerSnapshot["units"], b: BrokerSnapshot["units"]) =>
  FX_CURRENCIES.every((c) => a[c] === b[c]);

export function planPracticeOrder(
  record: FxJournal,
  snapshot: BrokerSnapshot,
  prices: Quotes,
  fingerprint: string,
): BrokerIntent | undefined {
  const decision = fxDecisionSchema.parse(record.decision);
  if (decision.action === "hold" || !decision.currency) return;
  const currency = decision.currency;
  const pair = pairs[currency];
  const buy = decision.action === "buy";
  const quote = prices[currency];
  const unitUsd = usdPerBase(currency, prices);
  let allowed = Math.min(decision.notionalUsd, MAX_FX_TRADE_USD);
  if (buy) {
    if (snapshot.nav < snapshot.peakNav * 0.9) return;
    // Use a reserve for spreads/fees and retain the independent USD 10k capital ceiling.
    const capital =
      Math.min(snapshot.nav, snapshot.balance, INITIAL_USD) * 0.99;
    allowed = Math.min(
      allowed,
      capital * 0.2 - snapshot.units[currency] * unitUsd,
      capital * 0.5 - snapshot.grossUsd,
    );
  } else allowed = Math.min(allowed, snapshot.units[currency] * unitUsd);
  const magnitude = Math.floor(allowed / unitUsd);
  if (allowed < 1 || magnitude < 1) return;
  const signed = magnitude * pair.direction * (buy ? 1 : -1);
  const scale = 10 ** pair.decimals;
  const bound =
    (signed > 0
      ? Math.floor(quote.ask * 1.001 * scale)
      : Math.ceil(quote.bid * 0.999 * scale)) / scale;
  const expectedUnits = {
    ...snapshot.units,
    [currency]: snapshot.units[currency] + magnitude * (buy ? 1 : -1),
  };
  return {
    clientId: `fxlab-${fingerprint.slice(0, 12)}-${record.research.fixing.date}`,
    currency,
    instrument: pair.instrument,
    units: signed,
    priceBound: bound.toFixed(pair.decimals),
    positionFill: buy ? "OPEN_ONLY" : "REDUCE_ONLY",
    requestedUsd: decision.notionalUsd,
    estimatedNotionalUsd: magnitude * unitUsd,
    expectedUnits,
  };
}

export class PracticeAccount {
  constructor(
    private readonly client: OandaPracticeClient,
    private readonly store: FxLabStore,
    private readonly now: () => Date,
  ) {}
  private checkBinding() {
    const binding = this.store.brokerBinding();
    if (binding && binding !== this.client.fingerprint)
      throw new Error("Practice account differs from the bound account.");
  }
  async reconcile(): Promise<BrokerRecord | undefined> {
    const pending = this.store.pendingBrokerRecord();
    if (!pending?.intent) return;
    try {
      this.checkBinding();
      if (
        this.store.brokerBinding() !== this.client.fingerprint ||
        !pending.snapshot
      )
        return pending;
      const intent = pending.intent;
      const order = await this.client.order(intent);
      if (order.state !== "FILLED" && order.state !== "CANCELLED")
        return pending;
      const transactionId =
        order.state === "FILLED"
          ? order.fillingTransactionID
          : order.cancellingTransactionID;
      if (!transactionId) return pending;
      const fill =
        order.state === "FILLED"
          ? await this.client.fill(intent, order.id, transactionId)
          : undefined;
      const expected =
        order.state === "FILLED"
          ? intent.expectedUnits
          : pending.snapshot!.units;
      const { snapshot } = await this.client.snapshot(
        pending.snapshot,
        this.now,
      );
      if (!sameUnits(snapshot.units, expected)) return pending;
      const resolved: BrokerRecord = {
        ...pending,
        snapshot,
        transactionId,
        fill,
        status: order.state === "FILLED" ? "filled" : "cancelled",
        reason:
          order.state === "FILLED"
            ? "Practice broker confirmed fill."
            : "Practice broker cancelled the fill-or-kill order.",
      };
      this.store.resolveBroker(resolved);
      return resolved;
    } catch {
      return pending;
    }
  }
  async prepare(): Promise<BrokerSnapshot> {
    this.checkBinding();
    if (this.store.pendingBrokerRecord())
      throw new Error("Unresolved practice order.");
    const previous =
      this.store.latestBrokerSnapshot() ?? this.store.latest()?.account;
    const { snapshot } = await this.client.snapshot(previous, this.now);
    if (!previous) {
      if (
        Math.abs(snapshot.nav - INITIAL_USD) > 0.01 ||
        Math.abs(snapshot.balance - INITIAL_USD) > 0.01 ||
        Math.abs(snapshot.realizedPl) > 0.01 ||
        Math.abs(snapshot.financing) > 0.01 ||
        Math.abs(snapshot.commission) > 0.01 ||
        FX_CURRENCIES.some((c) => snapshot.units[c] !== 0)
      )
        throw new Error(
          "Dedicated practice account must start flat with USD 10,000.",
        );
      this.store.bindBroker(this.client.fingerprint);
    } else if (!sameUnits(snapshot.units, previous.units)) {
      throw new Error(
        "Practice positions differ from the last confirmed snapshot.",
      );
    }
    if (this.store.brokerBinding() !== this.client.fingerprint)
      throw new Error("Unbound practice account.");
    return snapshot;
  }
  async execute(
    record: FxJournal,
    canSubmit: () => boolean,
  ): Promise<BrokerRecord> {
    const date = record.research.fixing.date;
    const observedAt = this.now().toISOString();
    const existing = this.store.brokerRecord(date);
    if (existing) return existing;
    const persisted = this.store.latest();
    if (
      !persisted ||
      persisted.pending ||
      persisted.research.fixing.date !== date
    )
      throw new Error("No finalized current research decision.");
    record = persisted;
    const skip = (reason: string, snapshot?: BrokerSnapshot) => {
      const result: BrokerRecord = {
        date,
        status: "skipped",
        reason,
        observedAt,
        snapshot,
      };
      this.store.claimBroker(result);
      return this.store.brokerRecord(date) ?? result;
    };
    if (this.store.pendingBrokerRecord())
      return skip("Unresolved research or prior practice order; no new order.");
    let snapshot: BrokerSnapshot;
    let intent: BrokerIntent | undefined;
    try {
      this.checkBinding();
      if (this.store.brokerBinding() !== this.client.fingerprint)
        throw new Error("Unbound practice account.");
      const result = await this.client.snapshot(record.account, this.now);
      snapshot = result.snapshot;
      if (!sameUnits(snapshot.units, record.account.units))
        return skip(
          "Practice positions changed since research; manual review required.",
        );
      intent = planPracticeOrder(
        record,
        snapshot,
        result.prices,
        this.client.fingerprint,
      );
      if (!intent) {
        const result: BrokerRecord = {
          date,
          observedAt,
          snapshot,
          status: "hold",
          reason:
            record.decision.action === "hold"
              ? "No trade proposed."
              : "Broker-side risk, holdings or minimum-unit limit.",
        };
        this.store.claimBroker(result);
        return this.store.brokerRecord(date) ?? result;
      }
    } catch {
      return skip(
        "Practice account validation or fresh pricing unavailable; no order sent.",
      );
    }
    if (!canSubmit())
      return skip("Lab inactive before submission; no order.", snapshot);
    const submissionTime = this.now();
    const fixingAge =
      Date.parse(submissionTime.toISOString().slice(0, 10)) - Date.parse(date);
    const decisionAge =
      submissionTime.getTime() - Date.parse(record.decidedAt ?? "");
    if (
      !Number.isFinite(decisionAge) ||
      decisionAge < 0 ||
      decisionAge > 5 * 60_000 ||
      fixingAge < 0 ||
      fixingAge > 86_400_000
    )
      return skip(
        "Research decision expired before submission; no order.",
        snapshot,
      );
    const pending: BrokerRecord = {
      date,
      status: "pending",
      reason: "Practice order outcome unconfirmed; no replay.",
      observedAt,
      snapshot,
      intent,
    };
    if (!this.store.claimBroker(pending))
      return (
        this.store.brokerRecord(date) ??
        skip("Practice order already claimed or prior order unresolved.")
      );
    try {
      await this.client.submit(intent);
    } catch (error) {
      // Only an explicit HTTP validation/auth rejection is definitive. Network/5xx/429 remain uncertain;
      // never send a second POST after claiming a fixing.
      if (
        error instanceof PracticeHttpError &&
        (error.rejected || [401, 403].includes(error.status))
      ) {
        const rejected: BrokerRecord = {
          ...pending,
          status: "rejected",
          reason: "Practice API rejected the order.",
        };
        this.store.resolveBroker(rejected);
        return rejected;
      }
    }
    return (await this.reconcile()) ?? pending;
  }
}

export function formatPracticeReport(record: BrokerRecord) {
  const snapshot = record.snapshot;
  return [
    `**FX Lab · OANDA practice · ${record.date}**`,
    `**${record.status.toUpperCase()}** — ${record.reason}`,
    ...(record.intent
      ? [
          `Order: ${record.intent.currency}, requested $${record.intent.requestedUsd.toFixed(2)} USD; sized $${record.intent.estimatedNotionalUsd.toFixed(2)} (estimate), ${Math.abs(record.intent.units)} broker base units.`,
        ]
      : []),
    ...(record.fill
      ? [
          `Confirmed fill: ${record.fill.time} · USD $${record.fill.usdNotional.toFixed(2)} notional · half-spread cost $${record.fill.halfSpreadCost.toFixed(2)} · commission $${record.fill.commission.toFixed(2)}.`,
        ]
      : []),
    ...(snapshot
      ? [
          `Snapshot ${snapshot.observedAt}${record.status === "pending" ? " (before unconfirmed order)" : ""}`,
          `Demo NAV $${snapshot.nav.toFixed(2)} · balance $${snapshot.balance.toFixed(2)} · return ${((snapshot.nav / INITIAL_USD - 1) * 100).toFixed(2)}%`,
          `Realized P/L $${snapshot.realizedPl.toFixed(2)} · unrealized P/L $${snapshot.unrealizedPl.toFixed(2)} · financing $${snapshot.financing.toFixed(2)} · commissions $${snapshot.commission.toFixed(2)}`,
          `Gross exposure $${snapshot.grossUsd.toFixed(2)} · drawdown ${((snapshot.nav / snapshot.peakNav - 1) * 100).toFixed(2)}%.`,
          `Positions (base units): ${FX_CURRENCIES.map((c) => `${pairs[c].instrument} ${snapshot.units[c] * pairs[c].direction}`).join(" · ")}`,
        ]
      : []),
    "Practice account only; no real funds. ECB is a research source, not the execution price.",
  ].join("\n");
}
