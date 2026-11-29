import { describe, expect, it } from "vitest";
import { summarizeTool } from "./tool-summary.js";

describe("tool summaries", () => {
  const result = (text: string, details?: unknown, isError = false) => ({ text, details, isError });

  it.each([
    ["shell exits zero", "shell_exec", result("exit=0", { code: 0 }), "succeeded", "ok", "退出码 0"],
    ["shell exits nonzero despite succeeded step", "shell_exec", result("exit=0", { code: 1 }), "succeeded", "failed", "退出码 1"],
    ["shell times out despite zero exit", "shell_exec", result("exit=0", { code: 0, timedOut: true }), "succeeded", "failed", "超时"],
    ["shell recovery lacks details", "shell_exec", result("exit=2\noutput"), "succeeded", "failed", "退出码 2"],
    ["shell recovery timed out", "shell_exec", result("exit=null timeout"), "succeeded", "failed", "超时"],
    ["shell has no exit code", "shell_exec", result("exit=null"), "succeeded", "failed", "无退出码"],
    ["shell output is unstructured", "shell_exec", result("not an exit code\nexit=0"), "succeeded", "unknown", "未拿到退出码"],
    ["shell was denied", "shell_exec", result("\n已拒绝\n解释", undefined, true), "failed", "failed", "已拒绝"],
    ["shell exit zero does not override a reported failure", "shell_exec", result("执行失败", { code: 0 }, true), "failed", "failed", "执行失败"],
    ["tool is running", "fs_write", undefined, "running", "running", undefined],
    ["tool was interrupted", "fs_write", undefined, "interrupted", "unknown", "已中断"],
    ["tool was cancelled", "fs_write", undefined, "cancelled", "unknown", "已停止"],
    ["tool has no result", "fs_write", undefined, "failed", "unknown", "没有结果"],
    ["file was written", "fs_write", result("wrote", { bytes: 10 }), "succeeded", "ok", "10 字节"],
    ["search results are truncated", "fs_search", result("found", { count: 2, truncated: true }), "succeeded", "ok", "2 条，已截断"],
    ["MCP returned an error", "mcp_call", result("error", { isError: true }, true), "failed", "failed", "应用返回错误"],
    ["MCP validation failed locally", "mcp_call", result("工具名无效", {}, true), "failed", "failed", "调用返回错误"],
    ["MCP never ran after approval was denied", "mcp_call", result("用户拒绝了审批", undefined, true), "failed", "failed", "用户拒绝了审批"],
    ["sensitive input was blocked by takeover", "desktop_type", result("用户正在接管，已拒绝执行", undefined, true), "failed", "failed", "用户正在接管，已拒绝执行"],
    ["MCP returned success", "mcp_call", result("ok"), "succeeded", "ok", "应用返回成功"],
    ["remote outcome was never confirmed", "mcp_call", result(" remote_unconfirmed ", undefined, true), "failed", "unknown", "远端未确认"],
    ["unrecognized tool is not necessarily successful", "constructor", result("ok"), "succeeded", "unknown", "未识别的工具，无法判断结果"],
    ["input request has not been fulfilled", "request_secret", result("仍在等待用户输入"), "succeeded", "unknown", "仍在等待用户输入"],
    ["input was supplied", "request_secret", result("已提供，用 {{secret:TEST}} 引用"), "succeeded", "ok", "已提供"],
  ] as const)("%s", (_case, name, response, status, outcome, note) => {
    const summary = summarizeTool({ name, args: {}, ...(response ? { result: response } : {}), status });
    expect(summary.outcome).toBe(outcome);
    expect(summary.note).toBe(note);
    expect(JSON.stringify(summary)).not.toMatch(/任务完成|已完成任务/);
  });

  it("uses the requested path, not a path echoed by the tool", () => {
    expect(summarizeTool({ name: "fs_write", args: { path: "/tmp/requested" }, result: result("wrote", { path: "/tmp/reported", bytes: 42 }) }))
      .toEqual({ action: "写入文件", target: "/tmp/requested", outcome: "ok", note: "42 字节" });
  });

  it("omits sensitive argument fields and keeps stored placeholders", () => {
    const shell = summarizeTool({ name: "shell_exec", args: { cmd: "printf {{secret:NAME}}\nsecond line", cwd: "/tmp", env: { TOKEN: "fake-env-value" } }, result: result("exit=0") });
    const browser = summarizeTool({ name: "browser_type", args: { ref: "e1", text: "example-password" }, result: result("ok") });
    const desktop = summarizeTool({ name: "desktop_type", args: { text: "desktop-password" }, result: result("error: desktop-password", undefined, true) });
    const url = summarizeTool({ name: "browser_open", args: { url: "https://u:pw@h.example/p?token=abc#x" }, result: result("ok") });
    const invalidUrl = summarizeTool({ name: "browser_open", args: { url: "u:pw@h.example/p?token=abc#x" }, result: result("ok") });
    const app = summarizeTool({ name: "install_mcp", args: { remote: { name: "日历", url: "https://u:pw@h.example/p?token=abc#x", headers: { TOKEN: "fake-env-value" } } } });
    const memory = summarizeTool({ name: "memory_save", args: { content: "private memory content" }, result: result("ok") });
    const failedShell = summarizeTool({ name: "shell_exec", args: { cmd: "true", env: { TOKEN: "fake-env-value" } }, result: result("错误：fake-env-value", undefined, true) });
    const shellUrl = summarizeTool({ name: "shell_exec", args: { cmd: "echo 'two  spaces' https://u:pw@h.example/p?token=abc#x" }, result: result("exit=0") });
    expect(shell.target).toBe("printf {{secret:NAME}}（在 /tmp）");
    expect(browser).toEqual({ action: "在网页输入", target: "e1", outcome: "ok", note: "16 个字符" });
    expect(url.target).toBe("https://h.example/p");
    expect(invalidUrl.target).toBeUndefined();
    expect(app.target).toBe("日历");
    expect(shellUrl.target).toBe("echo 'two  spaces' https://h.example/p");
    expect(JSON.stringify([shell, browser, desktop, url, invalidUrl, app, memory, failedShell, shellUrl])).not.toMatch(/fake-env-value|example-password|desktop-password|pw|token=abc|#x|private memory content/);
  });

  it("bounds summary fields to a single line without trimming the raw data", () => {
    const path = `folder\n${"字".repeat(121)}`;
    const text = `\n${"错".repeat(81)}\nanother line`;
    const summary = summarizeTool({ name: "fs_read", args: { path }, result: result(text, undefined, true) });
    expect(summary.target).toMatch(/^folder [字]{112}…$/u);
    expect(summary.note).toBe(`${"错".repeat(79)}…`);
  });

  it("does not repeat env values or the tail of a query in shell headlines or errors", () => {
    const args = { cmd: "printf fake-env-value 'https://example.test/path?token=part(tail)'", env: { TOKEN: "fake-env-value" } };
    const summary = summarizeTool({ name: "shell_exec", args, result: result("rejected https://example.test/path?token=part(tail)", undefined, true) });
    expect(summary.target).toContain("https://example.test/path");
    expect(JSON.stringify(summary)).not.toMatch(/fake-env-value|token=|tail/);
  });

  it("strips the full query from a quoted URL without obscuring the shell working directory", () => {
    const summary = summarizeTool({ name: "shell_exec", args: { cmd: `printf '%s' 'https://example.test/path?token=part（tail）'`, cwd: "/tmp" } });
    expect(summary.target).toBe(`printf '%s' 'https://example.test/path'（在 /tmp）`);
  });

  it("does not mistake successful raw output for a synthetic restart error", () => {
    expect(summarizeTool({ name: "fs_read", args: { path: "note.txt" }, result: result("执行被中断，结果未知") }).outcome).toBe("ok");
  });
});
