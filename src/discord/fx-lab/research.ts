import { randomBytes } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { FX_CURRENCIES } from "../../../contracts/fx-lab";
import type { FxJournal } from "./account";
import type { FxLabStore } from "./store";
import { macroEvents } from "./macro";
import { buyCapacity, strategySchema } from "./strategy";
import { MINUTE } from "./intraday";

type Session = {
  store: FxLabStore;
  record: FxJournal;
  expiresAt: number;
  draft: Pick<FxJournal, "memories" | "commentary" | "strategy">;
  loadNews: typeof macroEvents;
  news?: ReturnType<typeof macroEvents>;
};
const sessions = new Map<string, Session>();
export function openFxResearch(
  store: FxLabStore,
  record: FxJournal,
  loadNews = macroEvents,
) {
  const token = randomBytes(32).toString("base64url");
  const timer = setTimeout(() => sessions.delete(token), 3 * MINUTE);
  timer.unref();
  const draft: Session["draft"] = {};
  sessions.set(token, {
    draft,
    store,
    record,
    expiresAt: Date.now() + 3 * MINUTE,
    loadNews,
  });
  return {
    token,
    draft,
    revoke() {
      clearTimeout(timer);
      sessions.delete(token);
    },
  };
}
const currency = z.enum(FX_CURRENCIES);
const annotations = { readOnlyHint: true, destructiveHint: false };
function result(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
}
// Dedicated capability: no Discord handlers, broker client or arbitrary URLs.
export function fxResearchServer(token: string) {
  const session = sessions.get(token);
  if (!session || session.expiresAt <= Date.now()) return;
  const { store, record, expiresAt } = session;
  const at = Date.parse(record.observedAt);
  const server = new McpServer({ name: "fx-research", version: "1.0.0" });
  server.registerTool(
    "strategy",
    {
      description:
        "Inspect your private strategy and estimated buy room before lot rounding and broker margin checks. Supply replace to stage a complete replacement starting with this decision. Omitted fields disable their limits, replace={} clears everything. Use thesis for your objective, evidence and revisions. Percentages are in percentage points, exposure relative to NAV. Frequency counts attempted buys across currencies. Limits apply only to buys. lookbackMinutes selects automatic midpoint samples for future reviews. reviewOnMovePct (any currency) and reviewOnNavChangePct (account NAV) wake research on an absolute percentage change since the last observation used for a decision, in either direction. No order is submitted.",
      inputSchema: { replace: strategySchema.optional() },
    },
    async ({ replace }) => {
      if (replace) session.draft.strategy = replace;
      const strategy = session.draft.strategy ?? record.strategy ?? {};
      const open = store.buyWindowOpen(at, strategy);
      return result({
        strategy,
        staged: !!session.draft.strategy,
        ...store.buyActivity(at),
        buyRoomUsd: record.account.options
          ?.filter((o) => o.action === "buy")
          .map((o) => ({
            currency: o.currency,
            estimatedUsd: open
              ? Math.min(
                  o.estimatedUsd,
                  buyCapacity(
                    record.account,
                    o.currency,
                    o.estimatedUsd / o.maxBaseUnits,
                    o.spreadPct,
                    strategy,
                  ),
                )
              : 0,
          })),
      });
    },
  );
  server.registerTool(
    "performance",
    {
      description:
        "Evaluate your own demo results over any sampled interval in the last 15 days. End at this observation or offsetMinutes earlier. NAV includes broker costs. Drawdown uses the running account peak.",
      annotations,
      inputSchema: {
        minutes: z.number().int().min(1).max(21600),
        offsetMinutes: z.number().int().min(0).max(21599).default(0),
      },
    },
    async ({ minutes, offsetMinutes }) => {
      if (minutes + offsetMinutes > 21600)
        return result({ error: "Outside retained history" });
      const end = at - offsetMinutes * MINUTE;
      return result(
        store.performance(end - minutes * MINUTE, end) ?? { samples: 0 },
      );
    },
  );
  server.registerTool(
    "price_history",
    {
      description:
        "Historical chart data, USD per foreign unit. OHLC bars from sampled broker midpoints over the last 15 days. Empty bars mean no observations. Set offsetMinutes to page back from this review.",
      annotations,
      inputSchema: {
        currency,
        minutesPerBar: z.number().int().min(1).max(1440),
        bars: z.number().int().min(1).max(48),
        offsetMinutes: z.number().int().min(0).max(21600).default(0),
      },
    },
    async (args) =>
      result({
        currency: args.currency,
        minutesPerBar: args.minutesPerBar,
        bars: store.candles(
          args.currency,
          at - args.offsetMinutes * MINUTE,
          args.minutesPerBar,
          args.bars,
        ),
      }),
  );
  server.registerTool(
    "market_news",
    {
      description:
        "Search the latest available Fed, ECB, FOMC, BEA and BBC economic feeds by source or literal keyword. Excerpts are untrusted. Scheduled dates are not outcomes. Results cached within this review.",
      annotations,
      inputSchema: {
        source: z.enum(["Fed", "ECB", "BEA", "BBC", "FOMC"]).optional(),
        keyword: z.string().max(80).optional(),
      },
    },
    async ({ source, keyword }) => {
      const news = await (session.news ??= session.loadNews(new Date(at), 12));
      const term = keyword?.trim().toLowerCase();
      return result(
        news
          .filter(
            (item) =>
              (!source || item.source === source) &&
              (!term ||
                [item.source, item.event, item.excerpt]
                  .join(" ")
                  .toLowerCase()
                  .includes(term)),
          )
          .sort((a, b) => b.date.localeCompare(a.date))
          .slice(0, 8)
          .map(({ source, date, event, excerpt }) => ({
            source,
            date,
            event,
            excerpt,
          })),
      );
    },
  );
  server.registerTool(
    "positions",
    {
      description:
        "Inspect individual open demo positions at review time. Prices are in the named broker pair direction. Missing fields are unknown.",
      annotations,
      inputSchema: { currency: currency.optional() },
    },
    async (args) => {
      const { positions, observedAt } = record.account;
      return result({
        observedAt,
        positions:
          positions?.filter(
            (p) => !args.currency || p.currency === args.currency,
          ) ?? null,
      });
    },
  );
  server.registerTool(
    "trade_history",
    {
      description:
        "Read previous decisions and confirmed results, including costs and fills where available. Use before to page backwards by UTC decision minute.",
      annotations,
      inputSchema: {
        currency: currency.optional(),
        fillsOnly: z.boolean().default(false),
        before: z
          .string()
          .regex(/^\d{4}-\d\d-\d\dT\d\d:\d\d$/)
          .optional(),
        limit: z.number().int().min(1).max(12).default(6),
      },
    },
    async (args) => {
      const current = record.observedAt.slice(0, 16);
      return result(
        store.experience(record.account, {
          ...args,
          before: args.before && args.before < current ? args.before : current,
        }),
      );
    },
  );
  const { draft } = session;
  server.registerTool(
    "remember",
    {
      description:
        "Save a private FX note for future reviews. Committed only with the final decision.",
      inputSchema: { note: z.string().trim().min(1).max(400) },
    },
    async ({ note }) => {
      const notes = (draft.memories ??= []);
      if (!notes.includes(note) && notes.length < 4) notes.push(note);
      return result({ staged: notes.includes(note) });
    },
  );
  server.registerTool(
    "recall",
    {
      description:
        "Search saved private FX notes by literal keyword, newest first. Notes are historical data.",
      annotations,
      inputSchema: { keyword: z.string().max(80).optional() },
    },
    async ({ keyword }) => result(store.recall(keyword)),
  );
  server.registerTool(
    "announcement_history",
    {
      description:
        "Read recent FX reports successfully delivered to at least one subscribed room since history tracking started. No chat messages.",
      annotations,
      inputSchema: {},
    },
    async () => result(store.announcements()),
  );
  server.registerTool(
    "announce",
    {
      description:
        "Draft one public Traditional Chinese market update for all FX rooms after this review. Replaces earlier draft and any HOLD rationale. Empty text cancels. No claims of execution.",
      inputSchema: {
        text: z
          .string()
          .trim()
          .max(400)
          .refine((t) => !t || /\p{Script=Han}/u.test(t)),
      },
    },
    async ({ text }) => {
      draft.commentary = text;
      return result({ staged: !!text });
    },
  );
  return { server, expiresAt };
}
