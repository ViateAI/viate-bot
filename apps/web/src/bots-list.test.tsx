import { describe, expect, it } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Outlet, RouterProvider, createMemoryHistory, createRootRoute, createRoute, createRouter } from "@tanstack/react-router";
import { renderToStaticMarkup } from "react-dom/server";
import { BotSidebar, botMatches } from "./bots.js";

const bot = { name: "霁青", model: "grok-4.7", bio: "夜里值守", instructions: "先看日志" };

describe("bot search", () => {
  it("matches name, model, bio, and instructions without case", () => {
    expect(botMatches(bot, " ")).toBe(true);
    expect(botMatches(bot, "霁")).toBe(true);
    expect(botMatches(bot, "GROK")).toBe(true);
    expect(botMatches(bot, "值守")).toBe(true);
    expect(botMatches(bot, "日志")).toBe(true);
    expect(botMatches(bot, "不存在")).toBe(false);
  });
});

describe("bot activity row", () => {
  it("keeps status on the second line and does not repeat 处理中 beside the name", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    client.setQueryData(["me"], { id: "u1", email: "ada@example.com", name: "Ada", isAdmin: false, provisioned: true, csrf: "tok" });
    client.setQueryData(["models"], { models: ["fake"], unrestricted: false });
    client.setQueryData(["bots"], {
      bots: [
        { id: "bot-1", name: "一个很长很长的值班伙伴", bio: "", avatar: null, model: "fake", instructions: "", primary: true, activity: { state: "waiting_approval" } },
        { id: "bot-2", name: "运行伙伴", bio: "", avatar: null, model: "fake", instructions: "", activity: { state: "running", label: "正在执行命令" } },
        { id: "bot-3", name: "后台伙伴", bio: "", avatar: null, model: "fake", instructions: "", activity: { state: "running" } },
        { id: "bot-4", name: "空闲伙伴", bio: "空闲简介", avatar: null, model: "fake", instructions: "", activity: null },
      ],
    });
    const root = createRootRoute({
      component: () => (
        <QueryClientProvider client={client}>
          <Outlet />
        </QueryClientProvider>
      ),
    });
    const index = createRoute({ getParentRoute: () => root, path: "/", component: () => <BotSidebar activeId="bot-1" /> });
    const router = createRouter({ routeTree: root.addChildren([index]), history: createMemoryHistory({ initialEntries: ["/"] }) });
    await router.load();
    const page = renderToStaticMarkup(<RouterProvider router={router} />);
    const row = (id: string) => {
      const start = page.indexOf(`href="/b/${id}"`);
      return page.slice(start, page.indexOf("</a>", start));
    };
    const waiting = row("bot-1");
    expect(waiting).toContain("一个很长很长的值班伙伴");
    expect(waiting).toContain("主 bot");
    expect(waiting).toContain('data-testid="bot-activity" data-state="waiting_approval"');
    expect(waiting).toContain("等你批准");
    expect(waiting).toContain('data-testid="bot-busy"');
    expect(waiting).not.toContain("处理中");
    const running = row("bot-2");
    expect(running).toContain('data-state="running"');
    expect(running).toContain("正在执行命令");
    expect(running).not.toMatch(/data-testid="bot-busy"[^>]*>\s*处理中/);
    const plain = row("bot-3");
    expect(plain).toContain('data-testid="bot-activity" data-state="running"');
    expect(plain).toContain(">处理中<");
    expect(plain).not.toMatch(/data-testid="bot-busy"[^>]*>\s*处理中/);
    const idle = row("bot-4");
    expect(idle).toContain("空闲简介");
    expect(idle).not.toContain("bot-busy");
    expect(idle).not.toContain("bot-activity");
    expect(page.match(/data-testid="bot-busy"/g)).toHaveLength(3);
  });
});
