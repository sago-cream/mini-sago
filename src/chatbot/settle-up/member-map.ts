import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import {
  memberNames,
  normalizeMemberName,
  type GuildMemberResolver,
} from "../chatbot-context";
import { CHATBOT_CONTEXT_LIMITS } from "../context-limits";
import type { SettleUpWriteTool } from "./client";
import type { SettleUpMcpSettings } from "./settings";

type GroupSettings = SettleUpMcpSettings & { groupId: string };
const discordId = z.string().regex(/^\d{17,20}$/u);
const discordMention = /^<@!?(\d{17,20})>$/u;
const memberId = z.string().regex(/^[^.#$\[\]\/]{1,128}$/u);
const memberMap = z.object({
  serverUrl: z.string(),
  groupId: z.string(),
  bindings: z.record(discordId, memberId),
});
const groupSchema = z.object({
  id: z.string(),
  currency: z.string().optional(),
  myMemberId: z.string().optional(),
  members: z.array(
    z.object({ id: memberId, name: z.string(), active: z.boolean() }),
  ),
});

export const configureMemberMapSchema = z
  .object({
    action: z.enum(["lookup", "bind", "unbind"]),
    discord_user: z.union([discordId, z.string().regex(discordMention)]),
    settle_up_member_id: memberId.optional(),
  })
  .strict();

export const mentionedUserId = (value: string) =>
  discordMention.exec(value)?.[1];

function mapPath(settings: GroupSettings) {
  return `${settings.credentialsPath}.${settings.groupId}.members.json`;
}

export function readSettleUpMemberMap(settings: GroupSettings) {
  let contents: string;
  try {
    contents = readFileSync(mapPath(settings), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return {} as Record<string, string>;
    throw error;
  }
  const stored = memberMap.parse(JSON.parse(contents));
  if (stored.serverUrl !== settings.url || stored.groupId !== settings.groupId)
    throw new Error(
      "The Settle Up member map belongs to a different group or environment.",
    );
  return stored.bindings;
}

export function setSettleUpMemberBinding(
  settings: GroupSettings,
  userId: string,
  member: string | undefined,
) {
  const bindings = readSettleUpMemberMap(settings);
  const existing = bindings[userId];
  if (existing === member) return "complete";
  if (member && existing) return "already_bound";
  if (member) bindings[userId] = member;
  else delete bindings[userId];

  const path = mapPath(settings);
  const temporary = `${path}.${randomUUID()}.tmp`;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  try {
    writeFileSync(
      temporary,
      JSON.stringify({
        serverUrl: settings.url,
        groupId: settings.groupId,
        bindings,
      }),
      { mode: 0o600, flag: "wx" },
    );
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
  return "complete";
}

function parseGroup(settings: GroupSettings, data: unknown) {
  const result = groupSchema.safeParse(data);
  return result.success && result.data.id === settings.groupId
    ? result.data
    : undefined;
}

export function activeSettleUpMember(
  settings: GroupSettings,
  data: unknown,
  id: string,
) {
  return parseGroup(settings, data)?.members.find(
    (member) => member.id === id && member.active,
  );
}

type Group = NonNullable<ReturnType<typeof parseGroup>>;

function unlinkedMembers(group: Group, bindings: Record<string, string>) {
  const linked = new Set(Object.values(bindings));
  return group.members
    .filter((member) => member.active && !linked.has(member.id))
    .map(({ id, name }) => ({ id, name }));
}

export function listUnlinkedSettleUpMembers(
  settings: GroupSettings,
  data: unknown,
) {
  const group = parseGroup(settings, data);
  if (!group) throw new Error("Could not verify the Settle Up roster.");
  return unlinkedMembers(group, readSettleUpMemberMap(settings));
}

async function suggestMembers(
  group: Group,
  bindings: Record<string, string>,
  userIds: readonly string[],
  resolveDiscordMember: GuildMemberResolver,
) {
  const suggestions = new Map<string, string>();
  // Large splits still work through saved links or explicit roster selections.
  if (
    !userIds.length ||
    userIds.length > CHATBOT_CONTEXT_LIMITS.maximumMemberLookups
  )
    return suggestions;
  const linked = new Set(Object.values(bindings));
  const active = group.members.filter((member) => member.active);
  const matches = await Promise.all(
    userIds.map(async (userId) => {
      const discordMember = await resolveDiscordMember(userId).catch(
        () => undefined,
      );
      if (!discordMember || discordMember.user?.bot) return undefined;
      const names = new Set(
        memberNames(discordMember).map(normalizeMemberName),
      );
      names.delete("");
      const candidates = active.filter((member) =>
        names.has(normalizeMemberName(member.name)),
      );
      const candidate = candidates[0];
      if (candidates.length !== 1 || !candidate || linked.has(candidate.id))
        return undefined;
      return { userId, memberId: candidate.id };
    }),
  );
  const counts = new Map<string, number>();
  for (const match of matches) {
    if (match)
      counts.set(match.memberId, (counts.get(match.memberId) ?? 0) + 1);
  }
  for (const match of matches) {
    if (match && counts.get(match.memberId) === 1)
      suggestions.set(match.userId, match.memberId);
  }
  return suggestions;
}

export async function resolveSettleUpWriteMembers(
  settings: GroupSettings,
  requesterId: string,
  action: SettleUpWriteTool,
  input: Record<string, unknown>,
  groupData: unknown,
  resolveDiscordMember: GuildMemberResolver,
) {
  const args = { ...input };
  const previewArgs = { ...input };
  const usedBindings = new Map<string, string>();
  const suggestedBindings = new Map<string, string>();
  const unresolvedUsers = new Map<string, string>();
  const group = parseGroup(settings, groupData);
  const groupCurrency = group?.currency;
  if (action === "add_member")
    return {
      args,
      previewArgs,
      usedBindings,
      suggestedBindings,
      groupCurrency,
    };
  const members = new Map(group?.members.map((member) => [member.id, member]));
  const payerField = action === "add_expense" ? "paidBy" : "from";
  const fields = action === "add_expense" ? [payerField] : [payerField, "to"];
  const shares =
    action === "add_expense" && Array.isArray(input.split)
      ? (input.split as unknown[])
      : [];
  const shareMemberId = (share: unknown) =>
    share && typeof share === "object" && "memberId" in share
      ? share.memberId
      : undefined;
  const discordReference = (value: unknown) =>
    value === "requester"
      ? requesterId
      : typeof value === "string"
        ? mentionedUserId(value)
        : undefined;
  const references = new Set(
    [...fields.map((field) => input[field]), ...shares.map(shareMemberId)]
      .map(discordReference)
      .filter((userId): userId is string => Boolean(userId)),
  );
  if (references.size && !group)
    throw new Error("Could not verify the Settle Up roster.");
  const bindings = references.size ? readSettleUpMemberMap(settings) : {};
  const suggestions = group
    ? await suggestMembers(
        group,
        bindings,
        [...references].filter((userId) => !bindings[userId]),
        resolveDiscordMember,
      )
    : undefined;
  const resolve = (value: unknown) => {
    const userId = discordReference(value);
    let id = value;
    let suggested = false;
    if (userId) {
      id = bindings[userId];
      const suggestion = suggestions?.get(userId);
      if (typeof id === "string" && members.get(id)?.active)
        usedBindings.set(userId, id);
      else if (suggestion) {
        id = suggestion;
        suggested = true;
        suggestedBindings.set(userId, suggestion);
      } else
        unresolvedUsers.set(
          userId,
          userId === requesterId ? "requester" : `<@${userId}>`,
        );
    }
    const name = typeof id === "string" ? members.get(id)?.name : undefined;
    return {
      id,
      label: suggested ? `${name}（建議對應）` : name,
    };
  };
  for (const field of fields) {
    if (Object.hasOwn(input, field)) {
      const member = resolve(input[field]);
      args[field] = member.id;
      previewArgs[field] = member.label;
    } else if (field === payerField) {
      // Make the official MCP default visible while preserving its argument semantics.
      previewArgs[field] =
        (group?.myMemberId && members.get(group.myMemberId)?.name) ||
        "Settle Up 連線帳戶";
    }
  }
  if (action === "add_expense" && Array.isArray(input.split)) {
    const resolved = shares.map((share) => {
      if (!share || typeof share !== "object" || !("memberId" in share))
        return { args: share, preview: share };
      const member = resolve(share.memberId);
      return {
        args: { ...share, memberId: member.id },
        preview: { ...share, memberId: member.label },
      };
    });
    args.split = resolved.map((share) => share.args);
    previewArgs.split = resolved.map((share) => share.preview);
  }
  if (unresolvedUsers.size && group)
    return {
      unresolvedUsers: [...unresolvedUsers.values()],
      unlinkedMembers: unlinkedMembers(group, bindings),
    };
  return { args, previewArgs, usedBindings, suggestedBindings, groupCurrency };
}
