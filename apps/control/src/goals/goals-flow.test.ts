import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp, chatService, startGoalInspectionLoop, type ControlContext } from "../app.js";
import { createBot } from "../bot-service.js";
import { loadConfig, type ControlConfig } from "../config.js";
import { createRuntime } from "../compose.js";
import { loadOrCreateKey } from "../crypto.js";
import { openDatabase } from "../db/index.js";
import { ensureDevUser } from "../db/users.js";
import { sanitizeAttrs } from "../ops/sanitize.js";
import { createSession } from "../session.js";
import { userScope } from "../scope.js";
import { goalService } from "./service.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function textSse(text: string): string {
  return `data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } })}\n\ndata: [DONE]\n\n`;
}

function namedToolSse(name: string, args: string): string {
  return [
    `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", function: { name, arguments: "" } }] }, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: args } }] }, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 2, completion_tokens: 2 } })}\n\n`,
    "data: [DONE]\n\n",
  ].join("");
}

async function listen(handler: (req: IncomingMessage, res: ServerResponse, body: string) => void | Promise<void>): Promise<number> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    req.on("end", () => {
      void Promise.resolve(handler(req, res, Buffer.concat(chunks).toString("utf8"))).catch(() => {
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  cleanups.push(() => new Promise((resolve) => server.close(() => resolve())));
  return port;
}

function headers(session: { token: string; csrf: string }, json = false) {
  return { cookie: `vb_session=${session.token}`, "x-vb-csrf": session.csrf, ...(json ? { "content-type": "application/json" } : {}) };
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 5000; attempt += 1) {
    if (predicate()) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error("等待超时");
}

async function boot(env: Record<string, string> = {}) {
  const model = { queue: [] as string[], calls: 0, bodies: [] as string[] };
  const machine = { execs: 0 };
  const machinePort = await listen(async (req, res) => {
    if ((req.url ?? "").startsWith("/exec")) machine.execs += 1;
    res.writeHead(200, { "content-type": "text/event-stream" });
    if ((req.url ?? "").startsWith("/exec")) {
      res.end(`data: ${JSON.stringify({ type: "exit", code: 0, signal: null, timedOut: false })}\n\n`);
      return;
    }
    res.end("");
  });
  const modelPort = await listen(async (_req, res, body) => {
    model.calls += 1;
    model.bodies.push(body);
    const next = model.queue.shift() ?? textSse("完成");
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(next);
  });
  const dir = mkdtempSync(join(tmpdir(), "vb-goal-flow-"));
  const config: ControlConfig = loadConfig({
    VB_DATA_DIR: dir,
    VB_PUBLIC_URL: "http://127.0.0.1:4418",
    VB_MODEL_API_KEY: "shared-secret",
    VB_OIDC_ISSUER: "http://127.0.0.1:9",
    VB_OIDC_CLIENT_ID: "bot",
    VB_OIDC_CLIENT_SECRET: "secret",
    VB_MODEL_BASE_URL: `http://127.0.0.1:${modelPort}/v1`,
    VB_TASK_TOKEN_BUDGET: "1000",
    ...env,
  });
  const db = openDatabase(config.databasePath);
  migrate(db, { migrationsFolder: fileURLToPath(new URL("../../drizzle", import.meta.url)) });
  ensureDevUser(db, "user-a", { maxBots: config.defaultMaxBots, maxConcurrentTasks: config.defaultMaxConcurrentTasks });
  ensureDevUser(db, "admin-1", { maxBots: 1, maxConcurrentTasks: 1 });
  db.$client.prepare("update users set is_admin=1 where id=?").run("admin-1");
  const key = loadOrCreateKey(config.secretKeyPath);
  const ctx: ControlContext = { db, driver: {} as ControlContext["driver"], config, key };
  const runtime = createRuntime(config, db);
  const prepareCalls: string[] = [];
  const app = buildApp(ctx, {
    retryDelays: [0, 0],
    ensureMachine: async () => {},
    prepareEndpoint: async (userId, onPhase) => {
      prepareCalls.push(userId);
      onPhase("ready");
      return { host: "127.0.0.1", port: machinePort, token: "machine" };
    },
  });
  cleanups.push(async () => {
    await app.close();
    db.$client.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await app.ready();
  const bot = await createBot(
    { db, key, credentials: runtime.credentials, providerId: runtime.identity.id },
    userScope("user-a"),
    { name: "目标伙伴", model: "gpt-test", instructions: "" },
  );
  const alice = createSession(db, key, "user-a", "refresh-a", new Date());
  const admin = createSession(db, key, "admin-1", "refresh-admin", new Date());
  return { app, db, config, ctx, bot, alice, admin, model, machine, prepareCalls };
}

function enable(botId: string, app: Awaited<ReturnType<typeof boot>>["app"], alice: { token: string; csrf: string }, patch: Record<string, unknown> = {}) {
  return app.inject({
    method: "PUT",
    url: `/api/bots/${botId}/goal-settings`,
    headers: headers(alice, true),
    payload: { proactiveGoalsEnabled: true, minIntervalMinutes: 0, quietMinutes: 0, inspectTokenBudget: 500, ...patch },
  });
}

function submitArgs(goalId: string, overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    goalId,
    triggerKind: "opportunity",
    headline: "先整理发布清单",
    whyNow: "目标到了回看节奏，适合先准备材料",
    prepSummary: "已梳理三篇待发文章和发布步骤",
    actionPrompt: "按清单完成发布前检查",
    topicFingerprint: "发布检查清单",
    ...overrides,
  });
}

describe("goal inspection and proposal lifecycle", () => {
  it("inspects read-only, shows proposal in feed, approves with direction idempotently, updates progress and dedupes rejects", async () => {
    const { app, db, bot, alice, model, prepareCalls } = await boot();
    const inspected = await enable(bot.id, app, alice, { inspectTokenBudget: 400 });
    expect(inspected.statusCode).toBe(200);
    const created = await app.inject({ method: "POST", url: "/api/goals", headers: headers(alice, true), payload: { botId: bot.id, title: "上线独立博客", description: "先整理内容" } });
    const goal = created.json().goal as { id: string };
    const svc = goalService(db);

    model.queue = [
      namedToolSse("submit_goal_proposal", submitArgs(goal.id)),
      textSse("巡检完成"),
      textSse("已完成发布前检查，下一步可以定稿。"),
    ];
    const manual = await app.inject({ method: "POST", url: `/api/bots/${bot.id}/goals/inspect`, headers: headers(alice) });
    expect(manual.statusCode).toBe(202);
    const inspectTaskId = manual.json().taskId as string;
    await chatService(app).idle();
    expect(prepareCalls.length).toBeGreaterThan(0);

    const inspectTask = db.$client.prepare("select trigger, state, usage_json as usageJson from tasks where id=?").get(inspectTaskId) as { trigger: string; state: string; usageJson: string };
    expect(inspectTask.trigger).toBe("goal_inspect");
    expect(inspectTask.state).toBe("succeeded");
    const usage = JSON.parse(inspectTask.usageJson) as { tokenBudget?: number; totalTokens?: number };
    expect(usage.tokenBudget).toBe(400);
    expect(usage.totalTokens).toBeGreaterThan(0);
    expect(JSON.parse(JSON.stringify(svc.getGoal("user-a", goal.id))).lastInspectedAt).toBeTruthy();
    const inspection = svc.listInspections("user-a", bot.id)[0]!;
    expect(inspection.state).toBe("proposed");
    expect(inspection.tokensUsed).toBeGreaterThan(0);

    const proposal = svc.listProposals("user-a", { goalId: goal.id })[0]!;
    expect(proposal.status).toBe("pending");
    const feed = await app.inject({ method: "GET", url: "/api/feed", headers: headers(alice) });
    const feedBody = feed.json() as { attention: Array<{ id: string; proposal?: { id: string; status: string; headline: string; whyNow: string; prepSummary: string; actionPrompt: string } }>; items: Array<{ id: string }> };
    const pendingCard = feedBody.attention.find((card) => card.id === `proposal:${proposal.id}`);
    expect(pendingCard?.proposal).toMatchObject({
      id: proposal.id,
      status: "pending",
      headline: "先整理发布清单",
      whyNow: "目标到了回看节奏，适合先准备材料",
      prepSummary: "已梳理三篇待发文章和发布步骤",
    });
    expect(JSON.stringify(feedBody.attention)).not.toContain("主动巡检");
    expect(feedBody.items.some((card) => card.id === `task:${inspectTaskId}`)).toBe(false);

    const approved = await app.inject({
      method: "POST",
      url: `/api/goal-proposals/${proposal.id}/approve`,
      headers: headers(alice, true),
      payload: { direction: "先只检查桌面端" },
    });
    expect(approved.statusCode).toBe(200);
    expect(approved.json()).toMatchObject({ status: "redirected" });
    const executeTaskId = approved.json().taskId as string;
    const again = await app.inject({ method: "POST", url: `/api/goal-proposals/${proposal.id}/approve`, headers: headers(alice, true), payload: {} });
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ taskId: executeTaskId, alreadyDecided: true });
    const executeCount = db.$client.prepare("select count(*) as n from tasks where trigger='goal_execute'").get() as { n: number };
    expect(Number(executeCount.n)).toBe(1);
    await chatService(app).idle();
    expect(model.bodies.some((body) => body.includes("先只检查桌面端"))).toBe(true);

    const executeTask = db.$client.prepare("select state, usage_json as usageJson from tasks where id=?").get(executeTaskId) as { state: string; usageJson: string };
    expect(executeTask.state).toBe("succeeded");
    expect(JSON.parse(executeTask.usageJson).totalTokens).toBeGreaterThan(0);
    const progressed = svc.getGoal("user-a", goal.id)!;
    expect(progressed.lastProgressSummary).toContain("已完成发布前检查");
    expect(progressed.lastProgressAt).toBeTruthy();

    const feedAfter = await app.inject({ method: "GET", url: "/api/feed", headers: headers(alice) });
    const decidedCard = (feedAfter.json().items as Array<{ id: string; proposal?: { id: string; status: string; userDirection: string | null; execution?: { state: string; resultSummary: string; totalTokens: number | null } } }>)
      .find((card) => card.id === `proposal:${proposal.id}`);
    expect(decidedCard?.proposal).toMatchObject({
      status: "redirected",
      userDirection: "先只检查桌面端",
      execution: { state: "succeeded", resultSummary: "已完成发布前检查，下一步可以定稿。" },
    });
    expect(decidedCard?.proposal?.execution?.totalTokens).toBeGreaterThan(0);

    // 第二条提案：拒绝后同类不再推送，拒绝本身幂等。
    model.queue = [
      namedToolSse("submit_goal_proposal", submitArgs(goal.id, { headline: "整理素材", whyNow: "素材还散落", prepSummary: "已列出待整理素材", actionPrompt: "整理素材目录", topicFingerprint: "整理素材" })),
      textSse("巡检完成"),
    ];
    const manual2 = await app.inject({ method: "POST", url: `/api/bots/${bot.id}/goals/inspect`, headers: headers(alice) });
    expect(manual2.statusCode).toBe(202);
    await chatService(app).idle();
    const second = svc.listProposals("user-a", { goalId: goal.id }).find((item) => item.id !== proposal.id)!;
    const rejected = await app.inject({ method: "POST", url: `/api/goal-proposals/${second.id}/reject`, headers: headers(alice) });
    expect(rejected.statusCode).toBe(200);
    expect(rejected.json()).toMatchObject({ status: "rejected" });
    const rejectedAgain = await app.inject({ method: "POST", url: `/api/goal-proposals/${second.id}/reject`, headers: headers(alice) });
    expect(rejectedAgain.statusCode).toBe(200);
    expect(rejectedAgain.json()).toMatchObject({ alreadyDecided: true });
    const approveRejected = await app.inject({ method: "POST", url: `/api/goal-proposals/${second.id}/approve`, headers: headers(alice, true), payload: {} });
    expect(approveRejected.statusCode).toBe(409);

    model.queue = [
      namedToolSse("submit_goal_proposal", submitArgs(goal.id, { headline: "整理素材清单", whyNow: "素材还散落", prepSummary: "已列出待整理素材", actionPrompt: "整理素材目录", topicFingerprint: "整理素材清单" })),
      textSse("没有新的可提"),
    ];
    const manual3 = await app.inject({ method: "POST", url: `/api/bots/${bot.id}/goals/inspect`, headers: headers(alice) });
    const thirdTaskId = manual3.json().taskId as string;
    await chatService(app).idle();
    expect(svc.listProposals("user-a", { goalId: goal.id })).toHaveLength(2);
    const thirdInspection = svc.listInspections("user-a", bot.id)[0]!;
    expect(thirdInspection.state).toBe("noop");
    const messages = db.$client.prepare("select content_json as contentJson from messages where task_id=?").all(thirdTaskId) as Array<{ contentJson: string }>;
    expect(messages.map((row) => row.contentJson).join("\n")).toContain("不再重复推送");
    expect(model.bodies.some((body) => body.includes("已拒绝的同类主题"))).toBe(true);
  });

  it("blocks write tools during inspection and stops at the inspection token budget", async () => {
    const { app, db, bot, alice, model, machine } = await boot();
    await enable(bot.id, app, alice, { inspectTokenBudget: 500 });
    const created = await app.inject({ method: "POST", url: "/api/goals", headers: headers(alice, true), payload: { botId: bot.id, title: "安全目标", description: "" } });
    const goal = created.json().goal as { id: string };
    const svc = goalService(db);

    model.queue = [
      namedToolSse("shell_exec", JSON.stringify({ cmd: "touch /tmp/should-not-run" })),
      textSse("只读巡检没有执行写操作"),
    ];
    const manual = await app.inject({ method: "POST", url: "/api/bots/" + bot.id + "/goals/inspect", headers: headers(alice) });
    expect(manual.statusCode).toBe(202);
    await chatService(app).idle();
    expect(machine.execs).toBe(0);
    expect(svc.listProposals("user-a", { goalId: goal.id })).toEqual([]);

    // 验收硬隔离：approvalGate 对 goal_inspect 拒绝非只读工具。
    db.$client.prepare("insert into tasks (id,bot_id,state,trigger) values (?,?,?,?)").run("task-ins-gate", bot.id, "running", "goal_inspect");
    const gate = chatService(app).approvalGate;
    const blockedShell = await gate.bind("task-ins-gate").beforeToolCall?.({ toolCall: { name: "shell_exec", arguments: { cmd: "echo hi" } } } as never);
    expect(blockedShell?.block).toBe(true);
    expect(blockedShell?.reason).toContain("主动巡检");
    const blockedWrite = await gate.bind("task-ins-gate").beforeToolCall?.({ toolCall: { name: "fs_write", arguments: { path: "/tmp/x", content: "x" } } } as never);
    expect(blockedWrite?.block).toBe(true);
    db.$client.prepare("update tasks set state='succeeded' where id=?").run("task-ins-gate");

    // 巡检预算用尽：自动停止并记 budget_stopped。
    await enable(bot.id, app, alice, { inspectTokenBudget: 1 });
    model.queue = [textSse("想要准备"), textSse("仍然想准备")];
    const tight = await app.inject({ method: "POST", url: `/api/bots/${bot.id}/goals/inspect`, headers: headers(alice) });
    const tightTaskId = tight.json().taskId as string;
    await chatService(app).idle();
    const tightTask = db.$client.prepare("select state, error, usage_json as usageJson from tasks where id=?").get(tightTaskId) as { state: string; error: string | null; usageJson: string };
    expect(tightTask.state).toBe("failed");
    expect(tightTask.error).toContain("token 预算");
    const tightUsage = JSON.parse(tightTask.usageJson) as { tokenBudget?: number; totalTokens?: number };
    expect(tightUsage.tokenBudget).toBe(1);
    expect(tightUsage.totalTokens).toBeGreaterThanOrEqual(1);
    const stopped = svc.listInspections("user-a", bot.id)[0]!;
    expect(stopped.state).toBe("budget_stopped");
    expect(stopped.skipReason).toBe("budget_exhausted");
  });

  it("suppresses never topics and records only enum state", async () => {
    const { app, db, bot, alice, model } = await boot();
    await enable(bot.id, app, alice);
    const created = await app.inject({ method: "POST", url: "/api/goals", headers: headers(alice, true), payload: { botId: bot.id, title: "融资准备", description: "" } });
    const goal = created.json().goal as { id: string };
    const svc = goalService(db);
    const policy = await app.inject({
      method: "POST",
      url: `/api/bots/${bot.id}/goal-policies`,
      headers: headers(alice, true),
      payload: { mode: "never", topics: ["融资"], scopeLabel: "融资话题永不主动提" },
    });
    expect(policy.statusCode).toBe(201);
    model.queue = [
      namedToolSse("submit_goal_proposal", submitArgs(goal.id, { headline: "准备融资材料", whyNow: "时机合适", prepSummary: "融资准备摘要", actionPrompt: "联系投资人", topicFingerprint: "融资材料" })),
      textSse("已抑制"),
    ];
    const manual = await app.inject({ method: "POST", url: `/api/bots/${bot.id}/goals/inspect`, headers: headers(alice) });
    const taskId = manual.json().taskId as string;
    await chatService(app).idle();
    expect(svc.listProposals("user-a", { goalId: goal.id })).toEqual([]);
    const messages = db.$client.prepare("select content_json as contentJson from messages where task_id=?").all(taskId) as Array<{ contentJson: string }>;
    expect(messages.map((row) => row.contentJson).join("\n")).toContain("永不主动提");
    expect(svc.listInspections("user-a", bot.id)[0]?.state).toBe("noop");
  });

  it("auto rule skips proposal confirmation and executes, but high-consequence shell still waits for manual approval", async () => {
    const { app, db, bot, alice, model, machine } = await boot();
    await enable(bot.id, app, alice);
    const created = await app.inject({ method: "POST", url: "/api/goals", headers: headers(alice, true), payload: { botId: bot.id, title: "整理资料库", description: "" } });
    const goal = created.json().goal as { id: string };
    const svc = goalService(db);
    await app.inject({
      method: "POST",
      url: `/api/bots/${bot.id}/goal-policies`,
      headers: headers(alice, true),
      payload: { mode: "auto", topics: ["整理资料"], scopeLabel: "整理资料可直接开始" },
    });
    model.queue = [
      namedToolSse("submit_goal_proposal", submitArgs(goal.id, { headline: "整理资料并列出提纲", whyNow: "资料已就绪", prepSummary: "已整理资料清单", actionPrompt: "整理资料并列出提纲", topicFingerprint: "整理资料" })),
      textSse("巡检完成"),
      textSse("资料已整理完成，提纲已更新。"),
    ];
    const manual = await app.inject({ method: "POST", url: `/api/bots/${bot.id}/goals/inspect`, headers: headers(alice) });
    expect(manual.statusCode).toBe(202);
    await chatService(app).idle();
    const auto = svc.listProposals("user-a", { goalId: goal.id })[0]!;
    expect(auto.status).toBe("auto_executed");
    expect(auto.executeTaskId).toBeTruthy();
    const execTask = db.$client.prepare("select state, trigger from tasks where id=?").get(auto.executeTaskId!) as { state: string; trigger: string };
    expect(execTask).toMatchObject({ state: "succeeded", trigger: "goal_execute" });
    expect(svc.getGoal("user-a", goal.id)?.lastProgressSummary).toContain("资料已整理完成");
    expect(db.$client.prepare("select count(*) as n from approvals").get()).toEqual({ n: 0 });
    const feed = await app.inject({ method: "GET", url: "/api/feed", headers: headers(alice) });
    const autoCard = (feed.json().items as Array<{ id: string; proposal?: { status: string; execution?: { state: string; resultSummary: string } } }>).find((card) => card.id === `proposal:${auto.id}`);
    expect(autoCard?.proposal).toMatchObject({ status: "auto_executed", execution: { state: "succeeded", resultSummary: "资料已整理完成，提纲已更新。" } });

    // 高后果仍必须审批：即使 bot 开了全部免审批/alwaysAllow，goal_execute 的破坏性 shell 也要等用户本人批准。
    db.$client.prepare("update bots set settings_json=? where id=?").run(JSON.stringify({ approveNone: true, alwaysAllow: ["shell"] }), bot.id);
    await app.inject({
      method: "POST",
      url: `/api/bots/${bot.id}/goal-policies`,
      headers: headers(alice, true),
      payload: { mode: "auto", topics: ["清理旧资料"], scopeLabel: "清理旧资料可直接开始" },
    });
    model.queue = [
      namedToolSse("submit_goal_proposal", submitArgs(goal.id, { headline: "清理旧资料", whyNow: "旧资料占空间", prepSummary: "已列出旧资料目录", actionPrompt: "清理旧资料目录", topicFingerprint: "清理旧资料" })),
      textSse("巡检完成"),
      namedToolSse("shell_exec", JSON.stringify({ cmd: "rm -rf /tmp/old-goal-data" })),
      textSse("需要你批准后才能继续清理"),
    ];
    const manual2 = await app.inject({ method: "POST", url: `/api/bots/${bot.id}/goals/inspect`, headers: headers(alice) });
    expect(manual2.statusCode).toBe(202);
    await waitFor(() => {
      const row = db.$client.prepare("select state from tasks where trigger='goal_execute' order by rowid desc limit 1").get() as { state: string } | undefined;
      return row?.state === "waiting_approval";
    });
    const approval = db.$client.prepare("select id, tool, state from approvals order by rowid desc limit 1").get() as { id: string; tool: string; state: string };
    expect(approval).toMatchObject({ tool: "shell_exec", state: "pending" });
    expect(machine.execs).toBe(0);
    const denied = await app.inject({ method: "POST", url: `/api/approvals/${approval.id}/decide`, headers: headers(alice, true), payload: { decision: "deny" } });
    expect(denied.statusCode).toBe(200);
    await chatService(app).idle();
    expect(machine.execs).toBe(0);
  });

  it("background inspection loop wakes only after a prefilter hit and delivers a proposal card to the feed", async () => {
    const { app, db, ctx, bot, alice, model, prepareCalls } = await boot();
    await enable(bot.id, app, alice);
    const created = await app.inject({ method: "POST", url: "/api/goals", headers: headers(alice, true), payload: { botId: bot.id, title: "后台巡检目标", description: "不等用户说话也要回看" } });
    const goal = created.json().goal as { id: string };
    model.queue = [
      namedToolSse("submit_goal_proposal", submitArgs(goal.id, { headline: "后台准备好的下一步", whyNow: "对话安静且到了回看节奏", prepSummary: "已完成只读梳理", actionPrompt: "按梳理结果推进", topicFingerprint: "后台下一步" })),
      textSse("巡检完成"),
    ];
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    let stop = () => {};
    try {
      stop = startGoalInspectionLoop(app, ctx, 50);
      await vi.advanceTimersByTimeAsync(120);
      await new Promise<void>((resolve) => setImmediate(resolve));
    } finally {
      stop();
      vi.useRealTimers();
    }
    await waitFor(() => Number((db.$client.prepare("select count(*) as n from tasks where trigger='goal_inspect'").get() as { n: number }).n) > 0);
    await chatService(app).idle();
    expect(prepareCalls.length).toBeGreaterThan(0);
    const svc = goalService(db);
    const proposals = svc.listProposals("user-a", { botId: bot.id });
    expect(proposals).toHaveLength(1);
    expect(proposals[0]).toMatchObject({ status: "pending", headline: "后台准备好的下一步" });
    expect(svc.listInspections("user-a", bot.id)[0]).toMatchObject({ triggerSource: "idle", state: "proposed" });
    const feed = await app.inject({ method: "GET", url: "/api/feed", headers: headers(alice) });
    const attention = feed.json().attention as Array<{ id: string; proposal?: { headline: string; status: string } }>;
    expect(attention.find((card) => card.id === `proposal:${proposals[0]!.id}`)?.proposal).toMatchObject({ headline: "后台准备好的下一步", status: "pending" });
  });

  it("proposes draft goals from chat, gates goal tools when the feature is off, and keeps chat behavior unchanged", async () => {
    const { app, db, bot, alice, model } = await boot();
    await enable(bot.id, app, alice);
    model.queue = [
      namedToolSse("propose_goal", JSON.stringify({ title: "学摄影", description: "每周拍一组照片" })),
      textSse("已提议目标，等你确认。"),
    ];
    const sent = await app.inject({ method: "POST", url: `/api/bots/${bot.id}/messages`, headers: headers(alice, true), payload: { text: "我最近想学摄影", mode: "queue" } });
    expect(sent.statusCode).toBe(202);
    await chatService(app).idle();
    const svc = goalService(db);
    const draft = svc.listGoals("user-a", bot.id)?.[0];
    expect(draft).toMatchObject({ title: "学摄影", status: "draft", proactiveEnabled: false, sourceTaskId: sent.json().taskId });
    expect(svc.findDueWork(new Date())).toEqual([]);
    expect(model.bodies.some((body) => body.includes("propose_goal"))).toBe(true);
    const confirmed = await app.inject({ method: "POST", url: `/api/goals/${draft!.id}/confirm`, headers: headers(alice, true), payload: {} });
    expect(confirmed.json().goal).toMatchObject({ status: "active", proactiveEnabled: true });
    expect(svc.findDueWork(new Date())[0]?.goals.map((item) => item.id)).toEqual([draft!.id]);

    // 关闭功能后普通对话不挂目标工具，后台不巡检，手动回看被拒。
    const off = await app.inject({ method: "PUT", url: `/api/bots/${bot.id}/goal-settings`, headers: headers(alice, true), payload: { proactiveGoalsEnabled: false } });
    expect(off.json().settings.proactiveGoalsEnabled).toBe(false);
    model.bodies.length = 0;
    model.queue = [textSse("普通回复，照常工作。")];
    const normal = await app.inject({ method: "POST", url: `/api/bots/${bot.id}/messages`, headers: headers(alice, true), payload: { text: "继续", mode: "queue" } });
    expect(normal.statusCode).toBe(202);
    await chatService(app).idle();
    const lastRequest = JSON.parse(model.bodies.at(-1) ?? "{}") as { tools?: unknown; messages?: Array<{ role?: string; content?: string }> };
    expect(JSON.stringify(lastRequest.tools ?? [])).not.toContain("propose_goal");
    expect(JSON.stringify(lastRequest.tools ?? [])).not.toContain("list_goals");
    expect(String(lastRequest.messages?.find((message) => message.role === "system")?.content ?? "")).not.toContain("长期目标");
    expect(svc.findDueWork(new Date())).toEqual([]);
    const manual = await app.inject({ method: "POST", url: `/api/bots/${bot.id}/goals/inspect`, headers: headers(alice) });
    expect(manual.statusCode).toBe(409);
  });

  it("aggregates admin governance metrics without exposing goal or proposal text", async () => {
    const { app, db, bot, alice, admin, config } = await boot({ VB_METRICS_TOKEN: "metrics-token-test" });
    const svc = goalService(db);
    const now = new Date();
    const nowIso = now.toISOString();
    const sensitive = {
      title: "秘密目标阿尔法",
      body: "秘密目标正文贝塔",
      headline: "秘密提案德尔塔",
      why: "秘密原因艾普西隆",
      prep: "秘密准备摘要泽塔",
      action: "秘密执行动作伊塔",
      topic: "秘密禁提话题西塔",
      proposalTopic: "秘密主题西格玛",
      direction: "秘密方向卡帕",
    };
    const goal = svc.createGoal("user-a", bot.id, { title: sensitive.title, description: sensitive.body }, now);
    await app.inject({
      method: "POST",
      url: `/api/bots/${bot.id}/goal-policies`,
      headers: headers(alice, true),
      payload: { mode: "never", topics: [sensitive.topic], scopeLabel: `规则：${sensitive.topic}` },
    });
    const insertTask = (id: string, trigger: string, state: string, usageJson: string | null) => {
      db.$client.prepare("insert into tasks (id,bot_id,state,trigger,started_at,ended_at,usage_json) values (?,?,?,?,?,?,?)")
        .run(id, bot.id, state, trigger, nowIso, nowIso, usageJson);
    };
    insertTask("t-ins1", "goal_inspect", "succeeded", JSON.stringify({ totalTokens: 30, tokenBudget: 50 }));
    insertTask("t-ins2", "goal_inspect", "succeeded", JSON.stringify({ totalTokens: 20, tokenBudget: 50 }));
    insertTask("t-exe1", "goal_execute", "succeeded", JSON.stringify({ totalTokens: 40, tokenBudget: 100, costUsd: "0.25" }));
    const inspect1 = svc.createInspection("user-a", bot.id, "schedule", now);
    svc.attachInspectionTask(inspect1.id, "t-ins1");
    const rejected = svc.submitProposal({
      userId: "user-a",
      botId: bot.id,
      taskId: "t-ins1",
      inspectionId: inspect1.id,
      submission: { goalId: goal.id, triggerKind: "stalled", headline: sensitive.headline, whyNow: sensitive.why, prepSummary: sensitive.prep, actionPrompt: sensitive.action, topicFingerprint: sensitive.proposalTopic },
      now,
    });
    expect(rejected.ok).toBe(true);
    const rejectedId = rejected.ok ? rejected.proposal.id : "";
    svc.claimProposal("user-a", rejectedId, "reject", undefined, now);
    svc.finalizeInspectionForTask("t-ins1", { taskState: "succeeded", error: null, endedAt: nowIso, usageJson: JSON.stringify({ totalTokens: 30 }) });
    const inspect2 = svc.createInspection("user-a", bot.id, "manual", now);
    svc.attachInspectionTask(inspect2.id, "t-ins2");
    const approved = svc.submitProposal({
      userId: "user-a",
      botId: bot.id,
      taskId: "t-ins2",
      inspectionId: inspect2.id,
      submission: { goalId: goal.id, triggerKind: "opportunity", headline: "另一个提案", whyNow: "时机到了", prepSummary: "准备摘要", actionPrompt: "执行动作", topicFingerprint: "另一个主题" },
      now,
    });
    expect(approved.ok).toBe(true);
    const approvedId = approved.ok ? approved.proposal.id : "";
    svc.claimProposal("user-a", approvedId, "approve", sensitive.direction, now);
    svc.attachExecuteTask("user-a", approvedId, "t-exe1");
    svc.applyExecutionResult("t-exe1", { taskState: "succeeded", error: null, endedAt: nowIso, usageJson: JSON.stringify({ totalTokens: 40, costUsd: "0.25" }) });
    svc.finalizeInspectionForTask("t-ins2", { taskState: "succeeded", error: null, endedAt: nowIso, usageJson: JSON.stringify({ totalTokens: 20 }) });

    const overview = await app.inject({ method: "GET", url: "/api/admin/overview", headers: headers(admin) });
    expect(overview.statusCode).toBe(200);
    expect(overview.json().goalsGovernance.today).toEqual({
      inspections: 2,
      proposals: 2,
      adopted: 1,
      rejected: 1,
      adoptionRate: 0.5,
      inspectionTokens: 50,
      executionTokens: 40,
      totalTokens: 90,
      costUsd: 0.25,
    });
    const adminFeed = await app.inject({ method: "GET", url: "/api/admin/feed", headers: headers(admin) });
    const adminEvents = await app.inject({ method: "GET", url: "/api/admin/feed?category=event", headers: headers(admin) });
    const adminAudit = await app.inject({ method: "GET", url: "/api/admin/audit", headers: headers(admin) });
    const adminUsers = await app.inject({ method: "GET", url: "/api/admin/users", headers: headers(admin) });
    const metrics = await app.inject({ method: "GET", url: "/metrics", headers: { authorization: "Bearer metrics-token-test" } });
    expect(metrics.statusCode).toBe(200);
    expect(config.metricsToken).toBe("metrics-token-test");
    const adminText = JSON.stringify([overview.json(), adminFeed.json(), adminEvents.json(), adminAudit.json(), adminUsers.json(), metrics.body]);
    for (const value of Object.values(sensitive)) expect(adminText).not.toContain(value);
    expect(adminText).not.toContain("另一个提案");
    expect(adminText).not.toContain("另一个主题");
    const eventsJson = JSON.stringify(db.$client.prepare("select * from events").all());
    const auditJson = JSON.stringify(db.$client.prepare("select * from audit_log").all());
    for (const value of Object.values(sensitive)) {
      expect(eventsJson).not.toContain(value);
      expect(auditJson).not.toContain(value);
    }
    expect(eventsJson).toContain("goal.inspected");
    expect(eventsJson).toContain("goal.proposed");
    expect(eventsJson).toContain("goal.proposal_decided");
    expect(eventsJson).toContain("goal.executed");
    const sanitized = sanitizeAttrs({
      goalTitle: "秘密目标阿尔法",
      headline: "秘密提案德尔塔",
      whyNow: "秘密原因",
      prepSummary: "秘密准备",
      actionPrompt: "秘密动作",
      direction: "秘密方向",
      topic: "秘密话题",
      progress: "秘密进展",
      goalId: "goal-1",
      proposalId: "prop-1",
      tokensUsed: 10,
    });
    expect(sanitized).toEqual({ goalId: "goal-1", proposalId: "prop-1", tokensUsed: 10 });
  });
});