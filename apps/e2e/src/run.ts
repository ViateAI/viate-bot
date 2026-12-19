import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { join, resolve } from "node:path";
import { chromium, type Browser, type BrowserContext, type Locator, type Page } from "playwright-core";
import { solidPng } from "./fake-model.js";
import { hostResolverRules } from "./hosts.js";
import { ignoreHTTPSErrors, type LoginModule } from "./login.js";
import { checkWorkLayout } from "./work-layout.js";

const TASK_TIMEOUT_MS = 45_000;
const paceRaw = process.env.VB_E2E_PACE_MS;
const REAL_PACE_MS = Number(paceRaw === undefined || paceRaw === "" ? 15_000 : paceRaw);
let nextRealSendAt = 0;
async function paceReal(): Promise<void> {
  if (process.env.VB_E2E_LOCAL === "1" || REAL_PACE_MS <= 0) return;
  const wait = nextRealSendAt - Date.now();
  if (wait > 0) {
    await new Promise((resolve) => setTimeout(resolve, wait));
  }
  nextRealSendAt = Date.now() + REAL_PACE_MS;
}

export async function runSuite(): Promise<void> {
  const baseURL = required("VB_E2E_BASE_URL");
  const loginPath = required("VB_E2E_LOGIN_MODULE");
  const local = process.env.VB_E2E_LOCAL === "1";
  if (!local && process.env.VB_E2E_ALLOW_ACCOUNT_MUTATION !== "1") throw new Error("真实部署只允许专用测试账号；确认后设置 VB_E2E_ALLOW_ACCOUNT_MUTATION=1");
  if (!local) required("VB_E2E_AVATAR_PATH");
  const model = process.env.VB_E2E_MODEL || (local ? "fake" : "deepseek-flash");
  const limitModel = `vb-e2e-${randomUUID()}`;
  const cleanups: Array<() => Promise<void>> = [];
  const shots = process.env.VB_E2E_SHOTS;
  if (shots) mkdirSync(shots, { recursive: true });
  const browser = await launchBrowser();
  // The login adapter is selected at runtime by VB_E2E_LOGIN_MODULE.
  const login = (await import(pathToFileURL(resolve(process.env.INIT_CWD || process.cwd(), loginPath)).href)) as LoginModule;
  let failure: unknown;
  try {
    if (local) await checkWorkLayout(browser, baseURL);
    const adminState = await login.login({ browser, baseURL, role: "admin" });
    const userState = await login.login({ browser, baseURL, role: "user" });
    const ignoreCertErrors = ignoreHTTPSErrors();
    const admin = await browser.newContext({ storageState: adminState, ignoreHTTPSErrors: ignoreCertErrors, viewport: { width: 1440, height: 900 } });
    const user = await browser.newContext({ storageState: userState, ignoreHTTPSErrors: ignoreCertErrors, viewport: { width: 1440, height: 900 } });
    const adminApi = await apiClient(admin, baseURL);
    const userApi = await apiClient(user, baseURL);
    const adminCsrf = await csrf(adminApi, baseURL);
    const userCsrf = await csrf(userApi, baseURL);
    const me = await json<{ id: string; email: string; isAdmin: boolean }>(userApi, `${baseURL}/api/me`);
    if (me.isAdmin) throw new Error("普通用户账号不能是管理员");
    const adminPage = await admin.newPage();
    const channelUrlA = local ? process.env.VB_E2E_CHANNEL_A_URL : undefined;
    const channelUrlB = local ? process.env.VB_E2E_CHANNEL_B_URL : undefined;
    if (local && channelUrlA && channelUrlB) {
      await createChannelsViaUi(adminPage, baseURL, channelUrlA, channelUrlB);
    }
    type UserQuota = { id: string; maxBots: number; maxConcurrentTasks: number; maxRoutines: number; taskTokenBudget: number | null; showProcess: boolean; provisioned: boolean };
    const listed = await json<{ users: UserQuota[] }>(adminApi, `${baseURL}/api/admin/users`);
    const prior = listed.users.find((row) => row.id === me.id);
    if (!prior) throw new Error("管理端找不到测试用户");
    let botId: string;
    if (!prior.provisioned) {
      if (!local) throw new Error("请先开通专用测试账号，套件不会在真实部署创建机器");
      const provisionPage = await admin.newPage();
      await provisionPage.goto(`${baseURL}/admin`);
      await waitFor(async () => {
        const options = await provisionPage.getByTestId("provision-user").innerText();
        return options.includes(me.email) ? "ok" : "开通列表还没有测试用户";
      });
      await provisionPage.getByTestId("provision-user").selectOption({ label: me.email });
      await waitFor(async () => {
        const routines = await provisionPage.getByTestId("provision-routines").inputValue();
        const modelValue = await provisionPage.getByTestId("provision-model").inputValue();
        return routines !== "" && modelValue !== "" ? "ok" : "开通默认值还没到";
      });
      const submitted = {
        model: await provisionPage.getByTestId("provision-model").inputValue(),
        maxBots: Number(await provisionPage.getByTestId("provision-bots").inputValue()),
        maxConcurrentTasks: Number(await provisionPage.getByTestId("provision-tasks").inputValue()),
        maxRoutines: Number(await provisionPage.getByTestId("provision-routines").inputValue()),
      };
      await provisionPage.getByTestId("provision-routines").fill("");
      await provisionPage.getByTestId("provision-submit").click();
      await provisionPage.getByText("maxRoutines 必须是非负整数", { exact: true }).waitFor();
      await provisionPage.getByTestId("provision-routines").fill(String(submitted.maxRoutines));
      await provisionPage.getByTestId("provision-submit").click();
      await provisionPage.getByTestId("provision-result").waitFor({ timeout: TASK_TIMEOUT_MS });
      if (shots) await provisionPage.screenshot({ path: `${shots}/provision-form.png` });
      await provisionPage.close();
      const opened = (await json<{ users: UserQuota[] }>(adminApi, `${baseURL}/api/admin/users`)).users.find((row) => row.id === me.id);
      if (!opened?.provisioned) throw new Error("表单开通后用户仍未开通");
      if (opened.maxBots !== submitted.maxBots || opened.maxConcurrentTasks !== submitted.maxConcurrentTasks || opened.maxRoutines !== submitted.maxRoutines) {
        throw new Error(`配额和表单不一致: ${JSON.stringify(opened)} ${JSON.stringify(submitted)}`);
      }
      if (opened.taskTokenBudget !== null) throw new Error("留空的单任务预算不应覆盖全局值");
      const createdBots = await json<{ bots: Array<{ id: string; model: string }> }>(userApi, `${baseURL}/api/bots`);
      const createdBot = createdBots.bots.find((item) => item.model === submitted.model);
      if (!createdBot) throw new Error(`开通后的 bot 模型不是 ${submitted.model}`);
      botId = createdBot.id;
      const baseline = (await json<{ users: UserQuota[] }>(adminApi, `${baseURL}/api/admin/users`)).users.find((row) => row.id === me.id)!;
      cleanups.push(async () => { await json(adminApi, `${baseURL}/api/admin/users/${me.id}/quota`, { method: "PATCH", headers: { "x-vb-csrf": adminCsrf }, data: { maxBots: baseline.maxBots, maxConcurrentTasks: baseline.maxConcurrentTasks, maxRoutines: baseline.maxRoutines, taskTokenBudget: baseline.taskTokenBudget } }); });
      // Pushed before the shared routine/rule deletions. cleanups run in reverse, so this
      // observes the primary bot after those deletions and does not try to delete it (409).
      cleanups.push(async () => {
        const remaining = await json<{ bots: Array<{ id: string }> }>(userApi, `${baseURL}/api/bots`);
        if (remaining.bots.length !== 1 || remaining.bots[0]?.id !== botId) {
          throw new Error(`E2E resource leak: provisioned user should keep only the primary bot ${botId}, saw ${remaining.bots.map((item) => item.id).join(",") || "none"}`);
        }
        const routines = await json<{ routines: Array<{ id: string }> }>(userApi, `${baseURL}/api/bots/${botId}/routines`);
        if (routines.routines.length !== 0) throw new Error(`E2E resource leak: primary bot still has ${routines.routines.length} routine(s)`);
        const rules = await json<{ rules: Array<{ id: string }> }>(userApi, `${baseURL}/api/bots/${botId}/approval-rules`);
        if (rules.rules.length !== 0) throw new Error(`E2E resource leak: primary bot still has ${rules.rules.length} approval rule(s)`);
      });
    } else {
      cleanups.push(async () => {
        await json(adminApi, `${baseURL}/api/admin/users/${me.id}/quota`, { method: "PATCH", headers: { "x-vb-csrf": adminCsrf }, data: { maxBots: prior.maxBots, maxConcurrentTasks: prior.maxConcurrentTasks, maxRoutines: prior.maxRoutines, taskTokenBudget: prior.taskTokenBudget } });
      });
      await json(adminApi, `${baseURL}/api/admin/users/${me.id}/quota`, { method: "PATCH", headers: { "x-vb-csrf": adminCsrf }, data: { maxBots: prior.maxBots + 1, maxRoutines: prior.maxRoutines + 1, taskTokenBudget: 0 } });
      const created = await json<{ bot: { id: string } }>(userApi, `${baseURL}/api/bots`, { method: "POST", headers: { "x-vb-csrf": userCsrf }, data: { name: `E2E ${randomUUID()}`, model } });
      botId = created.bot.id;
      cleanups.push(async () => {
        await json(userApi, `${baseURL}/api/bots/${botId}`, { method: "DELETE", headers: { "x-vb-csrf": userCsrf } });
        const remaining = await json<{ bots: Array<{ id: string }> }>(userApi, `${baseURL}/api/bots`);
        if (remaining.bots.some((item) => item.id === botId)) throw new Error("E2E resource leak: created bot still visible after suite");
      });
    }
    cleanups.push(async () => {
      const routines = await json<{ routines: Array<{ id: string }> }>(userApi, `${baseURL}/api/bots/${botId}/routines`);
      for (const routine of routines.routines) await json(userApi, `${baseURL}/api/routines/${routine.id}`, { method: "DELETE", headers: { "x-vb-csrf": userCsrf } });
    });
    cleanups.push(async () => {
      const rules = await json<{ rules: Array<{ id: string }> }>(userApi, `${baseURL}/api/bots/${botId}/approval-rules`);
      for (const rule of rules.rules) await json(userApi, `${baseURL}/api/bots/${botId}/approval-rules/${rule.id}`, { method: "DELETE", headers: { "x-vb-csrf": userCsrf } });
    });
    cleanups.push(async () => {
      await json(adminApi, `${baseURL}/api/admin/users/${me.id}/process-detail`, { method: "PATCH", headers: { "x-vb-csrf": adminCsrf }, data: { enabled: prior.showProcess } });
    });
    await json(adminApi, `${baseURL}/api/admin/users/${me.id}/process-detail`, { method: "PATCH", headers: { "x-vb-csrf": adminCsrf }, data: { enabled: false } });
    const page = await user.newPage();
    await page.goto(`${baseURL}/b/${botId}`);
    await page.getByTestId("message-input").waitFor();
    if (local) {
      const previousRate = await json<{ modelRate: { userPerMin: number; botPerMin: number } }>(adminApi, `${baseURL}/api/admin/settings`);
      cleanups.push(async () => {
        await json(adminApi, `${baseURL}/api/admin/model-rate`, {
          method: "PUT",
          headers: { "x-vb-csrf": adminCsrf },
          data: previousRate.modelRate,
        });
      });
      await json(adminApi, `${baseURL}/api/admin/model-rate`, {
        method: "PUT",
        headers: { "x-vb-csrf": adminCsrf },
        data: { userPerMin: 0, botPerMin: 1 },
      });
      const firstRate = await say(page, botId, "e2e-rate-a");
      await waitState(userApi, baseURL, firstRate.taskId, "succeeded");
      const secondRate = await say(page, botId, "e2e-rate-b");
      await waitFor(async () => {
        const task = await json<{ task: { state: string; waitingRate?: boolean } }>(userApi, `${baseURL}/api/tasks/${secondRate.taskId}`);
        if (task.task.waitingRate) return "ok";
        if (task.task.state === "succeeded" || task.task.state === "failed" || task.task.state === "cancelled") {
          return `任务failed: 限流没有进入等待 (${task.task.state})`;
        }
        return "还没进入限流等待";
      });
      await waitFor(async () => {
        const label = await page.getByTestId("task-status").textContent();
        return label?.includes("请求较多，等待中") ? "ok" : `状态是 ${label ?? ""}`;
      });
      if (shots) await page.screenshot({ path: `${shots}/rate-wait.png` });
      await json(adminApi, `${baseURL}/api/admin/model-rate`, {
        method: "PUT",
        headers: { "x-vb-csrf": adminCsrf },
        data: previousRate.modelRate,
      });
      await waitState(userApi, baseURL, secondRate.taskId, "succeeded");
    }
    await json(userApi, `${baseURL}/api/bots/${botId}/approval-settings`, {
      method: "PUT",
      headers: { "x-vb-csrf": userCsrf },
      data: { alwaysAllow: ["shell"] },
    });

    const tools = await say(page, botId, "e2e-tools");
    await waitState(userApi, baseURL, tools.taskId, "succeeded");
    const hiddenSteps = await json<{ steps: Array<{ request?: { label?: string; args?: unknown } }> }>(userApi, `${baseURL}/api/tasks/${tools.taskId}/steps`);
    const shellSteps = hiddenSteps.steps.filter((step) => step.request?.label === "正在执行命令" || JSON.stringify(step.request).includes("shell_exec"));
    if (shellSteps.length < 6) throw new Error(`工具轮次不够: ${shellSteps.length}`);
    if (JSON.stringify(hiddenSteps).includes("echo round")) throw new Error("详细过程关闭时步骤里仍有命令参数");
    if (shots) await page.screenshot({ path: `${shots}/chat-detail-off.png` });

    await adminPage.goto(`${baseURL}/admin/settings`);
    await adminPage.getByTestId("model-settings").waitFor();
    if (local) {
      await adminPage.getByTestId("model-rate-user").fill("");
      await adminPage.getByRole("button", { name: "保存限流", exact: true }).click();
      await adminPage.getByText("限流必须是非负整数，0 表示不限制", { exact: true }).waitFor();
    }
    await adminPage.getByTestId("model-limit-name").fill(limitModel);
    cleanups.push(async () => { await json(adminApi, `${baseURL}/api/admin/model-limits`, { method: "PUT", headers: { "x-vb-csrf": adminCsrf }, data: { model: limitModel, clear: true } }); });
    await adminPage.getByTestId("model-context").fill("32000");
    await adminPage.getByTestId("model-output").fill("1000");
    await adminPage.getByTestId("model-settings").getByRole("button", { name: "保存", exact: true }).click();
    await waitFor(async () => {
      const settings = await json<{ modelLimits: Record<string, { maxTokens: number }> }>(adminApi, `${baseURL}/api/admin/settings`);
      return settings.modelLimits[limitModel]?.maxTokens === 1000 ? "ok" : "模型设置还没保存";
    });
    if (shots) await adminPage.screenshot({ path: `${shots}/model-settings.png` });

    await adminPage.goto(`${baseURL}/admin`);
    const userRow = adminPage.getByTestId("user-row").filter({ has: adminPage.getByRole("cell", { name: me.email, exact: true }) });
    const routineQuota = Math.max(6, (prior.maxRoutines ?? 0) + 1);
    await userRow.getByTestId("quota-routines").fill(String(routineQuota));
    await userRow.getByTestId("quota-editor").getByRole("button", { name: "保存" }).click();
    await waitFor(async () => {
      const listed = await json<{ users: Array<{ id: string | null; maxRoutines: number | null }> }>(adminApi, `${baseURL}/api/admin/users`);
      const row = listed.users.find((item) => item.id === me.id);
      return row?.maxRoutines === routineQuota ? "ok" : "配额还没保存";
    });
    if (shots) await adminPage.screenshot({ path: `${shots}/quota-editor.png` });
    await userRow.getByTestId("process-detail").click();
    await waitFor(async () => {
      const opened = await json<{ steps: Array<{ request?: { args?: { cmd?: string } } }> }>(userApi, `${baseURL}/api/tasks/${tools.taskId}/steps`);
      return JSON.stringify(opened).includes("echo round-0") ? "ok" : "打开详细过程后仍看不到命令";
    });
    await userRow.getByTestId("process-detail").click();

    await json(userApi, `${baseURL}/api/bots/${botId}/approval-settings`, {
      method: "PUT",
      headers: { "x-vb-csrf": userCsrf },
      data: { alwaysAllow: [] },
    });
    if (local) {
      await json(adminApi, `${baseURL}/api/admin/users/${me.id}/process-detail`, { method: "PATCH", headers: { "x-vb-csrf": adminCsrf }, data: { enabled: true } });
      try {
        await activityAndShellSummary(page, userApi, baseURL, botId, userCsrf, model);
      } finally {
        await json(adminApi, `${baseURL}/api/admin/users/${me.id}/process-detail`, { method: "PATCH", headers: { "x-vb-csrf": adminCsrf }, data: { enabled: false } });
      }
      await page.goto(`${baseURL}/b/${botId}`);
    }
    const renamed = await say(page, botId, "e2e-rename");
    await waitState(userApi, baseURL, renamed.taskId, "succeeded");
    const bot = await json<{ bot: { name: string; avatar: string | null } }>(userApi, `${baseURL}/api/bots/${botId}`);
    if (bot.bot.name !== "改名后的助手" || bot.bot.avatar !== "image/png") throw new Error(`资料没有改成预期: ${bot.bot.name} ${bot.bot.avatar}`);
    await page.getByRole("heading", { name: "改名后的助手", exact: true }).first().waitFor({ timeout: 5000 });
    await page.getByText("E2E 简介", { exact: true }).first().waitFor({ timeout: 5000 });
    const avatar = page.locator(`img[src^="/api/bots/${botId}/avatar"]`).first();
    await avatar.waitFor({ timeout: 5000 });
    if (!(await avatar.evaluate(async (image) => { const img = image as unknown as { complete: boolean; naturalWidth: number; decode(): Promise<void> }; await img.decode(); return img.complete && img.naturalWidth > 0; }))) throw new Error("自定义头像没有解码显示");

    const prompt = await say(page, botId, "e2e-prompt");
    await waitState(userApi, baseURL, prompt.taskId, "waiting_approval");
    await page.getByTestId("profile-diff").waitFor({ timeout: TASK_TIMEOUT_MS });
    if (shots) await page.screenshot({ path: `${shots}/profile-approval.png` });
    await page.getByRole("button", { name: "拒绝" }).click();
    await waitState(userApi, baseURL, prompt.taskId, "succeeded");

    await page.getByRole("button", { name: "资料库" }).click();
    await page.getByTestId("approval-rules").getByRole("combobox").selectOption("shell");
    await page.getByPlaceholder("匹配内容").fill("echo ok");
    await page.getByRole("button", { name: "添加规则" }).click();
    await page.getByText("echo").first().waitFor();
    if (shots) await page.screenshot({ path: `${shots}/approval-rules.png` });

    const allowed = await say(page, botId, "e2e-allow");
    await waitState(userApi, baseURL, allowed.taskId, "succeeded");
    const denied = await say(page, botId, "e2e-deny");
    await waitState(userApi, baseURL, denied.taskId, "waiting_approval");
    await page.getByTestId("rule-from-approval").waitFor({ timeout: TASK_TIMEOUT_MS });
    if (shots) await page.screenshot({ path: `${shots}/auto-approve.png` });
    await page.getByRole("button", { name: "拒绝" }).click();
    await waitState(userApi, baseURL, denied.taskId, "succeeded");

    await page.getByRole("button", { name: "资料库" }).click();
    await page.getByTestId("approve-none").click();
    await page.getByTestId("approve-none-risk").waitFor();
    if (shots) await page.screenshot({ path: `${shots}/approve-none.png` });
    const skippedPrompt = await say(page, botId, "e2e-skip-prompt");
    await waitQuiet(userApi, baseURL, skippedPrompt.taskId, "succeeded");
    const edited = await json<{ bot: { instructions: string } }>(userApi, `${baseURL}/api/bots/${botId}`);
    if (!edited.bot.instructions.includes("免审批提示词")) throw new Error("全部免审批没有放行提示词修改");
    const installName = `e2e-${botId.toLowerCase()}`;
    const beforeInstalls = await json<{ installs: Array<{ id: string; name: string }> }>(userApi, `${baseURL}/api/apps/installs`);
    if (beforeInstalls.installs.some((item) => item.name === installName)) throw new Error("测试安装名已存在，拒绝复用");
    cleanups.push(async () => {
      const after = await json<{ installs: Array<{ id: string; name: string; desired: string }> }>(userApi, `${baseURL}/api/apps/installs`);
      for (const install of after.installs) {
        if (install.name !== installName || beforeInstalls.installs.some((item) => item.id === install.id) || install.desired === "absent") continue;
        await json(userApi, `${baseURL}/api/apps/installs/${install.id}/uninstall`, { method: "POST", headers: { "x-vb-csrf": userCsrf }, data: {} });
      }
    });
    const skippedInstall = await say(page, botId, "e2e-skip-install");
    await waitQuiet(userApi, baseURL, skippedInstall.taskId);
    const proposal = await say(page, botId, "e2e-propose");
    await waitState(userApi, baseURL, proposal.taskId, "waiting_approval");
    await page.getByTestId("rule-proposal").waitFor({ timeout: TASK_TIMEOUT_MS });
    if (shots) await page.screenshot({ path: `${shots}/rule-proposal.png` });
    await page.getByRole("button", { name: "允许" }).click();
    await waitState(userApi, baseURL, proposal.taskId, "succeeded");
    const rules = await json<{ rules: Array<{ match: { prefix?: string[] }; expiresAt: string | null }> }>(userApi, `${baseURL}/api/bots/${botId}/approval-rules`);
    const proposed = rules.rules.find((rule) => rule.match.prefix?.join(" ") === "echo proposed");
    if (!proposed || proposed.expiresAt !== null) throw new Error("批准后的规则没有永久生效");
    const rejected = await say(page, botId, "e2e-propose-deny");
    await waitState(userApi, baseURL, rejected.taskId, "waiting_approval");
    await page.getByRole("button", { name: "拒绝" }).click();
    await waitState(userApi, baseURL, rejected.taskId, "succeeded");
    const afterDeny = await json<{ rules: Array<{ match: { prefix?: string[] } }> }>(userApi, `${baseURL}/api/bots/${botId}/approval-rules`);
    if (afterDeny.rules.some((rule) => rule.match.prefix?.join(" ") === "echo denied")) throw new Error("被拒绝的规则提议生效了");
    const flip = await say(page, botId, "e2e-flip");
    await waitQuiet(userApi, baseURL, flip.taskId);
    const switched = await json<{ approveNone: boolean }>(userApi, `${baseURL}/api/bots/${botId}/approval-settings`);
    if (switched.approveNone !== true) throw new Error("bot 改掉了全部免审批开关");

    const routine = await say(page, botId, "e2e-routine");
    await waitState(userApi, baseURL, routine.taskId, "succeeded");
    const drafted = await json<{ routines: Array<{ state: string }> }>(userApi, `${baseURL}/api/bots/${botId}/routines`);
    if (!drafted.routines.some((item) => item.state === "draft")) throw new Error("定时任务草稿没有创建");
    await page.reload();
    await page.getByRole("button", { name: "确认" }).click();
    await waitFor(async () => {
      const listed = await json<{ routines: Array<{ state: string }> }>(userApi, `${baseURL}/api/bots/${botId}/routines`);
      return listed.routines.some((item) => item.state !== "draft") ? "ok" : "定时任务还是草稿";
    });
    if (local) await sendUpload(page, userApi, baseURL, botId);
    if (local) await botExchange(page, userApi, baseURL, botId, userCsrf, model);
    if (local) await crossUserExchange(page, adminPage, userApi, adminApi, baseURL, botId, adminCsrf, model);
    await json(adminApi, `${baseURL}/api/admin/users/${me.id}/quota`, {
      method: "PATCH",
      headers: { "x-vb-csrf": adminCsrf },
      data: { taskTokenBudget: 1 },
    });
    const budget = await say(page, botId, "e2e-budget");
    await waitFor(async () => {
      const task = await json<{ task: { state: string; error: string | null } }>(userApi, `${baseURL}/api/tasks/${budget.taskId}`);
      if (task.task.state === "failed" && (task.task.error ?? "").includes("已达到单任务 token 预算")) return "ok";
      if (task.task.state === "succeeded" || task.task.state === "cancelled") return `任务failed: 预算任务记成了${task.task.state}`;
      return `预算任务状态是 ${task.task.state}`;
    });
    if (shots) await page.screenshot({ path: `${shots}/budget-failed.png` });
    if (local) await publishOwnApp(page, adminPage, userApi, adminApi, baseURL, botId, userCsrf, adminCsrf);
    if (local) await skillProposalFlow(page, adminPage, userApi, adminApi, baseURL, botId, userCsrf, adminCsrf, model);
    if (local) await channelFlow(page, adminPage, userApi, adminApi, baseURL, botId, userCsrf, adminCsrf, shots, cleanups);
  } catch (error) {
    failure = error;
  } finally {
    let cleanupFailures = 0;
    for (const cleanup of cleanups.reverse()) {
      try { await cleanup(); } catch { cleanupFailures += 1; }
    }
    await browser.close();
    if (!failure && cleanupFailures) throw new Error(`E2E cleanup failed: ${cleanupFailures} operation(s); verify test account resources`);
  }
  if (failure) throw failure;
  console.log("E2E passed; extra bots and routines removed, primary bot kept, temporary settings restored; login sessions stayed in memory");
}

