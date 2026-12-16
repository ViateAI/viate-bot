import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Browser, Locator, Page } from "playwright-core";

const first = { id: "first", name: "alpha", source: "catalog", visibility: "all", userIds: [], versions: [] };
const second = { ...first, id: "second", name: "beta" };
const newApp = { ...first, id: "new", name: "new-tool", visibility: "hidden" };
const secretName = "a".repeat(64);
const longError = "error".repeat(100);
const value = "test-only-value";
const stamp = "2026-01-01T00:00:00.000Z";
const review = { id: "first", name: "alpha", version: "1.0.0", kinds: ["MCP"], requester: "Ada", bot: null, createdAt: stamp, state: "pending" };
const catalog = [first, second, ...Array.from({ length: 22 }, (_, i) => ({ id: `tool-${i}`, name: `tool-${String(i).padStart(2, "0")}`, visibility: "private" }))]
  .map((app) => ({ ...app, source: "catalog", version: { id: `v-${app.id}`, version: "1.0.0", recommended: true } }));

async function fixtures(page: Page, options: { meStatus?: number; isAdmin?: boolean; emptySecrets?: boolean; goals?: boolean } = {}) {
  let adminApps = [first, second];
  let catalogApps = catalog;
  let failApps = false;
  let failUpdate = true;
  let requests = [review];
  const secrets = options.emptySecrets ? [] : [{ name: secretName, updatedAt: stamp }, { name: "beta", updatedAt: stamp }];
  await page.route("**/api/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    const method = route.request().method();
    const send = (json: object, status = 200) => route.fulfill({ status, json });
    if (path === "/api/me") return options.meStatus
      ? send({ error: "not signed in" }, options.meStatus)
      : send({ id: "u1", name: "Ada", email: "ada@example.com", isAdmin: options.isAdmin ?? true, provisioned: true, csrf: "fixture-csrf" });
    if (path === "/api/apps") return send({ apps: catalogApps });
    if (path === "/api/apps/installs") return send({ installs: [] });
    if (path === "/api/apps/private") {
      const app = { ...newApp, visibility: "private" };
      catalogApps = [...catalogApps, { ...app, version: { id: "v-new", version: "1.0.0", recommended: true } }];
      return send({ appId: app.id, name: app.name, version: "1.0.0", warnings: [] });
    }
    if (path === "/api/admin/apps") return failApps ? send({ error: "refresh failed" }, 500) : send({ apps: adminApps });
    if (path === "/api/admin/apps/upload") {
      adminApps = [...adminApps, newApp];
      return send({ appId: newApp.id, name: newApp.name, version: "1.0.0", warnings: [] });
    }
    if (path === "/api/admin/users") return send({ users: [] });
    if (path === "/api/admin/app-reviews") return send({ pendingCount: requests.length, requests });
    if (path === "/api/admin/app-reviews/first/approve") {
      requests = [];
      return send({});
    }
    if (path === "/api/admin/app-reviews/first") return send({ ...review, manifest: "{}", note: "测试说明", sha256: "a".repeat(64), files: [], mcp: [], config: [], routines: [], diff: null });
    if (path === "/api/approvals") return send({ approvals: [{ id: "tool-approval", taskId: "test-task", tool: "mcp_call", args: { tool: "search" } }] });
    if (path === "/api/bots") {
      return send(options.goals
        ? { bots: [{ id: "b1", name: "文件伙伴", bio: "整理报告与附件", instructions: "", avatar: null, model: "test", primary: true, activity: null }] }
        : {});
    }
    if (path === "/api/goals" && options.goals) {
      return send({
        goals: [
          {
            id: "goal-1",
            botId: "b1",
            title: "三个月内上线独立博客并持续更新",
            description: "先整理已有文章，再确定发布节奏，每周至少更新一篇并复盘阅读数据。".repeat(2),
            status: "active",
            proactiveEnabled: true,
            dueAt: "2027-03-01T00:00:00.000Z",
            lastProgressSummary: "已经整理三篇待发文章，列出发布前检查清单。".repeat(2),
            lastProgressAt: stamp,
            sourceTaskId: null,
            lastInspectedAt: stamp,
            createdAt: stamp,
            updatedAt: stamp,
          },
          {
            id: "goal-2",
            botId: "b1",
            title: "伙伴提议的新目标：每周拍一组照片",
            description: "从对话里提议，等待用户确认后才参与巡检。",
            status: "draft",
            proactiveEnabled: false,
            dueAt: null,
            lastProgressSummary: "",
            lastProgressAt: null,
            sourceTaskId: "task-source",
            lastInspectedAt: null,
            createdAt: stamp,
            updatedAt: stamp,
          },
        ],
        proposals: [
          {
            id: "prop-1",
            goalId: "goal-1",
            goalTitle: "三个月内上线独立博客并持续更新",
            triggerKind: "opportunity",
            headline: "先整理发布清单并检查桌面端排版",
            whyNow: "对话已经安静一段时间，目标到了回看节奏，适合先做只读准备。",
            prepSummary: "已梳理三篇待发文章、发布步骤和待确认的封面图片清单。超长内容用来确认窄屏不会横向溢出。".repeat(2),
            actionPrompt: "按清单完成发布前检查，并输出一份待确认的发布顺序。",
            status: "pending",
            userDirection: null,
            executeTaskId: null,
            decidedAt: null,
            createdAt: stamp,
          },
          {
            id: "prop-2",
            goalId: "goal-1",
            goalTitle: "三个月内上线独立博客并持续更新",
            triggerKind: "stalled",
            headline: "整理发布素材并完成发布前检查",
            whyNow: "目标停滞超过阈值，适合先补齐发布前检查。",
            prepSummary: "已整理素材目录和桌面端排版检查项。",
            actionPrompt: "整理素材并输出发布前检查结果。",
            status: "redirected",
            userDirection: "先只检查桌面端",
            executeTaskId: "task-exec",
            decidedAt: stamp,
            createdAt: stamp,
            execution: {
              taskId: "task-exec",
              state: "succeeded",
              error: null,
              elapsedMs: 5000,
              totalTokens: 120,
              tokenBudget: 400,
              costUsd: "0.25",
              resultSummary: "已完成发布前检查，下一步可以定稿。",
            },
          },
        ],
        policies: [
          { id: "pol-1", goalId: null, mode: "never", scopeLabel: "融资和报价话题永不主动提", matchJson: JSON.stringify({ topics: ["融资", "报价"] }), revokedAt: null, createdAt: stamp },
          { id: "pol-2", goalId: "goal-1", mode: "auto", scopeLabel: "整理资料可以直接开始", matchJson: JSON.stringify({ topics: ["整理资料"] }), revokedAt: null, createdAt: stamp },
        ],
        inspections: [
          { id: "ins-1", triggerSource: "schedule", taskId: "task-i", state: "proposed", skipReason: null, proposalId: "prop-1", startedAt: stamp, endedAt: stamp, tokensUsed: 320 },
          { id: "ins-2", triggerSource: "manual", taskId: "task-j", state: "budget_stopped", skipReason: "budget_exhausted", proposalId: null, startedAt: stamp, endedAt: stamp, tokensUsed: 12000 },
        ],
        settings: {
          botId: "b1",
          userId: "u1",
          proactiveGoalsEnabled: true,
          dailyInspectionLimit: 12,
          minIntervalMinutes: 60,
          quietMinutes: 120,
          inspectTokenBudget: 12000,
          dailyProposalLimit: 3,
          dndStart: "23:00",
          dndEnd: "08:00",
          timezone: "Asia/Shanghai",
          stallHours: 72,
          dueSoonHours: 72,
          updatedAt: stamp,
        },
      });
    }
    if (path === "/api/secrets") return send({ secrets });
    if (path.startsWith("/api/secrets/")) {
      const name = path.slice("/api/secrets/".length);
      if (method === "DELETE") return send({ error: longError }, 400);
      if (name === secretName && failUpdate) {
        failUpdate = false;
        return send({ error: longError }, 400);
      }
      if (!secrets.some((item) => item.name === name)) secrets.push({ name, updatedAt: stamp });
      return send({ value }); // Deliberately hostile response: never render the value.
    }
    return send({});
  });
  return { rejectAppRefresh: () => { failApps = true; } };
}

