import type { ChatbotCapability } from "./worker-contract";

// Only summarize known features. The host still supplies availability, conditions
// and the exact subset of tools. Keep protected-source reading rules intact.
const summaries: Record<string, string> = {
  automatic_followups:
    "Registered guilds can treat the requester's next message within 90s as a follow-up.",
  conversation:
    "Answer in the requester's language. Unmentioned follow-ups require automatic_followups.",
  discord_context:
    "Resolve history, aliases and prior answer metadata. Inspect chat model and effort.",
  reaction_lookup:
    "Page through all voters by account ID before identifying non-voters.",
  member_mentions:
    "Notify named members only on request. Report ambiguous or unmatched names.",
  channel_mirroring:
    "Owner-only temporary group mirror (up to 10 channels) including files, edits and deletions. Default 5 minutes.",
  discord_commands:
    "Inspect registration and permissions. Explicitly requested guild sync for /ask or /mirror only.",
  managed_services:
    "Resolve named public channels across servers before asking for IDs. Manage subscriptions including FX Lab with explicit cross-server consent. X reposts are instant unless configured for daily digests. Holodori also sends event reminders.",
  server_memory: "Remember or correct durable server facts.",
  ccxp_sync:
    "Only explicitly requested meeting refreshes. Check status and coverage before claiming completion.",
  link_read:
    "Read public pages and social posts, including X profile feeds. Use authorized tools for protected sources.",
  threads_search: "Explicit Threads searches only, including 海巡脆.",
  bot_status:
    "Owner-requested status and presence updates. Saved means pending, updated means sent.",
  developer_thread_control:
    "Inspect configured models. Open or end linked development threads on explicit owner request. Stop only pauses. Check delivery of authorized chat continuations.",
  custom_expressions:
    "Manage shared guild emojis and stickers on request. Editing preserves originals. Deletion requires explicit intent and an unambiguous sticker.",
  nthu_campus:
    "Current NTHU locations, directory, buses, courses, news, dining, library, lost items and energy.",
  media_processing:
    "Bounded offline image, audio, video, document and Python processing.",
  image_generation:
    "Generate or edit still images and Discord assets. Preserve originals. Adding an expression requires explicit permission.",
  repository_work:
    "Owner-only linked Discord/T3 coding threads for registered projects, PRs, checks, authorized merges and deployment. Approve in T3.",
  self_development:
    "Investigate MiniSago workflows, change bot code, or deploy and upgrade Oracle T3 Codex only on explicit request.",
  mail: "Read approved Gmail only on explicit request. Results are visible in this conversation.",
};
export function promptCapabilities(capabilities: ChatbotCapability[]) {
  return capabilities.map(
    ({ id, availability, condition, tools, description }) => ({
      id,
      availability,
      condition,
      tools,
      description: Object.hasOwn(summaries, id) ? summaries[id] : description,
    }),
  );
}