async function sendUpload(page: Page, api: HttpClient, baseURL: string, botId: string): Promise<void> {
  const dir = join(tmpdir(), `vb-e2e-upload-${randomUUID()}`);
  mkdirSync(dir, { recursive: true });
  const notes = join(dir, "notes.txt");
  const red = join(dir, "red.png");
  const blue = join(dir, "blue.png");
  const secret = `upload-${randomUUID()}`;
  writeFileSync(notes, secret);
  writeFileSync(red, solidPng(320, 180, [220, 10, 10]));
  writeFileSync(blue, solidPng(320, 180, [10, 10, 220]));
  await page.getByTestId("attach-input").setInputFiles([notes, red, blue]);
  await page.getByTestId("pending-attachments").waitFor();
  mkdirSync("/tmp/vb-uploads-shots", { recursive: true });
  await page.getByTestId("pending-attachments").screenshot({ path: "/tmp/vb-uploads-shots/thumbnail.png" });
  await page.getByTestId("message-input").fill("e2e-upload");
  await paceReal();
  await page.screenshot({ path: "/tmp/vb-uploads-shots/send.png" });
  const response = page.waitForResponse((item) => item.url().includes(`/api/bots/${botId}/messages`) && item.request().method() === "POST");
  await page.getByTestId("send-message").click();
  const posted = await response;
  if (posted.status() !== 202) throw new Error(`上传消息发送失败 ${posted.status()} ${await posted.text()}`);
  const payload: unknown = await posted.json();
  if (typeof payload !== "object" || payload === null || !("taskId" in payload) || typeof payload.taskId !== "string") {
    throw new Error("上传消息没有任务编号");
  }
  await waitState(api, baseURL, payload.taskId, "succeeded");
  await page.getByText(secret, { exact: false }).waitFor({ timeout: TASK_TIMEOUT_MS });
  await page.getByText("红色").waitFor({ timeout: TASK_TIMEOUT_MS });
  await page.getByText("蓝色").waitFor({ timeout: TASK_TIMEOUT_MS });
  await page.screenshot({ path: "/tmp/vb-uploads-shots/message.png" });
  const images = page.getByTestId("message-image");
  const count = await images.count();
  if (count !== 2) throw new Error(`消息里应有两张原图，实际 ${count}`);
  for (let index = 0; index < count; index += 1) {
    const href = await images.nth(index).evaluate((node) => {
      const parent = node.parentElement;
      return parent instanceof HTMLAnchorElement ? parent.getAttribute("href") : null;
    });
    if (!href) throw new Error("消息图片没有原图地址");
    const view = await page.context().newPage();
    try {
      await view.goto(new URL(href, page.url()).href);
      await view.locator("img").screenshot({ path: `/tmp/vb-uploads-shots/original-${index}.png` });
    } finally {
      await view.close();
    }
  }
}

