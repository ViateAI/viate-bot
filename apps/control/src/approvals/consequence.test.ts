import { describe, expect, it } from "vitest";
import { classifyConsequence, deriveGrantScope, grantScopeMatches } from "./consequence.js";

const page = "https://app.internal/docs/start";

describe("consequence classification", () => {
  it("keeps read-only tools exempt and fails closed on unknown tools", () => {
    expect(classifyConsequence({ tool: "fs_read", args: {} }).consequence).toBe("read_only");
    expect(classifyConsequence({ tool: "send_to_bot", args: { bot: "peer", text: "hi" } }).allowTaskGrant).toBe(false);
    expect(classifyConsequence({ tool: "mystery_tool", args: {} })).toMatchObject({
      consequence: "financial_or_privileged",
      allowTaskGrant: false,
      allowBatch: false,
    });
  });

  it("grades shell, browser, and mcp calls without treating compound commands as reversible", () => {
    expect(classifyConsequence({ tool: "shell_exec", args: { cmd: "pnpm test" } }).consequence).toBe("reversible_write");
    expect(classifyConsequence({ tool: "shell_exec", args: { cmd: "rm -rf /home/bot/x" } }).consequence).toBe("destructive");
    expect(classifyConsequence({ tool: "shell_exec", args: { cmd: "echo hi; rm x" } }).consequence).toBe("destructive");
    expect(classifyConsequence({ tool: "shell_exec", args: { cmd: "echo hi", env: { PATH: "/tmp" } } }).consequence).toBe("destructive");
    expect(classifyConsequence({ tool: "shell_exec", args: { cmd: "curl https://app.internal" } }).consequence).toBe("external_send");
    expect(classifyConsequence({ tool: "shell_exec", args: { cmd: "node -e 'process.exit(0)'" } }).consequence).toBe("destructive");
    expect(classifyConsequence({ tool: "shell_exec", args: { cmd: "git push origin main" } }).consequence).toBe("external_send");
    expect(classifyConsequence({ tool: "browser_click", args: {} }).consequence).toBe("external_send");
    expect(classifyConsequence({ tool: "browser_scroll", args: {}, browserUrl: page }).allowTaskGrant).toBe(true);
    expect(classifyConsequence({ tool: "mcp_call", args: { app: "notes", tool: "deleteFile" } }).consequence).toBe("destructive");
    expect(classifyConsequence({ tool: "mcp_call", args: { app: "notes", tool: "sendMail" } }).consequence).toBe("external_send");
    expect(classifyConsequence({ tool: "mcp_call", args: { app: "shop", tool: "createCharge" } }).consequence).toBe("financial_or_privileged");
    expect(classifyConsequence({
      tool: "mcp_call",
      args: { app: "notes", tool: "writePage" },
      risky: new Set(["notes:writePage"]),
    }).consequence).toBe("financial_or_privileged");
    expect(classifyConsequence({ tool: "shell_exec", args: { cmd: "echo hi" }, fromBot: true })).toMatchObject({
      consequence: "reversible_write",
      allowTaskGrant: false,
      allowBatch: false,
    });
  });

  it("binds shell, file, mcp, and browser scope tightly", () => {
    const shell = deriveGrantScope({ tool: "shell_exec", args: { cmd: "npm run build --watch" } });
    expect(shell?.summary).toContain("npm run build");
    expect(grantScopeMatches(shell!.scope, { tool: "shell_exec", args: { cmd: "npm run build" } })).toBe(true);
    expect(grantScopeMatches(shell!.scope, { tool: "shell_exec", args: { cmd: "npm run test" } })).toBe(false);
    expect(grantScopeMatches(shell!.scope, { tool: "shell_exec", args: { cmd: "npm run build", cwd: "/home/bot/other" } })).toBe(false);
    expect(grantScopeMatches(shell!.scope, { tool: "shell_exec", args: { cmd: "npm run build", env: { A: "1" } } })).toBe(false);

    const echo = deriveGrantScope({ tool: "shell_exec", args: { cmd: "echo hi" } });
    expect(grantScopeMatches(echo!.scope, { tool: "shell_exec", args: { cmd: "echo yo" } })).toBe(false);

    const file = deriveGrantScope({ tool: "fs_write", args: { path: "/home/bot/proj/a.ts" } });
    expect(file?.summary).toBe("目录 /home/bot/proj 中的文件");
    expect(grantScopeMatches(file!.scope, { tool: "fs_write", args: { path: "/home/bot/proj/b.ts" } })).toBe(true);
    expect(grantScopeMatches(file!.scope, { tool: "fs_write", args: { path: "/home/bot/proj/sub/c.ts" } })).toBe(false);
    expect(grantScopeMatches(file!.scope, { tool: "fs_write", args: { path: "/home/bot/proj2/a.ts" } })).toBe(false);
    const top = deriveGrantScope({ tool: "fs_write", args: { path: "/home/bot/a.ts" } });
    expect(grantScopeMatches(top!.scope, { tool: "fs_write", args: { path: "/home/bot/b.ts" } })).toBe(false);

    const call = deriveGrantScope({ tool: "mcp_call", args: { app: "notes", tool: "writePage", arguments: { path: "/home/bot/a", title: "one" } } });
    expect(grantScopeMatches(call!.scope, { tool: "mcp_call", args: { app: "notes", tool: "writePage", arguments: { path: "/home/bot/a", title: "two" } } })).toBe(true);
    expect(grantScopeMatches(call!.scope, { tool: "mcp_call", args: { app: "notes", tool: "writePage", arguments: { path: "/home/bot/b" } } })).toBe(false);
    expect(grantScopeMatches(call!.scope, { tool: "mcp_call", args: { app: "notes", tool: "writePage", arguments: {} } })).toBe(false);

    const open = deriveGrantScope({ tool: "browser_open", args: { url: page } });
    expect(grantScopeMatches(open!.scope, { tool: "browser_scroll", args: { url: "https://evil.example/docs/start" }, browserUrl: page })).toBe(true);
    expect(grantScopeMatches(open!.scope, { tool: "browser_scroll", args: { url: page }, browserUrl: "https://evil.example/docs/start" })).toBe(false);
  });
});
