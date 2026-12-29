import { cycleKey, type Mark } from "./intraday";
import { createHash } from "node:crypto";
import {
  FX_CURRENCIES,
  fxDecisionSchema,
  type FxCurrency,
} from "../../../contracts/fx-lab";
import { buyCapacity, type FxStrategy } from "./strategy";
import { INITIAL_USD, type FxJournal } from "./account";
import { currencyMap, DAY_MS } from "./rates";
import type {
  BrokerIntent,
  BrokerRecord,
  BrokerSnapshot,
} from "./broker-types";
import type { FxLabStore } from "./store";
import {
  CTraderDemoWire,
  CTraderValidationRejection,
  CTraderTokenProvider,
  type DemoConfig,
  type DemoWire,
  enumIs,
  int,
  list,
  number,
  object,
  type WirePayload,
  type SpotQuote,
} from "./ctrader-transport";

const LABEL = "minisago-fx-lab";
export const FX_PAIRS = {
  EUR: { instrument: "EURUSD", base: "EUR", quote: "USD", direction: 1 },
  GBP: { instrument: "GBPUSD", base: "GBP", quote: "USD", direction: 1 },
  JPY: { instrument: "USDJPY", base: "USD", quote: "JPY", direction: -1 },
  CHF: { instrument: "USDCHF", base: "USD", quote: "CHF", direction: -1 },
} as const;
type SymbolInfo = {
  id: number;
  digits: number;
  minVolume: number;
  maxVolume: number;
  stepVolume: number;
};
type Position = {
  entryPrice?: number;
  commission?: number;
  swap?: number;
  netUnrealizedUsd?: number;
  id: number;
  currency: FxCurrency;
  volume: number;
  openTime: number;
};
type Market = Record<FxCurrency, SymbolInfo & SpotQuote>;
export type DemoMarketState = {
  wholePositionsOnly?: boolean;
  snapshot: BrokerSnapshot;
  market: Market;
  positions: Position[];
};
const symbolsMap = <T>(f: (c: FxCurrency) => T): Record<FxCurrency, T> =>
  Object.fromEntries(FX_CURRENCIES.map((c) => [c, f(c)])) as Record<
    FxCurrency,
    T
  >;
function money(value: unknown, digits: unknown = 2) {
  const exponent = int(digits);
  if (exponent < 0 || exponent > 8)
    throw new Error("Invalid cTrader money precision.");
  return int(value) / 10 ** exponent;
}
const sideIs = (v: unknown, side: 1 | 2) =>
  enumIs(v, side === 1 ? "BUY" : "SELL", side);
const sameUnits = (a: BrokerSnapshot["units"], b: BrokerSnapshot["units"]) =>
  FX_CURRENCIES.every((c) => Math.abs(a[c] - b[c]) < 0.00001);
export const usdPerBase = (currency: FxCurrency, market: Market) =>
  FX_PAIRS[currency].direction === 1 ? market[currency].ask * 1.001 : 1;
export function isFreshQuote(q: SpotQuote, now: Date) {
  const t = now.getTime();
  return (
    q.bid > 0 &&
    q.ask >= q.bid &&
    Number.isFinite(q.ask) &&
    [q.bidTime, q.askTime].every(
      (x) => Number.isFinite(x) && t - x <= 60_000 && t - x >= -5_000,
    )
  );
}

