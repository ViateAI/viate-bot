import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { api, ApiError } from "./api.js";

function formatElapsed(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return "";
  const seconds = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  if (minutes <= 0) return `${seconds} 秒`;
  if (rest === 0) return `${minutes} 分`;
  return `${minutes} 分 ${rest} 秒`;
}

export interface ProposalExecutionView {
  taskId: string;
  state: string;
  error: string | null;
  elapsedMs: number | null;
  totalTokens: number | null;
  tokenBudget: number | null;
  costUsd: string | null;
  resultSummary: string;
}

export interface ProposalView {
  id: string;
  goalId: string;
  goalTitle: string;
  triggerKind: string;
  headline: string;
  whyNow: string;
  prepSummary: string;
  actionPrompt: string;
  status: string;
  userDirection: string | null;
  executeTaskId: string | null;
  decidedAt: string | null;
  createdAt: string;
  execution?: ProposalExecutionView;
}

const TRIGGER_LABEL: Record<string, string> = {
  stalled: "目标停滞",
  deadline: "临近节点",
  new_activity: "有新的进展",
  opportunity: "到了回看时机",
  manual: "手动回看",
};

const STATUS_LABEL: Record<string, string> = {
  pending: "等待你决定",
  approved: "已批准执行",
  redirected: "已改方向批准",
  rejected: "已标记不用",
  auto_executed: "已按授权直接执行",
  expired: "已过期",
};

const TASK_STATE_LABEL: Record<string, string> = {
  queued: "排队中",
  running: "正在执行",
  waiting_approval: "等待你审批受控操作",
  waiting_input: "等待你输入",
  waiting_takeover: "等待你接管",
  succeeded: "执行完成",
  failed: "执行失败",
  cancelled: "已停止",
  interrupted: "已中断",
};

export function proposalStatusLabel(status: string): string {
  return STATUS_LABEL[status] ?? status;
}

