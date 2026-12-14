import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Outlet, RouterProvider, createMemoryHistory, createRootRoute, createRoute, createRouter } from "@tanstack/react-router";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AdminTemplates, AdminUsers } from "./admin.js";

const template = {
  id: "general",
  name: "通用",
  description: "默认模板",
  instructions: "",
  defaultModel: "fake",
  initialMemories: [],
  welcome: "",
  spec: { cpu: 2, memMb: 2048, diskGb: 20 },
  maxBots: 2,
  maxRoutines: 0,
  taskTokenBudget: 0,
  preinstalledAppIds: ["app-alpha"],
};

function client(): QueryClient {
  return new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
}

function renderTemplates(): string {
  const queryClient = client();
  queryClient.setQueryData(["admin-templates"], { templates: [template] });
  queryClient.setQueryData(["admin-apps"], {
    apps: [
      { id: "app-alpha", name: "阿尔法", source: "official", versions: [{ id: "v1", version: "1.0.0", status: "published", recommended: true }] },
      { id: "app-beta", name: "贝塔", source: "official", versions: [] },
      { id: "app-user", name: "用户应用", source: "user", versions: [] },
    ],
  });
  return renderToStaticMarkup(
    <QueryClientProvider client={queryClient}>
      <AdminTemplates />
    </QueryClientProvider>,
  );
}

function labeled(html: string, name: string, testId: string): string {
  const labels = [...html.matchAll(/<label\b[^>]*>[\s\S]*?<\/label>/g)].map((match) => match[0]);
  return labels.find((label) => {
    const text = label.replace(/<[^>]+>/g, "");
    if (!text.includes(name)) return false;
    if (!label.includes(`data-testid="${testId}"`)) return false;
    return /<(?:input|textarea)\b/.test(label);
  }) ?? "";
}

function fieldTag(html: string, testId: string): string {
  return html.match(new RegExp(`<(?:input|textarea|select)\\b[^>]*data-testid="${testId}"[^>]*>`))?.[0] ?? "";
}

async function renderUsers(): Promise<string> {
  const queryClient = client();
  queryClient.setQueryData(["admin-users"], {
    users: [{
      id: "u2",
      email: "bob@example.com",
      name: "鲍勃",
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
  queryClient.setQueryData(["admin-app-reviews"], { pendingCount: 0 });
  queryClient.setQueryData(["admin-machines"], { machines: [] });
  queryClient.setQueryData(["admin-templates"], { templates: [template] });
  queryClient.setQueryData(["admin-settings"], {
    integration: "none",
    defaultChannel: null,
    provisionDefaults: { maxBots: 5, maxConcurrentTasks: 3, maxRoutines: 8, models: ["fake"] },
  });
  const root = createRootRoute({
    component: () => (
      <QueryClientProvider client={queryClient}>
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

describe("template resource fields", () => {
  it("labels every new template control and lists only catalog apps", () => {
    const html = renderTemplates();
    for (const [name, testId] of [
      ["CPU", "template-cpu"],
      ["内存 MB", "template-memMb"],
      ["磁盘 GB", "template-diskGb"],
      ["bot 数上限", "template-maxBots"],
      ["并发任务上限", "template-maxConcurrentTasks"],
      ["定时任务上限", "template-maxRoutines"],
      ["单任务 token 预算", "template-taskTokenBudget"],
      ["单任务步数上限", "template-taskMaxSteps"],
      ["单任务时长上限秒", "template-taskMaxDurationSec"],
    ] as const) {
      const label = labeled(html, name, testId);
      expect(label, name).not.toBe("");
      expect(label).not.toContain(`placeholder="${name}"`);
    }
    const apps = [...html.matchAll(/<input\b[^>]*data-testid="template-app"[^>]*>/g)].map((match) => match[0]);
    expect(apps).toHaveLength(2);
    expect(apps.map((tag) => tag.match(/value="([^"]+)"/)?.[1])).toEqual(["app-alpha", "app-beta"]);
    expect(html).not.toContain("app-user");
    expect(labeled(html, "名字", "template-name")).toContain("required");
    expect(html).toContain('data-testid="template-edit"');
    expect(html).toContain("2 CPU / 2048 MB / 20 GB");
    expect(html).toContain("app-alpha");
  });
});

describe("provision defaults from the selected template", () => {
  it("shows the template spec, quota and task limits on first paint", async () => {
    const html = await renderUsers();
    expect(fieldTag(html, "provision-bots")).toContain('value="2"');
    expect(fieldTag(html, "provision-routines")).toContain('value="0"');
    expect(fieldTag(html, "provision-tasks")).toContain('value="3"');
    expect(fieldTag(html, "provision-budget")).toContain('value="0"');
    expect(fieldTag(html, "provision-steps")).toContain('value=""');
    expect(fieldTag(html, "provision-duration")).toContain('value=""');
    expect(fieldTag(html, "provision-cpu")).toContain('value="2"');
    expect(fieldTag(html, "provision-memMb")).toContain('value="2048"');
    expect(fieldTag(html, "provision-diskGb")).toContain('value="20"');
  });

  it("offers a batch section with per-user checkboxes and a roster", async () => {
    const html = await renderUsers();
    expect(html).toContain('data-testid="batch-user"');
    expect(html).toContain('data-testid="batch-roster"');
    expect(html).toContain('data-testid="batch-submit"');
    expect(html).toContain("bob@example.com");
  });
});