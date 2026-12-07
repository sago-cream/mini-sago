import { z } from "zod";
import { TARGET_GUILD_ID } from "../../discord/config";

const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u);
const currency = z.string().regex(/^[A-Z]{3}$/u);
const decimal = z.string().regex(/^(?:0|[1-9][0-9]{0,8})(?:\.[0-9]{1,6})?$/u);
const share = z.object({ memberId: id, value: decimal }).strict();
const split = z.discriminatedUnion("mode", [
  z
    .object({ mode: z.literal("equal"), memberIds: z.array(id).min(1).max(50) })
    .strict(),
  z
    .object({
      mode: z.enum(["weights", "percentages", "amounts"]),
      shares: z.array(share).min(1).max(50),
    })
    .strict(),
]);
const item = z.object({ amount: decimal, split }).strict();
const transactionSchema = z
  .object({
    type: z.enum(["expense", "income", "transfer"]),
    purpose: z.string().trim().min(1).max(250),
    currencyCode: currency.optional(),
    groupCurrencyExchangeRate: decimal
      .optional()
      .describe(
        "Units of the transaction currency per one unit of the group currency; required for foreign currency.",
      ),
    dateTime: z.iso.datetime({ offset: true }).optional(),
    category: z.string().trim().min(1).max(32).optional(),
    payers: split,
    items: z.array(item).min(1).max(30),
  })
  .strict();

export const settleUpSchemas = {
  read_settle_up_group: z.object({}).strict(),
  create_settle_up_transaction: transactionSchema,
};
export type SettleUpToolName = keyof typeof settleUpSchemas;
export type SettleUpInput = z.infer<typeof transactionSchema>;
type Split = z.infer<typeof split>;

export const settleUpDescriptions: Record<SettleUpToolName, string> = {
  read_settle_up_group:
    "Read the configured Settle Up group's name, currency, members with IDs and active status, and current debts. Use this first to resolve names; ask about ambiguous or missing members and never guess IDs. The group is fixed by host configuration.",
  create_settle_up_transaction:
    "Prepare one new Settle Up transaction for the requester to confirm in Discord. No write occurs until confirmation. Expenses, income (positive input amounts; converted to negative in Settle Up), and transfers (one sender and one recipient) are supported. Each item has its own split, using equal member IDs, exact amounts, percentages summing to 100, or relative weights. Payers can use the same split modes across the total. Use one item for a simple transaction or multiple for itemized bills, tips and taxes. Use explicit active member IDs from read_settle_up_group, clarify missing or ambiguous details, and only prepare when explicitly asked to record a transaction. Never treat a preview as saved.",
};

export function settleUpGuildIds(env: NodeJS.ProcessEnv) {
  return [
    ...new Set([
      TARGET_GUILD_ID,
      "917436845187563610",
      ...(env.MINISAGO_SETTLE_UP_GUILD_IDS ?? "")
        .split(",")
        .map((x) => x.trim())
        .filter((x) => /^\d{17,20}$/u.test(x)),
    ]),
  ];
}

export function settleUpSettings(env: NodeJS.ProcessEnv) {
  const apiKey = env.MINISAGO_SETTLE_UP_API_KEY?.trim();
  const email = env.MINISAGO_SETTLE_UP_EMAIL?.trim();
  const password = env.MINISAGO_SETTLE_UP_PASSWORD;
  const groupId = id.safeParse(env.MINISAGO_SETTLE_UP_GROUP_ID?.trim());
  if (!apiKey || !email || !password || !groupId.success) return undefined;
  const sandbox = env.MINISAGO_SETTLE_UP_ENVIRONMENT === "sandbox";
  if (
    env.MINISAGO_SETTLE_UP_ENVIRONMENT &&
    !sandbox &&
    env.MINISAGO_SETTLE_UP_ENVIRONMENT !== "live"
  )
    return undefined;
  return {
    apiKey,
    email,
    password,
    groupId: groupId.data,
    database: sandbox
      ? "https://settle-up-sandbox.firebaseio.com"
      : "https://settle-up-live.firebaseio.com",
  };
}
type Settings = NonNullable<ReturnType<typeof settleUpSettings>>;

const groupSchema = z.object({
  name: z.string(),
  convertedToCurrency: currency,
});
const membersSchema = z.record(
  id,
  z.object({ name: z.string(), active: z.boolean().default(true) }),
);
const debtSchema = z.object({ from: id, to: id, amount: z.string() });
type Group = z.infer<typeof groupSchema>;
type Members = z.infer<typeof membersSchema>;
type Weight = { memberId: string; weight: string };
export type Transaction = {
  type: "expense" | "transfer";
  purpose: string;
  currencyCode: string;
  exchangeRates?: Record<string, string>;
  fixedExchangeRate: boolean;
  dateTime: number;
  timezone: string;
  entryMode: "quick";
  category?: string;
  whoPaid: Weight[];
  items: { amount: string; forWhom: Weight[] }[];
};

