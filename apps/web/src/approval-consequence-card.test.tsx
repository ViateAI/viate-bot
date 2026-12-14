import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ApprovalCard, type Approval } from "./approval.js";

function markup(item: Approval, queue = false): string {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <ApprovalCard item={item} pending={false} queue={queue} onDecide={() => {}} />
    </QueryClientProvider>,
  );
}

const reversible: Approval = {
  id: "ok",
  taskId: "task",
  tool: "shell_exec",
  args: { cmd: "pnpm test" },
  category: "shell",
  headline: { action: "执行命令", target: "pnpm test" },
  consequence: "reversible_write",
  consequenceLabel: "可逆写",
  consequenceNote: "可逆写操作。可以只放行这一次，或在本任务内放行同一范围。",
  allowTaskGrant: true,
  allowBatch: true,
  grantPreview: { summary: "命令 pnpm test · 目录 /home/bot", ttlSec: 1800 },
};

describe("approval consequence card", () => {
  it("shows the reversible scope before the task grant and the allow button", () => {
    const html = markup(reversible);
    expect(html).toContain("可逆写");
    const preview = html.indexOf("本任务内同类放行：命令 pnpm test · 目录 /home/bot，30 分钟后失效");
    const grant = html.indexOf("data-testid=\"task-grant-ok\"");
    const allow = html.indexOf("data-testid=\"allow-approval-ok\"");
    expect(preview).toBeGreaterThan(-1);
    expect(grant).toBeGreaterThan(preview);
    expect(allow).toBeGreaterThan(grant);
    expect(html).not.toContain("<details");
  });

  it("hides task grants and disables batch selection for high-consequence work", () => {
    const html = markup({
      ...reversible,
      id: "rm",
      args: { cmd: "rm /home/bot/a" },
      consequence: "destructive",
      consequenceLabel: "删除/破坏",
      consequenceNote: "必须逐次确认",
      allowTaskGrant: false,
      allowBatch: false,
      grantPreview: null,
      overdue: true,
    }, true);
    expect(html).not.toContain("task-grant-rm");
    expect(html).toContain("等待已超过提醒时间，请处理");
    expect(html).toContain("高后果操作，须逐条确认");
    expect(html).toContain("disabled=\"\"");
  });

  it("does not offer a task grant for a bot-triggered reversible call", () => {
    const html = markup({ ...reversible, id: "bot", fromBot: true, allowTaskGrant: false, allowBatch: false, grantPreview: null }, true);
    expect(html).not.toContain("task-grant-bot");
    expect(html).toContain("bot 消息触发，须逐条确认");
  });
});
