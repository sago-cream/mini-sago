import { readFile, rename, writeFile } from "node:fs/promises";
import { parseEnv } from "node:util";
import { CcxpSource } from "./source";

if (import.meta.main) {
  try {
    const dir = process.env.CCXP_STATE_DIR;
    const path = process.env.CCXP_CREDENTIALS_FILE;
    if (!dir || !path) throw new Error();
    const env = parseEnv(await readFile(path, "utf8"));
    if (!env.CCXP_ACCOUNT || !env.CCXP_PASSWORD) throw new Error();
    const control = JSON.parse(await readFile(`${dir}/control.json`, "utf8"));
    await CcxpSource.signIn(dir, {
      account: env.CCXP_ACCOUNT,
      password: env.CCXP_PASSWORD,
    });
    // Use the normal poll to resume only after a verified meeting listing.
    await writeFile(
      `${dir}/control.json.tmp`,
      JSON.stringify({ ...control, nextRunAt: 0 }),
      { mode: 0o600 },
    );
    await rename(`${dir}/control.json.tmp`, `${dir}/control.json`);
    console.log(
      "Meeting access verified. The next poll will refresh the index.",
    );
  } catch {
    console.error("CCXP sign-in was closed or access could not be verified.");
    process.exitCode = 1;
  }
}
