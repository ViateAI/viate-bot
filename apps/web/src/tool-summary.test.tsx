import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { MessageItem } from "./chat.js";
import type { ChatMessage } from "./api.js";

vi.mock("./computer.js", () => ({ Computer: () => null }));

const message: ChatMessage = { id: "r1", role: "toolResult", taskId: "t1", toolName: "shell_exec", text: "RAW TOOL OUTPUT", createdAt: "2026-01-01T00:00:00Z" };

describe("tool result card", () => {
  it.each([
    ["ok", "成功", "退出码 0"],
    ["failed", "失败", "退出码 3"],
    ["unknown", "无法判断", "未拿到退出码"],
  ] as const)("shows %s without opening the original output", (outcome, word, note) => {
    const summarized = { ...message, toolSummary: { action: "执行命令", target: "printf example", outcome, note } };
    const html = renderToStaticMarkup(<MessageItem message={summarized} botName="Ada" avatarUrl={undefined} presence="idle" />);
    const collapsed = html.indexOf("<details");
    expect(collapsed).toBeGreaterThan(0);
    expect(html.slice(0, collapsed)).toMatch(/data-testid="tool-summary"[^>]*>执行命令 · printf example<\//);
    expect(html.slice(0, collapsed)).toMatch(new RegExp(`data-testid="tool-outcome" data-outcome="${outcome}"[^>]*>${word} · ${note}<`));
    expect(html.slice(0, collapsed)).not.toContain(message.text);
    expect(html.slice(collapsed)).toMatch(/<details(?![^>]*\bopen\b)[^>]*data-testid="tool-raw"[^>]*><summary[^>]*>原始输出<\/summary><pre[^>]*>RAW TOOL OUTPUT<\/pre><\/details>/);
  });

  it("layers the fallback card and keeps the raw output visible when no summary is available", () => {
    const html = renderToStaticMarkup(<MessageItem message={{ ...message, isError: true }} botName="Ada" avatarUrl={undefined} presence="idle" />);
    expect(html).toContain("工具结果");
    expect(html).toContain("shell_exec");
    expect(html).toContain("失败");
    expect(html).toContain("RAW TOOL OUTPUT");
    expect(html).not.toContain("tool-raw");
    expect(html).not.toContain("工具结果 ·");
    expect(html).toContain("is-error");
  });
});
