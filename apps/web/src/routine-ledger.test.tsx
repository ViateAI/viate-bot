import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { NotificationsBell } from "./notifications.js";
import { Routines } from "./routines.js";

const settings = {
  enabled: false,
  consecutiveFailureThreshold: 2,
  stuckMinutes: 30,
  cooldownMinutes: 30,
  webhookEnabled: false,
  webhookUrl: null,
  morningDigestEnabled: false,
  morningDigestHour: 8,
  morningDigestTimezone: "UTC",
  lastDeliveryError: null,
};

function client(): QueryClient {
  return new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
}

describe("routine ledger and notifications", () => {
  it("renders the run ledger and keeps it inside the column", () => {
    const queryClient = client();
    queryClient.setQueryData(["routines", "bot-1"], {
      routines: [{ id: "r1", cron: "0 9 * * *", timezone: "UTC", prompt: "每天看一眼", state: "active", enabled: 1, nextRunAt: null }],
    });
    queryClient.setQueryData(["routine-runs", "r1"], {
      runs: [{
        id: "run-1",
        scheduledAt: "2026-11-01T01:00:00.000Z",
        startedAt: "2026-11-01T01:00:04.000Z",
        durationMs: 90_000,
        state: "failed",
        error: "机器没有在 90 秒内就绪",
        taskId: "t",
        source: "schedule",
        tokensUsed: 100,
        tokenBudget: 500,
        conversationId: "c1",
      }],
    });
    queryClient.setQueryData(["routine-alerts"], { settings });
    queryClient.setQueryData(["webhooks", "bot-1"], { webhooks: [{ id: "wh-1", name: "构建", promptTemplate: "处理", enabled: true, lastTriggeredAt: null, url: "https://alerts.example/webhooks/wh-1" }] });
    const html = renderToStaticMarkup(
      <QueryClientProvider client={queryClient}>
        <Routines botId="bot-1" initialHistory="r1" />
      </QueryClientProvider>,
    );
    expect(html).toContain("计划");
    expect(html).toContain("开始");
    expect(html).toContain("耗时 1 分 30 秒");
    expect(html).toContain("token 100 / 500");
    expect(html).toContain("定时");
    expect(html).toContain("失败");
    expect(html).toContain("机器没有在 90 秒内就绪");
    expect(html).toContain("查看对话");
    expect(html).toContain("href=\"/b/bot-1?conversationId=c1\"");
    expect(html).toContain("[overflow-wrap:anywhere]");
    expect(html).toContain("min-w-0");
    expect(html).toContain("max-w-full");
    expect(html).not.toMatch(/· (succeeded|failed|claimed|skipped|missed)/);
    expect(html).toContain("告警与晨间汇总");
    expect(html).toContain("事件触发");
    expect(html).toContain("POST https://alerts.example/webhooks/wh-1");
  });

  it("shows an unread routine alert without the prompt", () => {
    const queryClient = client();
    queryClient.setQueryData(["notifications"], {
      notifications: [{ id: "n1", botId: "bot-1", taskId: null, kind: "routine_missed", createdAt: "2026-11-01T01:00:00.000Z", routineId: "r1", summary: "到期未跑", conversationId: "c1" }],
    });
    const html = renderToStaticMarkup(
      <QueryClientProvider client={queryClient}>
        <NotificationsBell initialOpen />
      </QueryClientProvider>,
    );
    expect(html).toContain("通知，1 条未读");
    expect(html).toContain("关闭");
    expect(html).toContain("notice-panel");
    expect(html).not.toContain("secret-prompt-value");
  });
});