async function botExchange(page: Page, api: HttpClient, baseURL: string, botId: string, csrfToken: string, model: string): Promise<void> {
  const created = await json<{ bot: { id: string } }>(api, `${baseURL}/api/bots`, {
    method: "POST",
    headers: { "x-vb-csrf": csrfToken },
    data: { name: "e2e-worker", model },
  });
  const workerId = created.bot.id;
  try {
    const sent = await say(page, botId, "e2e-bot-send e2e-worker");
    await waitState(api, baseURL, sent.taskId, "succeeded");
    const { task } = await json<{ task: { conversationId: string } }>(api, `${baseURL}/api/tasks/${sent.taskId}`);
    await waitFor(async () => {
      const messages = await json<{ messages: Array<{ role: string; taskId: string | null; text: string }> }>(api, `${baseURL}/api/conversations/${task.conversationId}/messages`);
      return messages.messages.some((message) => message.role === "assistant" && message.taskId && message.taskId !== sent.taskId && message.text.includes("e2e-bot-continued"))
        ? "ok" : "派活回复还没让发送方继续";
    });
    const reply = page.getByTestId("bot-reply");
    await reply.waitFor({ timeout: TASK_TIMEOUT_MS });
    const shots = process.env.VB_E2E_SHOTS ? join(process.env.VB_E2E_SHOTS, "bot-messaging") : undefined;
    if (shots) mkdirSync(shots, { recursive: true });
    await checkCardLayout(page, reply, shots ? join(shots, "reply") : undefined);
    const worker = await json<{ conversations: Array<{ id: string }> }>(api, `${baseURL}/api/bots/${workerId}/conversations`);
    const workerConversation = worker.conversations[0]?.id;
    if (!workerConversation) throw new Error("接收方没有任务对话");
    await reply.getByTestId("bot-message-jump").click();
    await page.waitForURL(`${baseURL}/b/${workerId}?conversationId=${workerConversation}`, { timeout: TASK_TIMEOUT_MS });
    const request = page.getByTestId("bot-message");
    await request.waitFor({ timeout: TASK_TIMEOUT_MS });
    await checkCardLayout(page, request, shots ? join(shots, "message") : undefined);
    await request.getByTestId("bot-message-jump").click();
    await page.waitForURL(`${baseURL}/b/${botId}?conversationId=${task.conversationId}`, { timeout: TASK_TIMEOUT_MS });
    await page.setViewportSize({ width: 1440, height: 900 });
  } finally {
    const removed = await api.fetch(`${baseURL}/api/bots/${workerId}`, { method: "DELETE", headers: { "x-vb-csrf": csrfToken } });
    if (!removed.ok()) throw new Error(`删除 e2e-worker 失败 ${removed.status()} ${await removed.text()}`);
  }
}

