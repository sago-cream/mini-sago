import {
  canManageMessages,
  type DiscordMessage,
  type DiscordRequest,
} from "./chatbot-context";
import { isChannelQuietRequest } from "../discord/channel-quiet";

// Only explicit corrections may replace a running request. Once a write starts,
// the original cannot be replayed, even if its outcome is unknown.
export class ActiveTurn {
  controller = new AbortController();
  committed = false;
  compact = false;
  detached = false;
  corrections: string[] = [];
  constructor(
    readonly requester: string,
    readonly messageId: string,
  ) {}
  get signal() {
    return this.controller.signal;
  }
  beginAction() {
    if (this.signal.aborted) return false;
    this.committed = true;
    return true;
  }
  async waitFor<T>(dispatch: { result: Promise<T>; cancel: () => boolean }) {
    const cancel = () => dispatch.cancel();
    if (this.signal.aborted) cancel();
    else this.signal.addEventListener("abort", cancel, { once: true });
    try {
      return await dispatch.result;
    } finally {
      this.signal.removeEventListener("abort", cancel);
    }
  }
}

export class ActiveTurns {
  private turns = new Map<string, ActiveTurn>();
  bind(channel: string, turn: ActiveTurn) {
    this.turns.set(channel, turn);
  }
  finish(turn: ActiveTurn) {
    for (const [channel, current] of this.turns)
      if (current === turn) this.turns.delete(channel);
  }
  async intercept(
    message: DiscordMessage,
    addressed: string | null,
    owner: string,
    request: DiscordRequest,
  ) {
    const turn = this.turns.get(message.channel_id);
    const author = message.author;
    if (
      !turn ||
      turn.detached ||
      !author?.id ||
      author.bot ||
      message.webhook_id
    )
      return false;
    const same = author.id === turn.requester;
    const direct =
      addressed !== null || message.referenced_message?.id === turn.messageId;
    const text = (addressed ?? message.content ?? "").trim();
    if (
      !direct &&
      (!same || message.mentions?.length || message.referenced_message)
    )
      return false;
    if (
      /^(?:請|先)?(?:不要洗頻|別洗頻|不要刷屏|stop flooding)[！!。.]?$/iu.test(
        text,
      )
    ) {
      turn.compact = true;
      return true;
    }
    const quiet = direct && !text.includes("\n") && isChannelQuietRequest(text);
    if (
      /^(?:算了|取消|停下來|停止|先停|不用了|stop|cancel|never mind|nevermind)[!！。.]*$/iu.test(
        text,
      ) ||
      quiet
    ) {
      if (
        !same &&
        author.id !== owner &&
        !(await canManageMessages(message, request))
      )
        return true;
      if (this.turns.get(message.channel_id) === turn && !turn.detached) {
        turn.corrections = [];
        turn.controller.abort();
      }
      // Preserve the existing duration and permission handling for quiet mode.
      return !quiet;
    }
    if (
      same &&
      !turn.committed &&
      !message.attachments?.length &&
      /^(?:更正[：:，,\s]|改成|我說錯了|啊[，,\s]*是|correction:|i meant\s|actually[, ])/iu.test(
        text,
      )
    ) {
      if (turn.signal.aborted && !turn.corrections.length) return false;
      turn.corrections.push(text);
      turn.controller.abort();
      return true;
    }
    return false;
  }
}
