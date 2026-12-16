import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp, startGoalInspectionLoop, type ControlContext } from "../app.js";
import { loadConfig } from "../config.js";
import { loadOrCreateKey } from "../crypto.js";
import { botRepository } from "../db/bots.js";
import { openDatabase } from "../db/index.js";
import { ensureDevUser } from "../db/users.js";
import { createSession } from "../session.js";
import { userScope } from "../scope.js";
import { goalService, isInDndWindow, similarTopic, topicFingerprintOf, zonedDayRange } from "./service.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function boot() {
  const dir = mkdtempSync(join(tmpdir(), "vb-goals-"));
  dirs.push(dir);
  const config = loadConfig({
    VB_DATA_DIR: dir,
    VB_PUBLIC_URL: "http://127.0.0.1:4418",
    VB_MODEL_API_KEY: "shared-secret",
    VB_OIDC_ISSUER: "http://127.0.0.1:9",
    VB_OIDC_CLIENT_ID: "bot",
    VB_OIDC_CLIENT_SECRET: "secret",
    VB_MODEL_BASE_URL: "http://127.0.0.1:9/v1",
  });
  const db = openDatabase(config.databasePath);
  migrate(db, { migrationsFolder: fileURLToPath(new URL("../../drizzle", import.meta.url)) });
  ensureDevUser(db, "user-a", { maxBots: config.defaultMaxBots, maxConcurrentTasks: config.defaultMaxConcurrentTasks });
  ensureDevUser(db, "user-b", { maxBots: config.defaultMaxBots, maxConcurrentTasks: config.defaultMaxConcurrentTasks });
  const key = loadOrCreateKey(config.secretKeyPath);
  const ctx: ControlContext = { db, driver: {} as ControlContext["driver"], config, key };
  const prepareCalls: string[] = [];
  const app = buildApp(ctx, {
    ensureMachine: async () => {},
    prepareEndpoint: async (userId) => {
      prepareCalls.push(userId);
      return { host: "127.0.0.1", port: 9, token: "t" };
    },
  });
  await app.ready();
  const alice = createSession(db, key, "user-a", "refresh-a", new Date());
  const bob = createSession(db, key, "user-b", "refresh-b", new Date());
  const bot = botRepository(db).insert(userScope("user-a"), { id: "bot-a", name: "甲", model: "fake", instructions: "" });
  if (!bot) throw new Error("bot");
  const botB = botRepository(db).insert(userScope("user-b"), { id: "bot-b", name: "乙", model: "fake", instructions: "" });
  if (!botB) throw new Error("bot b");
  return { app, db, config, key, ctx, alice, bob, bot, botB, prepareCalls };
}

function headers(session: { token: string; csrf: string }, json = true) {
  return { cookie: `vb_session=${session.token}`, "x-vb-csrf": session.csrf, ...(json ? { "content-type": "application/json" } : {}) };
}

