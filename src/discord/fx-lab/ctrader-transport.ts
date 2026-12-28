import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";

export const DEMO_SOCKET_URL = "wss://demo.ctraderapi.com:5036/";
const TOKEN_URL = "https://openapi.ctrader.com/apps/token";
export type DemoConfig = {
  accountId: number;
  clientId: string;
  clientSecret: string;
  refreshToken?: string;
  tokenFile: string;
};
export function ctraderPracticeEnabled(env = process.env) {
  return env.MINISAGO_FX_LAB_PRACTICE_ENABLED === "true";
}
export function ctraderTokenPath(env = process.env) {
  return (
    env.MINISAGO_FX_LAB_CTRADER_TOKEN_FILE?.trim() ||
    (env.NODE_ENV === "production"
      ? "/app/state/fx-lab-ctrader-token.json"
      : ".data/fx-lab-ctrader-token.json")
  );
}
export function ctraderDemoConfig(env = process.env): DemoConfig | undefined {
  if (!ctraderPracticeEnabled(env)) return;
  const accountId = Number(env.MINISAGO_FX_LAB_CTRADER_ACCOUNT_ID);
  const clientId = env.MINISAGO_FX_LAB_CTRADER_CLIENT_ID?.trim();
  const clientSecret = env.MINISAGO_FX_LAB_CTRADER_CLIENT_SECRET?.trim();
  const refreshToken = env.MINISAGO_FX_LAB_CTRADER_REFRESH_TOKEN?.trim();
  const tokenFile = ctraderTokenPath(env);
  if (
    !Number.isSafeInteger(accountId) ||
    accountId <= 0 ||
    !clientId ||
    !clientSecret ||
    (!refreshToken && !existsSync(tokenFile)) ||
    [clientId, clientSecret, refreshToken ?? ""].some((s) =>
      /[\s\u0000-\u001f]/.test(s),
    )
  )
    throw new Error("cTrader demo configuration incomplete.");
  return { accountId, clientId, clientSecret, refreshToken, tokenFile };
}

const tokenState = z.object({
  version: z.literal(1),
  accountId: z.number().int().safe().positive(),
  clientId: z.string(),
  accessToken: z.string().min(1),
  refreshToken: z.string().min(1),
  expiresAt: z.number().int().safe(),
});
const tokenResponse = z.object({
  accessToken: z.string().min(1),
  refreshToken: z.string().min(1),
  expiresIn: z
    .number()
    .int()
    .positive()
    .max(366 * 86_400),
  errorCode: z.null().optional(),
});
type TokenResponse = z.infer<typeof tokenResponse>;
export async function exchangeCTraderToken(
  clientId: string,
  clientSecret: string,
  grant: { refresh_token: string } | { code: string; redirect_uri: string },
  fetcher: typeof fetch = fetch,
): Promise<TokenResponse> {
  const refresh = "refresh_token" in grant;
  const url = new URL(TOKEN_URL);
  url.search = new URLSearchParams({
    grant_type: refresh ? "refresh_token" : "authorization_code",
    ...grant,
    client_id: clientId,
    client_secret: clientSecret,
  }).toString();
  const response = await fetcher(url, {
    method: refresh ? "POST" : "GET",
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
    headers: { Accept: "application/json" },
  });
  if (!response.ok) throw new Error("cTrader token exchange failed.");
  return tokenResponse.parse(await response.json());
}
export function persistCTraderToken(
  config: Pick<DemoConfig, "accountId" | "clientId" | "tokenFile">,
  token: TokenResponse,
  now: number,
) {
  const next = tokenState.parse({
    version: 1,
    accountId: config.accountId,
    clientId: config.clientId,
    accessToken: token.accessToken,
    refreshToken: token.refreshToken,
    expiresAt: now + token.expiresIn * 1000,
  });
  const parent = dirname(config.tokenFile);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const temporary = config.tokenFile + "." + randomUUID() + ".tmp";
  try {
    const fd = openSync(temporary, "wx", 0o600);
    try {
      writeFileSync(fd, JSON.stringify(next));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, config.tokenFile);
    chmodSync(config.tokenFile, 0o600);
    const directory = openSync(parent, "r");
    try {
      fsyncSync(directory);
    } finally {
      closeSync(directory);
    }
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary);
  }
  return next.accessToken;
}
export class CTraderTokenProvider {
  constructor(
    private readonly config: DemoConfig,
    private readonly fetcher: typeof fetch = fetch,
    private readonly now = Date.now,
  ) {}
  async accessToken() {
    let state: z.infer<typeof tokenState> | undefined;
    if (existsSync(this.config.tokenFile)) {
      state = tokenState.parse(
        JSON.parse(readFileSync(this.config.tokenFile, "utf8")),
      );
      if (
        state.accountId !== this.config.accountId ||
        state.clientId !== this.config.clientId
      )
        throw new Error(
          "Stored cTrader token belongs to another configured account.",
        );
      if (state.expiresAt > this.now() + 5 * 60_000) return state.accessToken;
    }
    // cTrader rotates both tokens; persist the new pair atomically outside the trading journal.
    const refreshToken = state?.refreshToken ?? this.config.refreshToken;
    if (!refreshToken) throw new Error("cTrader demo authorization required.");
    const token = await exchangeCTraderToken(
      this.config.clientId,
      this.config.clientSecret,
      { refresh_token: refreshToken },
      this.fetcher,
    );
    return persistCTraderToken(this.config, token, this.now());
  }
}

