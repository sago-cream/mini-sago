import type { FxCurrency } from "../../../contracts/fx-lab";
import type { FxPrices } from "./rates";

export type BrokerSnapshot = {
  observedAt: string;
  nav: number;
  balance: number;
  unrealizedPl: number;
  realizedPl: number;
  financing: number;
  commission: number;
  grossUsd: number;
  peakNav: number;
  // Absolute base-instrument units, normalized to long foreign-currency exposure.
  units: FxPrices;
};
export type BrokerIntent = {
  clientId: string;
  currency: FxCurrency;
  instrument: string;
  units: number;
  priceBound: string;
  positionFill: "OPEN_ONLY" | "REDUCE_ONLY";
  requestedUsd: number;
  estimatedNotionalUsd: number;
  expectedUnits: FxPrices;
};
export type BrokerRecord = {
  date: string;
  status: "hold" | "skipped" | "pending" | "filled" | "cancelled" | "rejected";
  reason: string;
  observedAt: string;
  snapshot?: BrokerSnapshot;
  intent?: BrokerIntent;
  transactionId?: string;
  fill?: {
    time: string;
    units: number;
    vwap: number;
    usdNotional: number;
    realizedPl: number;
    commission: number;
    financing: number;
    halfSpreadCost: number;
  };
};