async function visible(locator: Locator) {
  await locator.waitFor({ state: "visible" });
}

async function noOverflow(page: Page) {
  const overflows = await page.locator("html, .stage-fill, .work-page, .work-page-wide").evaluateAll((nodes) =>
    nodes.filter((node) => node.scrollWidth > node.clientWidth).map((node) => node.className || node.tagName));
  assert.deepEqual(overflows, [], "横向溢出");
}

const cases = {
  async "work route auth states use the same left-aligned frame"(page: Page, baseURL: string) {
    await fixtures(page, { meStatus: 403 });
    await page.goto(`${baseURL}/apps`);
    const auth = page.getByText("需要登录。", { exact: true });
    await visible(auth);
    assert.equal(await auth.evaluate((el) => el.getBoundingClientRect().width), 1360);
    assert.equal(await auth.evaluate((el) => el.getBoundingClientRect().left), await page.locator(".stage-fill").evaluate((el) => el.getBoundingClientRect().left));
    await fixtures(page, { isAdmin: false });
    await page.goto(`${baseURL}/admin/templates`);
    const denied = page.getByTestId("not-found");
    await visible(denied);
    assert.equal(await denied.evaluate((el) => el.getBoundingClientRect().width), 1120);
  },

  async "apps default, empty results, breakpoint changes, and mobile return"(page: Page, baseURL: string) {
    await fixtures(page);
    await page.goto(`${baseURL}/apps`);
    const detail = page.getByTestId("app-detail");
    const search = page.getByTestId("apps-search");
    const rows = page.getByTestId("app-card");
    await visible(detail.getByRole("heading", { name: "alpha", exact: true }));
    await visible(search);
    assert.equal(await rows.count(), catalog.length);
    assert.equal(await detail.getByRole("heading", { name: "beta", exact: true }).count(), 0);
    assert.equal(await search.evaluate((input) => input.getBoundingClientRect().left) < await detail.evaluate((panel) => panel.getBoundingClientRect().left), true);
    await rows.filter({ hasText: "beta" }).click();
    await search.fill("no match");
    assert.equal(await page.getByText("没有匹配的应用。", { exact: true }).count(), 2, "详情应显示无匹配，而非一直刷新");
    await search.fill("alpha");
    await visible(detail.getByRole("heading", { name: "alpha", exact: true }));
    await page.setViewportSize({ width: 1023, height: 812 });
    await visible(search);
    await detail.waitFor({ state: "detached" });
    await page.setViewportSize({ width: 1024, height: 812 });
    await visible(detail.getByRole("heading", { name: "alpha", exact: true }));
    await page.setViewportSize({ width: 375, height: 812 });
    await detail.waitFor({ state: "detached" });
    await page.getByTestId("apps-filter-private").click();
    await search.fill("tool-");
    const row = rows.filter({ hasText: "tool-15" });
    await row.scrollIntoViewIfNeeded();
    const scroll = await page.locator(".stage-fill").evaluate((el) => el.scrollTop);
    assert.ok(scroll > 0);
    await row.press("Enter");
    await visible(detail.getByRole("heading", { name: "tool-15", exact: true }));
    assert.equal(await search.isVisible(), false);
    await detail.getByRole("button", { name: "返回", exact: true }).press("Enter");
    await visible(search);
    await page.waitForFunction(() => document.activeElement?.getAttribute("data-app-id") === "tool-15");
    assert.equal(await search.inputValue(), "tool-");
    assert.equal(await page.getByTestId("apps-filter-private").getAttribute("aria-pressed"), "true");
    assert.equal(await page.locator(".stage-fill").evaluate((el) => el.scrollTop), scroll);
    await noOverflow(page);
  },

  async "private app creation selects the new item despite old filters"(page: Page, baseURL: string) {
    await fixtures(page);
    await page.goto(`${baseURL}/apps`);
    const search = page.getByTestId("apps-search");
    await search.fill("alpha");
    await page.getByTestId("app-private-open").click();
    await page.getByRole("button", { name: /MCP/ }).click();
    await page.getByTestId("app-private-name").fill(newApp.name);
    await page.getByTestId("app-private-url").fill("https://example.test/mcp");
    await page.getByTestId("app-private-submit").click();
    await visible(page.getByTestId("app-detail").getByRole("heading", { name: newApp.name, exact: true }));
    assert.equal(await search.inputValue(), "");
    assert.equal(await page.getByTestId("apps-filter-private").getAttribute("aria-pressed"), "true");
  },

  async "admin default editor survives filtering, resize and refresh failure until discard"(page: Page, baseURL: string) {
    const { rejectAppRefresh } = await fixtures(page);
    await page.goto(`${baseURL}/admin/apps`);
    const detail = page.getByRole("article", { name: "应用详情" });
    const search = page.getByTestId("admin-app-search");
    const alpha = detail.getByRole("heading", { name: "alpha", exact: true });
    const scope = detail.getByRole("button", { name: "仅推送", exact: true });
    await visible(alpha);
    await visible(search);
    assert.equal(await page.getByTestId("admin-app-row").count(), 2);
    assert.equal(await detail.getByRole("heading", { name: "beta", exact: true }).count(), 0);
    assert.equal(await search.evaluate((input) => input.getBoundingClientRect().left) < await detail.evaluate((panel) => panel.getBoundingClientRect().left), true);
    await scope.click();
    await search.fill("beta");
    assert.equal(await alpha.isVisible(), true, "筛选不得卸载未保存的桌面默认编辑器");
    assert.equal(await scope.getAttribute("aria-pressed"), "true");
    await page.setViewportSize({ width: 375, height: 812 });
    await visible(alpha);
    await detail.getByRole("button", { name: "返回", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "还有未保存的修改" });
    await dialog.getByRole("button", { name: "取消", exact: true }).click();
    assert.equal(await scope.getAttribute("aria-pressed"), "true");
    rejectAppRefresh();
    await page.getByRole("button", { name: "刷新", exact: true }).click();
    await visible(page.getByRole("alert").filter({ hasText: "refresh failed" }));
    await visible(alpha);
    await detail.getByRole("button", { name: "返回", exact: true }).click();
    await dialog.getByRole("button", { name: "离开", exact: true }).click();
    await visible(search);
    assert.equal(await search.inputValue(), "beta");
    assert.equal(await detail.count(), 0);
    await page.getByTestId("admin-app-row").filter({ hasText: "beta" }).click();
    await visible(detail.getByRole("heading", { name: "beta", exact: true }));
  },

  async "admin upload selects the new app even after a prior search"(page: Page, baseURL: string) {
    await fixtures(page);
    await page.goto(`${baseURL}/admin/apps`);
    const search = page.getByTestId("admin-app-search");
    await search.fill("alpha");
    await page.getByRole("button", { name: "上传", exact: true }).click();
    await page.getByTestId("admin-app-file").setInputFiles({ name: "test.zip", mimeType: "application/zip", buffer: Buffer.from("mock upload") });
    await page.getByTestId("admin-upload-submit").click();
    await visible(page.getByText("已上传 new-tool 1.0.0。新应用保持未公开，直到你保存可见范围。", { exact: true }));
    assert.equal(await search.inputValue(), "");
    await visible(page.getByRole("article", { name: "应用详情" }).getByRole("heading", { name: newApp.name, exact: true }));
  },

  async "review list does not open mobile detail and falls back after decision"(page: Page, baseURL: string) {
    await fixtures(page);
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto(`${baseURL}/admin/app-reviews`);
    const row = page.getByTestId("admin-review-first");
    const detail = page.getByTestId("admin-review-detail");
    await visible(row);
    assert.equal(await detail.count(), 0, "手机应停在列表");
    assert.equal(await row.getAttribute("aria-pressed"), null);
    assert.ok((await row.boundingBox())!.height >= 44);
    await row.press("Enter");
    await visible(detail);
    assert.equal(await row.isVisible(), false);
    const back = page.getByRole("button", { name: "返回", exact: true });
    assert.ok((await back.boundingBox())!.height >= 44);
    await back.press("Enter");
    await visible(row);
    await page.waitForFunction(() => document.activeElement?.getAttribute("data-testid") === "admin-review-first");
    await page.setViewportSize({ width: 1280, height: 800 });
    await visible(detail);
    await visible(row);
    assert.equal(await row.getAttribute("aria-pressed"), "true");
    await page.getByTestId("admin-review-approve").click();
    await visible(page.getByText("没有发布申请"));
    await detail.waitFor({ state: "detached" });
  },

  async "secret actions stay grouped and keyboard update closes after save"(page: Page, baseURL: string) {
    await fixtures(page);
    await page.goto(`${baseURL}/secrets`);
    const row = page.getByRole("list", { name: "密钥列表" }).getByRole("listitem").filter({ hasText: secretName });
    // Native summary was previously exposed as a disclosure, not a button.
    const edit = row.getByText("更新值", { exact: true });
    const remove = row.getByRole("button", { name: "删除", exact: true });
    await visible(edit);
    const before = (await edit.boundingBox())!;
    await edit.press("Enter");
    const after = (await edit.boundingBox())!;
    const removeBox = (await remove.boundingBox())!;
    assert.equal(after.y, before.y, "展开不应移动更新按钮");
    assert.equal(after.y, removeBox.y);
    assert.ok(removeBox.x - (after.x + after.width) <= 12);
    assert.ok(after.height >= 44 && removeBox.height >= 44);
    assert.equal(await edit.getAttribute("aria-expanded"), "true");
    await page.setViewportSize({ width: 375, height: 812 });
    const input = row.getByLabel("新的密钥值");
    assert.equal(await input.getAttribute("type"), "password");
    await input.fill(value);
    const save = row.getByRole("button", { name: "保存新值" });
    await save.click();
    await visible(row.getByRole("alert").filter({ hasText: longError }));
    await noOverflow(page);
    await save.click();
    await visible(page.getByRole("status").filter({ hasText: "已更新" }));
    assert.equal(await input.isVisible(), false);
    assert.equal(await edit.getAttribute("aria-expanded"), "false");
    await page.waitForFunction(() => document.activeElement?.textContent === "更新值");
    assert.equal(await page.getByText(value, { exact: true }).count(), 0);
    await remove.click();
    await page.getByRole("dialog", { name: "删除密钥" }).getByRole("button", { name: "删除", exact: true }).click();
    await visible(page.getByRole("alert").filter({ hasText: longError }));
    await noOverflow(page);
  },

  async "secret create clears cancelled input and focuses the empty-state CTA target"(page: Page, baseURL: string) {
    await fixtures(page, { emptySecrets: true });
    await page.goto(`${baseURL}/secrets`);
    const create = page.getByRole("button", { name: "新增密钥", exact: true, expanded: true });
    const emptyCTA = page.getByText("还没有保存的密钥").locator("..").getByRole("button", { name: "新增密钥" });
    const name = page.getByLabel(/^密钥名/);
    await emptyCTA.click();
    assert.equal(await name.evaluate((el) => el === document.activeElement), true);
    await name.fill("discarded");
    await page.getByLabel("密钥值", { exact: true }).fill(value);
    await page.getByRole("button", { name: "取消", exact: true }).click();
    const closed = page.getByRole("button", { name: "新增密钥", exact: true, expanded: false });
    assert.equal(await closed.evaluate((el) => el === document.activeElement), true);
    await closed.press("Enter");
    await visible(create);
    assert.equal(await name.inputValue(), "");
    assert.equal(await page.getByLabel("密钥值", { exact: true }).inputValue(), "");
    await name.fill("alpha");
    await page.getByLabel("密钥值", { exact: true }).fill(value);
    await page.getByRole("button", { name: "保存", exact: true }).click();
    await visible(page.getByRole("status").filter({ hasText: "已保存" }));
    assert.equal(await name.isVisible(), false);
    await visible(page.getByText("{{secret:alpha}}", { exact: true }));
    assert.equal(await closed.evaluate((el) => el === document.activeElement), true);
  },

  async "work approval actions meet the mobile touch target"(page: Page, baseURL: string) {
    await fixtures(page);
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto(`${baseURL}/approvals`);
    const card = page.getByTestId("approval-item");
    await visible(card);
    for (const action of await card.getByRole("button").all()) assert.ok((await action.boundingBox())!.height >= 44);
    await noOverflow(page);
  },

  async "mobile user cards keep a long email readable without scrolling or overlapping status"(page: Page, baseURL: string) {
    await fixtures(page);
    await page.route("**/api/admin/machines", (route) => route.fulfill({ json: { machines: [] } }));
    const email = `${"long-account-name-".repeat(3)}@example.com`;
    await page.route("**/api/admin/users", (route) => route.fulfill({ json: {
      users: [{ id: "u1", email, name: "Ada", status: "active", provisioned: true, botCount: 1, tasks7d: 0 }],
    } }));
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto(`${baseURL}/admin`);
    const row = page.getByTestId("user-row");
    await visible(row);
    assert.equal(await row.evaluate((el) => {
      const cell = el.firstElementChild!;
      const status = el.children[2]!;
      const container = el.closest("table")!.parentElement!;
      const range = document.createRange();
      range.selectNodeContents(cell);
      const cellRect = cell.getBoundingClientRect();
      const statusRect = status.getBoundingClientRect();
      return container.scrollWidth === container.clientWidth && [...range.getClientRects()].every((line) =>
        line.right <= cellRect.right + 1 && (line.right <= statusRect.left + 1 || line.bottom <= statusRect.top + 1));
    }), true, "长邮箱不得溢出卡片或遮挡状态");
    await visible(row.getByRole("cell", { name: email, exact: true }));
    await visible(row.getByTestId("quota-editor"));
    await noOverflow(page);
  },

  async "roster activity, tool outcomes, and approval context fit narrow and wide layouts"(page: Page, baseURL: string) {
    await fixtures(page, { isAdmin: false });
    const bot = { id: "b1", name: "文件伙伴", bio: "整理报告与附件", instructions: "", avatar: null, model: "test", primary: true, activity: null };
    const bots = [bot, ...[
      ["审批伙伴", { state: "waiting_approval" }],
      ["输入伙伴", { state: "waiting_input" }],
      ["接管伙伴", { state: "waiting_takeover" }],
      ["排队伙伴", { state: "queued" }],
      ["运行伙伴", { state: "running", label: "正在执行命令" }],
      ["后台伙伴", { state: "running" }],
    ].map(([name, activity], index) => ({ ...bot, id: `peer-${index}`, name, activity, primary: false }))];
    const samples = [
      { action: "写入文件", target: "/tmp/reports/weekly-summary.md", outcome: "ok", note: "42 字节" },
      { action: "执行命令", target: "exit 3", outcome: "failed", note: "退出码 3" },
      { action: "调用应用工具", target: "日历 · 更新日程", outcome: "unknown", note: "远端未确认" },
    ];
    const messages = samples.map((toolSummary, index) => ({ id: `r${index}`, role: "toolResult", text: "仅在展开时可见的测试原文", taskId: "test-task", createdAt: stamp, toolSummary }));
    const approval = { id: "test-approval", taskId: "test-task", tool: "shell_exec", category: "shell", args: { cmd: "ls -l /tmp/reports", cwd: "/tmp" }, headline: { action: "执行命令", target: "ls -l /tmp/reports（在 /tmp）" } };
    await page.route("**/api/bots", (route) => route.fulfill({ json: { bots } }));
    await page.route("**/api/bots/b1", (route) => route.fulfill({ json: { bot } }));
    await page.route("**/api/bots/b1/conversations", (route) => route.fulfill({ json: { conversations: [{ id: "c1" }] } }));
    await page.route("**/api/bots/b1/routines", (route) => route.fulfill({ json: { routines: [] } }));
    await page.route("**/api/bots/b1/approval-rules", (route) => route.fulfill({ json: { rules: [] } }));
    await page.route("**/api/conversations/c1/tasks", (route) => route.fulfill({ json: { tasks: [], showProcess: true } }));
    await page.route("**/api/conversations/c1/messages", (route) => route.fulfill({ json: { messages } }));
    await page.route("**/api/approvals", (route) => route.fulfill({ json: { approvals: [approval] } }));

    const shots = process.env.VB_E2E_SHOTS;
    const dir = shots ? join(shots, "activity-and-tool-summary") : undefined;
    if (dir) mkdirSync(dir, { recursive: true });
    const widths = dir ? [1440, 1280, 375] : [1440, 375];
    for (const width of widths) {
      await page.setViewportSize({ width, height: width === 375 ? 812 : 900 });
      for (const theme of dir ? ["light", "dark"] : ["light"]) {
        await page.goto(`${baseURL}/b/b1`);
        await visible(page.getByTestId("tool-outcome").last());
        const themeSwitch = page.getByRole("button", { name: theme === "dark" ? "夜航" : "晨雾", exact: true });
        if (await themeSwitch.isVisible()) await themeSwitch.click();
        assert.equal(await page.locator("html").getAttribute("data-theme"), theme);
        assert.deepEqual(await page.getByTestId("tool-outcome").allInnerTexts(), ["成功 · 42 字节", "失败 · 退出码 3", "无法判断 · 远端未确认"]);
        assert.equal(await page.locator("[data-testid=tool-raw][open]").count(), 0);
        await noOverflow(page);
        assert.equal(await page.locator(".tool-card").evaluateAll((cards) => cards.every((card) => {
          const box = card.getBoundingClientRect();
          const thread = card.closest("[data-testid=transcript]")!.getBoundingClientRect();
          return card.scrollWidth === card.clientWidth && box.left >= thread.left && box.right <= thread.right + 1 && box.top >= thread.top && box.bottom <= thread.bottom + 1;
        })), true, "摘要卡片应完整落在对话范围内");
        if (dir) await page.screenshot({ path: join(dir, `results-${width}-${theme}.png`), animations: "disabled" });

        if (width === 375) await page.goto(baseURL);
        await visible(page.getByText("等你批准", { exact: true }));
        assert.deepEqual(await page.getByTestId("bot-activity").allInnerTexts(), ["等你批准", "等你输入", "等你接管", "排队中", "正在执行命令", "处理中"]);
        await noOverflow(page);
        if (dir && width === 375) await page.screenshot({ path: join(dir, `roster-${width}-${theme}.png`), animations: "disabled" });

        await page.goto(`${baseURL}/approvals`);
        const card = page.getByTestId("approval-item");
        await visible(card.getByTestId("approval-headline"));
        await visible(card.getByTestId("approval-risk"));
        await visible(card.locator("pre"));
        assert.equal(await card.locator("details").count(), 0);
        await noOverflow(page);
        if (dir) await page.screenshot({ path: join(dir, `approval-${width}-${theme}.png`), animations: "disabled" });
      }
    }
  },

  async "goals page, policy controls, and pending proposal card fit narrow and wide layouts in both themes"(page: Page, baseURL: string) {
    await fixtures(page, { isAdmin: false, goals: true });
    const shots = process.env.VB_E2E_SHOTS;
    const dir = shots ? join(shots, "goals") : undefined;
    if (dir) mkdirSync(dir, { recursive: true });
    const widths = [375, 768, 1280, 1920];
    for (const width of widths) {
      const height = width === 375 ? 812 : width === 768 ? 900 : width === 1280 ? 800 : 1080;
      await page.setViewportSize({ width, height });
      for (const theme of ["light", "dark"]) {
        await page.goto(`${baseURL}/goals`);
        await visible(page.getByTestId("goals-page"));
        await visible(page.getByTestId("goal-settings"));
        await visible(page.getByTestId("goal-card").first());
        const pendingCard = page.locator('[data-testid="proposal-card"][data-status="pending"]');
        await visible(pendingCard);
        await visible(page.getByTestId("goal-policies"));
        const themeSwitch = page.getByRole("button", { name: theme === "dark" ? "夜航" : "晨雾", exact: true });
        if (await themeSwitch.isVisible()) await themeSwitch.click();
        assert.equal(await page.locator("html").getAttribute("data-theme"), theme);
        for (const label of ["批准", "改方向", "不用"]) {
          const button = pendingCard.getByRole("button", { name: label, exact: true });
          await visible(button);
          const box = await button.boundingBox();
          assert.ok(box && box.height >= 44, `${label} 按钮高度应可点击`);
        }
        await visible(page.locator('[data-testid="proposal-card"][data-status="redirected"]').getByTestId("proposal-execution"));
        await noOverflow(page);
        if (dir) await page.screenshot({ path: join(dir, `goals-${width}-${theme}.png`), animations: "disabled" });
      }
    }
  },

  async "chat tables wrap prose but scroll many columns and long code locally"(page: Page, baseURL: string) {
    await fixtures(page);
    const longCell = "这是一段需要自然换行才能读完的正文说明".repeat(3);
    const shortCells = Array.from({ length: 8 }, () => "简短内容");
    const tablesMarkdown = [
      [["名称", "说明", "编号"], ["普通条目", longCell, "一"]],
      [shortCells, shortCells],
    ].map(([headers, row]) => [headers!, headers!.map(() => "---"), row!].map((columns) => `| ${columns.join(" | ")} |`).join("\n"));
    const text = [...tablesMarkdown,
      "行内 `example` 保持行内。", "```\nconst sample = '" + "abcdef0123456789".repeat(10) + "';\n```"].join("\n\n");
    const bot = { id: "b1", name: "通用", bio: "", instructions: "", avatar: null, model: "test", primary: true };
    await page.route("**/api/bots", (route) => route.fulfill({ json: { bots: [bot] } }));
    await page.route("**/api/bots/b1", (route) => route.fulfill({ json: { bot } }));
    await page.route("**/api/bots/b1/conversations", (route) => route.fulfill({ json: { conversations: [{ id: "c1" }] } }));
    await page.route("**/api/bots/b1/routines", (route) => route.fulfill({ json: { routines: [] } }));
    await page.route("**/api/bots/b1/approval-rules", (route) => route.fulfill({ json: { rules: [] } }));
    await page.route("**/api/conversations/c1/tasks", (route) => route.fulfill({ json: { tasks: [] } }));
    await page.route("**/api/conversations/c1/messages", (route) => route.fulfill({ json: {
      messages: [{ id: "a1", role: "assistant", text, taskId: null, createdAt: stamp }],
    } }));
    await page.goto(`${baseURL}/b/b1`);
    const prose = page.getByRole("cell", { name: longCell, exact: true });
    await visible(prose);
    assert.equal(await prose.evaluate((cell) => {
      const wrap = cell.closest("table")!.parentElement!;
      const range = document.createRange();
      range.selectNodeContents(cell);
      return wrap.scrollWidth === wrap.clientWidth && range.getClientRects().length > 1;
    }), true, "普通三列表格的长说明应自然换行，不应强制整表横滚");
    await page.setViewportSize({ width: 375, height: 812 });
    const tables = page.getByRole("table");
    assert.equal(await tables.count(), 2);
    assert.equal(await tables.nth(1).evaluate((el) => {
      const wrap = el.parentElement!;
      return wrap.scrollWidth > wrap.clientWidth && getComputedStyle(wrap).overflowX === "auto";
    }), true, "宽表格应在消息内局部横滚");
    assert.equal(await page.locator(".prose-msg pre").evaluate((pre) => {
      const code = pre.querySelector("code")!;
      return pre.scrollWidth > pre.clientWidth && getComputedStyle(pre).overflowX === "auto" &&
        getComputedStyle(code).whiteSpace === "pre" && getComputedStyle(code).overflowX === "visible";
    }), true, "长代码由 pre 而非 code 承载滚动");
    assert.equal(await page.locator(".prose-msg p code").evaluate((el) => getComputedStyle(el).display), "inline");
    await noOverflow(page);
  },

  async "machine delete clears confirmation after success and after the selected row disappears"(page: Page, baseURL: string) {
    await fixtures(page);
    const machine = (id: string, email: string) => ({ id, email, state: "running", spec: { cpu: 1, memMb: 1024, diskGb: 10 }, image: "test-machine", createdAt: stamp });
    const first = machine("first", "ada@example.com");
    const second = machine("second", "bea@example.com");
    let listed = [first, second];
    let audits = 0;
    await page.route("**/api/admin/machines", (route) => route.fulfill({ json: { machines: listed } }));
    await page.route("**/api/admin/machines/*/*", (route) => route.fulfill({ json: {} }));
    await page.route("**/api/admin/audit**", (route) => { audits++; return route.fulfill({ json: { audit: [] } }); });
    await page.goto(`${baseURL}/admin/machines`);
    const target = page.getByTestId("machine-row").filter({ hasText: first.email });
    const other = page.getByTestId("machine-row").filter({ hasText: second.email });
    const confirmation = page.getByTestId("machine-delete-email");
    await visible(target);
    assert.equal(await confirmation.count(), 0);
    assert.equal(await page.getByRole("link", { name: "查看审计日志" }).getAttribute("href"), "/admin/audit");
    await target.getByTestId("machine-delete").click();
    await visible(target.getByText(`删除 ${first.email} 的机器`, { exact: true }));
    await confirmation.fill(first.email);
    await target.getByRole("button", { name: "取消", exact: true }).click();
    assert.equal(await confirmation.count(), 0);
    await target.getByTestId("machine-delete").click();
    assert.equal(await confirmation.inputValue(), "");
    await confirmation.fill(first.email);
    const deleted = page.waitForRequest("**/api/admin/machines/first/delete");
    await target.getByTestId("machine-delete-submit").click();
    assert.deepEqual((await deleted).postDataJSON(), { email: first.email });
    // The read model can still contain the row on the first refresh.
    await confirmation.waitFor({ state: "detached" });
    await visible(target);
    await target.getByTestId("machine-delete").click();
    await confirmation.fill(first.email);
    listed = [second];
    await other.getByTestId("machine-stop").click();
    await target.waitFor({ state: "detached" });
    listed = [first, second];
    await other.getByTestId("machine-start").click();
    await visible(target);
    assert.equal(await confirmation.count(), 0, "旧目标短暂消失后不能重新打开删除确认");
    assert.equal(audits, 0, "机器页不请求不再展示的审计列表");
  },
};

export async function checkWorkLayout(browser: Browser, baseURL: string): Promise<void> {
  const failures: unknown[] = [];
  for (const [name, check] of Object.entries(cases)) {
    const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
    try {
      await check(page, baseURL);
      console.log(`work layout: ${name}`);
    } catch (error) {
      failures.push(error);
      console.error(`work layout failed: ${name}`, error);
    } finally {
      await page.context().close();
    }
  }
  if (failures.length) throw new AggregateError(failures, "work layout regression");
}