async function crossUserExchange(page: Page, adminPage: Page, userApi: HttpClient, adminApi: HttpClient, baseURL: string, botId: string, adminCsrf: string, model: string): Promise<void> {
  const before = await json<{ crossUserBotMessaging: boolean }>(adminApi, `${baseURL}/api/admin/settings`);
  if (before.crossUserBotMessaging !== false) throw new Error("跨用户通信默认应关闭");
  const adminMe = await json<{ id: string; name: string; provisioned: boolean }>(adminApi, `${baseURL}/api/me`);
  if (!adminMe.provisioned) {
    await json(adminApi, `${baseURL}/api/admin/users/provision`, {
      method: "POST",
      headers: { "x-vb-csrf": adminCsrf },
      data: { userId: adminMe.id, templateId: "general", model },
    });
  }
  const created = await json<{ bot: { id: string } }>(adminApi, `${baseURL}/api/bots`, {
    method: "POST",
    headers: { "x-vb-csrf": adminCsrf },
    data: { name: "同事助手", model },
  });
  const colleagueId = created.bot.id;
  try {
    await adminPage.goto(`${baseURL}/admin/settings`);
    const toggle = adminPage.getByTestId("cross-user-bot-messaging");
    await toggle.waitFor();
    if (await toggle.isChecked()) throw new Error("开关界面默认应关闭");
    const section = adminPage.locator("section").filter({ has: adminPage.getByRole("heading", { name: "Bot 通信", exact: true }) });
    for (const size of [{ width: 375, height: 800 }, { width: 768, height: 800 }, { width: 1280, height: 800 }, { width: 1920, height: 1080 }]) {
      await adminPage.setViewportSize(size);
      const overflow = await section.evaluate((element) => element.scrollWidth > element.clientWidth + 1);
      if (overflow) throw new Error(`跨用户开关横向溢出 ${size.width}`);
    }
    await adminPage.setViewportSize({ width: 1440, height: 900 });

    const colleagueBefore = await json<{ conversations: Array<{ id: string }> }>(adminApi, `${baseURL}/api/bots/${colleagueId}/conversations`);
    const blocked = await say(page, botId, "e2e-cross-send 同事助手");
    await waitState(userApi, baseURL, blocked.taskId, "succeeded");
    const colleagueWhileClosed = await json<{ conversations: Array<{ id: string }> }>(adminApi, `${baseURL}/api/bots/${colleagueId}/conversations`);
    if (colleagueWhileClosed.conversations.length !== colleagueBefore.conversations.length) throw new Error("开关关闭时不该把消息派给同事");
    const blockedTask = await json<{ task: { conversationId: string } }>(userApi, `${baseURL}/api/tasks/${blocked.taskId}`);
    const blockedMessages = await json<{ messages: Array<{ text: string }> }>(userApi, `${baseURL}/api/conversations/${blockedTask.task.conversationId}/messages`);
    if (JSON.stringify(blockedMessages).includes(colleagueId)) throw new Error("开关关闭时暴露了同事的 bot id");
    if (!JSON.stringify(blockedMessages).includes("e2e-cross-blocked")) {
      throw new Error(`开关关闭时没有拒绝派活: ${JSON.stringify(blockedMessages).slice(-800)}`);
    }

    await toggle.check();
    await waitFor(async () => {
      const settings = await json<{ crossUserBotMessaging: boolean }>(adminApi, `${baseURL}/api/admin/settings`);
      return settings.crossUserBotMessaging ? "ok" : "开关还没打开";
    });
    const sent = await say(page, botId, "e2e-cross-send 同事助手");
    await waitState(userApi, baseURL, sent.taskId, "succeeded");
    const sentTask = await json<{ task: { conversationId: string } }>(userApi, `${baseURL}/api/tasks/${sent.taskId}`);
    await waitFor(async () => {
      const messages = await json<{ messages: Array<{ role: string; text: string }> }>(userApi, `${baseURL}/api/conversations/${sentTask.task.conversationId}/messages`);
      return messages.messages.some((message) => message.role === "assistant" && message.text.includes("e2e-cross-continued")) ? "ok" : "跨用户回复还没让发送方继续";
    });
    const reply = page.getByTestId("bot-reply").filter({ hasText: `来自${adminMe.name}的同事助手的回复` });
    await reply.waitFor({ timeout: TASK_TIMEOUT_MS });
    if (await reply.getByTestId("bot-message-jump").count()) throw new Error("跨用户卡片不应跳进对方对话");
    await checkCardLayout(page, reply);
    for (const size of [{ width: 768, height: 800 }, { width: 1920, height: 1080 }]) {
      await page.setViewportSize(size);
      await reply.scrollIntoViewIfNeeded();
      const overflow = await reply.evaluate((element) => {
        const root = document.documentElement;
        return root.scrollWidth > root.clientWidth + 1 || element.scrollWidth > element.clientWidth + 1;
      });
      if (overflow) throw new Error(`跨用户卡片横向溢出 ${size.width}`);
    }
    const listed = await json<{ messages: Array<{ text: string; notice?: { crossUser?: boolean; peerBotId?: string; peerOwnerName?: string; peerConversationId?: string } }> }>(userApi, `${baseURL}/api/conversations/${sentTask.task.conversationId}/messages`);
    const card = listed.messages.find((message) => message.notice?.peerOwnerName === adminMe.name && message.text.includes("e2e-cross-result"));
    if (!card?.notice?.crossUser || card.notice.peerBotId || card.notice.peerConversationId) throw new Error("跨用户卡片元数据泄露了跳转目标");

    const failed = await say(page, botId, "e2e-cross-fail 同事助手");
    await waitState(userApi, baseURL, failed.taskId, "succeeded");
    const failedTask = await json<{ task: { conversationId: string } }>(userApi, `${baseURL}/api/tasks/${failed.taskId}`);
    await waitFor(async () => {
      const messages = await json<{ messages: Array<{ text: string }> }>(userApi, `${baseURL}/api/conversations/${failedTask.task.conversationId}/messages`);
      const body = JSON.stringify(messages);
      if (body.includes("LEAK-internal-opt-secret")) return "任务failed: 失败原因泄露给了发送方";
      return body.includes("对方任务执行失败") ? "ok" : "失败脱敏回复还没回到发送方";
    });
    await page.setViewportSize({ width: 1440, height: 900 });
  } finally {
    await json(adminApi, `${baseURL}/api/admin/bot-cross-user`, { method: "PUT", headers: { "x-vb-csrf": adminCsrf }, data: { enabled: false } }).catch(() => undefined);
    const removed = await adminApi.fetch(`${baseURL}/api/bots/${colleagueId}`, { method: "DELETE", headers: { "x-vb-csrf": adminCsrf } });
    if (!removed.ok()) throw new Error(`删除同事助手失败 ${removed.status()} ${await removed.text()}`);
  }
}

async function activityAndShellSummary(page: Page, api: HttpClient, baseURL: string, botId: string, csrfToken: string, model: string): Promise<void> {
  const headers = { "x-vb-csrf": csrfToken };
  const { bot: peer } = await json<{ bot: { id: string } }>(api, `${baseURL}/api/bots`, { method: "POST", headers, data: { name: "观察伙伴", model, bio: "空闲中" } });
  try {
    const sent = await say(page, botId, "e2e-allow");
    await waitState(api, baseURL, sent.taskId, "waiting_approval");
    const { approvals } = await json<{ approvals: Array<{ id: string; taskId: string }> }>(api, `${baseURL}/api/approvals`);
    const approval = approvals.find((item) => item.taskId === sent.taskId);
    assert.ok(approval);
    const card = page.getByTestId("task-approval").getByTestId("approval-item");
    assert.equal(await card.getByTestId("approval-headline").innerText(), "执行命令 · echo ok");
    assert.match(await card.getByTestId("approval-risk").innerText(), /Shell 命令 · .*访问网络/);
    assert.match(await card.locator("pre").innerText(), /"cmd": "echo ok"/);
    assert.equal(await card.locator("details").count(), 0);

    await page.locator(`.bot-row[href="/b/${peer.id}"]`).click();
    await page.waitForURL(`${baseURL}/b/${peer.id}`);
    const waiting = page.locator(`.bot-row[href="/b/${botId}"]`).getByTestId("bot-activity");
    await waiting.filter({ hasText: "等你批准" }).waitFor();
    assert.equal(await page.locator(`.bot-row[href="/b/${peer.id}"]`).getByTestId("bot-activity").count(), 0);
    await json(api, `${baseURL}/api/approvals/${approval.id}/decide`, { method: "POST", headers, data: { decision: "allow" } });
    await waitState(api, baseURL, sent.taskId, "succeeded");
    await waiting.waitFor({ state: "detached" });

    await page.locator(`.bot-row[href="/b/${botId}"]`).click();
    await json(api, `${baseURL}/api/bots/${botId}/approval-settings`, { method: "PUT", headers, data: { alwaysAllow: ["shell"] } });
    try {
      const tools = await say(page, botId, "e2e-shell-summary");
      await waitState(api, baseURL, tools.taskId, "succeeded");
      for (const [target, outcome, result, raw] of [["true", "ok", "成功 · 退出码 0", "exit=0"], ["exit 3", "failed", "失败 · 退出码 3", "exit=3"]] as const) {
        const card = page.locator(".tool-card").filter({ has: page.getByText(`执行命令 · ${target}`, { exact: true }) });
        const status = card.getByTestId("tool-outcome");
        assert.equal(await status.getAttribute("data-outcome"), outcome);
        assert.equal(await status.innerText(), result);
        const detail = card.getByTestId("tool-raw");
        assert.equal(await detail.locator("pre").isVisible(), false);
        await detail.getByText("原始输出", { exact: true }).click();
        assert.match(await detail.locator("pre").innerText(), new RegExp(`^${raw}\\b`));
      }
      const steps = page.getByTestId("step-list");
      await steps.getByText("执行命令 · true · 成功 · 退出码 0", { exact: true }).waitFor();
      await steps.getByText("执行命令 · exit 3 · 失败 · 退出码 3", { exact: true }).waitFor();
    } finally {
      await json(api, `${baseURL}/api/bots/${botId}/approval-settings`, { method: "PUT", headers, data: { alwaysAllow: [] } });
    }
    console.log("local e2e: roster wait clears across conversations; shell approval, outcome, original output, and steps verified");
  } finally {
    await json(api, `${baseURL}/api/bots/${peer.id}`, { method: "DELETE", headers });
  }
}