export type WirePayload = Record<string, unknown>;
export function object(value: unknown): WirePayload {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid cTrader payload.");
  return value as WirePayload;
}
export function list(value: unknown): WirePayload[] {
  if (value === undefined) return []; // protobuf repeated fields may be omitted when empty
  if (!Array.isArray(value) || value.length > 10_000)
    throw new Error("Invalid cTrader list.");
  return value.map(object);
}
export function int(value: unknown): number {
  if (typeof value === "string" && /^-?\d+$/.test(value)) value = Number(value);
  if (typeof value !== "number" || !Number.isSafeInteger(value))
    throw new Error("Invalid cTrader integer.");
  return value;
}
export function number(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value))
    throw new Error("Invalid cTrader number.");
  return value;
}
export function enumIs(value: unknown, name: string, numeric: number) {
  return value === name || value === numeric || value === String(numeric);
}

export type SpotQuote = {
  bid: number;
  ask: number;
  bidTime: number;
  askTime: number;
};
type Pending = {
  requestType: number;
  expected: number;
  resolve: (payload: WirePayload) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};
// A correlated broker validation error without an allocated order ID is a definite rejection,
// never a timeout or uncertain network outcome.
export class CTraderValidationRejection extends Error {
  constructor() {
    super("cTrader rejected the demo order before execution.");
  }
}
const definitiveValidationCodes = new Set([
  "MARKET_CLOSED",
  "SYMBOL_HAS_HOLIDAY",
  "NO_QUOTES",
  "NOT_ENOUGH_MONEY",
  "MAX_EXPOSURE_REACHED",
  "TOO_MANY_POSITIONS",
  "TRADING_BAD_VOLUME",
  "TRADING_BAD_PRICES",
  "TRADING_DISABLED",
  "TRADING_NOT_ALLOWED",
  "SHORT_SELLING_NOT_ALLOWED",
]);
export interface DemoWire {
  request(
    type: number,
    expected: number,
    payload: WirePayload,
    clientMsgId?: string,
  ): Promise<WirePayload>;
  waitQuotes(
    symbolIds: number[],
    now: () => Date,
  ): Promise<Map<number, SpotQuote>>;
  close(): void;
}
export class CTraderDemoWire implements DemoWire {
  private pending = new Map<string, Pending>();
  private spots = new Map<number, SpotQuote>();
  private quoteListeners = new Set<() => void>();
  private heartbeat?: ReturnType<typeof setInterval>;
  private ended = false;
  private constructor(
    private readonly socket: WebSocket,
    private readonly accountId: number,
  ) {
    socket.binaryType = "arraybuffer";
    socket.addEventListener("message", (event) => {
      try {
        const data =
          typeof event.data === "string"
            ? event.data
            : event.data instanceof ArrayBuffer
              ? new TextDecoder().decode(event.data)
              : "";
        if (!data || data.length > 2_000_000)
          throw new Error("Invalid cTrader message.");
        this.receive(object(JSON.parse(data)));
      } catch {
        this.close();
      }
    });
    socket.addEventListener("close", () => this.close());
    socket.addEventListener("error", () => this.close());
  }
  static async connect(
    accountId: number,
    createSocket: (url: string) => WebSocket = (url) => new WebSocket(url),
  ) {
    const socket = createSocket(DEMO_SOCKET_URL);
    const wire = new CTraderDemoWire(socket, accountId);
    try {
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(
          () => reject(new Error("cTrader demo connection timed out.")),
          12_000,
        );
        socket.addEventListener(
          "open",
          () => {
            clearTimeout(timeout);
            resolve();
          },
          { once: true },
        );
        socket.addEventListener(
          "error",
          () => {
            clearTimeout(timeout);
            reject(new Error("cTrader demo connection failed."));
          },
          { once: true },
        );
        socket.addEventListener(
          "close",
          () => {
            clearTimeout(timeout);
            reject(new Error("cTrader demo connection closed."));
          },
          { once: true },
        );
      });
      if (new URL(socket.url).href !== DEMO_SOCKET_URL)
        throw new Error("Unexpected cTrader endpoint.");
      wire.heartbeat = setInterval(() => {
        try {
          wire.send(51, {}, randomUUID());
        } catch {
          wire.close();
        }
      }, 8_000);
      return wire;
    } catch (error) {
      wire.close();
      throw error;
    }
  }
  private send(payloadType: number, payload: WirePayload, clientMsgId: string) {
    if (this.ended || this.socket.readyState !== WebSocket.OPEN)
      throw new Error("cTrader demo not connected.");
    this.socket.send(JSON.stringify({ payloadType, clientMsgId, payload }));
  }
  request(
    type: number,
    expected: number,
    payload: WirePayload,
    clientMsgId: string = randomUUID(),
  ) {
    return new Promise<WirePayload>((resolve, reject) => {
      if (this.pending.has(clientMsgId))
        return reject(new Error("Duplicate request ID."));
      const timer = setTimeout(() => {
        this.pending.delete(clientMsgId);
        reject(new Error("cTrader response timed out."));
      }, 12_000);
      this.pending.set(clientMsgId, {
        requestType: type,
        expected,
        resolve,
        reject,
        timer,
      });
      try {
        this.send(type, payload, clientMsgId);
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(clientMsgId);
        reject(error);
      }
    });
  }
  private receive(message: WirePayload) {
    const type = int(message.payloadType);
    const payload =
      message.payload === undefined ? {} : object(message.payload);
    if ([2147, 2148, 2164].includes(type)) {
      this.close();
      return;
    }
    if (type === 2131) {
      if (
        int(payload.ctidTraderAccountId) !== this.accountId ||
        payload.timestamp === undefined
      )
        return;
      const id = int(payload.symbolId),
        time = int(payload.timestamp);
      const spot = this.spots.get(id) ?? {
        bid: 0,
        ask: 0,
        bidTime: 0,
        askTime: 0,
      };
      if (payload.bid !== undefined && time >= spot.bidTime) {
        spot.bid = int(payload.bid) / 100_000;
        spot.bidTime = time;
      }
      if (payload.ask !== undefined && time >= spot.askTime) {
        spot.ask = int(payload.ask) / 100_000;
        spot.askTime = time;
      }
      this.spots.set(id, spot);
      for (const notify of this.quoteListeners) notify();
      return;
    }
    const id =
      typeof message.clientMsgId === "string" ? message.clientMsgId : undefined;
    const pending = id ? this.pending.get(id) : undefined;
    if (!pending || !id) return;
    if (type !== pending.expected && ![50, 2132, 2142].includes(type)) return;
    const definitiveRejection =
      [2106, 2111].includes(pending.requestType) &&
      [2126, 2132, 2142].includes(type) &&
      payload.ctidTraderAccountId !== undefined &&
      int(payload.ctidTraderAccountId) === this.accountId &&
      payload.orderId === undefined &&
      payload.order === undefined &&
      typeof payload.errorCode === "string" &&
      definitiveValidationCodes.has(payload.errorCode) &&
      (type !== 2126 || enumIs(payload.executionType, "ORDER_REJECTED", 7));
    clearTimeout(pending.timer);
    this.pending.delete(id);
    if (definitiveRejection) {
      pending.reject(new CTraderValidationRejection());
    } else if (type === pending.expected) pending.resolve(payload);
    else pending.reject(new Error("cTrader request rejected or unavailable."));
  }
  waitQuotes(symbolIds: number[], now: () => Date) {
    return new Promise<Map<number, SpotQuote>>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        this.quoteListeners.delete(check);
      };
      const check = () => {
        if (this.ended) {
          cleanup();
          reject(new Error("cTrader disconnected."));
          return;
        }
        const current = now().getTime();
        const result = new Map<number, SpotQuote>();
        for (const id of symbolIds) {
          const q = this.spots.get(id);
          if (
            !q ||
            !q.bid ||
            !q.ask ||
            [q.bidTime, q.askTime].some(
              (t) => current - t > 60_000 || current - t < -5_000,
            )
          )
            return;
          result.set(id, { ...q });
        }
        cleanup();
        resolve(result);
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error("Fresh cTrader quotes unavailable."));
      }, 12_000);
      this.quoteListeners.add(check);
      check();
    });
  }
  close() {
    if (this.ended) return;
    this.ended = true;
    clearInterval(this.heartbeat);
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("cTrader demo disconnected."));
    }
    this.pending.clear();
    for (const notify of this.quoteListeners) notify();
    try {
      this.socket.close();
    } catch {
      /* already closed */
    }
  }
}
