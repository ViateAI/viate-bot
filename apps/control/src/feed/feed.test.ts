import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp, type ControlContext } from "../app.js";
import { loadConfig } from "../config.js";
import { loadOrCreateKey } from "../crypto.js";
import { botRepository } from "../db/bots.js";
import { chatRepository } from "../db/chat.js";
import { openDatabase } from "../db/index.js";
import { ensureDevUser } from "../db/users.js";
import { createSession } from "../session.js";
import { userScope } from "../scope.js";

const dirs: string[] = [];
const secret = ["sek", "ret", "param", "9f3a"].join("-");
const hiddenPrompt = "routine-prompt-hidden-9f3a";

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function boot() {
  const dir = mkdtempSync(join(tmpdir(), "vb-feed-"));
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
  ensureDevUser(db, "admin-1", { maxBots: 1, maxConcurrentTasks: 1 });
  db.$client.prepare("update users set is_admin=1 where id=?").run("admin-1");
  const key = loadOrCreateKey(config.secretKeyPath);
  const ctx: ControlContext = { db, driver: {} as ControlContext["driver"], config, key };
  const app = buildApp(ctx, {
    ensureMachine: async () => {},
    prepareEndpoint: async () => ({ host: "127.0.0.1", port: 9, token: "t" }),
  });
  await app.ready();
  const now = new Date();
  const alice = createSession(db, key, "user-a", "refresh-a", now);
  const bob = createSession(db, key, "user-b", "refresh-b", now);
  const admin = createSession(db, key, "admin-1", "refresh-admin", now);
  return { app, db, alice, bob, admin };
}

function headers(session: { token: string; csrf: string }, json = false) {
  return { cookie: `vb_session=${session.token}`, "x-vb-csrf": session.csrf, ...(json ? { "content-type": "application/json" } : {}) };
}

function stamp(day: Date, hour: number): string {
  return new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), hour, 0, 0)).toISOString();
}

function assistantBody(text: string, tool = false): string {
  const content = tool ? [{ type: "toolCall", id: "call", name: "shell_exec", arguments: {} }] : [{ type: "text", text }];
  return JSON.stringify({ text, pi: { role: "assistant", content, stopReason: tool ? "toolUse" : "stop" } });
}

