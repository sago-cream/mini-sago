import { z } from "zod";
import type { FxCurrency } from "../../../contracts/fx-lab";
import type { BrokerSnapshot } from "./broker-types";

// Only FX research can replace this private plan. Omitted thresholds are off.
export const strategySchema = z.strictObject({
  thesis: z.string().trim().max(1000).optional(),
  lookbackMinutes: z
    .array(z.number().int().min(1).max(21600))
    .max(24)
    .optional(),
  reviewOnMovePct: z.number().positive().optional(),
  reviewOnNavChangePct: z.number().positive().optional(),
  maxBuyUsd: z.number().int().nonnegative().optional(),
  maxCurrencyPct: z.number().nonnegative().optional(),
  maxGrossPct: z.number().nonnegative().optional(),
  pauseAtDrawdownPct: z.number().nonnegative().optional(),
  maxSpreadPct: z.number().nonnegative().optional(),
  minBuyMinutes: z.number().int().nonnegative().optional(),
  maxBuys24h: z.number().int().nonnegative().optional(),
});
export type FxStrategy = z.infer<typeof strategySchema>;

export function paused(nav: number, peak: number, strategy: FxStrategy) {
  return (
    strategy.pauseAtDrawdownPct !== undefined &&
    nav <= peak * (1 - strategy.pauseAtDrawdownPct / 100)
  );
}

export function buyCapacity(
  account: BrokerSnapshot,
  currency: FxCurrency,
  unitUsd: number,
  spreadPct: number,
  strategy: FxStrategy,
) {
  if (
    paused(account.nav, account.peakNav, strategy) ||
    (strategy.maxSpreadPct !== undefined && spreadPct > strategy.maxSpreadPct)
  )
    return 0;
  return Math.max(
    0,
    Math.min(
      strategy.maxBuyUsd ?? Infinity,
      strategy.maxCurrencyPct === undefined
        ? Infinity
        : account.nav * (strategy.maxCurrencyPct / 100) -
            account.units[currency] * unitUsd,
      strategy.maxGrossPct === undefined
        ? Infinity
        : account.nav * (strategy.maxGrossPct / 100) - account.grossUsd,
    ),
  );
}
