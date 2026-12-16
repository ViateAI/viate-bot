import type { ReactElement } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Outlet, RouterProvider, createMemoryHistory, createRootRoute, createRoute, createRouter } from "@tanstack/react-router";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AdminMetrics } from "./admin-metrics.js";
import { FeedPage, type FeedResponse } from "./feed.js";
import { GoalsPage } from "./goals.js";
import { ProposalCardView, type ProposalView } from "./proposal-card.js";

const pendingProposal: ProposalView = {
  id: "prop-1",
  goalId: "goal-1",
  goalTitle: "上线独立博客",
  triggerKind: "opportunity",
  headline: "先整理发布清单",
  whyNow: "目标到了回看节奏，适合先准备材料",
  prepSummary: "已梳理三篇待发文章和发布步骤",
  actionPrompt: "按清单完成发布前检查",
  status: "pending",
  userDirection: null,
  executeTaskId: null,
  decidedAt: null,
  createdAt: "2026-12-16T00:00:00.000Z",
};

const baseSettings = {
  botId: "bot-1",
  userId: "user-1",
  proactiveGoalsEnabled: true,
  dailyInspectionLimit: 12,
  minIntervalMinutes: 60,
  quietMinutes: 120,
  inspectTokenBudget: 12000,
  dailyProposalLimit: 3,
  dndStart: "23:00",
  dndEnd: "08:00",
  timezone: "UTC",
  stallHours: 72,
  dueSoonHours: 72,
  updatedAt: "2026-12-16T00:00:00.000Z",
};

function renderSimple(node: ReactElement): string {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(["bots"], { bots: [{ id: "bot-1", name: "甲" }] });
  client.setQueryData(["goals", "bot-1"], {
    goals: [
      {
        id: "goal-1",
        botId: "bot-1",
        title: "上线独立博客",
        description: "先整理内容",
        status: "active",
        proactiveEnabled: true,
        dueAt: "2027-01-01T00:00:00.000Z",
        lastProgressSummary: "已列好文章清单",
        lastProgressAt: "2026-12-15T00:00:00.000Z",
        sourceTaskId: null,
        lastInspectedAt: null,
        createdAt: "2026-12-14T00:00:00.000Z",
        updatedAt: "2026-12-15T00:00:00.000Z",
      },
      {
        id: "goal-2",
        botId: "bot-1",
        title: "伙伴提议的新目标",
        description: "等待用户确认",
        status: "draft",
        proactiveEnabled: false,
        dueAt: null,
        lastProgressSummary: "",
        lastProgressAt: null,
        sourceTaskId: "task-1",
        lastInspectedAt: null,
        createdAt: "2026-12-15T00:00:00.000Z",
        updatedAt: "2026-12-15T00:00:00.000Z",
      },
    ],
    proposals: [pendingProposal],
    policies: [
      { id: "pol-1", goalId: null, mode: "never", scopeLabel: "融资话题永不主动提", matchJson: JSON.stringify({ topics: ["融资"] }), revokedAt: null, createdAt: "2026-12-15T00:00:00.000Z" },
      { id: "pol-2", goalId: "goal-1", mode: "auto", scopeLabel: "整理资料直接开始", matchJson: JSON.stringify({ topics: ["整理资料"] }), revokedAt: "2026-12-15T01:00:00.000Z", createdAt: "2026-12-15T00:00:00.000Z" },
    ],
    inspections: [
      { id: "ins-1", triggerSource: "schedule", taskId: "task-i", state: "proposed", skipReason: null, proposalId: "prop-1", startedAt: "2026-12-16T00:00:00.000Z", endedAt: "2026-12-16T00:01:00.000Z", tokensUsed: 120 },
      { id: "ins-2", triggerSource: "manual", taskId: "task-j", state: "budget_stopped", skipReason: "budget_exhausted", proposalId: null, startedAt: "2026-12-15T00:00:00.000Z", endedAt: null, tokensUsed: 40 },
    ],
    settings: baseSettings,
  });
  return renderToStaticMarkup(<QueryClientProvider client={client}>{node}</QueryClientProvider>);
}

