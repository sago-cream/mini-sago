import { z } from "zod";

export const FX_CURRENCIES = ["EUR", "JPY", "GBP", "CHF"] as const;
export type FxCurrency = (typeof FX_CURRENCIES)[number];
export const MAX_FX_TRADE_USD = 2000;
export const fxDecisionSchema = z
  .object({
    action: z.enum(["hold", "buy", "sell"]),
    currency: z.enum(FX_CURRENCIES).nullable(),
    notionalUsd: z.number().int().min(0).max(MAX_FX_TRADE_USD),
    rationale: z.string().trim().min(1).max(400),
  })
  .strict()
  .refine((value) =>
    value.action === "hold"
      ? value.currency === null && value.notionalUsd === 0
      : value.currency !== null && value.notionalUsd >= 1,
  );

export type FxDecision = z.infer<typeof fxDecisionSchema>;
export const FX_DECISION_OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["action", "currency", "notionalUsd", "rationale"],
  properties: {
    action: { type: "string", enum: ["hold", "buy", "sell"] },
    currency: {
      anyOf: [{ type: "string", enum: FX_CURRENCIES }, { type: "null" }],
    },
    notionalUsd: { type: "integer", minimum: 0, maximum: MAX_FX_TRADE_USD },
    rationale: { type: "string", minLength: 1, maxLength: 400 },
  },
} as const;
