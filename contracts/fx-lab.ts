import { z } from "zod";

export const FX_CURRENCIES = ["EUR", "JPY", "GBP", "CHF"] as const;
export type FxCurrency = (typeof FX_CURRENCIES)[number];
export const fxDecisionSchema = z
  .object({
    action: z.enum(["hold", "buy", "sell"]),
    currency: z.enum(FX_CURRENCIES).nullable(),
    rationale: z.string().trim().min(1).max(400),
  })
  .strict()
  .refine((value) => (value.action === "hold") === (value.currency === null));

export type FxDecision = z.infer<typeof fxDecisionSchema>;
export const FX_DECISION_OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["action", "currency", "rationale"],
  properties: {
    action: { type: "string", enum: ["hold", "buy", "sell"] },
    currency: {
      anyOf: [{ type: "string", enum: FX_CURRENCIES }, { type: "null" }],
    },
    rationale: { type: "string", minLength: 1, maxLength: 400 },
  },
} as const;