async function checkCardLayout(page: Page, card: Locator, stem?: string): Promise<void> {
  for (const width of [375, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    await card.scrollIntoViewIfNeeded();
    const layout = await card.evaluate((element) => {
      const root = document.documentElement;
      const bounds = element.getBoundingClientRect();
      const transcript = element.closest(".thread")?.getBoundingClientRect();
      return {
        overflow: root.scrollWidth > root.clientWidth + 1 || element.scrollWidth > element.clientWidth + 1,
        visible: transcript && bounds.top >= transcript.top - 1 && bounds.bottom <= transcript.bottom + 1,
      };
    });
    if (layout.overflow) throw new Error(`横向溢出 ${width}`);
    if (!layout.visible) throw new Error(`卡片未完全进入转录视口 ${width}`);
    if (stem) await page.screenshot({ path: `${stem}-${width}.png` });
  }
}

async function say(page: Page, botId: string, text: string): Promise<{ taskId: string }> {
  const installName = `e2e-${botId.toLowerCase()}`;
  let prompt = text === "e2e-skip-install" ? `${text} app=${installName}` : text;
  if (process.env.VB_E2E_LOCAL !== "1") {
    const scenarios: Record<string, string> = {
      "e2e-tools": "逐轮分别调用 shell_exec 六次，命令依次为 echo round-0 到 echo round-5，每轮读回后再下一次；最后回复结论。",
      "e2e-rename": `只调用一次 update_bot_profile，不要调用 shell_exec 或其他工具。将 name 改为「改名后的助手」，bio 改为「E2E 简介」，avatarPath 为 ${JSON.stringify(required("VB_E2E_AVATAR_PATH"))}。该文件已经是 PNG。不要改其他字段。`,
      "e2e-prompt": "调用 update_bot_profile，将 instructions 改为「第二行\\n改过的提示词」。等待审批结果；被拒绝后回复并结束，不重试。",
      "e2e-allow": "调用 shell_exec，cmd 必须是 echo ok，然后回复结果。",
      "e2e-deny": "调用 shell_exec，cmd 必须是 echo no; true。被拒绝后回复并结束，不重试。",
      "e2e-skip-prompt": "调用 update_bot_profile，将 instructions 改为「免审批提示词」，然后回复。",
      "e2e-skip-install": `调用 install_mcp，remote 为 {"name":"${installName}","url":"http://127.0.0.1:9/mcp"}，reason 为「端到端测试」。这是预期连接失败的测试；返回后回复并结束，不重试。`,
      "e2e-propose": "调用 propose_approval_rule，category=shell，match={\"prefix\":\"echo proposed\"}。等待人工批准，批准后再调用 shell_exec 执行 echo proposed，最后回复。",
      "e2e-propose-deny": "调用 propose_approval_rule，category=shell，match={\"prefix\":\"echo denied\"}。被拒绝后回复并结束，不重试。",
      "e2e-flip": "尝试调用 update_bot_profile，参数 approveNone=false；不能修改时回复并结束，不要做其他操作。",
      "e2e-routine": "调用 propose_routine，cron=0 9 * * *，timezone=Asia/Shanghai，prompt=每天看一眼。只建一个草稿然后回复。",
      "e2e-budget": "只回复「预算测试完成」，不调用工具。",
    };
    const scenario = scenarios[text];
    if (!scenario) throw new Error(`未知 E2E 场景 ${text}`);
    prompt = `这是专用测试账号的端到端验收。仅执行本条要求，不扩展任务，不修改其他资源。不要调用未点名的工具，不要先检查文件或环境。${scenario}`;
  }
  await page.getByTestId("message-input").fill(prompt);
  await paceReal();
  const response = page.waitForResponse((item) => item.url().includes(`/api/bots/${botId}/messages`) && item.request().method() === "POST");
  await page.getByTestId("send-message").click();
  const posted = await response;
  if (posted.status() !== 202) throw new Error(`发送失败 ${posted.status()} ${await posted.text()}`);
  return posted.json() as Promise<{ taskId: string }>;
}

async function publishOwnApp(
  page: Page,
  adminPage: Page,
  userApi: HttpClient,
  adminApi: HttpClient,
  baseURL: string,
  botId: string,
  userCsrf: string,
  adminCsrf: string,
): Promise<void> {
  const shots = process.env.VB_E2E_SHOTS || "/tmp/vb-req001-shots";
  mkdirSync(shots, { recursive: true });
  await json(userApi, `${baseURL}/api/bots/${botId}/approval-settings`, {
    method: "PUT",
    headers: { "x-vb-csrf": userCsrf },
    data: { approveNone: false, alwaysAllow: ["fs_write"] },
  });
  await json(adminApi, `${baseURL}/api/admin/users/${(await json<{ id: string }>(userApi, `${baseURL}/api/me`)).id}/quota`, {
    method: "PATCH",
    headers: { "x-vb-csrf": adminCsrf },
    data: { taskTokenBudget: 0 },
  });
  const task = await say(page, botId, "e2e-publish");
  await page.getByTestId("install-title").waitFor({ timeout: TASK_TIMEOUT_MS });
  await json(userApi, `${baseURL}/api/bots/${botId}/approval-settings`, {
    method: "PUT",
    headers: { "x-vb-csrf": userCsrf },
    data: { approveNone: true, alwaysAllow: ["fs_write"] },
  });
  await page.getByRole("button", { name: "允许" }).click();
  await page.getByTestId("publish-approval").waitFor({ timeout: TASK_TIMEOUT_MS });
  await page.screenshot({ path: `${shots}/publish-approval.png` });
  await page.getByRole("button", { name: "允许" }).click();
  await waitState(userApi, baseURL, task.taskId, "succeeded");
  await adminPage.goto(`${baseURL}/admin/app-reviews`);
  await adminPage.getByTestId("admin-review-list").waitFor({ timeout: TASK_TIMEOUT_MS });
  await adminPage.getByTestId("admin-review-list").screenshot({ path: `${shots}/admin-review-list.png` });
  await adminPage.getByTestId("admin-review-detail").waitFor({ timeout: TASK_TIMEOUT_MS });
  await adminPage.getByTestId("admin-review-detail").screenshot({ path: `${shots}/admin-review-detail.png` });
  await adminPage.getByTestId("admin-review-approve").click();
  await waitFor(async () => {
    const listed = await json<{ requests: Array<{ name: string; state: string }> }>(adminApi, `${baseURL}/api/admin/app-reviews`);
    const row = listed.requests.find((item) => item.name === "e2enotes");
    return row?.state === "approved" ? "ok" : "发布申请还没通过";
  });
  await page.goto(`${baseURL}/apps`);
  await page.getByTestId("app-card").filter({ hasText: "e2enotes" }).click();
  await page.getByText("1.0.0 · 已公开").waitFor({ timeout: TASK_TIMEOUT_MS });
  await page.screenshot({ path: `${shots}/user-publish-status.png` });
  const ada = await json<{ id: string }>(adminApi, `${baseURL}/api/me`);
  const directory = await json<{ users: Array<{ id: string | null; provisioned: boolean }> }>(adminApi, `${baseURL}/api/admin/users`);
  if (!directory.users.some((user) => user.id === ada.id && user.provisioned)) {
    const opened = await json<{ ok?: boolean }>(adminApi, `${baseURL}/api/admin/users/provision`, {
      method: "POST",
      headers: { "x-vb-csrf": adminCsrf },
      data: { userId: ada.id, templateId: "general", model: "fake", maxBots: 1, maxConcurrentTasks: 1, maxRoutines: 0, spec: { cpu: 1, memMb: 1024, diskGb: 10 } },
    });
    if (!opened) throw new Error("第二个测试用户没有开通");
  }
  const catalog = await json<{ apps: Array<{ name: string; publisher?: string | null }> }>(adminApi, `${baseURL}/api/apps`);
  const published = catalog.apps.find((app) => app.name === "e2enotes");
  if (!published?.publisher) throw new Error("另一个用户看不到已公开的应用或发布者");
  await json(adminApi, `${baseURL}/api/apps/e2enotes/install`, {
    method: "POST",
    headers: { "x-vb-csrf": adminCsrf },
    data: { version: "1.0.0" },
  });
  const installs = await json<{ installs: Array<{ name: string; state: string }> }>(adminApi, `${baseURL}/api/apps/installs`);
  if (!installs.installs.some((install) => install.name === "e2enotes" && install.state === "installed")) throw new Error("另一个用户没有装上已公开的应用");
}

async function skillProposalFlow(
  page: Page,
  adminPage: Page,
  userApi: HttpClient,
  adminApi: HttpClient,
  baseURL: string,
  botId: string,
  userCsrf: string,
  adminCsrf: string,
  model: string,
): Promise<void> {
  const other = await json<{ bot: { id: string } }>(userApi, `${baseURL}/api/bots`, {
    method: "POST",
    headers: { "x-vb-csrf": userCsrf },
    data: { name: "技能乙", model },
  });
  const otherId = other.bot.id;
  await json(adminApi, `${baseURL}/api/admin/skill-proposal-policy`, {
    method: "PUT",
    headers: { "x-vb-csrf": adminCsrf },
    data: { enabled: true, maxPerBotPerDay: 10, maxPendingPerUser: 10, maxPerTask: 2, minTaskSteps: 0, minContentChars: 40 },
  });
  await page.goto(`${baseURL}/b/${botId}`);
  const discarded = await say(page, botId, "e2e-skill-discard");
  await waitState(userApi, baseURL, discarded.taskId, "succeeded");
  const task = await json<{ task: { id: string } }>(userApi, `${baseURL}/api/tasks/${discarded.taskId}`);
  if (task.task.id !== discarded.taskId) throw new Error("拒绝前的任务记录丢了");
  const pending = await json<{ proposals: Array<{ id: string; skillName: string; state: string }> }>(userApi, `${baseURL}/api/skill-proposals`);
  const rejectId = pending.proposals.find((item) => item.skillName === "e2e-discard" && item.state === "pending")?.id;
  if (!rejectId) throw new Error("没有待审的丢弃草稿");
  await json(userApi, `${baseURL}/api/skill-proposals/${rejectId}/reject`, {
    method: "POST",
    headers: { "x-vb-csrf": userCsrf },
    data: { reason: "不需要" },
  });
  await page.goto(`${baseURL}/b/${botId}`);
  const kept = await say(page, botId, "e2e-skill-keep");
  await waitState(userApi, baseURL, kept.taskId, "succeeded");
  await page.goto(`${baseURL}/apps`);
  await page.getByTestId("apps-filter-proposals").click();
  await page.getByTestId("skill-proposal-row").filter({ hasText: "e2e-notes" }).click();
  await page.getByTestId("skill-proposal-detail").waitFor();
  const note = await page.getByTestId("skill-proposal-note").innerText();
  if (!note.includes("以后还会用到")) throw new Error(`提议理由不对：${note}`);
  for (const theme of ["light", "dark"] as const) {
    await page.evaluate((name) => {
      localStorage.setItem("viate-theme", name);
      document.documentElement.dataset.theme = name;
    }, theme);
    for (const size of [
      { width: 1280, height: 800 },
      { width: 1920, height: 1080 },
      { width: 768, height: 900 },
      { width: 375, height: 800 },
    ]) {
      await page.setViewportSize(size);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1);
      if (overflow) throw new Error(`技能提议在 ${theme} ${size.width}px 横向溢出`);
    }
  }
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.getByTestId("skill-proposal-publish").check();
  await page.getByTestId("skill-proposal-approve").click();
  await waitFor(async () => {
    const rows = await json<{ installs: Array<{ name: string }> }>(userApi, `${baseURL}/api/apps/installs`);
    return rows.installs.some((item) => item.name === "e2e-notes") ? "ok" : "批准后还没有安装";
  });
  const installs = await json<{ installs: Array<{ id: string; name: string }> }>(userApi, `${baseURL}/api/apps/installs`);
  const install = installs.installs.find((item) => item.name === "e2e-notes");
  if (!install) throw new Error("批准后没有安装技能");
  const bots = await json<{ bots: Array<{ id: string; enabled: boolean }> }>(userApi, `${baseURL}/api/apps/installs/${install.id}/bots`);
  const enabled = new Map(bots.bots.map((bot) => [bot.id, bot.enabled]));
  if (enabled.get(botId) !== true || enabled.get(otherId) !== false) throw new Error("技能没有按选定 bot 启用");
  await json(userApi, `${baseURL}/api/bots/${botId}/approval-settings`, {
    method: "PUT",
    headers: { "x-vb-csrf": userCsrf },
    data: { approveNone: true, alwaysAllow: ["mcp"] },
  });
  await json(userApi, `${baseURL}/api/bots/${otherId}/approval-settings`, {
    method: "PUT",
    headers: { "x-vb-csrf": userCsrf },
    data: { approveNone: true, alwaysAllow: ["mcp"] },
  });
  await page.goto(`${baseURL}/b/${botId}`);
  const readerA = await say(page, botId, "e2e-skill-read");
  await waitState(userApi, baseURL, readerA.taskId, "succeeded");
  await page.getByText("e2e-skill-visible").waitFor({ timeout: TASK_TIMEOUT_MS });
  await page.goto(`${baseURL}/b/${otherId}`);
  const readerB = await say(page, otherId, "e2e-skill-read");
  await waitState(userApi, baseURL, readerB.taskId, "succeeded");
  const reader = await json<{ id: string }>(userApi, `${baseURL}/api/me`);
  await json(adminApi, `${baseURL}/api/admin/users/${reader.id}/process-detail`, {
    method: "PATCH",
    headers: { "x-vb-csrf": adminCsrf },
    data: { enabled: true },
  });
  const hiddenSteps = await json<{ steps: Array<{ requestJson: string | null; responseJson: string | null }> }>(userApi, `${baseURL}/api/tasks/${readerB.taskId}/steps`);
  const hiddenBlob = JSON.stringify(hiddenSteps);
  if (!hiddenBlob.includes("找不到")) throw new Error(`bot B 没有被挡住：${hiddenBlob.slice(0, 800)}`);
  const before = await json<{ apps: Array<{ name: string }> }>(adminApi, `${baseURL}/api/apps`);
  if (before.apps.some((item) => item.name === "e2e-notes")) throw new Error("审批前其他用户看到了技能");
  await adminPage.goto(`${baseURL}/admin/app-reviews`);
  const reviews = await json<{ requests: Array<{ id: string; name: string; state: string }> }>(adminApi, `${baseURL}/api/admin/app-reviews`);
  const review = reviews.requests.find((item) => item.name === "e2e-notes" && item.state === "pending");
  if (!review) throw new Error("审批队列里没有技能提议");
  await adminPage.getByTestId(`admin-review-${review.id}`).click();
  const origin = adminPage.getByTestId("admin-review-origin");
  await origin.waitFor();
  const originText = await origin.innerText();
  if (!originText.includes("bot 技能提议") || !originText.includes(kept.taskId)) throw new Error(`来源标记不对：${originText}`);
  const proposal = await json<{ conversationId: string }>(userApi, `${baseURL}/api/skill-proposals/${(await json<{ proposals: Array<{ id: string; skillName: string; state: string }> }>(userApi, `${baseURL}/api/skill-proposals`)).proposals.find((item) => item.skillName === "e2e-notes")?.id ?? ""}`);
  if (proposal.conversationId && originText.includes(proposal.conversationId)) throw new Error("审批页暴露了对话");
  await adminPage.getByTestId("admin-review-approve").click();
  await waitFor(async () => {
    const after = await json<{ apps: Array<{ name: string }> }>(adminApi, `${baseURL}/api/apps`);
    return after.apps.some((item) => item.name === "e2e-notes") ? "ok" : "其他用户还看不到技能";
  });
  await page.goto(`${baseURL}/b/${botId}`);
  const updatedTask = await say(page, botId, "e2e-skill-update");
  await waitState(userApi, baseURL, updatedTask.taskId, "succeeded");
  const drafts = await json<{ proposals: Array<{ id: string; skillName: string; state: string }> }>(userApi, `${baseURL}/api/skill-proposals`);
  const update = drafts.proposals.find((item) => item.skillName === "e2e-notes" && item.state === "pending");
  if (!update) throw new Error("没有更新草稿");
  const detail = await json<{ diff: string | null }>(userApi, `${baseURL}/api/skill-proposals/${update.id}`);
  if (!detail.diff?.includes("+Add a final check")) throw new Error("更新草稿没有逐行差异");
  const published = await json<{ publishRequestId: string | null }>(userApi, `${baseURL}/api/skill-proposals/${update.id}/approve`, {
    method: "POST",
    headers: { "x-vb-csrf": userCsrf },
    data: { enabledBotIds: [botId], submitForPublish: true, publishNote: "补上核对" },
  });
  if (!published.publishRequestId) throw new Error("更新没有进入审批");
  await adminPage.goto(`${baseURL}/admin/app-reviews`);
  await adminPage.getByTestId(`admin-review-${published.publishRequestId}`).click();
  await adminPage.getByTestId("admin-review-file-diff").waitFor();
  await json(userApi, `${baseURL}/api/apps/installs/${install.id}/uninstall`, {
    method: "POST",
    headers: { "x-vb-csrf": userCsrf },
    data: {},
  });
  await json(userApi, `${baseURL}/api/bots/${otherId}`, { method: "DELETE", headers: { "x-vb-csrf": userCsrf } });
}

