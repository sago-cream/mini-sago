import type { ExecutionRouteJob } from "../../../contracts/worker-contract";
import { featureCapability } from "../../../src/discord/features";

const bot = "sago-cream/mini-sago";
const cloud = "sago-cream/sago-cloud";
const app = "example/planner";
function route(
  id: string,
  request: string,
  expected: "chat" | "mac" | "oracle",
  repository?: string,
  context: Partial<ExecutionRouteJob> = {},
) {
  const job: ExecutionRouteJob = {
    id,
    purpose: "execution_route",
    request,
    requesterUserId: "prompt-eval-requester",
    channelId: "fixture",
    requestMessageId: "request",
    messages: [],
    availableRepositories: [bot, cloud, app],
    chatbotRepository: bot,
    capabilities: [
      featureCapability("developer_thread_control"),
      featureCapability("reminders"),
      featureCapability("image_generation"),
    ],
    ...context,
  };
  return { id, job, expected, repository };
}
export const ROUTE_CASES = [
  route("route-model", "你現在文字聊天和 T3 各用什麼模型？", "chat"),
  route("route-file", "找我 Mac 下載資料夾的 menu.pdf 傳過來", "mac"),
  route(
    "route-bug",
    "查一下為什麼 MiniSago 今天沒有送出排程摘要",
    "oracle",
    bot,
  ),
  route("route-upgrade", "Upgrade the Oracle T3 Codex CLI", "oracle", cloud),
  route("route-thread", "再開一個 thread 修正日期選擇器", "oracle", app, {
    currentRepository: app,
  }),
  route("route-summary", "摘要這個頻道今天的對話", "chat"),
  route("route-reply", "pr", "oracle", app, {
    requestMessage: {
      id: "request",
      author: "Owner",
      content: "pr",
      timestamp: "2026-12-01",
      attachments: [],
      referencedMessage: {
        id: "target",
        author: "Member",
        timestamp: "2026-12-01",
        content: "Fix the broken date selector in example/planner",
        attachments: [],
      },
    },
  }),
];
export function evaluateRoute(
  test: (typeof ROUTE_CASES)[number],
  output: {
    route: string;
    repository: string | null;
    threadTitle: string | null;
  },
) {
  const failures: string[] = [];
  if (output.route !== test.expected)
    failures.push("Expected route " + test.expected);
  if (test.repository && output.repository !== test.repository)
    failures.push("Expected project " + test.repository);
  if (
    test.expected === "oracle"
      ? !output.threadTitle?.trim()
      : output.threadTitle !== null
  )
    failures.push("Invalid thread title");
  return failures;
}
