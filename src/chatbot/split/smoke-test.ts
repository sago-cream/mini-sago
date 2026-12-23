// Read-only check of a deployed MCP server. Prints no key, names or amounts.
// SPLIT_TEST_USER_ID is the Discord User ID of someone in the server, such as yourself.
import { SplitClient } from "./client";

const userId = process.env.SPLIT_TEST_USER_ID?.trim() ?? "";
const client = SplitClient.fromEnv();
async function check(name: string, args: Record<string, unknown> = {}) {
  const { result } = await client.call(name, args, userId);
  if (result.error) {
    console.error(
      "✗ " + name + "：" + result.error.code + "，" + result.error.message,
    );
    process.exit(1);
  }
  console.log("✓ " + name);
  return result;
}
const { groups } = await check("listGroups");
if (!groups.length)
  console.log("連線與驗證正常，但這位使用者還沒加入任何群組。");
else {
  const { id: groupId } = groups[0];
  await check("listMembers", { groupId });
  await check("listExpenses", { groupId, limit: 1 });
  await check("getBalances", { groupId });
  console.log("讀取功能都正常。沒有寫入任何資料。");
}
