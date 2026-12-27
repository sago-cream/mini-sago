import { parseExecutionRoute } from "../../src/chatbot/chatbot-routing";

export function scoreOpenAI(
  content: string,
  expectedRoute: "chat" | "mac" | "oracle",
  availableRepositories: string[] | undefined,
  expectedRepository: string | null | undefined,
) {
  const decision = parseExecutionRoute(content, availableRepositories);
  const rawDecision = JSON.parse(content);
  // An explicit null expectation means no advertised project matches.
  // The parser also drops unknown names, so check the raw response.
  const repositoryCorrect = expectedRepository
    ? decision.repository === expectedRepository
    : (expectedRepository === null || !availableRepositories?.length) &&
      rawDecision?.repository === null;
  return {
    decision,
    rawDecision,
    correct:
      decision.route === expectedRoute &&
      (decision.route !== "oracle" || repositoryCorrect),
  };
}