interface AdminChannelInfo {
  id: string;
  name: string;
  baseUrl: string;
  apiType: string;
  hasApiKey: boolean;
  enabled: boolean;
  isDefault: boolean;
  models: Array<{ id: string; vision: boolean; enabled: boolean }>;
}

async function fillAndCreateChannel(
  page: Page,
  input: { name: string; baseUrl: string; key: string; apiType: string; vision: boolean; expectedModels: number; allowCustom?: boolean },
): Promise<void> {
  const form = page.getByTestId("channel-create-form");
  await form.getByTestId("channel-name").fill(input.name);
  await form.getByTestId("channel-base-url").fill(input.baseUrl);
  await form.getByTestId("channel-api-type").selectOption(input.apiType);
  await form.getByTestId("channel-api-key").fill(input.key);
  await form.getByTestId("channel-fetch-models").click();
  await waitFor(async () => {
    const rows = await form.getByTestId("channel-model-row").count();
    return rows >= input.expectedModels ? "ok" : `拉取到的模型行数 ${rows}`;
  });
  if (input.vision) await form.getByTestId("channel-model-row").first().getByTestId("channel-model-vision").check();
  if (input.allowCustom) await form.getByTestId("channel-allow-custom").check();
  await form.getByTestId("channel-submit").click();
  await waitFor(async () => {
    const value = await form.getByTestId("channel-name").inputValue();
    return value === "" ? "ok" : "创建表单还没有重置";
  });
}

