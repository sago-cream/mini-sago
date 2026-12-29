import type { FxStrategy } from "./strategy";
import type { Signals } from "./intraday";
import type { FxDecision } from "../../../contracts/fx-lab";
import { FX_CURRENCIES } from "../../../contracts/fx-lab";
import type { BrokerSnapshot } from "./broker-types";
import { type FxFixing, type FxPrices, researchRates } from "./rates";

export const INITIAL_USD = 10_000;
export const hold = (rationale: string): FxDecision => ({
  action: "hold",
  currency: null,
  notionalUsd: 0,
  rationale,
});
export type FxJournal = {
  version: 2;
  signals?: Signals;
  research: ReturnType<typeof researchRates>;
  observedAt: string;
  account: BrokerSnapshot;
  baseline: FxPrices;
  benchmark: number;
  decision: FxDecision;
  pending: boolean;
  decidedAt?: string;
  strategy?: FxStrategy;
  commentary?: string;
  memories?: string[];
};

// An analytical, cost-free reference index, not a second trading account.
export function researchAccount(
  previous: FxJournal | undefined,
  history: FxFixing[],
  now: Date,
  account: BrokerSnapshot,
): FxJournal {
  const research = researchRates(history);
  const baseline = previous?.baseline ?? research.fixing.prices;
  const benchmark =
    INITIAL_USD / 2 +
    FX_CURRENCIES.reduce(
      (total, currency) =>
        total +
        ((INITIAL_USD / 2 / FX_CURRENCIES.length) *
          research.fixing.prices[currency]) /
          baseline[currency],
      0,
    );
  return {
    version: 2,
    strategy: previous?.strategy,
    research,
    observedAt: now.toISOString(),
    account,
    baseline,
    benchmark,
    decision: hold("研究中斷或暫時無法取得結果，本次不下單。"),
    pending: true,
  };
}