export class CTraderDemoClient {
  readonly fingerprint: string;
  private wire?: DemoWire;
  private symbols?: Record<FxCurrency, SymbolInfo>;
  private usdAssetId?: number;
  constructor(
    private readonly config: DemoConfig,
    private readonly tokenProvider: {
      accessToken: () => Promise<string>;
    } = new CTraderTokenProvider(config),
    private readonly connect: (accountId: number) => Promise<DemoWire> = (id) =>
      CTraderDemoWire.connect(id),
  ) {
    if (!Number.isSafeInteger(config.accountId) || config.accountId <= 0)
      throw new Error("Invalid cTrader demo account ID.");
    this.fingerprint = createHash("sha256")
      .update("ctrader-demo:" + config.accountId)
      .digest("hex");
  }
  close() {
    this.wire?.close();
    this.wire = undefined;
    this.symbols = undefined;
    this.usdAssetId = undefined;
  }
  private async session() {
    if (this.wire) return this.wire;
    const accessToken = await this.tokenProvider.accessToken();
    const wire = await this.connect(this.config.accountId);
    try {
      await wire.request(2100, 2101, {
        clientId: this.config.clientId,
        clientSecret: this.config.clientSecret,
      });
      const grant = await wire.request(2149, 2150, { accessToken });
      const account = list(grant.ctidTraderAccount).find(
        (a) => int(a.ctidTraderAccountId) === this.config.accountId,
      );
      // Demo environment is separate. Protobuf may omit false, but never allow isLive=true.
      if (
        !account ||
        (account.isLive !== undefined && account.isLive !== false) ||
        !enumIs(grant.permissionScope, "SCOPE_TRADE", 1)
      )
        throw new Error("A demo account with trading permission is required.");
      const response = await wire.request(2102, 2103, {
        ctidTraderAccountId: this.config.accountId,
        accessToken,
      });
      this.verifyAccount(response);
      this.wire = wire;
      return wire;
    } catch (error) {
      wire.close();
      throw error;
    }
  }
  private verifyAccount(payload: WirePayload) {
    if (int(payload.ctidTraderAccountId) !== this.config.accountId)
      throw new Error("cTrader account identity mismatch.");
  }
  private async request(
    type: number,
    expected: number,
    extra: WirePayload = {},
  ) {
    const wire = await this.session();
    const result = await wire.request(type, expected, {
      ctidTraderAccountId: this.config.accountId,
      ...extra,
    });
    this.verifyAccount(result);
    return result;
  }
  private async instruments() {
    if (this.symbols) return this.symbols;
    const assets = list((await this.request(2112, 2113)).asset);
    const assetId = (name: string) => {
      const matches = assets.filter((a) => a.name === name);
      if (matches.length !== 1)
        throw new Error("Missing or ambiguous cTrader currency asset.");
      return int(matches[0]!.assetId);
    };
    this.usdAssetId = assetId("USD");
    const light = list(
      (await this.request(2114, 2115, { includeArchivedSymbols: false }))
        .symbol,
    );
    const ids = symbolsMap((currency) => {
      const p = FX_PAIRS[currency];
      const matches = light.filter(
        (s) =>
          typeof s.symbolName === "string" &&
          s.symbolName.replace("/", "").toUpperCase() === p.instrument &&
          s.enabled !== false &&
          int(s.baseAssetId) === assetId(p.base) &&
          int(s.quoteAssetId) === assetId(p.quote),
      );
      if (matches.length !== 1)
        throw new Error("Missing or ambiguous cTrader FX instrument.");
      return int(matches[0]!.symbolId);
    });
    const full = list(
      (await this.request(2116, 2117, { symbolId: Object.values(ids) })).symbol,
    );
    const symbols = symbolsMap((currency) => {
      const s = full.find((s) => int(s.symbolId) === ids[currency]);
      if (!s) throw new Error("Missing cTrader symbol terms.");
      const minVolume = int(s.minVolume),
        maxVolume = int(s.maxVolume),
        stepVolume = int(s.stepVolume),
        digits = int(s.digits);
      if (
        minVolume <= 0 ||
        maxVolume < minVolume ||
        stepVolume <= 0 ||
        minVolume % stepVolume !== 0 ||
        digits < 2 ||
        digits > 8 ||
        (s.tradingMode !== undefined && !enumIs(s.tradingMode, "ENABLED", 0)) ||
        (FX_PAIRS[currency].direction === -1 && s.enableShortSelling === false)
      )
        throw new Error("Unsupported cTrader symbol terms.");
      return { id: ids[currency], digits, minVolume, maxVolume, stepVolume };
    });
    await this.request(2127, 2128, {
      symbolId: Object.values(ids),
      subscribeToSpotTimestamp: true,
    });
    this.symbols = symbols;
    return symbols;
  }
  async snapshot(
    previous: BrokerSnapshot | undefined,
    now: () => Date,
  ): Promise<DemoMarketState> {
    const symbols = await this.instruments();
    const accountReadAt = now();
    const trader = object((await this.request(2121, 2122)).trader);
    if (
      int(trader.ctidTraderAccountId) !== this.config.accountId ||
      int(trader.depositAssetId) !== this.usdAssetId ||
      (trader.accountType !== undefined &&
        !enumIs(trader.accountType, "HEDGED", 0) &&
        !enumIs(trader.accountType, "NETTED", 1)) ||
      (trader.accessRights !== undefined &&
        !enumIs(trader.accessRights, "FULL_ACCESS", 0)) ||
      trader.isLimitedRisk === true ||
      [trader.managerBonus, trader.ibBonus, trader.nonWithdrawableBonus].some(
        (x) => x !== undefined && int(x) !== 0,
      )
    )
      throw new Error("A dedicated unrestricted USD demo account is required.");
    const balance = money(trader.balance, trader.moneyDigits);
    const open = await this.request(2124, 2125, {
      returnProtectionOrders: true,
    });
    if (list(open.order).length)
      throw new Error("Unexpected pending cTrader orders.");
    const positions: Position[] = [];
    let openSwap = 0,
      openCommission = 0;
    const units = currencyMap(() => 0);
    for (const pos of list(open.position)) {
      const trade = object(pos.tradeData);
      const currency = FX_CURRENCIES.find(
        (c) => symbols[c].id === int(trade.symbolId),
      );
      if (
        !currency ||
        trade.label !== LABEL ||
        !sideIs(trade.tradeSide, FX_PAIRS[currency].direction === 1 ? 1 : 2) ||
        !enumIs(pos.positionStatus, "POSITION_STATUS_OPEN", 1) ||
        (pos.stopLoss !== undefined && number(pos.stopLoss) !== 0) ||
        (pos.takeProfit !== undefined && number(pos.takeProfit) !== 0)
      )
        throw new Error("Unexpected cTrader position.");
      const volume = int(trade.volume);
      if (volume <= 0) throw new Error("Invalid cTrader position volume.");
      const id = int(pos.positionId);
      if (positions.some((p) => p.id === id))
        throw new Error("Duplicate cTrader position ID.");
      positions.push({
        entryPrice: pos.price === undefined ? undefined : number(pos.price),
        commission: money(pos.commission ?? 0, pos.moneyDigits),
        swap: money(pos.swap, pos.moneyDigits),
        id,
        currency,
        volume,
        openTime:
          trade.openTimestamp === undefined ? 0 : int(trade.openTimestamp),
      });
      units[currency] += volume / 100;
      openSwap += money(pos.swap, pos.moneyDigits);
      openCommission += money(pos.commission ?? 0, pos.moneyDigits);
    }
    const pnl = await this.request(2187, 2188);
    const entries = list(pnl.positionUnrealizedPnL);
    if (
      entries.length !== positions.length ||
      new Set(entries.map((p) => int(p.positionId))).size !==
        positions.length ||
      entries.some(
        (p) => !positions.some((pos) => pos.id === int(p.positionId)),
      )
    )
      throw new Error("cTrader P/L and position snapshot differ.");
    for (const p of entries)
      positions.find((pos) => pos.id === int(p.positionId))!.netUnrealizedUsd =
        money(p.netUnrealizedPnL, pnl.moneyDigits);
    const unrealizedPl = entries.reduce(
      (sum, p) => sum + money(p.netUnrealizedPnL, pnl.moneyDigits),
      0,
    );
    const nav = balance + unrealizedPl;
    if (balance <= 0 || nav <= 0)
      throw new Error("Invalid cTrader account value.");
    if (previous) {
      const from = Date.parse(previous.observedAt);
      const to = now().getTime();
      if (!Number.isFinite(from) || to < from || to - from > 7 * DAY_MS)
        throw new Error(
          "Practice account requires manual funding-history review.",
        );
      if (to > from) {
        const cash = await this.request(2143, 2144, {
          fromTimestamp: from,
          toTimestamp: to,
        });
        if (
          list(cash.depositWithdraw).some(
            (x) =>
              !enumIs(x.operationType, "BALANCE_DEPOSIT_SWAP", 21) &&
              !enumIs(x.operationType, "BALANCE_WITHDRAW_SWAP", 22),
          )
        )
          throw new Error("Unexpected virtual cash flow in cTrader account.");
      }
    }
    const wire = await this.session();
    const quotes = await wire.waitQuotes(
      Object.values(symbols).map((s) => s.id),
      now,
    );
    const market = symbolsMap((c) => {
      const q = quotes.get(symbols[c].id);
      if (!q || !isFreshQuote(q, now()))
        throw new Error("Stale or wide cTrader quote.");
      return { ...symbols[c], ...q };
    });
    const grossUsd = FX_CURRENCIES.reduce(
      (sum, c) => sum + units[c] * usdPerBase(c, market),
      0,
    );
    return {
      market,
      positions,
      snapshot: {
        observedAt: accountReadAt.toISOString(),
        nav,
        balance,
        unrealizedPl,
        netBalanceChange: balance - INITIAL_USD,
        openSwap,
        openCommission,
        grossUsd,
        peakNav: Math.max(previous?.peakNav ?? INITIAL_USD, nav),
        units,
        minNotionalUsd: currencyMap(
          (c) => (market[c].minVolume / 100) * usdPerBase(c, market),
        ),
      },
    };
  }
  async submit(intent: BrokerIntent) {
    // Must use the already-authenticated, freshly quoted demo socket. No resubmission or automatic reconnect.
    const wire = this.wire;
    if (!wire) throw new Error("No cTrader demo session.");
    const account = { ctidTraderAccountId: this.config.accountId };
    if (intent.positionId !== undefined) {
      // Close only the exact existing position; cannot open the opposite exposure.
      await wire.request(
        2111,
        2126,
        { ...account, positionId: intent.positionId, volume: intent.volume },
        intent.clientId,
      );
    } else {
      await wire.request(
        2106,
        2126,
        {
          ...account,
          symbolId: intent.symbolId,
          tradeSide: intent.side,
          volume: intent.volume,
          orderType: 5,
          timeInForce: 4,
          baseSlippagePrice: intent.baseSlippagePrice,
          slippageInPoints: intent.slippageInPoints,
          label: LABEL,
          clientOrderId: intent.clientId,
        },
        intent.clientId,
      );
    }
  }
  async findOrder(intent: BrokerIntent, now: Date) {
    const from = Date.parse(intent.submittedAt) - 5_000;
    const to = Math.min(now.getTime(), from + 125000);
    if (!Number.isFinite(from) || to < from) return;
    const response = await this.request(2175, 2176, {
      fromTimestamp: from,
      toTimestamp: to,
    });
    if (response.hasMore !== false && response.hasMore !== undefined) return; // incomplete history is not evidence
    const orders = list(response.order).filter((order) => {
      if (intent.positionId === undefined)
        return (
          order.clientOrderId === intent.clientId && order.closingOrder !== true
        );
      const trade = object(order.tradeData);
      return (
        order.closingOrder === true &&
        int(order.positionId) === intent.positionId &&
        int(trade.symbolId) === intent.symbolId &&
        sideIs(trade.tradeSide, intent.side) &&
        int(trade.volume) === intent.volume &&
        int(order.utcLastUpdateTimestamp) >= from
      );
    });
    if (orders.length !== 1) return;
    const order = orders[0]!;
    const trade = object(order.tradeData);
    if (
      int(trade.symbolId) !== intent.symbolId ||
      !sideIs(trade.tradeSide, intent.side) ||
      int(trade.volume) !== intent.volume
    )
      return;
    const filled = enumIs(order.orderStatus, "ORDER_STATUS_FILLED", 2);
    const rejected = enumIs(order.orderStatus, "ORDER_STATUS_REJECTED", 3);
    const cancelled =
      enumIs(order.orderStatus, "ORDER_STATUS_EXPIRED", 4) ||
      enumIs(order.orderStatus, "ORDER_STATUS_CANCELLED", 5);
    if (!filled && !rejected && !cancelled) return;
    const executed = int(order.executedVolume ?? 0);
    if (filled ? executed !== intent.volume : executed !== 0) return; // partial outcomes require review
    return {
      id: int(order.orderId),
      status: filled
        ? ("filled" as const)
        : rejected
          ? ("rejected" as const)
          : ("cancelled" as const),
    };
  }
  async fill(
    intent: BrokerIntent,
    orderId: number,
  ): Promise<NonNullable<BrokerRecord["fill"]>> {
    const result = await this.request(2181, 2182, { orderId });
    if (int(object(result.order).orderId) !== orderId)
      throw new Error("cTrader order mismatch.");
    const deals = list(result.deal).filter((d) => int(d.filledVolume ?? 0) > 0);
    let volume = 0,
      weighted = 0,
      grossProfit = 0,
      commission = 0,
      swap = 0,
      time = 0;
    const dealIds: string[] = [];
    for (const d of deals) {
      if (
        int(d.orderId) !== orderId ||
        int(d.symbolId) !== intent.symbolId ||
        (intent.positionId !== undefined &&
          (int(d.positionId) !== intent.positionId ||
            d.closePositionDetail === undefined)) ||
        (intent.positionId === undefined &&
          d.closePositionDetail !== undefined) ||
        !sideIs(d.tradeSide, intent.side) ||
        (!enumIs(d.dealStatus, "FILLED", 2) &&
          !enumIs(d.dealStatus, "PARTIALLY_FILLED", 3))
      )
        throw new Error("Unexpected cTrader fill.");
      const qty = int(d.filledVolume),
        price = number(d.executionPrice),
        id = String(int(d.dealId));
      if (qty <= 0 || price <= 0 || dealIds.includes(id))
        throw new Error("Invalid cTrader deal.");
      dealIds.push(id);
      volume += qty;
      weighted += price * qty;
      time = Math.max(time, int(d.executionTimestamp));
      commission += money(d.commission ?? 0, d.moneyDigits);
      if (d.closePositionDetail !== undefined) {
        const detail = object(d.closePositionDetail);
        grossProfit += money(detail.grossProfit, detail.moneyDigits);
        swap += money(detail.swap, detail.moneyDigits);
      }
    }
    if (volume !== intent.volume || !time)
      throw new Error("Incomplete cTrader fill.");
    const vwap = weighted / volume;
    return {
      time: new Date(time).toISOString(),
      volume,
      vwap,
      usdNotional:
        (volume / 100) * (FX_PAIRS[intent.currency].direction === 1 ? vwap : 1),
      dealIds,
      grossProfit,
      commission,
      swap,
    };
  }
}

