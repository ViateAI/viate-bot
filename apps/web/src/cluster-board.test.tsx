import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AdminMetrics } from "./admin-metrics.js";

const leak = "LEAK_MARKER_must_not_render";

function member(overrides: Record<string, unknown>) {
  return {
    userId: "u1",
    email: "ada@example.com",
    name: "Ada",
    machineId: "m-1",
    machineState: "running",
    machineAnomalies: [],
    lastHeartbeatAt: "2026-12-15T00:00:00Z",
    botCount: 1,
    activity: "idle",
    waitingApprovalCount: 0,
    waitingInputCount: 0,
    waitingTakeoverCount: 0,
    runningCount: 0,
    queuedCount: 0,
    failedTasks: 0,
    budgetExceededCount: 0,
    stuck: false,
    stuckReasons: [],
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
    costUsd: 0,
    taskTokenBudget: null,
    ...overrides,
  };
}

function renderMetrics(): string {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(["admin-overview"], {
    provisionedUsers: 3,
    activeUsers1d: 2,
    machinesRunning: 2,
    tasksToday: 4,
    tasksSucceededToday: 3,
    costUsdToday: 0,
    anomalies: [],
    failureClasses: [],
    activeTrend: [{ day: "2026-12-15", count: 1 }],
    alerts: [],
    routinePunctuality7d: { planned: 1, onTime: 1, late: 0, missed: 0, skipped: 0, onTimeRate: 1 },
  });
  client.setQueryData(["admin-cluster", "24h"], {
    window: "24h",
    members: [
      member({
        userId: "u1",
        email: "ada@example.com",
        name: "Ada",
        activity: "waiting_approval",
        waitingApprovalCount: 1,
        stuck: true,
        stuckReasons: ["waiting_approval", "failed", "budget"],
        budgetExceededCount: 3,
        failedTasks: 2,
        requests: 10,
        totalTokens: 1000,
        costUsd: 1.5,
        taskTokenBudget: 2000,
        prompt: leak,
        lastToolArgs: leak,
        attachmentUrl: `https://example.com/${leak}`,
      }),
      member({
        userId: "u2",
        email: "bob@example.com",
        name: "Bob",
        activity: "idle",
        costUsd: null,
        totalTokens: 10,
      }),
      member({
        userId: "u3",
        email: "cy@example.com",
        name: "Cy",
        activity: "running",
        runningCount: 2,
        costUsd: 0,
        requests: 5,
      }),
    ],
  });
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <AdminMetrics />
    </QueryClientProvider>,
  );
}

function rowFor(html: string, email: string): string {
  return [...html.matchAll(/<tr[^>]*data-testid="cluster-row"[^>]*>[\s\S]*?<\/tr>/g)]
    .map((match) => match[0])
    .find((row) => row.includes(email)) ?? "";
}

function cellText(row: string, id: string): string {
  const cell = row.match(new RegExp(`<td headers="${id}"[^>]*>([\\s\\S]*?)</td>`))?.[1] ?? "";
  return cell.replace(/<[^>]+>/g, "");
}

describe("cluster member board", () => {
  it("keeps the overview cards and adds the cluster section", () => {
    const html = renderMetrics();
    expect(html).toContain("运维总览");
    expect(html).toContain(">定时任务按时率（近 7 天）</h2>");
    expect(html).toContain(">资源异常</h2>");
    expect(html).toContain(">活跃趋势</h2>");
    expect(html).toContain(">集群成员运行态与成本</h2>");
    expect(html).not.toContain("<h3");
  });

  it("renders Chinese activity, stuck reasons, missing and zero cost", () => {
    const html = renderMetrics();
    const ada = rowFor(html, "ada@example.com");
    expect(ada).not.toBe("");
    expect(cellText(ada, "vb-cluster-activity")).toContain("等待批准");
    expect(cellText(ada, "vb-cluster-stuck")).toContain("近期失败");
    expect(cellText(ada, "vb-cluster-stuck")).toContain("预算触顶");
    expect(cellText(ada, "vb-cluster-cost")).toContain("1.5");
    expect(cellText(ada, "vb-cluster-requests")).toContain("10");
    expect(cellText(ada, "vb-cluster-budget")).toContain("3");

    const bob = rowFor(html, "bob@example.com");
    expect(cellText(bob, "vb-cluster-cost")).toContain("—");
    expect(cellText(bob, "vb-cluster-activity")).toContain("空闲");

    const cy = rowFor(html, "cy@example.com");
    expect(cellText(cy, "vb-cluster-cost").endsWith("0")).toBe(true);
    expect(cellText(cy, "vb-cluster-activity")).toContain("工作中");

    for (const label of ["成员", "机器", "伙伴状态", "卡住原因", "请求", "token", "费用", "失败", "预算触顶", "单任务预算"]) {
      expect(html).toContain(`>${label}</th>`);
    }
  });

  it("exposes window, filter, search and sort controls and never renders message bodies", () => {
    const html = renderMetrics();
    for (const testId of ["cluster-window", "cluster-filter", "cluster-search", "cluster-sort", "cluster-table"]) {
      expect(html).toContain(`data-testid="${testId}"`);
    }
    expect(html).toContain('value="24h"');
    expect(html).toContain('value="7d"');
    expect(html).toContain('value="stuck"');
    expect(html).toContain("仅看卡住与异常");
    expect(html).toContain("预算触顶");
    expect(html).toContain("请求数");
    expect(html).not.toContain(leak);
  });
});