describe("goal archive, policies, settings and prefilter", () => {
  it("supports owner-scoped goal CRUD, draft confirmation and settings validation", async () => {
    const { app, db, alice, bob, bot } = await boot();
    const saved = await app.inject({
      method: "PUT",
      url: `/api/bots/${bot.id}/goal-settings`,
      headers: headers(alice),
      payload: {
        proactiveGoalsEnabled: true,
        minIntervalMinutes: 15,
        quietMinutes: 30,
        dailyProposalLimit: 2,
        inspectTokenBudget: 5000,
        dndStart: "23:00",
        dndEnd: "08:00",
        timezone: "Asia/Shanghai",
        stallHours: 48,
        dueSoonHours: 24,
      },
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().settings).toMatchObject({
      proactiveGoalsEnabled: true,
      minIntervalMinutes: 15,
      dndStart: "23:00",
      dndEnd: "08:00",
      timezone: "Asia/Shanghai",
    });
    const bad = await app.inject({ method: "PUT", url: `/api/bots/${bot.id}/goal-settings`, headers: headers(alice), payload: { timezone: "Not/AZone" } });
    expect(bad.statusCode).toBe(400);
    const badDnd = await app.inject({ method: "PUT", url: `/api/bots/${bot.id}/goal-settings`, headers: headers(alice), payload: { dndStart: "25:00", dndEnd: "08:00" } });
    expect(badDnd.statusCode).toBe(400);

    const created = await app.inject({
      method: "POST",
      url: "/api/goals",
      headers: headers(alice),
      payload: { botId: bot.id, title: "上线独立博客", description: "先整理内容", dueAt: "2027-01-01T00:00:00.000Z", proactiveEnabled: true },
    });
    expect(created.statusCode).toBe(201);
    const goal = created.json().goal as { id: string; status: string; proactiveEnabled: boolean };
    expect(goal).toMatchObject({ status: "active", proactiveEnabled: true });

    const svc = goalService(db);
    const draft = svc.proposeGoalFromBot("user-a", bot.id, "task-source", { title: "学一门新语言", description: "伙伴提议的目标" });
    expect(draft).toMatchObject({ status: "draft", proactiveEnabled: false, sourceTaskId: "task-source" });
    const draftAgain = svc.proposeGoalFromBot("user-a", bot.id, "task-source", { title: "学一门新语言", description: "重复提议" });
    expect(draftAgain.id).toBe(draft.id);

    const confirmed = await app.inject({ method: "POST", url: `/api/goals/${draft.id}/confirm`, headers: headers(alice), payload: {} });
    expect(confirmed.statusCode).toBe(200);
    expect(confirmed.json().goal).toMatchObject({ status: "active", proactiveEnabled: true });

    const listed = await app.inject({ method: "GET", url: `/api/goals?botId=${bot.id}`, headers: headers(alice) });
    expect(listed.statusCode).toBe(200);
    expect(listed.json().goals.map((item: { id: string }) => item.id)).toEqual(expect.arrayContaining([goal.id, draft.id]));
    expect(listed.json().settings.proactiveGoalsEnabled).toBe(true);

    // 隔离：别的用户看不到也改不了。
    expect((await app.inject({ method: "GET", url: `/api/goals?botId=${bot.id}`, headers: headers(bob) })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: "/api/goals", headers: headers(bob) })).json().goals).toEqual([]);
    expect((await app.inject({ method: "PATCH", url: `/api/goals/${goal.id}`, headers: headers(bob), payload: { title: "偷改" } })).statusCode).toBe(404);
    expect((await app.inject({ method: "DELETE", url: `/api/goals/${goal.id}`, headers: headers(bob, false) })).statusCode).toBe(404);
    expect((await app.inject({ method: "PUT", url: `/api/bots/${bot.id}/goal-settings`, headers: headers(bob), payload: { proactiveGoalsEnabled: true } })).statusCode).toBe(404);

    const paused = await app.inject({ method: "PATCH", url: `/api/goals/${goal.id}`, headers: headers(alice), payload: { status: "paused" } });
    expect(paused.json().goal.status).toBe("paused");
    const archived = await app.inject({ method: "PATCH", url: `/api/goals/${goal.id}`, headers: headers(alice), payload: { status: "archived" } });
    expect(archived.json().goal.status).toBe("archived");
    const removed = await app.inject({ method: "DELETE", url: `/api/goals/${goal.id}`, headers: headers(alice, false) });
    expect(removed.statusCode).toBe(200);
    expect(svc.getGoal("user-a", goal.id)).toBeUndefined();
    await app.close();
  });

  it("evaluates policy precedence never > ask > auto > ask and revokes immediately", async () => {
    const { app, db, alice, bot } = await boot();
    const svc = goalService(db);
    const goal = svc.createGoal("user-a", bot.id, { title: "发布周报", description: "" });
    const other = svc.createGoal("user-a", bot.id, { title: "另一目标", description: "" });
    const never = await app.inject({
      method: "POST",
      url: `/api/bots/${bot.id}/goal-policies`,
      headers: headers(alice),
      payload: { mode: "never", topics: ["发布周报"], scopeLabel: "周报话题永不主动提", goalId: goal.id },
    });
    expect(never.statusCode).toBe(201);
    const neverId = never.json().policy.id as string;
    const auto = await app.inject({
      method: "POST",
      url: `/api/bots/${bot.id}/goal-policies`,
      headers: headers(alice),
      payload: { mode: "auto", topics: ["整理资料"] },
    });
    const autoId = auto.json().policy.id as string;
    const ask = await app.inject({
      method: "POST",
      url: `/api/bots/${bot.id}/goal-policies`,
      headers: headers(alice),
      payload: { mode: "ask", topics: ["发布"] },
    });
    const askId = ask.json().policy.id as string;

    const text = "推什么：整理资料并发布周报";
    expect(svc.evaluatePolicy({ userId: "user-a", botId: bot.id, goalId: goal.id, text, fingerprint: topicFingerprintOf("发布周报") }).mode).toBe("never");
    expect(svc.evaluatePolicy({ userId: "user-a", botId: bot.id, goalId: other.id, text, fingerprint: topicFingerprintOf("发布周报") }).mode).toBe("ask");
    // 其它目标不命中限定目标的 never：同时命中 ask（发布）和 auto（整理资料）时 ask 优先。
    const both = svc.evaluatePolicy({ userId: "user-a", botId: bot.id, goalId: other.id, text: "整理资料并发布", fingerprint: "整理资料并发布" });
    expect(both.mode).toBe("ask");
    expect(both.policyId).toBe(askId);
    const autoOnly = svc.evaluatePolicy({ userId: "user-a", botId: bot.id, goalId: other.id, text: "整理资料", fingerprint: topicFingerprintOf("整理资料") });
    expect(autoOnly.mode).toBe("auto");
    expect(autoOnly.policyId).toBe(autoId);
    expect(svc.evaluatePolicy({ userId: "user-a", botId: bot.id, goalId: other.id, text: "准备采访稿", fingerprint: topicFingerprintOf("准备采访稿") }).mode).toBe("ask");

    expect((await app.inject({ method: "DELETE", url: `/api/goal-policies/${neverId}`, headers: headers(alice, false) })).statusCode).toBe(200);
    // 发布命中 ask，仍优先于 auto。
    expect(svc.evaluatePolicy({ userId: "user-a", botId: bot.id, goalId: goal.id, text, fingerprint: "发布周报" }).mode).toBe("ask");
    expect((await app.inject({ method: "DELETE", url: `/api/goal-policies/${askId}`, headers: headers(alice, false) })).statusCode).toBe(200);
    expect(svc.evaluatePolicy({ userId: "user-a", botId: bot.id, goalId: goal.id, text, fingerprint: "发布周报" }).mode).toBe("auto");
    expect((await app.inject({ method: "DELETE", url: `/api/goal-policies/${autoId}`, headers: headers(alice, false) })).statusCode).toBe(200);
    expect(svc.evaluatePolicy({ userId: "user-a", botId: bot.id, goalId: goal.id, text, fingerprint: "发布周报" }).mode).toBe("ask");
    const policies = svc.listPolicies("user-a", bot.id, true) ?? [];
    expect(policies.filter((row) => row.revokedAt !== null)).toHaveLength(3);
    await app.close();
  });

  it("prefilters without machine wake or model calls, respecting switch, DND, cap, busy, draft and signals", async () => {
    const { app, db, ctx, alice, bot, prepareCalls, config } = await boot();
    const svc = goalService(db);
    const goal = svc.createGoal("user-a", bot.id, { title: "长期目标", description: "" });
    // 默认关闭：即使有活跃目标也不产生巡检。
    expect(svc.findDueWork(new Date())).toEqual([]);
    const manualOff = await app.inject({ method: "POST", url: `/api/bots/${bot.id}/goals/inspect`, headers: headers(alice, false) });
    expect(manualOff.statusCode).toBe(409);
    expect(manualOff.json().error).toContain("主动推动");

    // 后台循环在没有命中时不创建任务、不唤醒机器。
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const stop = startGoalInspectionLoop(app, ctx, 50);
      await vi.advanceTimersByTimeAsync(150);
      stop();
    } finally {
      vi.useRealTimers();
    }
    expect(db.$client.prepare("select count(*) as n from tasks").get()).toEqual({ n: 0 });
    expect(prepareCalls).toEqual([]);
    void config;

    svc.saveSettings("user-a", bot.id, { proactiveGoalsEnabled: true, minIntervalMinutes: 0, quietMinutes: 0, dailyProposalLimit: 2, timezone: "UTC" });
    // 有信号：对话安静且到回看节奏。
    let work = svc.findDueWork(new Date());
    expect(work).toHaveLength(1);
    expect(work[0]).toMatchObject({ userId: "user-a", botId: bot.id, triggerSource: "idle", triggerKind: "opportunity" });

    // 免打扰跨午夜。
    const dndNow = new Date("2026-01-01T23:30:00.000Z");
    expect(isInDndWindow("23:00", "08:00", dndNow, "UTC")).toBe(true);
    expect(isInDndWindow("23:00", "08:00", new Date("2026-01-01T08:00:00.000Z"), "UTC")).toBe(false);
    svc.saveSettings("user-a", bot.id, { dndStart: "23:00", dndEnd: "08:00" });
    expect(svc.findDueWork(dndNow)).toEqual([]);
    expect(svc.findDueWork(new Date("2026-01-01T12:00:00.000Z"))).toHaveLength(1);
    svc.saveSettings("user-a", bot.id, { dndStart: "", dndEnd: "" });

    // 草稿不参与巡检；关闭单目标主动推动后也不巡检。
    const draft = svc.proposeGoalFromBot("user-a", bot.id, "task-x", { title: "待确认目标", description: "" });
    svc.updateGoal("user-a", goal.id, { status: "paused" });
    expect(svc.findDueWork(new Date())).toEqual([]);
    svc.updateGoal("user-a", goal.id, { status: "active" });
    svc.updateGoal("user-a", goal.id, { proactiveEnabled: false });
    expect(svc.findDueWork(new Date())).toEqual([]);
    svc.updateGoal("user-a", goal.id, { proactiveEnabled: true });
    expect(svc.findDueWork(new Date())[0]?.goals.map((item) => item.id)).toEqual([goal.id]);
    void draft;

    // 达到每日提案上限。
    const now = new Date("2026-01-01T12:00:00.000Z");
    const ins = svc.createInspection("user-a", bot.id, "manual", now);
    const taskId = "task-insp";
    db.$client.prepare("insert into tasks (id,bot_id,state,trigger) values (?,?,?,?)").run(taskId, bot.id, "running", "goal_inspect");
    svc.attachInspectionTask(ins.id, taskId);
    const submitted = svc.submitProposal({
      userId: "user-a",
      botId: bot.id,
      taskId,
      inspectionId: ins.id,
      submission: { goalId: goal.id, triggerKind: "opportunity", headline: "先做一件事", whyNow: "时机到了", prepSummary: "准备摘要", actionPrompt: "执行动作" },
      now,
    });
    expect(submitted.ok).toBe(true);
    db.$client.prepare("update goal_proposals set created_at=? where goal_id=?").run(now.toISOString(), goal.id);
    svc.saveSettings("user-a", bot.id, { dailyProposalLimit: 1 });
    expect(svc.findDueWork(now)).toEqual([]);
    svc.saveSettings("user-a", bot.id, { dailyProposalLimit: 3 });

    // pending 提案阻止同目标重复巡检；bot 忙碌不巡检。
    expect(svc.findDueWork(now)).toEqual([]);
    db.$client.prepare("update goal_proposals set status='approved' where goal_id=?").run(goal.id);
    db.$client.prepare("update tasks set state='running' where id=?").run(taskId);
    expect(svc.findDueWork(now)).toEqual([]);
    db.$client.prepare("update tasks set state='succeeded' where id=?").run(taskId);

    // 新进展信号：最近用户消息晚于上次巡检。
    db.$client.prepare("update goals set last_inspected_at=? where id=?").run("2026-01-01T11:00:00.000Z", goal.id);
    const convId = "conv-user";
    db.$client.prepare("insert into conversations (id,bot_id,title,created_at,updated_at) values (?,?,?,?,?)").run(convId, bot.id, "对话", "2026-01-01T10:00:00.000Z", "2026-01-01T11:30:00.000Z");
    const userTask = "task-user";
    db.$client.prepare("insert into tasks (id,bot_id,conversation_id,state,trigger,started_at,ended_at) values (?,?,?,?,?,?,?)").run(userTask, bot.id, convId, "succeeded", "user", "2026-01-01T11:30:00.000Z", "2026-01-01T11:31:00.000Z");
    db.$client.prepare("insert into messages (id,conversation_id,role,content_json,task_id,created_at) values (?,?,?,?,?,?)").run("msg-user", convId, "user", JSON.stringify({ text: "新进展" }), userTask, "2026-01-01T11:30:00.000Z");
    svc.saveSettings("user-a", bot.id, { quietMinutes: 120 });
    work = svc.findDueWork(now);
    expect(work[0]?.triggerKind).toBe("new_activity");
    expect(work[0]?.goals.map((item) => item.id)).toEqual([goal.id]);

    // 临近节点 / 停滞信号。
    db.$client.prepare("update goals set due_at=? where id=?").run("2026-01-02T00:00:00.000Z", goal.id);
    svc.saveSettings("user-a", bot.id, { quietMinutes: 0 });
    work = svc.findDueWork(now);
    expect(work[0]?.triggerKind).toBe("deadline");
    db.$client.prepare("update goals set due_at=null, created_at=? where id=?").run("2025-12-25T00:00:00.000Z", goal.id);
    work = svc.findDueWork(now);
    expect(work[0]?.triggerKind).toBe("stalled");

    // 时区日界与主题相似度。
    const range = zonedDayRange(new Date("2026-01-01T23:30:00.000Z"), "Asia/Shanghai");
    expect(range.start).toBe("2026-01-01T16:00:00.000Z");
    expect(range.end).toBe("2026-01-02T16:00:00.000Z");
    expect(similarTopic("发布周报", "发布周报草稿")).toBe(true);
    expect(similarTopic("发布周报", "整理素材")).toBe(false);
    await app.close();
  });
});