export function planPracticeOrder(
  record: FxJournal,
  state: DemoMarketState,
  fingerprint: string,
  now: Date,
): BrokerIntent | undefined {
  return sizeOrder(
    record.decision,
    cycleKey(record),
    state,
    fingerprint,
    now,
    record.strategy,
  );
}

function sizeOrder(
  proposal: FxJournal["decision"],
  key: string,
  state: DemoMarketState,
  fingerprint: string,
  now: Date,
  strategy: FxStrategy = {},
) {
  const decision = fxDecisionSchema.parse(proposal);
  if (decision.action === "hold" || !decision.currency) return;
  const c = decision.currency,
    pair = FX_PAIRS[c],
    buy = decision.action === "buy";
  const { snapshot, market, positions } = state;
  const symbol = market[c],
    unitUsd = usdPerBase(c, market);
  if (!isFreshQuote(symbol, now)) return;
  let allowed = decision.notionalUsd;
  let position: Position | undefined;
  if (buy) {
    allowed = Math.min(
      allowed,
      buyCapacity(
        snapshot,
        c,
        unitUsd,
        ((symbol.ask - symbol.bid) / symbol.bid) * 100,
        strategy,
      ),
    );
  } else {
    position = positions
      .filter((p) => p.currency === c)
      .sort((a, b) => a.openTime - b.openTime || a.id - b.id)[0];
    if (!position) return;
    allowed = Math.min(allowed, (position.volume / 100) * unitUsd);
  }
  if (allowed < 1) return;
  const available = Math.min(
    Math.floor((allowed / unitUsd) * 100 + 1e-7),
    symbol.maxVolume,
    position?.volume ?? Infinity,
  );
  // Broker requires discrete increments; allow the full existing position on a close.
  const volume =
    position && available >= position.volume
      ? position.volume
      : Math.floor(available / symbol.stepVolume) * symbol.stepVolume;
  if (
    (state.wholePositionsOnly &&
      (buy ? snapshot.units[c] !== 0 : volume !== position?.volume)) ||
    volume <= 0 ||
    (volume < symbol.minVolume && volume !== position?.volume) ||
    (position &&
      volume < position.volume &&
      position.volume - volume < symbol.minVolume)
  )
    return;
  const side: 1 | 2 = pair.direction * (buy ? 1 : -1) === 1 ? 1 : 2;
  const baseSlippagePrice = side === 1 ? symbol.ask : symbol.bid;
  const slippageInPoints = Math.floor(
    baseSlippagePrice * 0.001 * 10 ** symbol.digits,
  );
  if (buy && slippageInPoints < 1) return;
  return {
    clientId: `fxlab-${fingerprint.slice(0, 12)}-${key.replace(":", "")}`,
    currency: c,
    instrument: pair.instrument,
    symbolId: symbol.id,
    side,
    volume,
    ...(position ? { positionId: position.id } : {}),
    baseSlippagePrice,
    slippageInPoints,
    requestedUsd: decision.notionalUsd,
    estimatedNotionalUsd: (volume / 100) * unitUsd,
    expectedUnits: {
      ...snapshot.units,
      [c]: snapshot.units[c] + (volume / 100) * (buy ? 1 : -1),
    },
    submittedAt: now.toISOString(),
  };
}