describe("personal feed", () => {
  it("shows owned work, hides other users, and keeps muted attention visible", async () => {
    const { app, db, alice } = await boot();
    const day = new Date();
    const scope = userScope("user-a");
    const ada = botRepository(db).insert(scope, { id: "bot-ada", name: "甲", model: "fake", instructions: "" });
    const muted = botRepository(db).insert(scope, { id: "bot-mute", name: "静音伙伴", model: "fake", instructions: "" });
    const followed = botRepository(db).insert(scope, { id: "bot-follow", name: "关注伙伴", model: "fake", instructions: "" });
    db.$client.prepare("update bots set settings_json=? where id=?").run(JSON.stringify({ feedMode: "muted", alwaysAllow: ["shell"] }), muted.id);
    db.$client.prepare("update bots set settings_json=? where id=?").run(JSON.stringify({ feedMode: "followed" }), followed.id);
    const adaConv = chatRepository(db).insertConversation(scope, { id: "conv-ada", botId: ada.id, title: "甲" });
    const muteConv = chatRepository(db).insertConversation(scope, { id: "conv-mute", botId: muted.id, title: "静音" });
    const followConv = chatRepository(db).insertConversation(scope, { id: "conv-follow", botId: followed.id, title: "关注" });
    if (!adaConv || !muteConv || !followConv) throw new Error("conversation");
    const running = chatRepository(db).insertTask(scope, { id: "task-run", botId: ada.id, conversationId: adaConv.id });
    const done = chatRepository(db).insertTask(scope, { id: "task-done", botId: ada.id, conversationId: adaConv.id });
    const quiet = chatRepository(db).insertTask(scope, { id: "task-quiet", botId: muted.id, conversationId: muteConv.id });
    const waiting = chatRepository(db).insertTask(scope, { id: "task-wait", botId: muted.id, conversationId: muteConv.id });
    const watched = chatRepository(db).insertTask(scope, { id: "task-watch", botId: followed.id, conversationId: followConv.id });
    const hot = chatRepository(db).insertTask(scope, { id: "task-hot", botId: ada.id, conversationId: adaConv.id });
    const capped = chatRepository(db).insertTask(scope, { id: "task-cap", botId: ada.id, conversationId: adaConv.id });
    if (!running || !done || !quiet || !waiting || !watched || !hot || !capped) throw new Error("task");
    chatRepository(db).updateTask(scope, running.id, {
      state: "running",
      startedAt: stamp(day, 8),
      usageJson: JSON.stringify({ totalTokens: 3, tokenBudget: 10, activeMs: 5000 }),
    });
    db.$client.prepare("insert into task_steps (id,task_id,seq,kind,request_json,status,started_at) values (?,?,?,?,?,?,?)").run(
      "step-run",
      running.id,
      1,
      "tool",
      JSON.stringify({ name: "shell_exec", args: { cmd: "uname-marker" } }),
      "running",
      stamp(day, 8),
    );
    chatRepository(db).updateTask(scope, done.id, {
      state: "succeeded",
      startedAt: stamp(day, 6),
      endedAt: stamp(day, 7),
      usageJson: JSON.stringify({ totalTokens: 12, tokenBudget: 100, activeMs: 1500, costUsd: 1.25 }),
    });
    db.$client.prepare("insert into messages (id,conversation_id,role,content_json,task_id,created_at) values (?,?,?,?,?,?)").run(
      "msg-done",
      adaConv.id,
      "assistant",
      assistantBody("普通完成可见"),
      done.id,
      stamp(day, 7),
    );
    chatRepository(db).updateTask(scope, quiet.id, { state: "succeeded", endedAt: stamp(day, 5), usageJson: JSON.stringify({ totalTokens: 1, activeMs: 10 }) });
    db.$client.prepare("insert into messages (id,conversation_id,role,content_json,task_id,created_at) values (?,?,?,?,?,?)").run(
      "msg-quiet",
      muteConv.id,
      "assistant",
      assistantBody("静音完成不该出现"),
      quiet.id,
      stamp(day, 5),
    );
    chatRepository(db).updateTask(scope, waiting.id, { state: "waiting_input", startedAt: stamp(day, 4) });
    chatRepository(db).updateTask(scope, watched.id, { state: "succeeded", endedAt: stamp(day, 3), usageJson: JSON.stringify({ totalTokens: 2, activeMs: 20 }) });
    db.$client.prepare("insert into messages (id,conversation_id,role,content_json,task_id,created_at) values (?,?,?,?,?,?)").run(
      "msg-watch",
      followConv.id,
      "assistant",
      assistantBody("关注完成可见"),
      watched.id,
      stamp(day, 3),
    );
    chatRepository(db).updateTask(scope, hot.id, {
      state: "succeeded",
      endedAt: stamp(day, 2),
      usageJson: JSON.stringify({ totalTokens: 8, tokenBudget: 10, activeMs: 30 }),
    });
    chatRepository(db).updateTask(scope, capped.id, {
      state: "failed",
      endedAt: stamp(day, 1),
      error: "已达到单任务 token 预算（已用 12 / 上限 10）",
      usageJson: JSON.stringify({ totalTokens: 12, tokenBudget: 10, activeMs: 40 }),
    });
    db.$client.prepare("insert into routines (id,bot_id,cron,timezone,prompt,enabled,state,created_at) values (?,?,?,?,?,?,?,?)").run(
      "routine-ada",
      ada.id,
      "0 * * * *",
      "UTC",
      hiddenPrompt,
      1,
      "active",
      stamp(day, 0),
    );
    db.$client.prepare("insert into routines (id,bot_id,cron,timezone,prompt,enabled,state,created_at) values (?,?,?,?,?,?,?,?)").run(
      "routine-mute",
      muted.id,
      "0 * * * *",
      "UTC",
      hiddenPrompt,
      1,
      "active",
      stamp(day, 0),
    );
    const routineTask = chatRepository(db).insertTask(scope, { id: "task-routine-fail", botId: ada.id, conversationId: adaConv.id });
    if (!routineTask) throw new Error("routine task");
    chatRepository(db).updateTask(scope, routineTask.id, { state: "failed", endedAt: stamp(day, 13), error: "上游不可用" });
    db.$client.prepare("update tasks set trigger='routine', routine_run_id=? where id=?").run("run-evening", routineTask.id);
    db.$client.prepare(
      "insert into routine_runs (id,routine_id,task_id,scheduled_at,state,source,duration_ms,tokens_used) values (?,?,?,?,?,?,?,?)",
    ).run("run-morning", "routine-ada", null, stamp(day, 1), "succeeded", "schedule", 1000, 4);
    db.$client.prepare(
      "insert into routine_runs (id,routine_id,task_id,scheduled_at,state,error,source,duration_ms,tokens_used) values (?,?,?,?,?,?,?,?,?)",
    ).run("run-evening", "routine-ada", routineTask.id, stamp(day, 13), "failed", "上游不可用", "schedule", 2000, 6);
    db.$client.prepare(
      "insert into routine_runs (id,routine_id,task_id,scheduled_at,state,source,duration_ms,tokens_used) values (?,?,?,?,?,?,?,?)",
    ).run("run-muted", "routine-mute", null, stamp(day, 2), "succeeded", "schedule", 500, 1);
    const other = userScope("user-b");
    const bobBot = botRepository(db).insert(other, { id: "bot-bob", name: "别人的伙伴", model: "fake", instructions: "" });
    const bobConv = chatRepository(db).insertConversation(other, { id: "conv-bob", botId: bobBot.id, title: "乙" });
    if (!bobConv) throw new Error("bob conversation");
    const foreign = chatRepository(db).insertTask(other, { id: "task-bob", botId: bobBot.id, conversationId: bobConv.id });
    if (!foreign) throw new Error("bob task");
    chatRepository(db).updateTask(other, foreign.id, { state: "succeeded", endedAt: stamp(day, 9) });
    db.$client.prepare("insert into messages (id,conversation_id,role,content_json,task_id,created_at) values (?,?,?,?,?,?)").run(
      "msg-bob",
      bobConv.id,
      "assistant",
      JSON.stringify({ text: "other-user-result" }),
      foreign.id,
      stamp(day, 9),
    );
    db.$client.prepare("insert into routine_alert_settings (user_id,updated_at,morning_digest_timezone) values (?,?,?)").run("user-a", stamp(day, 0), "UTC");

    const feed = await app.inject({ method: "GET", url: "/api/feed", headers: headers(alice) });
    expect(feed.statusCode).toBe(200);
    const body = JSON.stringify(feed.json());
    expect(body).toContain("普通完成可见");
    expect(body).toContain("等待你输入");
    expect(body).toContain("正在执行命令");
    expect(body).toContain("1.25");
    expect(body).not.toContain("静音完成不该出现");
    expect(body).not.toContain("uname-marker");
    expect(body).not.toContain(hiddenPrompt);
    expect(body).not.toContain("other-user-result");
    expect(body).not.toContain("别人的伙伴");
    const page = feed.json() as {
      active: Array<{ taskId: string; totalTokens: number; elapsedMs: number; currentStep: string }>;
      attention: Array<{ taskId: string; kind: string }>;
      items: Array<{ kind: string; summary?: string; digest?: { window: string; succeeded: number; failed: number; items: Array<{ botId: string }> } }>;
    };
    expect(page.active.find((card) => card.taskId === running.id)).toMatchObject({ totalTokens: 3, elapsedMs: 5000, currentStep: "正在执行命令" });
    expect(page.attention.map((card) => card.taskId)).toContain(waiting.id);
    const morning = page.items.find((card) => card.kind === "digest" && card.digest?.window === "morning");
    const evening = page.items.find((card) => card.kind === "digest" && card.digest?.window === "evening");
    expect(morning?.digest).toMatchObject({ succeeded: 1, failed: 0 });
    expect(morning?.digest?.items.every((item) => item.botId !== muted.id)).toBe(true);
    expect(evening?.digest).toMatchObject({ failed: 1 });
    expect(page.items.some((card) => card.kind === "succeeded" && card.summary === "静音完成不该出现")).toBe(false);

    const failed = await app.inject({ method: "GET", url: "/api/feed?kind=failed", headers: headers(alice) });
    const failedBody = JSON.stringify(failed.json());
    expect(failedBody).toContain("上游不可用");
    expect(failedBody).toContain("已达到单任务 token 预算");
    expect(failedBody).toContain("晚刊");
    const anomaly = await app.inject({ method: "GET", url: "/api/feed?kind=anomaly", headers: headers(alice) });
    const anomalyIds = (anomaly.json() as { items: Array<{ taskId?: string; kind: string }> }).items.map((card) => card.taskId);
    expect(anomalyIds).toEqual(expect.arrayContaining([hot.id, capped.id]));
    const succeeded = await app.inject({ method: "GET", url: "/api/feed?kind=succeeded", headers: headers(alice) });
    const succeededText = JSON.stringify(succeeded.json());
    expect(succeededText).toContain("普通完成可见");
    expect(succeededText).not.toContain(hot.id);
    const followedOnly = await app.inject({ method: "GET", url: "/api/feed?scope=followed", headers: headers(alice) });
    const followedText = JSON.stringify(followedOnly.json());
    expect(followedText).toContain("关注完成可见");
    expect(followedText).not.toContain("普通完成可见");
    expect((await app.inject({ method: "GET", url: "/api/feed?botId=missing", headers: headers(alice) })).statusCode).toBe(404);
    await app.close();
  });

  it("paginates newest first and refuses a bad cursor", async () => {
    const { app, db, alice } = await boot();
    const scope = userScope("user-a");
    const bot = botRepository(db).insert(scope, { id: "bot-page", name: "分页", model: "fake", instructions: "" });
    const conversation = chatRepository(db).insertConversation(scope, { id: "conv-page", botId: bot.id, title: "分页" });
    if (!conversation) throw new Error("conversation");
    const day = new Date();
    for (const [id, hour, text] of [
      ["task-p1", 1, "第一页"],
      ["task-p2", 2, "第二页"],
      ["task-p3", 3, "第三页"],
    ] as const) {
      const task = chatRepository(db).insertTask(scope, { id, botId: bot.id, conversationId: conversation.id });
      if (!task) throw new Error(id);
      chatRepository(db).updateTask(scope, id, { state: "succeeded", endedAt: stamp(day, hour) });
      db.$client.prepare("insert into messages (id,conversation_id,role,content_json,task_id,created_at) values (?,?,?,?,?,?)").run(
        `msg-${id}`,
        conversation.id,
        "assistant",
        assistantBody(text),
        id,
        stamp(day, hour),
      );
    }
    const first = await app.inject({ method: "GET", url: "/api/feed?botId=bot-page&kind=succeeded&limit=1", headers: headers(alice) });
    expect(first.statusCode).toBe(200);
    const page = first.json() as { items: Array<{ summary: string }>; nextCursor: string | null };
    expect(page.items.map((item) => item.summary)).toEqual(["第三页"]);
    expect(page.nextCursor).toBeTruthy();
    const second = await app.inject({
      method: "GET",
      url: `/api/feed?botId=bot-page&kind=succeeded&limit=1&cursor=${encodeURIComponent(page.nextCursor ?? "")}`,
      headers: headers(alice),
    });
    expect((second.json() as { items: Array<{ summary: string }> }).items.map((item) => item.summary)).toEqual(["第二页"]);
    expect((await app.inject({ method: "GET", url: "/api/feed?cursor=not-a-cursor", headers: headers(alice) })).statusCode).toBe(400);
    await app.close();
  });

  it("keeps approval settings when a bot is muted", async () => {
    const { app, db, alice } = await boot();
    const scope = userScope("user-a");
    botRepository(db).insert(scope, { id: "bot-pref", name: "偏好", model: "fake", instructions: "" });
    db.$client.prepare("update bots set settings_json=? where id=?").run(JSON.stringify({ alwaysAllow: ["shell"] }), "bot-pref");
    const saved = await app.inject({
      method: "PUT",
      url: "/api/feed/preferences/bots/bot-pref",
      headers: headers(alice, true),
      payload: { mode: "muted" },
    });
    expect(saved.statusCode).toBe(200);
    const row = db.$client.prepare("select settings_json as settingsJson from bots where id=?").get("bot-pref") as { settingsJson: string };
    expect(JSON.parse(row.settingsJson)).toEqual({ alwaysAllow: ["shell"], feedMode: "muted" });
    expect((await app.inject({ method: "PUT", url: "/api/feed/preferences/bots/missing", headers: headers(alice, true), payload: { mode: "muted" } })).statusCode).toBe(404);
    await app.close();
  });

  it("hides raw tool arguments unless process detail is enabled", async () => {
    const { app, db, alice } = await boot();
    const scope = userScope("user-a");
    const bot = botRepository(db).insert(scope, { id: "bot-raw", name: "细节", model: "fake", instructions: "" });
    const conversation = chatRepository(db).insertConversation(scope, { id: "conv-raw", botId: bot.id, title: "细节" });
    if (!conversation) throw new Error("conversation");
    const task = chatRepository(db).insertTask(scope, { id: "task-raw", botId: bot.id, conversationId: conversation.id });
    if (!task) throw new Error("task");
    chatRepository(db).updateTask(scope, task.id, { state: "succeeded", endedAt: new Date().toISOString() });
    db.$client.prepare("insert into task_steps (id,task_id,seq,kind,request_json,response_json,status,started_at) values (?,?,?,?,?,?,?,?)").run(
      "step-raw",
      task.id,
      1,
      "tool",
      JSON.stringify({ name: "shell_exec", args: { cmd: secret } }),
      JSON.stringify({ text: secret, isError: false }),
      "ok",
      new Date().toISOString(),
    );
    db.$client.prepare("insert into messages (id,conversation_id,role,content_json,task_id,created_at) values (?,?,?,?,?,?)").run(
      "msg-raw",
      conversation.id,
      "assistant",
      assistantBody("结果摘要可见"),
      task.id,
      new Date().toISOString(),
    );
    const hidden = await app.inject({ method: "GET", url: `/api/feed/tasks/${task.id}/detail`, headers: headers(alice) });
    expect(hidden.statusCode).toBe(200);
    expect(hidden.json().rawAllowed).toBe(false);
    expect(hidden.json().raw).toBeUndefined();
    expect(hidden.json().resultSummary).toBe("结果摘要可见");
    expect(JSON.stringify(hidden.json())).not.toContain(secret);
    expect(JSON.stringify(hidden.json().evidence)).toContain("执行命令");
    db.$client.prepare("update users set show_process=1 where id=?").run("user-a");
    const open = await app.inject({ method: "GET", url: `/api/feed/tasks/${task.id}/detail`, headers: headers(alice) });
    expect(open.json().rawAllowed).toBe(true);
    expect(JSON.stringify(open.json().raw)).toContain(secret);
    expect(JSON.stringify(open.json().evidence)).not.toContain(secret);
    expect((await app.inject({ method: "GET", url: "/api/feed/tasks/missing/detail", headers: headers(alice) })).statusCode).toBe(404);
    await app.close();
  });

  it("does not treat an earlier assistant reply as the result when process detail is off", async () => {
    const { app, db, alice } = await boot();
    const scope = userScope("user-a");
    const bot = botRepository(db).insert(scope, { id: "bot-mid", name: "中间", model: "fake", instructions: "" });
    const conversation = chatRepository(db).insertConversation(scope, { id: "conv-mid", botId: bot.id, title: "中间" });
    if (!conversation) throw new Error("conversation");
    const leaked = "中间回复：我先看一下仓库结构";
    const draft = "中间草稿不该当结果";
    const finalText = "最终结果可见";
    const failed = chatRepository(db).insertTask(scope, { id: "task-mid", botId: bot.id, conversationId: conversation.id });
    const done = chatRepository(db).insertTask(scope, { id: "task-final", botId: bot.id, conversationId: conversation.id });
    if (!failed || !done) throw new Error("task");
    const now = new Date().toISOString();
    chatRepository(db).updateTask(scope, failed.id, { state: "failed", endedAt: now, error: "模型不可用" });
    chatRepository(db).updateTask(scope, done.id, { state: "succeeded", endedAt: now });
    const insert = db.$client.prepare("insert into messages (id,conversation_id,role,content_json,task_id,created_at) values (?,?,?,?,?,?)");
    insert.run("msg-mid-1", conversation.id, "assistant", assistantBody(leaked), failed.id, "2026-12-15T00:00:00.000Z");
    insert.run("msg-mid-2", conversation.id, "assistant", assistantBody("调用工具", true), failed.id, "2026-12-15T00:00:01.000Z");
    insert.run("msg-final-1", conversation.id, "assistant", assistantBody(draft), done.id, "2026-12-15T00:00:00.000Z");
    insert.run("msg-final-2", conversation.id, "assistant", assistantBody("再看一眼", true), done.id, "2026-12-15T00:00:01.000Z");
    insert.run("msg-final-3", conversation.id, "assistant", assistantBody(finalText), done.id, "2026-12-15T00:00:02.000Z");
    const hiddenFeed = await app.inject({ method: "GET", url: "/api/feed", headers: headers(alice) });
    const hiddenDetail = await app.inject({ method: "GET", url: `/api/feed/tasks/${failed.id}/detail`, headers: headers(alice) });
    expect(hiddenFeed.statusCode).toBe(200);
    expect(JSON.stringify(hiddenFeed.json())).not.toContain(leaked);
    expect(JSON.stringify(hiddenFeed.json())).not.toContain(draft);
    expect(JSON.stringify(hiddenFeed.json())).toContain(finalText);
    expect(hiddenDetail.json().resultSummary).toBe("");
    expect(JSON.stringify(hiddenDetail.json())).not.toContain(leaked);
    db.$client.prepare("update users set show_process=1 where id=?").run("user-a");
    const openDetail = await app.inject({ method: "GET", url: `/api/feed/tasks/${failed.id}/detail`, headers: headers(alice) });
    const openFinal = await app.inject({ method: "GET", url: `/api/feed/tasks/${done.id}/detail`, headers: headers(alice) });
    expect(openDetail.json().resultSummary).toBe("");
    expect(openDetail.json().rawAllowed).toBe(true);
    expect(JSON.stringify(openDetail.json())).not.toContain(leaked);
    expect(openFinal.json().resultSummary).toBe(finalText);
    expect(JSON.stringify(openFinal.json())).not.toContain(draft);
    const index = db.$client.prepare("select name from sqlite_master where type='index' and name='messages_task_id_idx'").get() as { name: string };
    expect(index.name).toBe("messages_task_id_idx");
    await app.close();
  });

  it("turns the feed off without changing approvals", async () => {
    const { app, alice, admin } = await boot();
    const me = await app.inject({ method: "GET", url: "/api/me", headers: headers(alice) });
    expect(me.json().feedEnabled).toBe(true);
    expect((await app.inject({ method: "PUT", url: "/api/admin/feed-enabled", headers: headers(alice, true), payload: { enabled: false } })).statusCode).toBe(404);
    const off = await app.inject({ method: "PUT", url: "/api/admin/feed-enabled", headers: headers(admin, true), payload: { enabled: false } });
    expect(off.statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/api/feed", headers: headers(alice) })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: "/api/admin/feed", headers: headers(admin) })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: "/api/approvals", headers: headers(alice) })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/api/me", headers: headers(alice) })).json().feedEnabled).toBe(false);
    expect((await app.inject({ method: "GET", url: "/api/admin/settings", headers: headers(admin) })).json().feedEnabled).toBe(false);
    await app.close();
  });
});
