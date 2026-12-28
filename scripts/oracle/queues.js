// Evaluated inside the core container. Never return message text or IDs.
const queues = {};
for (const name of [
  "x-post-hololive-dreams",
  "x-post",
  "x-post-thsottiaux-additional",
  "gamer-forum",
]) {
  try {
    const state = await Bun.file(`/app/state/${name}-state.json`).json();
    const posts = state.pendingPosts ?? [];
    queues[name] = {
      lastCheckedAt: new Date(state.lastCheckedAt).toJSON(),
      pending: posts.length + (state.pendingReposts?.length ?? 0),
      oldestDate: posts
        .map((post) => post.dateKey)
        .filter((date) => /^\d{4}-\d\d-\d\d$/.test(date))
        .sort()[0],
      awaitingEventAnalysis:
        name === "x-post-hololive-dreams"
          ? posts.filter((post) => !post.eventsAnalyzed).length
          : undefined,
      digestInProgress: Boolean(state.digest),
    };
  } catch {
    queues[name] = null;
  }
}
console.log(JSON.stringify(queues));