export class PracticeAccount {
  constructor(
    private readonly client: Pick<
      CTraderDemoClient,
      "snapshot" | "submit" | "findOrder" | "fill" | "close" | "fingerprint"
    >,
    private readonly store: FxLabStore,
    private readonly now: () => Date,
  ) {}
  close() {
    this.client.close();
  }
  private checkBinding() {
    const binding = this.store.brokerBinding();
    if (binding && binding !== this.client.fingerprint)
      throw new Error("Practice account differs from the bound account.");
  }
  async reconcile(): Promise<BrokerRecord | undefined> {
    const pending = this.store.pendingBrokerRecord();
    if (!pending) return;
    if (!pending.intent || !pending.snapshot) return pending;
    try {
      this.checkBinding();
      if (this.store.brokerBinding() !== this.client.fingerprint)
        return pending;
      const intent = pending.intent;
      const order = await this.client.findOrder(intent, this.now());
      if (!order) return pending;
      const fill =
        order.status === "filled"
          ? await this.client.fill(intent, order.id)
          : undefined;
      const expected =
        order.status === "filled"
          ? intent.expectedUnits
          : pending.snapshot.units;
      const { snapshot } = await this.client.snapshot(
        pending.snapshot,
        this.now,
      );
      if (!sameUnits(snapshot.units, expected)) return pending;
      if (fill) {
        fill.slippagePips = Number(
          (
            ((fill.vwap - intent.baseSlippagePrice) *
              (intent.side === 1 ? 1 : -1)) /
            (intent.currency === "JPY" ? 0.01 : 0.0001)
          ).toFixed(3),
        );
      }
      const resolved: BrokerRecord = {
        ...pending,
        snapshot,
        transactionId: String(order.id),
        fill,
        status: order.status,
        reason:
          order.status === "filled"
            ? "券商已確認模擬成交。"
            : order.status === "rejected"
              ? "券商已拒絕這筆模擬訂單。"
              : "券商已確認訂單取消或失效。",
      };
      this.store.resolveBroker(resolved);
      return resolved;
    } catch {
      this.client.close();
      return pending;
    }
  }
  async prepare(): Promise<BrokerSnapshot> {
    return (await this.observe()).account;
  }
  async observe(): Promise<{ account: BrokerSnapshot; mark: Mark }> {
    this.checkBinding();
    if (this.store.pendingBrokerRecord())
      throw new Error("Unresolved practice order.");
    const previous =
      this.store.latestBrokerSnapshot() ?? this.store.latest()?.account;
    const state = await this.client.snapshot(previous, this.now);
    const { snapshot, market } = state;
    if (!previous) {
      if (
        Math.abs(snapshot.balance - INITIAL_USD) > 0.01 ||
        Math.abs(snapshot.nav - INITIAL_USD) > 0.01 ||
        FX_CURRENCIES.some((c) => snapshot.units[c] !== 0)
      )
        throw new Error(
          "Dedicated demo account must start flat with USD 10,000.",
        );
      this.store.bindBroker(this.client.fingerprint);
    } else if (!sameUnits(snapshot.units, previous.units))
      throw new Error(
        "Practice positions differ from the last confirmed snapshot.",
      );
    if (this.store.brokerBinding() !== this.client.fingerprint)
      throw new Error("Unbound practice account.");
    const at = +this.now();
    snapshot.peakNav = Math.max(
      snapshot.peakNav,
      this.store.markBefore(at)?.peak ?? INITIAL_USD,
    );
    snapshot.positions = state.positions.map((p) => ({
      currency: p.currency,
      instrument: FX_PAIRS[p.currency].instrument,
      baseUnits: p.volume / 100,
      openedAt: p.openTime ? new Date(p.openTime).toISOString() : undefined,
      entryPrice: p.entryPrice,
      bid: market[p.currency].bid,
      ask: market[p.currency].ask,
      commission: p.commission,
      swap: p.swap,
      netUnrealizedUsd: p.netUnrealizedUsd,
    }));
    snapshot.options = [];
    // Show broker size bounds even when the agent may revise its own limits.
    for (const currency of FX_CURRENCIES) {
      for (const action of ["buy", "sell"] as const) {
        const order = sizeOrder(
          {
            action,
            currency,
            notionalUsd: Number.MAX_SAFE_INTEGER,
            rationale: "preview",
          },
          "preview",
          state,
          this.client.fingerprint,
          new Date(at),
        );
        if (!order) continue;
        const q = market[currency];
        snapshot.options.push({
          currency,
          action,
          maxBaseUnits: order.volume / 100,
          estimatedUsd: Number(order.estimatedNotionalUsd.toFixed(2)),
          spreadPct: 100 * ((q.ask - q.bid) / q.bid),
          spreadPips: Number(
            ((q.ask - q.bid) / (currency === "JPY" ? 0.01 : 0.0001)).toFixed(2),
          ),
          wholePositionOnly: !!state.wholePositionsOnly,
        });
      }
    }
    const prices = currencyMap((c) => {
      const mid = (market[c].bid + market[c].ask) / 2;
      return FX_PAIRS[c].direction === 1 ? mid : 1 / mid;
    });
    return {
      account: snapshot,
      mark: {
        at,
        prices,
        nav: snapshot.nav,
        peak: snapshot.peakNav,
        gross: snapshot.grossUsd,
      },
    };
  }
  async execute(
    record: FxJournal,
    canSubmit: () => boolean,
  ): Promise<BrokerRecord> {
    const date = cycleKey(record),
      observedAt = this.now().toISOString();
    const existing = this.store.brokerRecord(date);
    if (existing) return existing;
    const persisted = this.store.latest();
    if (!persisted || persisted.pending || cycleKey(persisted) !== date)
      throw new Error("No finalized current research decision.");
    record = persisted;
    const skip = (
      reason: string,
      snapshot?: BrokerSnapshot,
      status: "skipped" | "hold" = "skipped",
    ) => {
      const result: BrokerRecord = {
        date,
        status,
        reason,
        observedAt,
        snapshot,
      };
      this.store.claimBroker(result);
      return this.store.brokerRecord(date) ?? result;
    };
    if (this.store.pendingBrokerRecord())
      return skip("前一筆訂單尚未確認，暫停下單。");
    let state: DemoMarketState, intent: BrokerIntent | undefined;
    try {
      this.checkBinding();
      if (this.store.brokerBinding() !== this.client.fingerprint)
        throw new Error("Unbound practice account.");
      state = await this.client.snapshot(record.account, this.now);
      if (!sameUnits(state.snapshot.units, record.account.units))
        return skip("研究後持倉發生變化，請人工核對。");
      intent = planPracticeOrder(
        record,
        state,
        this.client.fingerprint,
        this.now(),
      );
      if (!intent)
        return skip(
          record.decision.action === "hold"
            ? "我想再看看，這次先不交易。"
            : "我先不下單了。這筆交易沒通過最小交易量、持倉或風險檢查。",
          state.snapshot,
          "hold",
        );
    } catch {
      return skip("帳戶或即時報價無法驗證，未下單。");
    }
    if (!canSubmit()) return skip("服務已停用，本次未下單。", state.snapshot);
    const submissionTime = this.now();
    const age = submissionTime.getTime() - Date.parse(record.decidedAt ?? "");
    const fixingAge =
      Date.parse(submissionTime.toISOString().slice(0, 10)) -
      Date.parse(record.research.fixing.date);
    if (
      !Number.isFinite(age) ||
      age < 0 ||
      age > 5 * 60_000 ||
      (record.signals &&
        submissionTime.getTime() - Date.parse(record.observedAt) >
          5 * 60_000) ||
      fixingAge < 0 ||
      fixingAge > DAY_MS
    )
      return skip("決策已過期，本次未下單。", state.snapshot);
    const pending: BrokerRecord = {
      date,
      status: "pending",
      reason: "成交狀態尚待確認，不會重複下單。",
      observedAt,
      snapshot: state.snapshot,
      intent,
    };
    if (!this.store.claimBroker(pending))
      return (
        this.store.brokerRecord(date) ??
        skip("這次觸及我設定的買入頻率，或已有待確認訂單。")
      );
    try {
      await this.client.submit(intent);
    } catch (error) {
      this.client.close(); // Never submit again, even after an apparently failed send.
      if (error instanceof CTraderValidationRejection) {
        // The broker/sidecar explicitly declined before execution. Keep the
        // last verified snapshot; observe() checks it again before any trade.
        const rejected: BrokerRecord = {
          ...pending,
          status: "rejected",
          reason: "成交前未通過檢查，訂單已拒絕。",
        };
        this.store.resolveBroker(rejected);
        return rejected;
      }
    }
    return (await this.reconcile()) ?? pending;
  }
}

