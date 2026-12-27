import { MarketClosedError } from "./cli-market";
import { chmodSync } from "node:fs";
import {
  cliRequest,
  operate,
  CliDemoClient,
  type CliRequest,
} from "./cli-broker";
import { identity, fingerprint, type CliIdentity } from "./cli-session";

function serveCli(socket: string, id: CliIdentity) {
  let busy = false;
  const server = Bun.serve({
    unix: socket,
    maxRequestBodySize: 8192,
    async fetch(req, server) {
      server.timeout(req, 65);
      if (
        req.method === "GET" &&
        new URL(req.url).pathname === "/health" &&
        req.headers.get("x-fx-account") === fingerprint(id)
      )
        return Response.json({ protocol: 1 });
      if (busy || req.method !== "POST")
        return new Response(null, { status: 409 });
      busy = true;
      let operation = "validation";
      try {
        const input = cliRequest.parse(await req.json());
        if (req.headers.get("x-fx-account") !== fingerprint(id))
          throw Error("Account mismatch");
        operation = input.op;
        return Response.json(await operate(id, input));
      } catch (error) {
        if (error instanceof MarketClosedError && operation === "snapshot") {
          console.info("FX Lab CLI market closed.");
          return new Response(null, {
            status: 503,
            headers: { "x-fx-status": "market-closed" },
          });
        }
        const category =
          error instanceof Error &&
          [
            "Account mismatch",
            "Wrong account",
            "Demo identity mismatch",
            "Invalid CLI symbol",
            "Unexpected CLI exposure",
            "Account or pricing unavailable",
            "CLI ended before reply",
            "Unexpected CLI output",
          ].includes(error.message)
            ? error.message
            : error instanceof Error && error.name === "ZodError"
              ? "schema"
              : "transport";
        console.warn("FX Lab CLI operation failed", { operation, category });
        return new Response(null, { status: 503 });
      } finally {
        busy = false;
      }
    },
  });
  chmodSync(socket, 0o600);
  return server;
}
export function cliClient(socket: string, id = identity()) {
  return new CliDemoClient(id, async (request: CliRequest) => {
    const response = await fetch("http://localhost/", {
      unix: socket,
      method: "POST",
      headers: { "x-fx-account": fingerprint(id) },
      body: JSON.stringify(request),
      signal: AbortSignal.timeout(62000),
      redirect: "error",
    });
    if (response.status === 409 && request.op === "submit")
      return { submitted: false };
    if (
      request.op === "snapshot" &&
      response.status === 503 &&
      response.headers.get("x-fx-status") === "market-closed"
    )
      throw new MarketClosedError();
    if (!response.ok) throw Error("FX Lab CLI unavailable");
    return response.json();
  });
}
if (import.meta.main) {
  const socket = process.env.MINISAGO_FX_LAB_CTRADER_SOCKET;
  if (!socket) throw Error("Missing CLI socket path");
  if (process.argv.includes("--health")) {
    const response = await fetch("http://localhost/health", {
      unix: socket,
      headers: { "x-fx-account": fingerprint(identity()) },
      signal: AbortSignal.timeout(3000),
      redirect: "error",
    });
    if (
      !response.ok ||
      ((await response.json()) as { protocol?: number }).protocol !== 1
    )
      throw Error("FX CLI protocol unavailable");
  } else if (process.argv.includes("--check")) {
    const { snapshot } = await cliClient(socket).snapshot(
      undefined,
      () => new Date(),
    );
    if (
      snapshot.balance !== 10000 ||
      snapshot.nav !== 10000 ||
      snapshot.grossUsd !== 0
    )
      throw Error("Expected flat USD 10,000 demo");
    console.log(
      "Spotware USD 10,000 demo verified. Minimum notionals:",
      snapshot.minNotionalUsd,
    );
  } else serveCli(socket, identity());
}
