import type { FxCurrency } from "../../../contracts/fx-lab";
import type { FxPrices } from "./rates";

export type BrokerSnapshot = {
  observedAt: string;
  nav: number;
  balance: number;
  unrealizedPl: number;
  netBalanceChange: number;
  openSwap: number;
  openCommission: number;
  grossUsd: number;
  peakNav: number;
  // Absolute broker base units, normalized to long foreign-currency exposure.
  units: FxPrices;
  minNotionalUsd: FxPrices;
  positions?: Array<{
    currency: FxCurrency;
    instrument: string;
    baseUnits: number;
    openedAt?: string;
    entryPrice?: number;
    bid: number;
    ask: number;
    commission?: number;
    swap?: number;
    netUnrealizedUsd?: number;
  }>;
  options?: Array<{
    currency: FxCurrency;
    action: "buy" | "sell";
    maxBaseUnits: number;
    estimatedUsd: number;
    spreadPct: number;
    spreadPips: number;
    wholePositionOnly: boolean;
  }>;
};
export type BrokerIntent = {
  clientId: string;
  currency: FxCurrency;
  instrument: string;
  symbolId: number;
  side: 1 | 2;
  volume: number; // cTrader hundredths of a base unit
  positionId?: number; // only for the broker's close-position operation
  baseSlippagePrice: number;
  slippageInPoints: number;
  requestedUsd: number;
  estimatedNotionalUsd: number;
  expectedUnits: FxPrices;
  submittedAt: string;
};
export type BrokerRecord = {
  date: string;
  status: "hold" | "skipped" | "pending" | "filled" | "cancelled" | "rejected";
  reason: string;
  observedAt: string;
  snapshot?: BrokerSnapshot;
  intent?: BrokerIntent;
  transactionId?: string; // broker order ID
  fill?: {
    time: string;
    volume: number;
    vwap: number;
    /** Positive is adverse relative to the pre-submit quote. */
    slippagePips?: number;
    usdNotional: number;
    dealIds: string[];
    grossProfit: number;
    commission: number;
    commissionScope?: "open-position" | "round-trip";
    swap: number;
  };
};