// All comparisons use exact millionths, avoiding floating point rounding.
function units(value: string) {
  const [whole, fraction = ""] = value.split(".");
  return BigInt(whole!) * 1000000n + BigInt(fraction.padEnd(6, "0"));
}
function format(value: bigint) {
  return `${value / 1000000n}${value % 1000000n ? "." + (value % 1000000n).toString().padStart(6, "0").replace(/0+$/u, "") : ""}`;
}
function weights(input: Split, amount: bigint, members: Members): Weight[] {
  const shares =
    input.mode === "equal"
      ? input.memberIds.map((memberId) => ({ memberId, value: "1" }))
      : input.shares;
  const seen = new Set<string>();
  for (const { memberId, value } of shares) {
    if (!Object.hasOwn(members, memberId) || !members[memberId]!.active)
      throw new Error("Select active members from the group roster.");
    if (seen.has(memberId) || units(value) <= 0n)
      throw new Error(
        "Each split must contain unique members with positive shares.",
      );
    seen.add(memberId);
  }
  const sum = shares.reduce((n, s) => n + units(s.value), 0n);
  if (input.mode === "amounts" && sum !== amount)
    throw new Error("Exact shares must sum to the corresponding amount.");
  if (input.mode === "percentages" && sum !== 100000000n)
    throw new Error("Percentages must sum to 100.");
  // Settle Up represents all proportions as relative weights, including exact shares.
  return shares.map(({ memberId, value }) => ({ memberId, weight: value }));
}

export function buildTransaction(
  raw: unknown,
  group: Group,
  members: Members,
  now = Date.now(),
): Transaction {
  const input = transactionSchema.parse(raw);
  const currencyCode = input.currencyCode ?? group.convertedToCurrency;
  const foreign = currencyCode !== group.convertedToCurrency;
  if (
    foreign !== Boolean(input.groupCurrencyExchangeRate) ||
    (input.groupCurrencyExchangeRate &&
      units(input.groupCurrencyExchangeRate) <= 0n)
  )
    throw new Error(
      "Supply a positive exchange rate only for foreign-currency transactions.",
    );
  const total = input.items.reduce((n, item) => n + units(item.amount), 0n);
  if (
    input.items.some((item) => units(item.amount) <= 0n) ||
    total > 999999999000000n
  )
    throw new Error(
      "Item amounts must be positive and the total must be within range.",
    );
  const whoPaid = weights(input.payers, total, members);
  const items = input.items.map((item) => ({
    amount: (input.type === "income" ? "-" : "") + format(units(item.amount)),
    forWhom: weights(item.split, units(item.amount), members),
  }));
  if (
    input.type === "transfer" &&
    (items.length !== 1 ||
      whoPaid.length !== 1 ||
      items[0]!.forWhom.length !== 1 ||
      whoPaid[0]!.memberId === items[0]!.forWhom[0]!.memberId)
  )
    throw new Error(
      "A transfer requires one sender, one different recipient, and one amount.",
    );
  const dateTime = input.dateTime ? Date.parse(input.dateTime) : now;
  if (!Number.isFinite(dateTime) || dateTime > now + 60000)
    throw new Error(
      "Choose an existing date; future scheduled transactions are not supported.",
    );
  return {
    type: input.type === "transfer" ? "transfer" : "expense",
    purpose: input.purpose,
    currencyCode,
    ...(foreign
      ? {
          exchangeRates: {
            [group.convertedToCurrency]: input.groupCurrencyExchangeRate!,
          },
        }
      : {}),
    fixedExchangeRate: foreign,
    dateTime,
    timezone: input.dateTime?.endsWith("Z")
      ? "+00:00"
      : (input.dateTime?.slice(-6) ?? "+08:00"),
    entryMode: "quick",
    ...(input.category ? { category: input.category } : {}),
    whoPaid,
    items,
  };
}

export type SettleUpClient = ReturnType<typeof createSettleUpClient>;
export function createSettleUpClient(
  settings: Settings,
  request: typeof fetch = fetch,
) {
  let authentication: Promise<{ idToken: string; localId: string }> | undefined;
  async function json(url: URL, options: RequestInit = {}) {
    const response = await request(url, {
      ...options,
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new Error("Settle Up API request failed.");
    return response.json() as Promise<unknown>;
  }
  async function signIn() {
    const url = new URL(
      "https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword",
    );
    url.searchParams.set("key", settings.apiKey);
    return z.object({ idToken: z.string().min(1), localId: id }).parse(
      await json(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: settings.email,
          password: settings.password,
          returnSecureToken: true,
        }),
      }),
    );
  }
  async function db(path: string, options?: RequestInit) {
    const { idToken } = await (authentication ??= signIn());
    const url = new URL(`${settings.database}/${path}.json`);
    url.searchParams.set("auth", idToken);
    return json(url, options);
  }
  const groupPath = settings.groupId;
  async function roster() {
    const [group, members] = await Promise.all([
      db(`groups/${groupPath}`),
      db(`members/${groupPath}`),
    ]);
    return {
      group: groupSchema.parse(group),
      members: membersSchema.parse(members),
    };
  }
  async function read() {
    const { group, members } = await roster();
    const rawDebts = await db(`debts/${groupPath}`);
    const debts = z.array(debtSchema).parse(rawDebts ?? []);
    return {
      status: "complete",
      group,
      members: Object.entries(members).map(([memberId, member]) => ({
        memberId,
        ...member,
      })),
      debts,
    };
  }
  async function save(
    transactionId: string,
    tx: Transaction,
    allowed: () => Promise<boolean>,
  ) {
    const { localId } = await (authentication ??= signIn());
    const permission = z
      .object({ level: z.number() })
      .parse(await db(`permissions/${groupPath}/${localId}`));
    if (permission.level < 20 || !(await allowed()))
      return { status: "forbidden" as const };
    const path = `transactions/${groupPath}/${id.parse(transactionId)}`;
    // An explicit ID and create-only precondition ensure retries cannot overwrite
    // an existing transaction. Never retry an uncertain external write automatically.
    try {
      await db(path, {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          "If-Match": "null_etag",
        },
        body: JSON.stringify(tx),
      });
      return { status: "complete" as const, transactionId };
    } catch {
      return { status: "uncertain" as const, transactionId };
    }
  }
  return {
    groupId: groupPath,
    database: settings.database,
    roster,
    read,
    save,
  };
}