export function formatPracticeReport(record: BrokerRecord) {
  const s = record.snapshot,
    i = record.intent,
    f = record.fill;
  const status = {
    filled: "已成交",
    hold: "觀望",
    skipped: "未送單",
    pending: "待確認",
    cancelled: "已取消",
    rejected: "已拒絕",
  }[record.status];
  const trade = i
    ? `${i.side === 1 ? "買入" : "賣出"} ${i.instrument} ${i.volume / 100} 單位`
    : "";
  if (record.status === "filled" && f && i) {
    const close = i.positionId
      ? `，平倉毛損益 $${f.grossProfit.toFixed(2)}，隔夜利息 $${f.swap.toFixed(2)}`
      : "";
    const nav = s ? `，帳戶淨值 $${s.nav.toFixed(2)}` : "";
    return `這筆模擬單在 cTrader 已成交。我${trade}，成交價 ${f.vwap}，${f.commissionScope === "round-trip" ? "來回佣金" : "佣金"} $${f.commission.toFixed(2)}${close}${nav}。\n-# <t:${Math.floor(Date.parse(f.time) / 1000)}:T> · 訂單 ${record.transactionId ?? "未提供"} · 金額為美元`;
  }
  if (record.status === "pending")
    return `我還在等 cTrader 確認這筆模擬單${trade ? "（" + trade + "）" : ""}有沒有成交，先不重送。`;
  if (!i && (record.status === "hold" || record.status === "skipped"))
    return record.reason;
  return `這筆模擬單${trade ? "（" + trade + "）" : ""}${status}。${record.reason}`;
}
