import { z } from "zod";

export const FX_CURRENCIES = ["EUR", "JPY", "GBP", "CHF"] as const;
export type FxCurrency = (typeof FX_CURRENCIES)[number];
export const MAX_FX_TRADE_USD = 2000;
// A watch wakes research only. It never represents a broker order.
const reviewPlan = z.strictObject({
  minutes: z.number().int().positive().max(525600),
  watches: z
    .array(
      z.strictObject({
        currency: z.enum(FX_CURRENCIES),
        usdPerUnit: z.number().positive(),
      }),
    )
    .max(8),
  note: z.string().max(400),
});
export const fxDecisionSchema = z
  .object({
    // Optional when reading journals and responses from older workers.
    nextReview: reviewPlan.optional(),
    shareHold: z.boolean().optional(),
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
  required: [
    "action",
    "currency",
    "notionalUsd",
    "rationale",
    "nextReview",
    "shareHold",
  ],
  properties: {
    ...z.toJSONSchema(z.strictObject({ nextReview: reviewPlan }), {
      target: "draft-7",
    }).properties,
    shareHold: { type: "boolean" },
    action: { type: "string", enum: ["hold", "buy", "sell"] },
    currency: {
      anyOf: [{ type: "string", enum: FX_CURRENCIES }, { type: "null" }],
    },
    notionalUsd: { type: "integer", minimum: 0, maximum: MAX_FX_TRADE_USD },
    rationale: { type: "string", minLength: 1, maxLength: 400 },
  },
} as const;
