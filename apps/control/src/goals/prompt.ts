import type { GoalProposalRecord, GoalRecord, InspectionWork, PolicyMode } from "./service.js";

export const GOAL_AGENT_GUIDANCE = [
  "长期目标：用户可能给你建了长期目标。你可以用 list_goals 查看，用 propose_goal 提议新目标草稿；提议必须等用户确认后才会生效，未确认的草稿不会参与主动巡检。",
  "主动巡检：后台巡检任务（trigger=goal_inspect）默认只读，只能准备材料和提交提案卡，不能写文件、执行命令、对外发送或安装发布。",
].join("\n");

export const GOAL_INSPECT_GUIDANCE = [
  "你是主动巡检任务：现在只能做只读准备。只使用挂载的只读工具和提案工具，不要尝试任何写操作。",
  "如果值得推进，调用 submit_goal_proposal 提交提案卡：写清推什么、为什么现在推、准备工作摘要、批准后要执行的具体动作和主题指纹。",
  "如果命中「永不主动提」、同类提案已被拒绝、或没有值得推进的内容，不要重复提交；调用 finish_goal_inspection(state=noop, reason=短枚举) 结束。",
].join("\n");

function triggerLabel(kind: string): string {
  switch (kind) {
    case "stalled":
      return "目标停滞";
    case "deadline":
      return "临近关键节点";
    case "new_activity":
      return "有新的对话或任务进展";
    case "opportunity":
      return "已到回看节奏且对话安静";
    case "manual":
      return "用户手动触发回看";
    default:
      return kind;
  }
}

function policyLabel(mode: PolicyMode): string {
  return mode === "auto" ? "可不问就做" : mode === "never" ? "永不主动提" : "必须先问";
}

export function buildInspectionPrompt(input: {
  botName: string;
  work: Omit<InspectionWork, "triggerSource"> & { triggerSource: "manual" | "schedule" | "idle" };
  now: Date;
  rejectedByGoal: Record<string, string[]>;
  policiesByGoal: Record<string, Array<{ mode: PolicyMode; label: string; topics: string[] }>>;
}): string {
  const lines: string[] = [];
  lines.push(`[主动巡检] 现在是 ${input.now.toISOString()}。请回看下面这些长期目标，判断此刻是否值得推进，并先做只读准备。`);
  lines.push(`触发来源：${input.work.triggerSource}；触发信号：${triggerLabel(input.work.triggerKind)}。`);
  lines.push("");
  for (const goal of input.work.goals) {
    lines.push(`目标 ${goal.id}：${goal.title}`);
    if (goal.description) lines.push(`说明：${goal.description}`);
    if (goal.dueAt) lines.push(`关键节点：${goal.dueAt}`);
    lines.push(`最近进展：${goal.lastProgressSummary || "（暂无）"}`);
    if (goal.nextCandidatesJson && goal.nextCandidatesJson !== "[]") lines.push(`下一步候选：${goal.nextCandidatesJson}`);
    const reasons = input.work.reasons[goal.id] ?? [];
    if (reasons.length > 0) lines.push(`命中信号：${reasons.map(triggerLabel).join("、")}`);
    const rejected = input.rejectedByGoal[goal.id] ?? [];
    if (rejected.length > 0) lines.push(`已拒绝的同类主题（不要重复提）：${rejected.join("；")}`);
    const policies = input.policiesByGoal[goal.id] ?? [];
    if (policies.length > 0) {
      lines.push(`授权规则：${policies.map((policy) => `${policyLabel(policy.mode)}${policy.topics.length > 0 ? `（${policy.topics.join("、")}）` : "（全部话题）"}: ${policy.label}`).join("；")}`);
    } else {
      lines.push("授权规则：默认「必须先问」。");
    }
    lines.push("");
  }
  lines.push(GOAL_INSPECT_GUIDANCE);
  lines.push("准备材料时只使用 fs_read / fs_list / fs_search / memory_search / list_goals；不要调用任何写工具。结束时必须调用 submit_goal_proposal 或 finish_goal_inspection。");
  return lines.join("\n");
}

export function buildExecutionPrompt(input: {
  goal: GoalRecord;
  proposal: GoalProposalRecord;
  auto: boolean;
}): string {
  const { goal, proposal, auto } = input;
  const lines: string[] = [];
  lines.push(`[目标推进执行] ${auto ? "用户已通过授权规则允许这类操作直接执行" : "用户已经批准了这条提案"}。请按提案完成下一步动作。`);
  lines.push("");
  lines.push(`目标：${goal.title}`);
  if (goal.description) lines.push(`目标说明：${goal.description}`);
  if (goal.dueAt) lines.push(`关键节点：${goal.dueAt}`);
  lines.push(`当前进展：${goal.lastProgressSummary || "（暂无）"}`);
  lines.push("");
  lines.push(`提案：${proposal.headline}`);
  lines.push(`为什么现在推：${proposal.whyNow}`);
  lines.push(`已完成的只读准备（摘要）：\n${proposal.prepSummary}`);
  lines.push(`要执行的具体动作：\n${proposal.actionPrompt}`);
  if (proposal.userDirection) {
    lines.push("");
    lines.push(`用户改方向补充指示（必须遵守）：\n${proposal.userDirection}`);
  }
  lines.push("");
  lines.push("执行要求：");
  lines.push("- 围绕目标推进完成具体动作，并在最后简要说明执行结果与目标进展。");
  lines.push("- 涉及删除/破坏、对外发送、资金与特权、应用安装或发布、修改档案或审批规则等高后果或受控写操作时，必须走现有审批流程等待用户确认，不得绕过。");
  lines.push("- 需要用户批准时如实说明停在哪一步，不要声称已经完成未获批的操作。");
  return lines.join("\n");
}