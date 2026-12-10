import { FX_CURRENCIES, type FxDecision } from "../../../contracts/fx-lab";
import {
  currencyMap,
  DAY_MS,
  type FxFixing,
  type FxPrices,
  researchRates,
} from "./rates";

export const INITIAL_USD = 10_000;
export const TRADE_USD = 1_000;
export const COST_RATE = 0.001; // 10 bps per conversion.
export const hold = (rationale: string): FxDecision => ({
  action: "hold",
  currency: null,
  rationale,
});
export type Account = {
  cash: number;
  units: FxPrices;
  fees: number;
  peak: number;
  baseline: FxPrices;
};
export type FxExecution = {
  action: "hold" | "buy" | "sell";
  reason: string;
  currency?: string;
  units?: number;
  usd?: number;
  fee?: number;
};
export type FxJournal = {
  version: 1;
  research: ReturnType<typeof researchRates>;
  observedAt: string;
  account: Account;
  equity: number;
  benchmark: number;
  execution: FxExecution;
  decision: FxDecision;
  pending: boolean;
  decidedAt?: string;
};
export const exposure = (account: Account, prices: FxPrices) =>
  FX_CURRENCIES.reduce(
    (total, currency) => total + account.units[currency] * prices[currency],
    0,
  );
export const equity = (account: Account, prices: FxPrices) =>
  account.cash + exposure(account, prices);

function execute(
  account: Account,
  previous: FxJournal | undefined,
  history: FxFixing[],
  observedAt: string,
): FxExecution {
  const fixing = history[0]!;
  const decline = (reason: string): FxExecution => ({ action: "hold", reason });
  const decision = previous?.decision;
  if (
    !previous ||
    !decision ||
    previous.pending ||
    decision.action === "hold" ||
    !decision.currency
  )
    return decline("No eligible previous order.");
  // Do not fill missed fixings retrospectively or act on long-expired proposals.
  const previousDate = previous.research.fixing.date;
  if (
    history[1]?.date !== previousDate ||
    Date.parse(fixing.date) - Date.parse(previousDate) > 4 * DAY_MS ||
    !previous.decidedAt ||
    !Number.isFinite(Date.parse(previous.decidedAt)) ||
    Date.parse(previous.decidedAt) >= Date.parse(fixing.date + "T00:00:00Z") ||
    Date.parse(observedAt) - Date.parse(fixing.date + "T00:00:00Z") > 2 * DAY_MS
  )
    return decline("Previous order expired or next fixing was missed.");
  const currency = decision.currency;
  const price = fixing.prices[currency];
  const value = account.units[currency] * price;
  const marked = equity(account, fixing.prices);
  let usd: number;
  if (decision.action === "buy") {
    if (marked < account.peak * 0.9)
      return decline("Drawdown limit: new purchases paused.");
    // Include fees in post-trade equity when determining exposure limits.
    usd = Math.min(
      TRADE_USD,
      account.cash / (1 + COST_RATE),
      (marked * 0.2 - value) / (1 + 0.2 * COST_RATE),
      (marked * 0.5 - exposure(account, fixing.prices)) / (1 + 0.5 * COST_RATE),
    );
  } else {
    usd = Math.min(TRADE_USD, value);
  }
  usd = Math.floor(usd * 100) / 100;
  if (usd < 1) return decline("Insufficient cash, holdings or risk capacity.");
  const fee = usd * COST_RATE;
  const units = usd / price;
  if (decision.action === "buy") {
    account.cash -= usd + fee;
    account.units[currency] += units;
  } else {
    account.cash += usd - fee;
    account.units[currency] = Math.max(0, account.units[currency] - units);
  }
  account.fees += fee;
  return {
    action: decision.action,
    reason: "Previous proposal filled at next reference fixing.",
    currency,
    units,
    usd,
    fee,
  };
}

export function markAccount(
  previous: FxJournal | undefined,
  history: FxFixing[],
  now: Date,
): FxJournal {
  const research = researchRates(history);
  const { fixing } = research;
  const account = previous
    ? structuredClone(previous.account)
    : {
        cash: INITIAL_USD,
        units: currencyMap(() => 0),
        fees: 0,
        peak: INITIAL_USD,
        baseline: fixing.prices,
      };
  account.peak = Math.max(account.peak, equity(account, fixing.prices));
  const observedAt = now.toISOString();
  const execution = execute(account, previous, history, observedAt);
  const marked = equity(account, fixing.prices);
  account.peak = Math.max(account.peak, marked);
  // Passive 50% USD, 50% equal-weight foreign currencies, same entry costs.
  const benchmark =
    INITIAL_USD / 2 +
    FX_CURRENCIES.reduce(
      (total, currency) =>
        total +
        ((INITIAL_USD / 2 / FX_CURRENCIES.length / (1 + COST_RATE)) *
          fixing.prices[currency]) /
          account.baseline[currency],
      0,
    );
  return {
    version: 1,
    research,
    observedAt,
    account,
    equity: marked,
    benchmark,
    execution,
    decision: hold("Decision interrupted or unavailable; no new order."),
    pending: true,
  };
}
