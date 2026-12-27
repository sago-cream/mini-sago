import { expect, spyOn, test } from "bun:test";
import { VoiceDebugState } from "./state";

test("closing a session clears only its live queue depth", () => {
  const clock = spyOn(Date, "now").mockReturnValue(1000);
  try {
    const state = new VoiceDebugState(() => true);
    const session = state.session("guild", "voice");
    const other = state.session("other", "voice");
    const depth = (id: string) =>
      state.snapshot().sessions.find((item) => item.id === id)?.queueDepth;

    session.trace("utterance.queued", { queueDepth: 3 });
    other.trace("utterance.queued", { queueDepth: 2 });
    session.setStop(() => session.trace("turn.cancel"));
    expect(state.stop(session.id)).toBe(true);
    expect(depth(session.id)).toBe(3);

    session.trace("session.close");
    expect(depth(session.id)).toBe(0);
    expect(state.stop(session.id)).toBe(false);

    clock.mockReturnValue(2000);
    const restarted = state.session("guild", "voice");
    restarted.trace("utterance.queued", { queueDepth: 1 });
    session.trace("whisper.finish");
    expect(depth(session.id)).toBe(0);
    expect(depth(restarted.id)).toBe(1);
    expect(depth(other.id)).toBe(2);
    expect(
      state
        .snapshot()
        .events.find(
          (event) =>
            event.sessionId === session.id && event.type === "utterance.queued",
        )?.queueDepth,
    ).toBe(3);
  } finally {
    clock.mockRestore();
  }
});
