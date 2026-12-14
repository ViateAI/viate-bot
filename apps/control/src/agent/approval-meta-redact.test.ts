import { describe, expect, it } from "vitest";
import { redactStep } from "./process-detail.js";
import type { StepView } from "./view.js";

function step(): StepView {
  return {
    id: "s",
    taskId: "t",
    seq: 1,
    kind: "tool",
    status: "succeeded",
    request: { name: "shell_exec", args: { cmd: "echo secret-token" } },
    response: { text: "secret-output" },
    startedAt: "now",
    endedAt: "now",
    approvalMeta: {
      source: "task_grant",
      label: "自动放行 · 本任务授权",
      scopeSummary: "命令 echo secret-token · 目录 /home/bot",
      grantId: "g",
    },
  };
}

describe("approval meta redaction", () => {
  it("keeps the auto-approval label and drops the scope when process detail is off", () => {
    const hidden = redactStep(step(), false);
    expect(hidden.approvalMeta).toEqual({ source: "task_grant", label: "自动放行 · 本任务授权" });
    expect(JSON.stringify(hidden)).not.toContain("secret-token");
    expect(JSON.stringify(hidden)).toContain("自动放行 · 本任务授权");
    expect(redactStep(step(), true).approvalMeta?.scopeSummary).toContain("secret-token");
  });
});