async function renderFeed(seed: (client: QueryClient) => void): Promise<string> {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  seed(client);
  const root = createRootRoute({
    component: () => (
      <QueryClientProvider client={client}>
        <Outlet />
      </QueryClientProvider>
    ),
  });
  const page = createRoute({ getParentRoute: () => root, path: "/feed", component: () => <FeedPage /> });
  const chat = createRoute({
    getParentRoute: () => root,
    path: "/b/$botId",
    validateSearch: (search: Record<string, unknown>) => (typeof search.conversationId === "string" ? { conversationId: search.conversationId } : {}),
    component: () => null,
  });
  const router = createRouter({ routeTree: root.addChildren([page, chat]), history: createMemoryHistory({ initialEntries: ["/feed"] }) });
  await router.load();
  return renderToStaticMarkup(<RouterProvider router={router} />);
}

describe("goals page", () => {
  it("renders goal management forms, pending draft confirmation, proposal decisions, policies and inspections", () => {
    const html = renderSimple(<GoalsPage />);
    expect(html).toContain("work-page");
    expect(html).not.toContain("mx-auto");
    expect(html).toContain("目标");
    expect(html).toContain("开启主动推动");
    expect(html).toContain("立即回看");
    expect(html).toContain('data-testid="goal-create"');
    expect(html).toContain("新建目标");
    expect(html).toContain("上线独立博客");
    expect(html).toContain("已列好文章清单");
    expect(html).toContain("伙伴提议的新目标");
    expect(html).toContain("待你确认后才参与巡检");
    expect(html).toContain(">确认并开启<");
    expect(html).toContain(">关闭主动推动<");
    expect(html).toContain(">暂停<");
    expect(html).toContain(">编辑<");
    expect(html).toContain(">归档<");
    expect(html).toContain("下一步提案");
    expect(html).toContain("推什么");
    expect(html).toContain("为什么现在推");
    expect(html).toContain("准备工作摘要");
    expect(html).toContain("你只需点一下");
    expect(html).toContain("已梳理三篇待发文章和发布步骤");
    expect(html).toContain(">批准<");
    expect(html).toContain(">改方向<");
    expect(html).toContain(">不用<");
    expect(html).toContain("授权边界");
    expect(html).toContain("永不主动提");
    expect(html).toContain("融资话题永不主动提");
    expect(html).toContain("已于 2026-12-15T01:00:00.000Z 撤销");
    expect(html).toContain('data-testid="policy-create"');
    expect(html).toContain("巡检记录");
    expect(html).toContain("已产出提案");
    expect(html).toContain("预算停止");
    expect(html).toContain("巡检预算用尽");
    expect(html).toContain("120 token");
  });

  it("explains that the closed switch leaves existing behavior unchanged", () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    client.setQueryData(["bots"], { bots: [{ id: "bot-1", name: "甲" }] });
    client.setQueryData(["goals", "bot-1"], {
      goals: [],
      proposals: [],
      policies: [],
      inspections: [],
      settings: { ...baseSettings, proactiveGoalsEnabled: false },
    });
    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <GoalsPage />
      </QueryClientProvider>,
    );
    expect(html).toContain("主动推动已关闭");
    expect(html).toContain("现有对话、定时任务、审批和动态流保持不变");
    expect(html).toContain("还没有长期目标");
  });
});

