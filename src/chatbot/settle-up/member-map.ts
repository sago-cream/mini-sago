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

export function resolveSettleUpWriteMembers(
  settings: GroupSettings,
  requesterId: string,
  action: SettleUpWriteTool,
  input: Record<string, unknown>,
  groupData: unknown,
) {
  const args = { ...input };
  const previewArgs = { ...input };
  const usedBindings = new Map<string, string>();
  const unresolvedUsers = new Map<string, string>();
  if (action === "add_member") return { args, previewArgs, usedBindings };
  const group = parseGroup(settings, groupData);
  const members = new Map(group?.members.map((member) => [member.id, member]));
  let bindings: Record<string, string> | undefined;
  const resolve = (value: unknown) => {
    const userId =
      value === "requester"
        ? requesterId
        : typeof value === "string"
          ? mentionedUserId(value)
          : undefined;
    let id = value;
    if (userId) {
      bindings ??= readSettleUpMemberMap(settings);
      id = bindings[userId];
      if (!group) throw new Error("Could not verify the Settle Up roster.");
      if (typeof id === "string" && members.get(id)?.active)
        usedBindings.set(userId, id);
      else
        unresolvedUsers.set(
          userId,
          userId === requesterId ? "requester" : `<@${userId}>`,
        );
    }
    const name = typeof id === "string" ? members.get(id)?.name : undefined;
    return { id, label: name ? `${name} (${id})` : id };
  };
  const payerField = action === "add_expense" ? "paidBy" : "from";
  for (const field of action === "add_expense"
    ? [payerField]
    : [payerField, "to"]) {
    if (Object.hasOwn(input, field)) {
      const member = resolve(input[field]);
      args[field] = member.id;
      previewArgs[field] = member.label;
    } else if (field === payerField && group?.myMemberId) {
      // Make the official MCP default visible while preserving its argument semantics.
      const name = members.get(group.myMemberId)?.name;
      previewArgs[field] = name
        ? `${name} (${group.myMemberId})`
        : group.myMemberId;
    }
  }
  if (action === "add_expense" && Array.isArray(input.split)) {
    const shares = input.split.map((share: unknown) => {
      if (!share || typeof share !== "object" || !("memberId" in share))
        return { args: share, preview: share };
      const member = resolve(share.memberId);
      return {
        args: { ...share, memberId: member.id },
        preview: { ...share, memberId: member.label },
      };
    });
    args.split = shares.map((share) => share.args);
    previewArgs.split = shares.map((share) => share.preview);
  }
  if (unresolvedUsers.size && group && bindings)
    return {
      unresolvedUsers: [...unresolvedUsers.values()],
      unlinkedMembers: unlinkedMembers(group, bindings),
    };
  return { args, previewArgs, usedBindings };
}
