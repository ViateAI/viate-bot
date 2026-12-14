import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Outlet, RouterProvider, createMemoryHistory, createRootRoute, createRoute, createRouter } from "@tanstack/react-router";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { Bot, ChatMessage } from "./api.js";
import { AdminSettings } from "./admin.js";
import { ChatPage } from "./chat.js";

vi.mock("./computer.js", () => ({ Computer: () => null }));
vi.mock("./routines.js", () => ({ Routines: () => null }));
vi.mock("./approval.js", () => ({ ApprovalList: () => null, ApprovalRules: () => null }));

function message(kind: "bot_message" | "bot_reply"): ChatMessage {
  return {
    id: kind,
    role: "user",
    text: "结论",
    taskId: "task-1",
    createdAt: "2020-01-01T00:00:00.000Z",
    notice: {
      kind,
      noticeId: "m-1",
      peerName: "Ada",
      peerOwnerName: "甲",
      crossUser: true,
      peerBotId: "should-not-link",
      peerConversationId: "should-not-link",
    },
  };
}

async function html(messages: ChatMessage[]): Promise<string> {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const bot: Bot = { id: "bot-1", name: "Bea", bio: "", avatar: null, model: "gpt-test", instructions: "", updatedAt: "2020-01-01T00:00:00.000Z" };
  queryClient.setQueryData(["bot", "bot-1"], { bot });
  queryClient.setQueryData(["conversations", "bot-1"], { conversations: [{ id: "conv-1" }] });
  queryClient.setQueryData(["messages", "conv-1"], { messages });
  queryClient.setQueryData(["tasks", "conv-1"], { tasks: [] });
  queryClient.setQueryData(["memories", "bot-1"], { memories: [] });
  const root = createRootRoute({
    component: () => (
      <QueryClientProvider client={queryClient}>
        <Outlet />
      </QueryClientProvider>
    ),
  });
  const index = createRoute({
    getParentRoute: () => root,
    path: "/",
    component: () => <ChatPage botId="bot-1" />,
  });
  const router = createRouter({ routeTree: root.addChildren([index]), history: createMemoryHistory({ initialEntries: ["/"] }) });
  await router.load();
  return renderToStaticMarkup(<RouterProvider router={router} />);
}

describe("cross-user bot cards", () => {
  it("names the colleague and does not link into their conversation", async () => {
    const incoming = await html([message("bot_message")]);
    expect(incoming).toContain("来自甲的Ada的 bot 消息");
    expect(incoming).not.toContain('data-testid="bot-message-jump"');
    expect(incoming).not.toContain("should-not-link");
    const reply = await html([message("bot_reply")]);
    expect(reply).toContain("来自甲的Ada的回复");
    expect(reply).not.toContain('data-testid="bot-message-jump"');
  });
});

describe("admin cross-user switch", () => {
  it("renders the deployment switch off by default", () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    client.setQueryData(["admin-settings"], {
      integration: "none",
      defaultChannel: null,
      platformPrompt: { version: 1, text: "" },
      modelLimits: {},
      modelDefaults: { contextTokens: 8000, maxTokens: 2000 },
      taskTokenBudget: 0,
      taskMaxSteps: 0,
      taskMaxDurationSec: 0,
      models: ["fake"],
      modelRate: { userPerMin: 0, botPerMin: 0 },
      fsConfine: true,
      fsConfineConfig: { enabled: true, allow: [], deny: [] },
    });
    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <AdminSettings />
      </QueryClientProvider>,
    );
    expect(html).toContain("允许同部署跨用户 bot 通信");
    expect(html).toContain('data-testid="cross-user-bot-messaging"');
    expect(html).not.toContain('data-testid="cross-user-bot-messaging" checked');
  });
});
