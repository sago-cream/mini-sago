import { chmodSync } from "node:fs";
import {
  cliRequest,
  operate,
  CliDemoClient,
  type CliRequest,
} from "./cli-broker";
import { identity, fingerprint, type CliIdentity } from "./cli-session";

export function serveCli(socket: string, id: CliIdentity) {
  let busy = false;
  const server = Bun.serve({
    unix: socket,
    maxRequestBodySize: 8192,
    async fetch(req, server) {
      server.timeout(req, 65);
      if (busy || req.method !== "POST")
        return new Response(null, { status: 409 });
      busy = true;
      try {
        const input = cliRequest.parse(await req.json());
        if (req.headers.get("x-fx-account") !== fingerprint(id))
          throw Error("Account mismatch");
        return Response.json(await operate(id, input));
      } catch {
        console.warn("FX Lab CLI operation failed");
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
    if (!response.ok) throw Error("FX Lab CLI unavailable");
    return response.json();
  });
}
if (import.meta.main) {
  const socket = process.env.MINISAGO_FX_LAB_CTRADER_SOCKET;
  if (!socket) throw Error("Missing CLI socket path");
  if (process.argv.includes("--check")) {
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
