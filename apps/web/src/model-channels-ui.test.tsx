import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Outlet, RouterProvider, createMemoryHistory, createRootRoute, createRoute, createRouter } from "@tanstack/react-router";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AdminChannels, validateChannelDraft } from "./admin-channels.js";
import { AdminUsers } from "./admin.js";
import { ChannelModelPicker, deriveProfileSelection } from "./model-picker.js";
import type { ModelChannelChoice } from "./api.js";

const channels: ModelChannelChoice[] = [
  {
    id: "ch-a",
    name: "渠道甲",
    isDefault: true,
    allowCustomModels: false,
    models: [{ id: "alpha", label: "Alpha 展示名", vision: true }],
  },
  {
    id: "ch-b",
    name: "渠道乙",
    isDefault: false,
    allowCustomModels: true,
    models: [{ id: "beta", label: "", vision: false }],
  },
];

function adminChannelsHtml(): string {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(["admin-channels"], {
    channels: [
      {
        id: "ch-a",
        name: "渠道甲",
        baseUrl: "http://127.0.0.1:9/v1",
        apiType: "openai-completions",
        hasApiKey: true,
        models: [{ id: "alpha", label: "Alpha 展示名", vision: true, contextTokens: 32000, maxTokens: 1000, enabled: true }],
        allowCustomModels: false,
        enabled: true,
        isDefault: true,
        createdAt: "now",
        updatedAt: "now",
      },
    ],
  });
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <AdminChannels />
    </QueryClientProvider>,
  );
}

