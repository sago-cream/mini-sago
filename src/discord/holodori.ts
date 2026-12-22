// MiniSago gateway extension. All changes still pass through the native
// dashboard adapters. This process never receives a monitor credential.
type Click = {
  id: string;
  token: string;
  application_id: string;
  type: number;
  channel_id?: string;
  member?: { user?: { id?: string; bot?: boolean } };
  data?: {
    custom_id?: string;
    components?: { components?: { custom_id?: string; value?: string }[] }[];
  };
  message?: {
    author?: { id?: string };
    components?: {
      components?: {
        custom_id?: string;
        disabled?: boolean;
        style?: number;
        url?: string;
      }[];
    }[];
  };
};

export async function handleHolodori(
  click: Click,
  owner: string | undefined | null,
  request: (
    path: string,
    options: { method: string; authenticated: boolean; body: unknown },
  ) => Promise<unknown>,
) {
  const id = click.data?.custom_id ?? "";
  const match = /^holo:(refill|team):([0-9a-f]{24})(:form)?$/.exec(id);
  if (!match) return false;
  const reply = async (type: number, data: object) => {
    await request(
      "/interactions/" + click.id + "/" + click.token + "/callback",
      { method: "POST", authenticated: false, body: { type, data } },
    );
    return true;
  };
  const reject = (content: string) => reply(4, { flags: 64, content });
  const user = click.member?.user;
  if (
    !owner ||
    user?.id !== owner ||
    user.bot ||
    click.channel_id !== "1584891012839641249" ||
    click.message?.author?.id !== click.application_id
  )
    return reject(
      "Only the configured owner can use this button in #holodori.",
    );
  const [button, link] = click.message?.components?.[0]?.components ?? [];
  const key = match[3] ? id.slice(0, -5) : id;
  if (
    button?.custom_id !== key ||
    button.disabled ||
    link?.style !== 5 ||
    !link.url?.startsWith("https://holodori.hsichen.dev/#")
  )
    return reject("This request is no longer active.");
  if (match[1] === "team" && click.type === 3 && !match[3]) {
    const field = (custom_id: string, label: string) => ({
      type: 1,
      components: [
        { type: 4, custom_id, label, style: 1, required: true, max_length: 2 },
      ],
    });
    return reply(9, {
      title: "Set event team",
      custom_id: id + ":form",
      components: [
        field("leader", "Leader number from the message"),
        field("team", "Team slot (1–10)"),
      ],
    });
  }
  let choice = "";
  if (match[1] === "team") {
    if (click.type !== 5 || !match[3]) return reject("Use the team form.");
    const fields = click.data?.components?.flatMap(
      (row) => row.components ?? [],
    );
    const leader = fields?.find((f) => f.custom_id === "leader")?.value ?? "";
    const slot = fields?.find((f) => f.custom_id === "team")?.value ?? "";
    if (!/^[1-9]\d?$/.test(leader) || !/^([1-9]|10)$/.test(slot))
      return reject("Check the leader number and team slot, then try again.");
    choice = ":" + leader + ":" + slot;
  } else if (click.type !== 3 || match[3]) return reject("Invalid approval.");
  // Only the bot can edit its original message. The sender validates the
  // message ID, owner, click time and exact offer before consuming this mark.
  return reply(7, {
    components: [
      {
        type: 1,
        components: [
          {
            type: 2,
            style: 2,
            label: "Checking…",
            disabled: true,
            custom_id: "hd:" + match[2] + ":" + owner + ":" + click.id + choice,
          },
          { type: 2, style: 5, label: "Dashboard", url: link.url },
        ],
      },
    ],
    allowed_mentions: { parse: [] },
  });
}
