import { auth } from "@modelcontextprotocol/sdk/client/auth.js";
import { chmod, rename, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import {
  callSettleUpTool,
  findSettleUpTool,
  settleUpOAuth,
  settleUpRedirect,
  withSettleUpMcp,
} from "../src/chatbot/settle-up/client";
import { settleUpMcpSettings } from "../src/chatbot/settle-up/settings";

async function main() {
  const settings = settleUpMcpSettings(process.env);
  if (!settings)
    throw new Error(
      "Choose live or sandbox for MINISAGO_SETTLE_UP_MCP_ENVIRONMENT.",
    );

  const pending = {
    ...settings,
    credentialsPath: `${settings.credentialsPath}.${randomUUID()}.pending`,
  };
  const callback = Promise.withResolvers<string | undefined>();
  let consent: URL | undefined;
  const provider = settleUpOAuth(pending, (url) => {
    consent = url;
  });
  const redirect = new URL(settleUpRedirect);
  const local = Bun.serve({
    hostname: "127.0.0.1",
    port: Number(redirect.port),
    fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/" && consent) return Response.redirect(consent);
      if (url.pathname !== redirect.pathname)
        return new Response("Not found", { status: 404 });
      if (url.searchParams.get("state") !== provider.state())
        return new Response("Invalid state", { status: 400 });
      callback.resolve(url.searchParams.get("code") ?? undefined);
      return new Response(
        "Settle Up sign-in returned. Check the MiniSago setup terminal.",
      );
    },
  });
  const scope = provider.clientMetadata.scope;
  const timer = setTimeout(() => callback.resolve(undefined), 10 * 60_000);
  try {
    const options = {
      serverUrl: settings.url,
      scope,
      fetchFn: (input: string | URL | Request, init?: RequestInit) =>
        fetch(input, {
          ...init,
          signal: AbortSignal.any([
            AbortSignal.timeout(20_000),
            ...(init?.signal ? [init.signal] : []),
          ]),
        }),
    };
    const start = await auth(provider, options);
    if (start !== "REDIRECT" || !consent)
      throw new Error("Settle Up did not start OAuth.");
    console.log(
      `Open ${redirect.origin}/ in a browser and approve the requested Settle Up access.`,
    );
    const authorizationCode = await callback.promise;
    if (
      !authorizationCode ||
      (await auth(provider, { ...options, authorizationCode })) !== "AUTHORIZED"
    )
      throw new Error("Authorization was declined or expired.");
    const tokens = provider.tokens();
    if (!tokens?.refresh_token)
      throw new Error("Settle Up did not issue a refresh token.");
    const granted = tokens.scope?.split(/\s+/u);
    if (granted && !granted.includes("settleup.read"))
      throw new Error("Settle Up read access is required.");
    if (granted && settings.writeEnabled && !granted.includes("settleup.write"))
      throw new Error(
        "Write access was requested but not granted. Disable writes to connect read-only.",
      );
    if (granted && !settings.writeEnabled && granted.includes("settleup.write"))
      throw new Error("Settle Up returned unexpected write access.");

    await withSettleUpMcp(pending, async (client) => {
      const { tools } = await client.listTools(undefined, { timeout: 20_000 });
      if (!tools.some((tool) => tool.name === "get_group"))
        throw new Error("Settle Up did not expose the expected group tool.");
      if (settings.groupId) {
        const tool = await findSettleUpTool(client, "get_group");
        await callSettleUpTool(client, tool, settings.groupId, {});
      }
    });
    await chmod(pending.credentialsPath, 0o600);
    await rename(pending.credentialsPath, settings.credentialsPath);
    console.log(
      "Settle Up connected. The OAuth grant is stored in the configured private credential file.",
    );
  } finally {
    clearTimeout(timer);
    local.stop(true);
    await rm(pending.credentialsPath, { force: true });
  }
}

try {
  await main();
} catch {
  console.error(
    "Settle Up authorization did not complete. Check the environment, loopback port, requested scope, group access and consent.",
  );
  process.exitCode = 1;
}
