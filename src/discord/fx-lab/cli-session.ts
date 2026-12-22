import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { statSync } from "node:fs";
import { z } from "zod";

export const cliIdentity = z.object({
  login: z.number().int().positive().safe(),
  traderId: z.number().int().positive().safe(),
});
export type CliIdentity = z.infer<typeof cliIdentity>;
export function identity(env = process.env) {
  return cliIdentity.parse({
    login: Number(env.MINISAGO_FX_LAB_CTRADER_LOGIN),
    traderId: Number(env.MINISAGO_FX_LAB_CTRADER_ACCOUNT_ID),
  });
}
const accountSchema = z.object({
  traderLogin: z.number(),
  traderId: z.number(),
  brokerName: z.literal("Spotware"),
  environment: z.literal("demo"),
  depositCurrency: z.literal("USD"),
  leverage: z.literal(1),
  accountType: z.literal("Hedged"),
  accountStatus: z.literal("Active"),
  accessRights: z.literal("FullAccess"),
  isLimitedRisk: z.literal(false),
  isCurrent: z.literal(true),
});
export function verifyDemo(result: unknown, id: CliIdentity) {
  const { accounts } = z
    .object({
      accounts: z.array(
        z
          .object({ isCurrent: z.boolean(), traderLogin: z.number() })
          .passthrough(),
      ),
    })
    .parse(result);
  const selected = accounts.filter(
    (a) => a.isCurrent || a.traderLogin === id.login,
  );
  const account = accountSchema.parse(selected[0]);
  if (
    selected.length !== 1 ||
    account.traderLogin !== id.login ||
    account.traderId !== id.traderId
  )
    throw Error("Demo identity mismatch");
}
export type CliCommand = (line: string) => Promise<unknown>;
// Each operation gets a short-lived CLI process. Verify the selected account
// before accepting any commands, including on retries and reconciliation.
export async function session<T>(
  id: CliIdentity,
  run: (command: CliCommand) => Promise<T>,
  label?: string,
) {
  const ctid = process.env.MINISAGO_FX_LAB_CTRADER_CTID;
  const file = process.env.MINISAGO_FX_LAB_CTRADER_PASSWORD_FILE;
  if (!ctid || !file || !statSync(file).isFile() || statSync(file).mode & 0o077)
    throw Error("Private CLI credentials required");
  const child = spawn(
    "ctrader-cli",
    [
      "--ctid=" + ctid,
      "--pwd-file=" + file,
      "--broker=Spotware",
      "--account=" + id.login,
      "--volume-type=units",
      ...(label ? ["--market-range=1", "--label=" + label] : []),
    ],
    {
      stdio: ["pipe", "pipe", "ignore"],
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        LANG: "C.UTF-8",
        DOTNET_CLI_TELEMETRY_OPTOUT: "1",
      },
    },
  );
  const timer = setTimeout(() => child.kill("SIGKILL"), 55000);
  const lines = createInterface({ input: child.stdout })[
    Symbol.asyncIterator
  ]();
  let failed = false;
  child.once("error", () => {
    failed = true;
    child.stdout.destroy();
  });
  child.stdin.on("error", () => {
    failed = true;
    child.kill();
  });
  const command: CliCommand = async (line) => {
    if (failed || /[\r\n]/.test(line)) throw Error("Invalid CLI session");
    child.stdin.write(line + "\n");
    let json = "",
      size = 0;
    while (true) {
      const next = await lines.next();
      if (next.done || failed) throw Error("CLI ended before reply");
      const part = next.value;
      size += part.length + 1;
      if (size > 2_000_000 || /^(Warning|Error):/i.test(part))
        throw Error("Unexpected CLI output");
      if (!json && part !== "{") continue;
      json += part + "\n";
      if (part === "}") return JSON.parse(json);
    }
  };
  try {
    verifyDemo(await command("accounts"), id);
    return await run(command);
  } finally {
    clearTimeout(timer);
    child.stdin.end();
    child.kill("SIGKILL");
  }
}

export const fingerprint = (id: CliIdentity) =>
  createHash("sha256")
    .update("ctrader-demo:" + id.traderId)
    .digest("hex");
