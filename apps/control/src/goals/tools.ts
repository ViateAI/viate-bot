import type { AgentTool } from "@earendil-works/pi-agent-core";
import { obj, opt, str } from "@earendil-works/pi-schema";
import type { GoalProposalRecord, GoalRecord, ProposalSubmission, ProposalTrigger } from "./service.js";

export interface GoalToolBinding {
  list: () => GoalRecord[];
  propose: (input: { title: string; description: string; dueAt?: string }) => GoalRecord;
  /** 仅普通任务可用；巡检任务走 submit。 */
  submit?: (input: ProposalSubmission) => { ok: true; proposal: GoalProposalRecord; auto: boolean } | { ok: false; reason: string; message: string };
  enqueueExecute?: (proposalId: string) => string;
  finish?: (input: { state: "noop" | "failed"; reason?: string }) => boolean;
}

const proposeSchema = obj({
  title: str({ description: "目标标题，最多 200 字符" }),
  description: str({ description: "目标说明：想达成什么、为什么重要、已知约束" }),
  dueAt: opt(str({ description: "可选的关键节点时间，ISO 8601 格式" })),
});

const submitSchema = obj({
  goalId: str({ description: "要推进的目标 id，必须来自本次巡检列表" }),
  triggerKind: str({ description: "触发类型：stalled、deadline、new_activity、opportunity 或 manual" }),
  headline: str({ description: "推什么：一句话说明建议的下一步" }),
  whyNow: str({ description: "为什么现在推：说明命中的信号和时机" }),
  prepSummary: str({ description: "只读准备工作摘要：已经梳理的上下文、草稿或行动方案" }),
  actionPrompt: str({ description: "用户批准后要执行的具体动作描述" }),
  topicFingerprint: opt(str({ description: "简短的同类主题指纹，用于拒绝去重，例如：发布周报" })),
});

const finishSchema = obj({
  state: str({ description: "noop：没有值得推进的提案；failed：准备失败" }),
  reason: opt(str({ description: "简短原因枚举，例如 no_opportunity、policy_never、duplicate_rejected" })),
});

const listSchema = obj({});

function goalLine(goal: GoalRecord): string {
  const statusLabel = goal.status === "draft" ? "待确认" : goal.status === "active" ? "进行中" : goal.status === "paused" ? "已暂停" : goal.status === "completed" ? "已完成" : "已归档";
  const parts = [`- ${goal.id}: ${goal.title}（${statusLabel}${goal.proactiveEnabled ? "，主动推动已开" : "，主动推动已关"}）`];
  if (goal.dueAt) parts.push(`关键节点 ${goal.dueAt}`);
  if (goal.lastProgressSummary) parts.push(`最近进展：${goal.lastProgressSummary}`);
  return parts.join(" · ");
}

export function listGoalsTool(binding: Pick<GoalToolBinding, "list">): AgentTool[] {
  const tool: AgentTool<typeof listSchema> = {
    name: "list_goals",
    label: "查看长期目标",
    description: "只读列出当前 bot 的长期目标、状态、最近进展与关键节点。",
    parameters: listSchema,
    execute: async () => {
      const goals = binding.list();
      const text = goals.length > 0 ? goals.map(goalLine).join("\n") : "（还没有长期目标）";
      return { content: [{ type: "text", text }], details: { count: goals.length } };
    },
  };
  return [tool];
}

export function proposeGoalTool(binding: Pick<GoalToolBinding, "propose">): AgentTool[] {
  const tool: AgentTool<typeof proposeSchema> = {
    name: "propose_goal",
    label: "提议长期目标",
    description: "从对话或任务中提议一个新的长期目标草稿。草稿必须由用户确认后才生效，未确认前不会参与主动巡检，也不会自动开启主动推动。",
    parameters: proposeSchema,
    execute: async (_toolCallId, params) => {
      const goal = binding.propose(params);
      return {
        content: [{ type: "text", text: `已创建待确认目标草稿 ${goal.id}（${goal.title}）。用户确认后才会入档并参与主动巡检。` }],
        details: { id: goal.id, status: goal.status },
      };
    },
  };
  return [tool];
}

export function goalInspectTools(binding: Required<Pick<GoalToolBinding, "submit" | "finish" | "enqueueExecute">> & Pick<GoalToolBinding, "list">): AgentTool[] {
  const submit: AgentTool<typeof submitSchema> = {
    name: "submit_goal_proposal",
    label: "提交下一步提案",
    description: "巡检完成后提交结构化提案卡：推什么、为什么现在推、只读准备工作摘要、批准后的执行动作。命中永提规则或被拒同类主题时服务端会拒绝。",
    parameters: submitSchema,
    execute: async (_toolCallId, params) => {
      const triggerKind = params.triggerKind as ProposalTrigger;
      const result = binding.submit({
        goalId: params.goalId,
        triggerKind,
        headline: params.headline,
        whyNow: params.whyNow,
        prepSummary: params.prepSummary,
        actionPrompt: params.actionPrompt,
        ...(params.topicFingerprint !== undefined ? { topicFingerprint: params.topicFingerprint } : {}),
      });
      if (!result.ok) {
        return {
          content: [{ type: "text", text: `未创建提案：${result.message}。不要重复提交这个主题。` }],
          details: { suppressed: result.reason },
        };
      }
      if (result.auto && binding.enqueueExecute) {
        try {
          const taskId = binding.enqueueExecute(result.proposal.id);
          return {
            content: [{ type: "text", text: `已按「可不问就做」授权直接启动执行（提案 ${result.proposal.id}，任务 ${taskId}）。` }],
            details: { proposalId: result.proposal.id, autoExecuted: true, taskId },
          };
        } catch {
          // 入队失败时保留提案，下一轮或用户可再处理；不要让巡检任务直接崩溃。
          return {
            content: [{ type: "text", text: `已生成提案 ${result.proposal.id}，但自动执行入队失败，等待用户处理。` }],
            details: { proposalId: result.proposal.id, autoExecuted: false },
          };
        }
      }
      return {
        content: [{ type: "text", text: `已生成待确认提案 ${result.proposal.id}，等待用户批准、改方向或不用。` }],
        details: { proposalId: result.proposal.id, autoExecuted: false },
      };
    },
  };
  const finish: AgentTool<typeof finishSchema> = {
    name: "finish_goal_inspection",
    label: "结束巡检",
    description: "没有值得推进的提案时结束本次巡检，并给出简短原因枚举。",
    parameters: finishSchema,
    execute: async (_toolCallId, params) => {
      const state = params.state === "failed" ? "failed" : "noop";
      const reason = typeof params.reason === "string" && params.reason.trim().length > 0 ? params.reason.trim().slice(0, 80) : null;
      const closed = binding.finish({ state, ...(reason ? { reason } : {}) });
      return { content: [{ type: "text", text: closed ? "巡检已结束" : "巡检已经结束或不存在" }], details: { closed } };
    },
  };
  return [submit, finish];
}