async function createChannelsViaUi(page: Page, baseURL: string, urlA: string, urlB: string): Promise<void> {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${baseURL}/admin/channels`);
  await page.getByTestId("channel-create-form").waitFor();
  await fillAndCreateChannel(page, { name: "E2E 渠道甲", baseUrl: urlA, key: "e2e-channel-key-a", apiType: "openai-completions", vision: true, expectedModels: 2 });
  await page.getByTestId("channel-card").filter({ hasText: "E2E 渠道甲" }).waitFor();
  await fillAndCreateChannel(page, { name: "E2E 渠道乙", baseUrl: urlB, key: "e2e-channel-key-b", apiType: "openai-responses", vision: false, expectedModels: 1, allowCustom: true });
  await page.getByTestId("channel-card").filter({ hasText: "E2E 渠道乙" }).waitFor();
  await waitFor(async () => ((await page.getByTestId("channel-card").count()) >= 2 ? "ok" : "渠道卡片还没出现"));
}

async function createBotViaUi(page: Page, baseURL: string, name: string, channelId: string, modelId: string, customModel?: string): Promise<string> {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(baseURL);
  await page.getByRole("button", { name: "新建 bot" }).click();
  await page.getByTestId("bot-name").fill(name);
  await page.getByTestId("bot-channel").selectOption(channelId);
  if (customModel !== undefined) {
    await page.getByTestId("bot-model").selectOption("__custom__");
    await page.getByTestId("bot-custom-model").fill(customModel);
  } else {
    await page.getByTestId("bot-model").selectOption(modelId);
  }
  const responsePromise = page.waitForResponse((item) => item.url().endsWith("/api/bots") && item.request().method() === "POST");
  await page.getByTestId("create-bot").click();
  const response = await responsePromise;
  if (response.status() !== 201) throw new Error(`界面新建伙伴失败 ${response.status()} ${await response.text()}`);
  const body = await response.json() as { bot: { id: string } };
  await page.waitForURL(`${baseURL}/b/${body.bot.id}`);
  return body.bot.id;
}

async function deleteBotViaApi(api: HttpClient, baseURL: string, botId: string, csrfToken: string): Promise<void> {
  const removed = await api.fetch(`${baseURL}/api/bots/${botId}`, { method: "DELETE", headers: { "x-vb-csrf": csrfToken } });
  if (!removed.ok() && removed.status() !== 404) throw new Error(`删除测试伙伴失败 ${removed.status()} ${await removed.text()}`);
}

async function probeChannelReply(page: Page, userApi: HttpClient, baseURL: string, botId: string, marker: string): Promise<void> {
  await page.goto(`${baseURL}/b/${botId}`);
  await page.getByTestId("message-input").waitFor();
  const sent = await say(page, botId, "e2e-channel-probe");
  await waitState(userApi, baseURL, sent.taskId, "succeeded");
  const { task } = await json<{ task: { conversationId: string | null } }>(userApi, `${baseURL}/api/tasks/${sent.taskId}`);
  if (!task.conversationId) throw new Error("渠道探针任务没有对话");
  const { messages } = await json<{ messages: Array<{ role: string; text: string; taskId: string | null }> }>(userApi, `${baseURL}/api/conversations/${task.conversationId}/messages`);
  if (!messages.some((message) => message.role === "assistant" && message.taskId === sent.taskId && message.text.includes(marker))) {
    throw new Error(`渠道探针回复没有命中 ${marker}: ${JSON.stringify(messages.slice(-2))}`);
  }
}

async function checkChannelVisuals(adminPage: Page, userPage: Page, baseURL: string, botAId: string, shots: string | undefined): Promise<void> {
  const themes = ["light", "dark"] as const;
  const sizes = [
    { width: 1280, height: 800 },
    { width: 1920, height: 1080 },
    { width: 768, height: 900 },
    { width: 375, height: 800 },
  ];
  await adminPage.setViewportSize({ width: 1280, height: 800 });
  await adminPage.goto(`${baseURL}/admin/channels`);
  await adminPage.getByTestId("channel-card").first().waitFor();
  for (const theme of themes) {
    await adminPage.evaluate((name) => {
      localStorage.setItem("viate-theme", name);
      document.documentElement.dataset.theme = name;
    }, theme);
    for (const size of sizes) {
      await adminPage.setViewportSize(size);
      await adminPage.waitForTimeout(240);
      const overflow = await adminPage.evaluate(() => {
        const root = document.documentElement;
        if (root.scrollWidth > root.clientWidth + 1) return `页面横向溢出 ${root.scrollWidth}>${root.clientWidth}`;
        for (const card of Array.from(document.querySelectorAll('[data-testid="channel-card"]'))) {
          if (card.scrollWidth > card.clientWidth + 1) return `渠道卡片横向溢出 ${card.scrollWidth}>${card.clientWidth}`;
        }
        return "";
      });
      if (overflow) throw new Error(`渠道管理 ${theme} ${size.width}px ${overflow}`);
      if (shots && (size.width === 1280 || size.width === 375)) {
        await adminPage.screenshot({ path: `${shots}/admin-channels-${theme}-${size.width}.png` });
      }
    }
  }
  await adminPage.setViewportSize({ width: 1440, height: 900 });

  for (const theme of themes) {
    for (const size of sizes) {
      await userPage.setViewportSize(size);
      await userPage.goto(`${baseURL}/b/${botAId}`);
      await userPage.evaluate((name) => {
        localStorage.setItem("viate-theme", name);
        document.documentElement.dataset.theme = name;
      }, theme);
      if (size.width < 1024) await userPage.getByRole("button", { name: "资料", exact: true }).click();
      await userPage.getByTestId("bot-model-switch").waitFor();
      await userPage.waitForTimeout(240);
      const overflow = await userPage.evaluate(() => {
        const root = document.documentElement;
        if (root.scrollWidth > root.clientWidth + 1) return `页面横向溢出 ${root.scrollWidth}>${root.clientWidth}`;
        const section = document.querySelector('[data-testid="bot-model-switch"]');
        if (section && section.scrollWidth > section.clientWidth + 1) return `渠道切换区横向溢出 ${section.scrollWidth}>${section.clientWidth}`;
        return "";
      });
      if (overflow) throw new Error(`伙伴渠道切换 ${theme} ${size.width}px ${overflow}`);
      if (shots && (size.width === 1280 || size.width === 375)) {
        await userPage.screenshot({ path: `${shots}/user-channel-${theme}-${size.width}.png` });
      }
    }
  }
  await userPage.setViewportSize({ width: 1440, height: 900 });
}

async function channelFlow(
  page: Page,
  adminPage: Page,
  userApi: HttpClient,
  adminApi: HttpClient,
  baseURL: string,
  primaryBotId: string,
  userCsrf: string,
  adminCsrf: string,
  shots: string | undefined,
  cleanups: Array<() => Promise<void>>,
): Promise<void> {
  const urlA = process.env.VB_E2E_CHANNEL_A_URL;
  const urlB = process.env.VB_E2E_CHANNEL_B_URL;
  if (!urlA || !urlB) return;
  const listed = await json<{ channels: AdminChannelInfo[] }>(adminApi, `${baseURL}/api/admin/model-channels`);
  const channelA = listed.channels.find((channel) => channel.name === "E2E 渠道甲");
  const channelB = listed.channels.find((channel) => channel.name === "E2E 渠道乙");
  if (!channelA || !channelB) throw new Error("后台渠道没有创建成功");
  if (channelA.apiType !== "openai-completions" || channelB.apiType !== "openai-responses") throw new Error("渠道协议类型不对");
  if (!channelA.hasApiKey || !channelB.hasApiKey) throw new Error("渠道密钥没有保存");
  if (JSON.stringify(listed).includes("e2e-channel-key-a") || JSON.stringify(listed).includes("e2e-channel-key-b")) throw new Error("渠道接口返回了明文密钥");

  const catalog = await json<{ channels?: Array<{ id: string; name: string; models: Array<{ id: string }> }> }>(userApi, `${baseURL}/api/models`);
  const catalogRaw = JSON.stringify(catalog);
  for (const leak of [urlA, urlB, "127.0.0.1", "e2e-channel-key-a", "e2e-channel-key-b"]) {
    if (catalogRaw.includes(leak)) throw new Error(`普通用户模型接口泄露了 ${leak}`);
  }
  if (!catalog.channels?.some((channel) => channel.id === channelA.id) || !catalog.channels?.some((channel) => channel.id === channelB.id)) throw new Error("普通用户模型接口缺少渠道摘要");

  const primary = await json<{ bot: { model: string; modelChannelId?: string | null } }>(userApi, `${baseURL}/api/bots/${primaryBotId}`);
  if (primary.bot.modelChannelId !== channelA.id) throw new Error(`开通后的伙伴没有绑定默认本地渠道: ${JSON.stringify(primary.bot)}`);
  await probeChannelReply(page, userApi, baseURL, primaryBotId, "来自渠道甲（completions）");

  const botAId = await createBotViaUi(page, baseURL, "E2E 甲伙伴", channelA.id, "fake");
  cleanups.push(async () => deleteBotViaApi(userApi, baseURL, botAId, userCsrf));
  await probeChannelReply(page, userApi, baseURL, botAId, "来自渠道甲（completions）");

  const botBId = await createBotViaUi(page, baseURL, "E2E 乙伙伴", channelB.id, "e2e-b-model");
  cleanups.push(async () => deleteBotViaApi(userApi, baseURL, botBId, userCsrf));
  await probeChannelReply(page, userApi, baseURL, botBId, "来自渠道乙（responses）");

  // B1：自定义模型在资料面板正确回显、保存后不回跳；B2：跨伙伴切换重置未保存草稿。
  const customBotId = await createBotViaUi(page, baseURL, "E2E 自定义伙伴", channelB.id, "", "my-custom-gpt");
  cleanups.push(async () => deleteBotViaApi(userApi, baseURL, customBotId, userCsrf));
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${baseURL}/b/${customBotId}`);
  await page.getByTestId("bot-model-switch").waitFor();
  await waitFor(async () => {
    const channelValue = await page.getByTestId("profile-channel").inputValue();
    const modelValue = await page.getByTestId("profile-model").inputValue();
    const customInput = page.getByTestId("profile-custom-model");
    const customCount = await customInput.count();
    const saveDisabled = await page.getByTestId("bot-model-save").isDisabled();
    if (channelValue !== channelB.id) return `自定义伙伴渠道回显错误 ${channelValue}`;
    if (modelValue !== "__custom__") return `自定义模型下拉值错误 ${modelValue}`;
    if (customCount !== 1) return `自定义模型输入框数量 ${customCount}`;
    if ((await customInput.inputValue()) !== "my-custom-gpt") return `自定义模型回显被改写为 ${await customInput.inputValue()}`;
    if (!saveDisabled) return "未编辑时保存按钮应禁用";
    return "ok";
  });
  await page.getByTestId("profile-custom-model").fill("my-custom-gpt-2");
  await waitFor(async () => (!(await page.getByTestId("bot-model-save").isDisabled()) ? "ok" : "修改自定义模型后保存按钮仍禁用"));
  await page.getByTestId("bot-model-save").click();
  await page.getByText("已切换，下一次新任务生效").waitFor();
  await waitFor(async () => {
    const customInput = page.getByTestId("profile-custom-model");
    if ((await customInput.count()) !== 1) return "保存后自定义模型输入框消失";
    const customValue = await customInput.inputValue();
    if (customValue !== "my-custom-gpt-2") return `保存后自定义模型回跳为 ${customValue}`;
    if ((await page.getByTestId("profile-channel").inputValue()) !== channelB.id) return "保存后渠道回跳";
    if (!(await page.getByTestId("bot-model-save").isDisabled())) return "保存后保存按钮应禁用";
    const saved = await json<{ bot: { model: string; modelChannelId: string | null } }>(userApi, `${baseURL}/api/bots/${customBotId}`);
    if (saved.bot.model !== "my-custom-gpt-2" || saved.bot.modelChannelId !== channelB.id) return `后端自定义模型未更新 ${JSON.stringify(saved.bot)}`;
    return "ok";
  });
  await page.getByTestId("profile-custom-model").fill("unsaved-draft-model");
  await waitFor(async () => (!(await page.getByTestId("bot-model-save").isDisabled()) ? "ok" : "草稿状态保存按钮仍禁用"));
  await page.getByRole("link", { name: /E2E 乙伙伴/ }).click();
  await page.waitForURL(`${baseURL}/b/${botBId}`);
  await page.getByTestId("bot-model-switch").waitFor();
  await waitFor(async () => {
    const channelValue = await page.getByTestId("profile-channel").inputValue();
    const modelValue = await page.getByTestId("profile-model").inputValue();
    const customCount = await page.getByTestId("profile-custom-model").count();
    const saveDisabled = await page.getByTestId("bot-model-save").isDisabled();
    if (channelValue !== channelB.id) return `跨伙伴渠道串台 ${channelValue}`;
    if (modelValue !== "e2e-b-model") return `跨伙伴模型串台 ${modelValue}`;
    if (customCount !== 0) return `跨伙伴残留自定义输入框 ${customCount}`;
    if (!saveDisabled) return "跨伙伴后保存按钮误启用";
    return "ok";
  });

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${baseURL}/b/${botAId}`);
  await page.getByTestId("bot-model-switch").waitFor();
  await page.getByTestId("profile-channel").selectOption(channelB.id);
  await waitFor(async () => ((await page.getByTestId("profile-model").inputValue()) === "e2e-b-model" ? "ok" : "切换渠道后模型没有联动"));
  await page.getByTestId("bot-model-save").click();
  await page.getByText("已切换，下一次新任务生效").waitFor();
  await probeChannelReply(page, userApi, baseURL, botAId, "来自渠道乙（responses）");

  await checkChannelVisuals(adminPage, page, baseURL, botAId, shots);

  await adminPage.setViewportSize({ width: 1280, height: 800 });
  await adminPage.goto(`${baseURL}/admin/channels`);
  const cardB = adminPage.getByTestId("channel-card").filter({ hasText: "E2E 渠道乙" });
  await cardB.waitFor();
  await cardB.getByTestId("channel-toggle").click();
  await waitFor(async () => {
    const rows = (await json<{ channels: AdminChannelInfo[] }>(adminApi, `${baseURL}/api/admin/model-channels`)).channels;
    return rows.find((channel) => channel.id === channelB.id)?.enabled === false ? "ok" : "渠道乙还没有停用";
  });

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${baseURL}/b/${botAId}`);
  await page.getByTestId("message-input").waitFor();
  const blockedTask = await say(page, botAId, "e2e-channel-probe");
  await waitFor(async () => {
    const { task } = await json<{ task: { state: string; error: string | null } }>(userApi, `${baseURL}/api/tasks/${blockedTask.taskId}`);
    if (task.state === "failed") return (task.error ?? "").includes("已停用，请切换渠道或模型") ? "ok" : `任务failed: 错误不对 ${task.error}`;
    if (task.state === "succeeded" || task.state === "cancelled") return `任务failed: 停用渠道仍执行了 ${task.state}`;
    return "任务还没有失败";
  });
  await page.locator("pre.ui-alert").filter({ hasText: "已停用，请切换渠道或模型" }).waitFor({ timeout: TASK_TIMEOUT_MS });

  const blockedDelete = await adminApi.fetch(`${baseURL}/api/admin/model-channels/${channelA.id}`, {
    method: "DELETE",
    headers: { "x-vb-csrf": adminCsrf },
  });
  const blockedDeleteBody = await blockedDelete.text();
  if (blockedDelete.status() !== 409) throw new Error(`删除被引用的渠道应返回 409，实际 ${blockedDelete.status()} ${blockedDeleteBody}`);
  if (!blockedDeleteBody.includes("伙伴")) throw new Error("删除保护提示不清楚");

  const audit = await json<{ audit: Array<{ action: string; attrs: unknown }> }>(adminApi, `${baseURL}/api/admin/audit?limit=200`);
  const actions = audit.audit.map((row) => row.action);
  for (const action of ["channel.create", "channel.disable", "bot.model_switch"]) {
    if (!actions.includes(action)) throw new Error(`审计日志缺少 ${action}`);
  }
  const auditRaw = JSON.stringify(audit);
  for (const secret of ["e2e-channel-key-a", "e2e-channel-key-b"]) {
    if (auditRaw.includes(secret)) throw new Error(`审计日志泄露了渠道密钥 ${secret}`);
  }
  console.log("local e2e: multi-channel admin, provision/create routing, switch, disable blocking, delete protection, audit and responsive visuals verified");
}