describe("proposal cards", () => {
  it("offers approve, redirect and reject on a pending proposal", () => {
    const html = renderSimple(<ProposalCardView proposal={pendingProposal} botName="甲" />);
    expect(html).toContain("等待你决定");
    expect(html).toContain("先整理发布清单");
    expect(html).toContain("目标到了回看节奏，适合先准备材料");
    expect(html).toContain("已梳理三篇待发文章和发布步骤");
    expect(html).toContain("按清单完成发布前检查");
    expect(html).toContain(">批准<");
    expect(html).toContain(">改方向<");
    expect(html).toContain(">不用<");
  });

  it("renders redirected execution results, rejected dedupe note and auto-executed trace", () => {
    const redirected = renderSimple(
      <ProposalCardView
        proposal={{
          ...pendingProposal,
          status: "redirected",
          userDirection: "先只检查桌面端",
          execution: {
            taskId: "task-exec",
            state: "succeeded",
            error: null,
            elapsedMs: 5000,
            totalTokens: 120,
            tokenBudget: 400,
            costUsd: "0.25",
            resultSummary: "已完成发布前检查",
          },
        }}
      />,
    );
    expect(redirected).toContain("已改方向批准");
    expect(redirected).toContain("你的补充方向：先只检查桌面端");
    expect(redirected).toContain("执行完成");
    expect(redirected).toContain("已完成发布前检查");
    expect(redirected).toContain("耗时 5 秒");
    expect(redirected).toContain("120 / 400 token");
    expect(redirected).not.toContain(">批准<");

    const rejected = renderSimple(<ProposalCardView proposal={{ ...pendingProposal, status: "rejected" }} />);
    expect(rejected).toContain("已标记不用");
    expect(rejected).toContain("同一目标下同类提案不会再重复推送");
    expect(rejected).not.toContain(">不用<");

    const auto = renderSimple(<ProposalCardView proposal={{ ...pendingProposal, status: "auto_executed", executeTaskId: "task-x" }} />);
    expect(auto).toContain("已按授权直接执行");
    expect(auto).toContain("高后果操作仍需你审批");
  });

  it("shows the proposal card inside the feed with decision actions", async () => {
    const feed: FeedResponse = {
      active: [],
      attention: [
        {
          id: "proposal:prop-1",
          kind: "pending",
          botId: "bot-1",
          botName: "甲",
          title: "下一步提案 · 上线独立博客",
          summary: "先整理发布清单",
          elapsedMs: null,
          totalTokens: null,
          tokenBudget: null,
          costUsd: null,
          actions: [],
          proposal: pendingProposal,
        },
      ],
      items: [],
      nextCursor: null,
      bots: [{ id: "bot-1", name: "甲", mode: "normal" }],
    };
    const html = await renderFeed((client) => {
      client.setQueryData(["feed", { botId: "", kind: "all", scope: "all" }], feed);
    });
    expect(html).toContain("上线独立博客");
    expect(html).toContain("等待你决定");
    expect(html).toContain("先整理发布清单");
    expect(html).toContain("推什么");
    expect(html).toContain("准备工作摘要");
    expect(html).toContain(">批准<");
    expect(html).toContain(">改方向<");
    expect(html).toContain(">不用<");
  });
});

describe("admin governance metrics", () => {
  it("shows aggregate goal governance numbers without any user text", () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    client.setQueryData(["admin-overview"], {
      provisionedUsers: 2,
      activeUsers1d: 1,
      machinesRunning: 1,
      tasksToday: 4,
      tasksSucceededToday: 3,
      costUsdToday: 0.5,
      anomalies: [],
      failureClasses: [],
      activeTrend: [],
      alerts: [],
      routinePunctuality7d: { planned: 0, onTime: 0, late: 0, missed: 0, skipped: 0, onTimeRate: null },
      goalsGovernance: {
        today: { inspections: 2, proposals: 2, adopted: 1, rejected: 1, adoptionRate: 0.5, inspectionTokens: 50, executionTokens: 40, totalTokens: 90, costUsd: 0.25 },
        last7d: { inspections: 5, proposals: 4, adopted: 3, rejected: 1, adoptionRate: 0.75, inspectionTokens: 120, executionTokens: 80, totalTokens: 200, costUsd: 0.5 },
      },
    });
    client.setQueryData(["admin-cluster", "24h"], { window: "24h", members: [] });
    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <AdminMetrics />
      </QueryClientProvider>,
    );
    expect(html).toContain("主动推动目标治理");
    expect(html).toContain("5 / 2");
    expect(html).toContain("4 / 2");
    expect(html).toContain("75.0%");
    expect(html).toContain("200 / 90");
    expect(html).toContain("不包含任何目标正文、提案内容或禁提话题");
  });
});