import { z } from "zod";

const group = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u);

export function settleUpGuildIds(environment: NodeJS.ProcessEnv) {
  return [
    ...new Set(
      (environment.MINISAGO_SETTLE_UP_GUILD_IDS ?? "")
        .split(",")
        .map((id) => id.trim())
        .filter((id) => /^\d{17,20}$/u.test(id)),
    ),
  ];
}

export function settleUpMcpSettings(environment: NodeJS.ProcessEnv) {
  const target = environment.MINISAGO_SETTLE_UP_MCP_ENVIRONMENT ?? "live";
  if (target !== "live" && target !== "sandbox") return undefined;
  return {
    url:
      target === "live"
        ? "https://mcp.settleup.app/mcp"
        : "https://settle-up-sandbox-mcp.web.app/mcp",
    credentialsPath:
      environment.MINISAGO_SETTLE_UP_MCP_CREDENTIALS_PATH?.trim() ||
      (environment.NODE_ENV === "production"
        ? `/app/state/settle-up/${target}-oauth.json`
        : `.data/settle-up/${target}-oauth.json`),
    groupId: group.safeParse(environment.MINISAGO_SETTLE_UP_GROUP_ID?.trim())
      .data,
    writeEnabled: environment.MINISAGO_SETTLE_UP_MCP_WRITE_ENABLED === "true",
  };
}

export type SettleUpMcpSettings = NonNullable<
  ReturnType<typeof settleUpMcpSettings>
>;
