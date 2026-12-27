import { parseExecutionRoute } from "../../src/chatbot/chatbot-routing";

export function scoreOpenAI(
  content: string,
  expectedRoute: "chat" | "mac" | "oracle",
  availableRepositories: string[] | undefined,
  expectedRepository: string | undefined,
) {
  const decision = parseExecutionRoute(content, availableRepositories);
  const rawDecision = JSON.parse(content);
  // The parser drops both unknown names and null. Only explicit null
  // satisfies the worker prompt when no repositories were advertised.
  const repositoryCorrect = expectedRepository
    ? decision.repository === expectedRepository
    : !availableRepositories?.length && rawDecision?.repository === null;
  return {
    decision,
    rawDecision,
    correct:
      decision.route === expectedRoute &&
      (decision.route !== "oracle" || repositoryCorrect),
  };
}
