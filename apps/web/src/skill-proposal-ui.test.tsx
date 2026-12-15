import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Outlet, RouterProvider, createMemoryHistory, createRootRoute, createRoute, createRouter } from "@tanstack/react-router";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AdminSettings } from "./admin.js";
import { SkillProposalDetail } from "./skill-proposals.js";

function clientWith(data: Array<[unknown[], unknown]>): QueryClient {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  for (const [key, value] of data) client.setQueryData(key, value);
  return client;
}

describe("skill proposal surfaces", () => {
  it("shows the admin policy fields", () => {
    const client = clientWith([[
      ["admin-settings"],
      {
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
        skillProposalPolicy: {
          enabled: true,
          maxPerBotPerDay: 3,
          maxPendingPerUser: 10,
          maxPerTask: 1,
          minTaskSteps: 2,
          minContentChars: 80,
        },
      },
    ]]);
    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <AdminSettings />
      </QueryClientProvider>,
    );
    expect(html).toContain('data-testid="skill-proposal-policy"');
    expect(html).toContain('data-testid="skill-proposal-enabled"');
    expect(html).toContain('data-testid="skill-proposal-minContentChars"');
    expect(html).toContain("value=\"80\"");
  });

  it("shows the draft body, diff, source link, and bot choice", async () => {
    const client = clientWith([
      [["skill-proposal", "draft-1"], {
        id: "draft-1",
        skillName: "review-notes",
        description: "Summarize a finished task",
        note: "以后还会用到",
        state: "pending",
        contentMarkdown: "---\nname: review-notes\n---\nbody\n",
        bot: { id: "bot-a", name: "Alpha" },
        taskId: "task-1",
        conversationId: "conv-1",
        diff: " context\n+added line",
        suggestedBotIds: ["bot-a"],
        rejectReason: null,
      }],
      [["bots"], { bots: [{ id: "bot-a", name: "Alpha" }, { id: "bot-b", name: "Beta" }] }],
    ]);
    const root = createRootRoute({
      component: () => (
        <QueryClientProvider client={client}>
          <Outlet />
        </QueryClientProvider>
      ),
    });
    const index = createRoute({
      getParentRoute: () => root,
      path: "/",
      component: () => <SkillProposalDetail id="draft-1" onChanged={async () => {}} onClose={() => {}} />,
    });
    const chat = createRoute({
      getParentRoute: () => root,
      path: "/b/$botId",
      validateSearch: (search: Record<string, unknown>) => search,
      component: () => null,
    });
    const router = createRouter({
      routeTree: root.addChildren([index, chat]),
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });
    await router.load();
    const html = renderToStaticMarkup(<RouterProvider router={router} />);
    expect(html).toContain('data-testid="skill-proposal-detail"');
    expect(html).toContain('data-testid="skill-proposal-back"');
    expect(html).toContain("返回");
    expect(html).toContain('data-testid="skill-proposal-note"');
    expect(html).toContain("以后还会用到");
    expect(html).toContain('data-testid="skill-proposal-diff"');
    expect(html).toContain("+added line");
    expect(html).toContain('data-testid="skill-proposal-source"');
    expect(html).toContain("conversationId=conv-1");
    expect(html).toContain('data-testid="skill-proposal-approve"');
    expect(html).toContain('data-testid="skill-proposal-reject"');
    expect(html).toContain("Alpha");
    expect(html).toContain("Beta");
  });
});
