import type { ReactElement } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Outlet, RouterProvider, createMemoryHistory, createRootRoute, createRoute, createRouter } from "@tanstack/react-router";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { FeedPage, feedNavVisible, type FeedResponse } from "./feed.js";
import { AdminFeedPage } from "./admin-feed.js";

const sample: FeedResponse = {
  active: [
    {
      id: "task:run",
      kind: "running",
      botId: "bot-a",
      botName: "甲",
      title: "正在执行命令",
      summary: "还没有结果",
      elapsedMs: 5000,
      totalTokens: 3,
      tokenBudget: 10,
      costUsd: null,
      actions: ["open"],
      taskId: "task-run",
      conversationId: "conv-a",
      currentStep: "正在执行命令",
      state: "running",
    },
  ],
  attention: [
    {
      id: "approval:apr-1",
      kind: "pending",
      botId: "bot-a",
      botName: "甲",
      title: "执行这条命令",
      summary: "可逆写入",
      elapsedMs: null,
      totalTokens: null,
      tokenBudget: null,
      costUsd: null,
      actions: ["decide", "open"],
      taskId: "task-wait",
      conversationId: "conv-a",
      approval: {
        id: "apr-1",
        tool: "shell_exec",
        summary: "执行这条命令",
        args: { cmd: "echo hi" },
        headline: { action: "执行命令", target: "echo hi" },
        consequence: "reversible_write",
        consequenceLabel: "可逆写入",
        consequenceNote: "可以改回来",
      },
    },
  ],
  items: [
    {
      id: "digest:day",
      kind: "digest",
      botId: "bot-a",
      botName: "甲",
      title: "2026-12-15 晚刊",
      summary: "成功 0，失败 1，未跑 1，跳过 0，6 token",
      elapsedMs: 2000,
      totalTokens: 6,
      tokenBudget: null,
      costUsd: null,
      actions: [],
      digest: {
        window: "evening",
        day: "2026-12-15",
        succeeded: 0,
        failed: 1,
        missed: 1,
        skipped: 0,
        totalTokens: 6,
        elapsedMs: 2000,
        items: [
          { runId: "run-bad", routineId: "routine-1", taskId: "task-bad", botId: "bot-a", botName: "甲", state: "failed", error: "上游不可用", tokens: 6 },
          { runId: "run-miss", routineId: "routine-1", taskId: null, botId: "bot-a", botName: "甲", state: "missed", error: null, tokens: 0 },
        ],
      },
    },
    {
      id: "task:done",
      kind: "succeeded",
      botId: "bot-a",
      botName: "甲",
      title: "任务完成",
      summary: "普通完成可见",
      elapsedMs: 1500,
      totalTokens: 12,
      tokenBudget: 100,
      costUsd: "1.25",
      actions: ["follow_up", "open"],
      taskId: "task-done",
      conversationId: "conv-a",
      state: "succeeded",
    },
    {
      id: "task:bad",
      kind: "failed",
      botId: "bot-a",
      botName: "甲",
      title: "任务失败",
      summary: "模型不可用",
      elapsedMs: 40,
      totalTokens: 1,
      tokenBudget: null,
      costUsd: null,
      actions: ["retry", "open"],
      taskId: "task-bad",
      conversationId: "conv-a",
      state: "failed",
    },
  ],
  nextCursor: "cursor-1",
  bots: [
    { id: "bot-a", name: "甲", mode: "normal" },
    { id: "bot-mute", name: "静音伙伴", mode: "muted" },
  ],
};

async function render(node: () => ReactElement, path: string, seed: (client: QueryClient) => void): Promise<string> {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  seed(client);
  const root = createRootRoute({
    component: () => (
      <QueryClientProvider client={client}>
        <Outlet />
      </QueryClientProvider>
    ),
  });
  const page = createRoute({ getParentRoute: () => root, path, component: node });
  const chat = createRoute({
    getParentRoute: () => root,
    path: "/b/$botId",
    validateSearch: (search: Record<string, unknown>) => (typeof search.conversationId === "string" ? { conversationId: search.conversationId } : {}),
    component: () => null,
  });
  const router = createRouter({ routeTree: root.addChildren([page, chat]), history: createMemoryHistory({ initialEntries: [path] }) });
  await router.load();
  return renderToStaticMarkup(<RouterProvider router={router} />);
}

describe("feed page", () => {
  it("shows running, approval, digest and result cards without hiding the decision", async () => {
    const html = await render(() => <FeedPage />, "/feed", (client) => {
      client.setQueryData(["feed", { botId: "", kind: "all", scope: "all" }], sample);
    });
    expect(html).toContain("运行中");
    expect(html).toContain("5 秒");
    expect(html).toContain("3 / 10 token");
    expect(html).toContain("待批准");
    expect(html).toContain("可逆写入");
    expect(html).toContain("echo hi");
    expect(html).toContain(">允许<");
    expect(html).toContain(">拒绝<");
    expect(html).toContain("2026-12-15 晚刊");
    expect(html).toContain("有失败或未跑");
    expect(html).toContain("普通完成可见");
    expect(html).toContain("外源 1.25");
    expect(html).toContain(">转任务<");
    expect(html).toContain(">重试<");
    expect(html).toContain(">查看证据<");
    expect(html).toContain(">更早<");
    expect(html).toContain("静音");
    expect(html).not.toContain("mx-auto");
    expect(html).toContain("work-page");
  });

  it("says the feed is empty and hides the nav when the switch is off", async () => {
    const html = await render(() => <FeedPage />, "/feed", (client) => {
      client.setQueryData(["feed", { botId: "", kind: "all", scope: "all" }], { active: [], attention: [], items: [], nextCursor: null, bots: [] });
    });
    expect(html).toContain("还没有动态");
    expect(feedNavVisible(undefined)).toBe(true);
    expect(feedNavVisible({ feedEnabled: true })).toBe(true);
    expect(feedNavVisible({ feedEnabled: false })).toBe(false);
  });

  it("labels admin governance cards without private fields", async () => {
    const html = await render(() => <AdminFeedPage />, "/admin/feed", (client) => {
      client.setQueryData(["admin-feed", "all"], {
        nextCursor: null,
        items: [
          { id: "machine:m1", at: "2026-12-15T00:00:00.000Z", category: "machine", title: "机器异常", summary: "machine-err" },
          { id: "audit:a1", at: "2026-12-15T00:00:00.000Z", category: "audit", title: "settings.feed_enabled", summary: "settings" },
        ],
      });
    });
    expect(html).toContain("机器异常");
    expect(html).toContain("settings.feed_enabled");
    expect(html).toContain("没有用户的对话");
    expect(html).not.toContain("mx-auto");
  });
});