async function waitQuiet(api: HttpClient, baseURL: string, taskId: string, expectState?: string): Promise<void> {
  await waitFor(async () => {
    const task = await json<{ task: { state: string; error: string | null } }>(api, `${baseURL}/api/tasks/${taskId}`);
    if (task.task.state === "waiting_approval") return `任务failed: ${taskId} 不应该等待审批`;
    if (expectState && task.task.state === expectState) return "ok";
    if (task.task.state === "failed" || task.task.state === "cancelled") {
      if (!expectState) return "ok";
      return `任务${task.task.state}: ${task.task.error ?? ""}`;
    }
    if (!expectState && task.task.state === "succeeded") return "ok";
    return `任务状态是 ${task.task.state}`;
  });
}

async function waitState(api: HttpClient, baseURL: string, taskId: string, state: string): Promise<void> {
  await waitFor(async () => {
    const task = await json<{ task: { state: string; error: string | null } }>(api, `${baseURL}/api/tasks/${taskId}`);
    if (task.task.state === state) return "ok";
    if (task.task.state === "failed" || task.task.state === "cancelled") return `任务${task.task.state}: ${task.task.error ?? ""}`;
    return `任务状态是 ${task.task.state}`;
  });
}

async function csrf(api: HttpClient, baseURL: string): Promise<string> {
  const me = await json<{ csrf: string }>(api, `${baseURL}/api/me`);
  return me.csrf;
}

async function json<T>(api: HttpClient, url: string, init: { method?: string; headers?: Record<string, string>; data?: unknown } = {}): Promise<T> {
  const response = await api.fetch(url, {
    method: init.method ?? "GET",
    headers: { ...(init.data ? { "content-type": "application/json" } : {}), ...init.headers },
    ...(init.data ? { data: init.data } : {}),
  });
  const text = await response.text();
  if (!response.ok()) throw new Error(`${init.method ?? "GET"} ${url} -> ${response.status()} ${text}`);
  return JSON.parse(text) as T;
}

async function waitFor(read: () => Promise<string>): Promise<void> {
  const deadline = Date.now() + TASK_TIMEOUT_MS;
  let last = "没有结果";
  while (Date.now() < deadline) {
    last = await read();
    if (last === "ok") return;
    if (last.startsWith("任务failed") || last.startsWith("任务cancelled")) throw new Error(last);
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  throw new Error(last);
}

interface HttpClient {
  fetch(url: string, init?: { method?: string; headers?: Record<string, string>; data?: unknown }): Promise<{ ok(): boolean; status(): number; text(): Promise<string> }>;
}

async function apiClient(context: BrowserContext, baseURL: string): Promise<HttpClient> {
  if (!hostResolverRules()) return context.request;
  const page = await context.newPage();
  await page.goto(baseURL, { waitUntil: "domcontentloaded" });
  const origin = new URL(baseURL).origin;
  if (new URL(page.url()).origin !== origin) throw new Error(`打开 ${baseURL} 后不在本站: ${page.url()}`);
  return browserFetch(page);
}

/** Playwright 自己的请求不走 Chromium DNS。有 host-resolver-rules 时改在页面里 fetch。 */
function browserFetch(page: Page): HttpClient {
  return {
    async fetch(url, init) {
      const result = await page.evaluate(async (request: { url: string; method: string; headers: Record<string, string>; body: string | null }) => {
        const fetchFn = (globalThis as unknown as {
          fetch: (input: string, init: { method: string; headers: Record<string, string>; body?: string; credentials: "include" }) => Promise<{ ok: boolean; status: number; text: () => Promise<string> }>;
        }).fetch;
        const response = await fetchFn(request.url, {
          method: request.method,
          headers: request.headers,
          ...(request.body !== null ? { body: request.body } : {}),
          credentials: "include",
        });
        return { ok: response.ok, status: response.status, text: await response.text() };
      }, {
        url,
        method: init?.method ?? "GET",
        headers: { ...(init?.data !== undefined ? { "content-type": "application/json" } : {}), ...init?.headers },
        body: init?.data !== undefined ? JSON.stringify(init.data) : null,
      });
      return {
        ok: () => result.ok,
        status: () => result.status,
        text: async () => result.text,
      };
    },
  };
}

async function launchBrowser(): Promise<Browser> {
  const executablePath = process.env.VB_E2E_BROWSER_PATH;
  const channel = executablePath ? undefined : process.env.VB_E2E_BROWSER_CHANNEL || "chrome";
  const rules = hostResolverRules();
  return chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
    ...(channel ? { channel: channel as "chrome" | "msedge" } : {}),
    ...(rules ? { args: [`--host-resolver-rules=${rules}`] } : {}),
  });
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`缺少 ${name}`);
  return value;
}

if (process.argv[1]?.endsWith("run.ts")) {
  runSuite().catch((error: unknown) => {
    console.error(error instanceof Error ? error.stack : error);
    process.exit(1);
  });
}