export function ProposalCardView({
  proposal,
  botName,
  botId,
  conversationId,
  showOpen = false,
}: {
  proposal: ProposalView;
  botName?: string;
  botId?: string;
  conversationId?: string | null;
  showOpen?: boolean;
}) {
  const client = useQueryClient();
  const [redirecting, setRedirecting] = useState(false);
  const [direction, setDirection] = useState("");
  const [error, setError] = useState("");
  const pending = proposal.status === "pending";
  const decide = useMutation({
    mutationFn: async (input: { action: "approve" | "reject"; direction?: string }) => {
      if (input.action === "reject") {
        return api(`/api/goal-proposals/${proposal.id}/reject`, { method: "POST", body: JSON.stringify({}) });
      }
      return api(`/api/goal-proposals/${proposal.id}/approve`, {
        method: "POST",
        body: JSON.stringify(input.direction && input.direction.trim().length > 0 ? { direction: input.direction } : {}),
      });
    },
    onSuccess: async () => {
      setError("");
      setRedirecting(false);
      await Promise.all([
        client.invalidateQueries({ queryKey: ["feed"] }),
        client.invalidateQueries({ queryKey: ["goals"] }),
        client.invalidateQueries({ queryKey: ["approvals"] }),
      ]);
    },
    onError: (caught: Error) => setError(caught instanceof ApiError ? caught.message : "操作失败"),
  });
  const execution = proposal.execution;
  const execState = execution?.state;
  const execLabel = execState ? TASK_STATE_LABEL[execState] ?? execState : "";
  return (
    <article data-testid="proposal-card" data-status={proposal.status} className="grid min-w-0 gap-3 rounded-xl border border-line bg-surface p-3 text-sm">
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
        <div className="grid min-w-0 gap-1">
          <p className="text-xs text-muted">目标提案 · {proposal.goalTitle}{botName ? ` · ${botName}` : ""}</p>
          <h2 className="min-w-0 font-medium [overflow-wrap:anywhere]">{proposal.headline}</h2>
        </div>
        <p className="font-medium text-amber-fg">{proposalStatusLabel(proposal.status)}</p>
      </div>
      <dl className="grid min-w-0 gap-2">
        <div className="grid min-w-0 gap-1">
          <dt className="text-xs text-muted">推什么</dt>
          <dd className="min-w-0 [overflow-wrap:anywhere]">{proposal.headline}</dd>
        </div>
        <div className="grid min-w-0 gap-1">
          <dt className="text-xs text-muted">为什么现在推（{TRIGGER_LABEL[proposal.triggerKind] ?? proposal.triggerKind}）</dt>
          <dd className="min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]">{proposal.whyNow}</dd>
        </div>
        <div className="grid min-w-0 gap-1">
          <dt className="text-xs text-muted">准备工作摘要</dt>
          <dd className="min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]">{proposal.prepSummary}</dd>
        </div>
        <div className="grid min-w-0 gap-1">
          <dt className="text-xs text-muted">你只需点一下</dt>
          <dd className="min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]">{proposal.actionPrompt}</dd>
        </div>
      </dl>
      {proposal.userDirection ? (
        <p className="min-w-0 text-muted [overflow-wrap:anywhere]">你的补充方向：{proposal.userDirection}</p>
      ) : null}
      {proposal.status === "rejected" ? <p className="text-muted">同一目标下同类提案不会再重复推送。</p> : null}
      {proposal.status === "auto_executed" ? <p className="text-muted">命中「可不问就做」授权，已跳过提案确认直接执行；高后果操作仍需你审批。</p> : null}
      {execution ? (
        <section className="grid min-w-0 gap-1 rounded-lg border border-line bg-canvas p-2" data-testid="proposal-execution">
          <p className="font-medium">{execLabel}</p>
          {execution.resultSummary ? <p className="min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]">{execution.resultSummary}</p> : null}
          {execution.error ? <p className="min-w-0 text-danger [overflow-wrap:anywhere]">{execution.error}</p> : null}
          <p className="text-muted">
            {formatElapsed(execution.elapsedMs) ? `耗时 ${formatElapsed(execution.elapsedMs)}` : ""}
            {execution.totalTokens !== null ? `${formatElapsed(execution.elapsedMs) ? " · " : ""}${execution.totalTokens}${execution.tokenBudget ? ` / ${execution.tokenBudget}` : ""} token` : ""}
            {execution.costUsd ? ` · 外源 ${execution.costUsd}` : ""}
          </p>
        </section>
      ) : null}
      {pending ? (
        <div className="grid min-w-0 gap-2">
          <div className="flex min-w-0 flex-wrap gap-2">
            <button type="button" className="ui-btn min-h-11" data-testid="proposal-approve" disabled={decide.isPending} onClick={() => decide.mutate({ action: "approve" })}>批准</button>
            <button type="button" className="ui-btn-ghost min-h-11" data-testid="proposal-redirect" disabled={decide.isPending} onClick={() => setRedirecting((open) => !open)}>改方向</button>
            <button type="button" className="ui-btn-danger min-h-11" data-testid="proposal-reject" disabled={decide.isPending} onClick={() => decide.mutate({ action: "reject" })}>不用</button>
          </div>
          {redirecting ? (
            <form
              className="grid min-w-0 gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                decide.mutate({ action: "approve", direction });
              }}
            >
              <label className="grid min-w-0 gap-1">
                补充方向或要求
                <textarea className="ui-field min-h-24" data-testid="proposal-direction" value={direction} onChange={(event) => setDirection(event.target.value)} />
              </label>
              <button type="submit" className="ui-btn min-h-11 justify-self-start" disabled={decide.isPending || direction.trim().length === 0}>按改方向批准</button>
            </form>
          ) : null}
        </div>
      ) : null}
      {showOpen && botId && conversationId ? (
        <Link className="ui-btn-ghost inline-flex min-h-11 items-center justify-self-start" to="/b/$botId" params={{ botId }} search={{ conversationId }}>
          打开执行对话
        </Link>
      ) : null}
      {error ? <p role="alert" className="text-danger [overflow-wrap:anywhere]">{error}</p> : null}
    </article>
  );
}