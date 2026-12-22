const labels: Record<string, string> = {
  create_reminder: "建立提醒",
  edit_reminder: "修改提醒",
  cancel_reminder: "取消提醒",
  mention_members: "通知成員",
  send_channel_message: "發送訊息",
  mirror_channel: "頻道鏡像",
  open_developer_thread: "提交開發任務",
  end_developer_thread: "結束開發任務",
  manage_server_memory: "更新伺服器記憶",
  edit_trip_plan: "修改行程",
  update_custom_status: "修改狀態",
  prepare_settle_up_write: "準備 Settle Up 記帳",
  configure_settle_up_member_map: "設定 Settle Up 成員對應",
  add_guild_expression: "新增表情",
  rename_guild_emoji: "更名表情",
  delete_guild_sticker: "刪除貼圖",
  join_voice_channel: "加入語音",
  leave_voice_channel: "離開語音",
};
export type ActionResult = {
  name: string;
  outcome: "confirmed" | "failed" | "uncertain" | "partial" | "pending";
};
export function actionOutcome(status: unknown): ActionResult["outcome"] {
  switch (status) {
    case "complete":
    case "started":
    case "stopped":
    case "synced":
    case "accepted":
      return "confirmed";
    case "not_found":
    case "forbidden":
    case "invalid_input":
    case "invalid_arguments":
    case "needs_clarification":
    case "no_match":
    case "ambiguous":
    case "busy":
      return "failed";
    case "awaiting_confirmation":
      return "pending";
    case "partial":
      return "partial";
    default:
      return "uncertain";
  }
}
export function actionSummary(actions?: ActionResult[]) {
  if (!actions?.length) return;
  const outcomes = {
    confirmed: "已完成",
    failed: "未完成",
    uncertain: "結果尚未確認，請先查核再重試",
    partial: "部分完成，請先查核再重試",
    pending: "等待確認",
  };
  return Object.entries(outcomes)
    .flatMap(([key, title]) => {
      const items = actions
        .filter((a) => a.outcome === key)
        .map((a) => labels[a.name] ?? a.name);
      return items.length ? [`${title}：${items.join("、")}`] : [];
    })
    .join("\n");
}
