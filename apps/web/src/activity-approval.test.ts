import { describe, expect, it } from "vitest";
import { activityLine } from "./activity.js";

describe("activity auto approval", () => {
  it("names the auto-approval source without the command when detail is hidden", () => {
    const line = activityLine({
      state: "running",
      stream: "",
      detail: false,
      elapsedMs: 1000,
      steps: [{
        kind: "tool",
        status: "running",
        request: { name: "shell_exec", args: { cmd: "echo secret-token" } },
        approvalMeta: { label: "自动放行 · 本任务授权" },
      }],
    });
    expect(line).toContain("自动放行 · 本任务授权");
    expect(line).not.toContain("secret-token");
  });
});
