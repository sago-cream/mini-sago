import { z } from "zod";
import type { SettleUpWriteTool } from "./client";

const name = z.string().trim().min(1);
const number = z.union([z.number(), z.string().regex(/^-?\d+(?:\.\d+)?$/u)]);
const transaction = z.object({
  amount: number,
  currency: name.optional(),
  date: name.optional(),
});
const expense = transaction
  .extend({
    purpose: name,
    paidBy: name,
    split: z
      .array(
        z.strictObject({
          memberId: name,
          amount: number.optional(),
          weight: number.optional(),
        }),
      )
      .min(1)
      .optional(),
  })
  .strict();
const transfer = transaction.extend({ from: name, to: name }).strict();
const member = z.strictObject({ name });

const safe = (value: string) =>
  value.replace(/\s+/gu, " ").replace(/[\\`*_~|<>[\]()]/gu, "\\$&");

export function formatSettleUpPreview(
  action: SettleUpWriteTool,
  input: Record<string, unknown>,
  groupCurrency?: string,
) {
  if (action === "add_member") {
    const parsed = member.safeParse(input);
    if (!parsed.success) return undefined;
    return `**Settle Up · 新增成員**\n成員：${safe(parsed.data.name)}`;
  }

  const parsed = (action === "add_expense" ? expense : transfer).safeParse(
    input,
  );
  if (!parsed.success) return undefined;
  const data = parsed.data;
  const currency = data.currency ?? groupCurrency;
  const money = (amount: string | number) =>
    currency ? `${amount} ${safe(currency)}` : `${amount}（群組預設幣別）`;
  const date = data.date ? [`日期：${safe(data.date)}`] : [];
  if ("purpose" in data) {
    const split = data.split?.length
      ? data.split
          .map((share) => {
            const terms = [
              ...(share.amount === undefined ? [] : [money(share.amount)]),
              ...(share.weight === undefined ? [] : [`權重 ${share.weight}`]),
            ];
            return terms.length
              ? `${safe(share.memberId)}（${terms.join("、")}）`
              : safe(share.memberId);
          })
          .join("、")
      : "依群組預設分攤";
    return [
      "**Settle Up · 新增支出**",
      `用途：${safe(data.purpose)}`,
      `金額：${money(data.amount)}`,
      `付款人：${safe(data.paidBy)}`,
      `分帳：${split}`,
      ...date,
    ].join("\n");
  }
  return [
    "**Settle Up · 記錄轉帳**",
    `轉出：${safe(data.from)}`,
    `收款：${safe(data.to)}`,
    `金額：${money(data.amount)}`,
    ...date,
  ].join("\n");
}
