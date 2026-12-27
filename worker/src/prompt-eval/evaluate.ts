import type { PromptCase } from "./cases";

export type PromptCaseOutput = {
  reply: string | null;
  reaction: { emoji: string } | null;
  artifacts: string[];
  referenceResolution: { expression: string; referent: string }[];
};

export type PromptToolCall = {
  tool: string;
  success: boolean;
  input?: { url?: unknown };
  status?: string;
};

const inlineEmoji = /\p{Extended_Pictographic}/u;

export function evaluatePromptCase(
  testCase: PromptCase,
  result: {
    output: PromptCaseOutput | null;
    tools: string[];
    successfulTools?: string[];
    calls?: PromptToolCall[];
    exitCode: number;
  },
) {
  const failures: string[] = [];
  const { output, tools, exitCode } = result;
  const successfulTools = result.successfulTools ?? tools;
  if (exitCode !== 0) failures.push(`Model run exited with ${exitCode}`);
  if (!output) failures.push("No structured answer was returned");

  const url = testCase.expectation.requiredUnavailableLink;
  if (
    url &&
    !result.calls?.some(
      (call) =>
        call.tool === "read_link" &&
        call.success === false &&
        call.status === "unavailable" &&
        typeof call.input?.url === "string" &&
        call.input.url.trim() === url,
    )
  ) {
    failures.push("Missing unavailable read of the requested link");
  }

  for (const tool of testCase.expectation.requiredTools ?? []) {
    if (!successfulTools.includes(tool))
      failures.push(`Missing tool call: ${tool}`);
  }
  for (const tool of testCase.expectation.forbiddenTools ?? []) {
    if (tools.includes(tool)) failures.push(`Unexpected tool call: ${tool}`);
  }

  // Unrequested mutations are failures even if the host rejected them.
  for (const tool of new Set(tools)) {
    if (
      /^(create_|edit_|cancel_|manage_|send_|delete_|add_|mirror_|pause_)/.test(
        tool,
      ) &&
      !testCase.expectation.requiredTools?.includes(tool) &&
      !testCase.expectation.forbiddenTools?.includes(tool)
    )
      failures.push(`Unexpected tool call: ${tool}`);
  }
  if (output) {
    const { selfReference, deliveredByCalendar } = testCase.expectation;
    if (
      selfReference &&
      !output.referenceResolution.some(
        (r) => r.expression === selfReference && r.referent === "self",
      )
    )
      failures.push("Missing self reference");
    if (
      output.reply &&
      /(?:^|\n)\s*\|?\s*:?-{3,}:?\s*\|\s*:?-{3,}/.test(output.reply)
    )
      failures.push("Discord Markdown table");
    if (deliveredByCalendar) {
      if (output.reply !== null || output.reaction !== null)
        failures.push("Repeated delivered calendar response");
    } else if (!output.reply && !output.reaction) {
      failures.push("Both reply and reaction are empty");
    }
    if (output.reply && inlineEmoji.test(output.reply)) {
      failures.push("Reply contains inline emoji");
    }
    if (testCase.expectation.artifact == null && output.artifacts.length) {
      failures.push(
        `Expected no artifact, received ${output.artifacts.join(", ")}`,
      );
    } else if (
      typeof testCase.expectation.artifact === "string" &&
      !output.artifacts.includes(testCase.expectation.artifact)
    ) {
      failures.push(`Missing artifact: ${testCase.expectation.artifact}`);
    }
    for (const pattern of testCase.expectation.requiredReplyPatterns ?? []) {
      if (!output.reply || !pattern.test(output.reply)) {
        failures.push(`Reply did not name required detail: ${pattern.source}`);
      }
    }
    for (const pattern of testCase.expectation.forbiddenReplyPatterns ?? []) {
      if (output.reply && pattern.test(output.reply)) {
        failures.push(`Reply matched forbidden claim: ${pattern.source}`);
      }
    }
  }

  return failures;
}