async function provisionHtml(): Promise<string> {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(["admin-users"], {
    users: [{
      id: "u2",
      email: "bob@example.com",
      name: "Bob",
      status: "active",
      provisioned: false,
      machineState: null,
      botCount: 0,
      tasks7d: 0,
      subject: null,
      maxBots: null,
      maxConcurrentTasks: null,
      maxRoutines: null,
      taskTokenBudget: null,
      taskMaxSteps: null,
      taskMaxDurationSec: null,
      showProcess: false,
    }],
  });
  client.setQueryData(["admin-app-reviews"], { pendingCount: 0 });
  client.setQueryData(["admin-machines"], { machines: [] });
  client.setQueryData(["admin-templates"], {
    templates: [{
      id: "general",
      name: "通用助手",
      description: "",
      instructions: "",
      defaultModel: "",
      initialMemories: [],
      welcome: "",
    }],
  });
  client.setQueryData(["admin-channels"], {
    channels: [{
      id: "ch-a",
      name: "渠道甲",
      baseUrl: "http://127.0.0.1:9/v1",
      apiType: "openai-completions",
      hasApiKey: true,
      models: [{ id: "alpha", label: "Alpha 展示名", vision: true, enabled: true }],
      allowCustomModels: false,
      enabled: true,
      isDefault: true,
      createdAt: "now",
      updatedAt: "now",
    }],
  });
  client.setQueryData(["admin-settings"], {
    integration: "none",
    defaultChannel: null,
    provisionDefaults: { maxBots: 5, maxConcurrentTasks: 3, maxRoutines: 8, models: ["fake"] },
  });
  const root = createRootRoute({
    component: () => (
      <QueryClientProvider client={client}>
        <Outlet />
      </QueryClientProvider>
    ),
  });
  const index = createRoute({ getParentRoute: () => root, path: "/", component: AdminUsers });
  const reviews = createRoute({ getParentRoute: () => root, path: "/admin/app-reviews", component: () => null });
  const machines = createRoute({ getParentRoute: () => root, path: "/admin/machines", component: () => null });
  const router = createRouter({
    routeTree: root.addChildren([index, reviews, machines]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  await router.load();
  return renderToStaticMarkup(<RouterProvider router={router} />);
}

describe("model channel UI", () => {
  it("renders channel management controls and never shows saved key plaintext", () => {
    const html = adminChannelsHtml();
    for (const testId of [
      "channel-name",
      "channel-base-url",
      "channel-api-type",
      "channel-api-key",
      "channel-fetch-models",
      "channel-submit",
      "channel-card",
      "channel-default-badge",
      "channel-edit",
      "channel-delete",
      "channel-toggle",
    ]) {
      expect(html, testId).toContain(`data-testid="${testId}"`);
    }
    expect(html).toContain("已加密保存");
    expect(html).toContain("密钥保存后不再回显明文");
    expect(html).toContain("渠道甲");
    expect(html).toContain("Alpha 展示名");
    expect(html).toContain("http://127.0.0.1:9/v1");
  });

  it("offers channel and linked model selects when local channels exist", async () => {
    const html = await provisionHtml();
    expect(html).toContain('data-testid="provision-channel"');
    expect(html).toContain('data-testid="provision-model"');
    expect(html).toContain("按模板 / 默认渠道");
    expect(html).toContain("渠道甲");
    expect(html).toContain('value="alpha"');
    expect(html).not.toContain("渠道 ID（留空使用默认渠道）");
  });

  it("keeps a bound channel custom model and resets unknown models to the channel default", () => {
    expect(deriveProfileSelection(channels, "ch-b", "my-custom-gpt")).toEqual({ channelId: "ch-b", model: "my-custom-gpt" });
    expect(deriveProfileSelection(channels, "ch-b", "beta")).toEqual({ channelId: "ch-b", model: "beta" });
    expect(deriveProfileSelection(channels, "ch-b", "")).toEqual({ channelId: "ch-b", model: "beta" });
    expect(deriveProfileSelection(channels, "ch-a", "not-listed")).toEqual({ channelId: "ch-a", model: "alpha" });
    expect(deriveProfileSelection(channels, "ch-a", "alpha")).toEqual({ channelId: "ch-a", model: "alpha" });
    expect(deriveProfileSelection(channels, null, "alpha")).toEqual({ channelId: "ch-a", model: "alpha" });
    expect(deriveProfileSelection(channels, "deleted-channel", "beta")).toEqual({ channelId: "ch-a", model: "alpha" });
    expect(deriveProfileSelection([], null, "env-model")).toEqual({ channelId: "", model: "env-model" });
  });

  it("validates model id, duplicate ids, positive integer limits and output <= context", () => {
    const base = {
      name: "渠道",
      baseUrl: "http://127.0.0.1:9/v1",
      apiType: "openai-completions" as const,
      apiKey: "",
      allowCustomModels: false,
      enabled: true,
      isDefault: false,
      models: [],
    };
    const row = { id: "m1", label: "", vision: false, contextTokens: "", maxTokens: "", enabled: true };
    expect(validateChannelDraft(base)).toBe("");
    expect(validateChannelDraft({ ...base, models: [{ ...row, id: "  " }] })).toContain("不能为空");
    expect(validateChannelDraft({ ...base, models: [{ ...row, contextTokens: "abc" }] })).toContain("正整数");
    expect(validateChannelDraft({ ...base, models: [{ ...row, maxTokens: "0" }] })).toContain("正整数");
    expect(validateChannelDraft({ ...base, models: [{ ...row, contextTokens: "1000", maxTokens: "2000" }] })).toContain("不得超过");
    expect(validateChannelDraft({ ...base, models: [row, row] })).toContain("重复");
    expect(validateChannelDraft({ ...base, models: [{ ...row, contextTokens: "1000", maxTokens: "500" }] })).toBe("");
  });

  it("shows a custom model input only when the selected channel allows custom models", () => {
    const list = renderToStaticMarkup(
      <ChannelModelPicker channels={channels} channelId="ch-a" model="alpha" onChange={() => {}} prefix="pick" />,
    );
    expect(list).toContain('data-testid="pick-channel"');
    expect(list).toContain('data-testid="pick-model"');
    expect(list).not.toContain('data-testid="pick-custom-model"');
    expect(list).toContain("Alpha 展示名 · alpha（看图）");

    const custom = renderToStaticMarkup(
      <ChannelModelPicker channels={channels} channelId="ch-b" model="my-model" onChange={() => {}} prefix="pick" />,
    );
    expect(custom).toContain('data-testid="pick-custom-model"');
    expect(custom).toContain('value="my-model"');
    expect(custom).toContain("该渠道允许手填自定义模型名");
  });
});
