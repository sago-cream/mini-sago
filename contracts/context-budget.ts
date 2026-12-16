import type { ChatbotMessage } from "./worker-contract";

export const CHATBOT_CONTEXT_BUDGETS = {
  currentRequestCharacters: 12_000,
  messageCharacters: 4_000,
  initialMessagesCharacters: 32_000,
  extractedAttachmentsCharacters: 24_000,
  capabilitiesCharacters: 8_000,
  availableToolsCharacters: 8_000,
  ignoredAttachmentsCharacters: 2_000,
  initialContextCharacters: 64_000,
  resolvedContextCharacters: 48_000,
} as const;

export type ContextOmission = {
  section: string;
  omittedItems: number;
  omittedCharacters: number;
  reason: "item_limit" | "section_budget" | "total_budget" | "unavailable";
  messageId?: string;
};

export function truncateContextText(value: string, maximum: number) {
  if (value.length <= maximum) return value;
  if (maximum <= 0) return "";
  return `${value.slice(0, Math.max(0, maximum - 1))}\u2026`;
}

function boundedMessage(
  message: ChatbotMessage,
  maximum: number,
): { message: ChatbotMessage; omissions: ContextOmission[] } {
  const omissions: ContextOmission[] = [...(message.contextOmissions ?? [])];
  const content = truncateContextText(message.content, maximum);
  if (content.length < message.content.length)
    omissions.push({
      section: "message_content",
      messageId: message.id,
      omittedItems: 0,
      omittedCharacters: message.content.length - content.length,
      reason: "item_limit",
    });
  const reply = message.referencedMessage
    ? boundedMessage(
        message.referencedMessage,
        CHATBOT_CONTEXT_BUDGETS.messageCharacters,
      )
    : undefined;
  if (reply) omissions.push(...reply.omissions);
  const { contextOmissions: _omissions, ...fields } = message;
  return {
    message: { ...fields, content, referencedMessage: reply?.message },
    omissions,
  };
}

export function budgetMessages(
  messages: ChatbotMessage[],
  maximum: number = CHATBOT_CONTEXT_BUDGETS.initialMessagesCharacters,
  section = "discord_messages",
) {
  const kept: ChatbotMessage[] = [];
  const omissions: ContextOmission[] = [];
  let used = 2;
  let omittedCharacters = 0;

  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!;
    // Even unescaped, the bounded content alone would exhaust the budget.
    // Still consider older short messages and count the complete skipped input.
    const contentLength = Math.min(
      message.content.length,
      CHATBOT_CONTEXT_BUDGETS.messageCharacters,
    );
    if (contentLength > maximum - used) {
      omittedCharacters += JSON.stringify(message).length;
      continue;
    }
    const bounded = boundedMessage(
      message,
      CHATBOT_CONTEXT_BUDGETS.messageCharacters,
    );
    const size =
      JSON.stringify(bounded.message).length +
      (kept.length ? 1 : 0) +
      (bounded.omissions.length ? JSON.stringify(bounded.omissions).length : 0);
    if (used + size <= maximum) {
      kept.push(bounded.message);
      used += size;
      omissions.push(...bounded.omissions);
    } else {
      omittedCharacters += JSON.stringify(message).length;
    }
  }
  if (kept.length !== messages.length)
    omissions.push({
      section,
      omittedItems: messages.length - kept.length,
      omittedCharacters,
      reason: "section_budget",
    });
  return { messages: kept.reverse(), omissions };
}

/** Prepare the same bounded message context for routing, answers and T3 delivery. */
export function prepareMessageContext(
  job: {
    request: string;
    requestMessage?: ChatbotMessage;
    messages: ChatbotMessage[];
  },
  historyBudget?: number,
) {
  const request = truncateContextText(
    job.request,
    CHATBOT_CONTEXT_BUDGETS.currentRequestCharacters,
  );
  const current =
    job.requestMessage &&
    boundedMessage(
      job.requestMessage,
      CHATBOT_CONTEXT_BUDGETS.currentRequestCharacters,
    );
  const history = budgetMessages(job.messages, historyBudget);
  const omissions: ContextOmission[] = [
    ...(current?.omissions ?? []),
    ...history.omissions,
  ];
  if (request.length < job.request.length)
    omissions.push({
      section: "current_request",
      omittedItems: 0,
      omittedCharacters: job.request.length - request.length,
      reason: "item_limit",
    });
  return {
    request,
    requestMessage: current?.message,
    messages: history.messages,
    omissions,
  };
}

export function budgetTextItems(
  section: string,
  items: string[],
  maximum: number,
) {
  const kept: string[] = [];
  let used = 0;
  let omittedCharacters = 0;

  for (const item of items) {
    const remaining = maximum - used;
    if (remaining <= 0) {
      omittedCharacters += item.length;
      continue;
    }
    const bounded = truncateContextText(item, remaining);
    kept.push(bounded);
    used += bounded.length;
    if (bounded.length < item.length)
      omittedCharacters += item.length - bounded.length;
  }

  return {
    items: kept,
    omission:
      omittedCharacters === 0
        ? undefined
        : {
            section,
            omittedItems: items.length - kept.length,
            omittedCharacters,
            reason: "section_budget" as const,
          },
  };
}

export function budgetJsonItems<T>(
  section: string,
  items: T[],
  maximum: number,
) {
  const kept: T[] = [];
  let used = 2;
  let omittedCharacters = 0;

  for (const item of items) {
    const length = JSON.stringify(item).length;
    const size = length + (kept.length ? 1 : 0);
    if (used + size <= maximum) {
      kept.push(item);
      used += size;
    } else {
      omittedCharacters += length;
    }
  }

  return {
    items: kept,
    omission:
      kept.length === items.length
        ? undefined
        : {
            section,
            omittedItems: items.length - kept.length,
            omittedCharacters,
            reason: "section_budget" as const,
          },
  };
}
