import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { afterEach, describe, expect, it } from "vitest";
import { markRemoteUncertain, acceptRemoteRisk } from "../agent/remote-uncertain.js";
import { buildApp, chatService, type ControlContext } from "../app.js";
import { loadConfig } from "../config.js";
import { loadOrCreateKey } from "../crypto.js";
import { botRepository } from "../db/bots.js";
import { chatRepository } from "../db/chat.js";
import { openDatabase } from "../db/index.js";
import { ensureDevUser } from "../db/users.js";
import { createSession } from "../session.js";
import { userScope } from "../scope.js";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function boot() {
  const dir = mkdtempSync(join(tmpdir(), "vb-feed-act-"));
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
  const key = loadOrCreateKey(config.secretKeyPath);
  const ctx: ControlContext = { db, driver: {} as ControlContext["driver"], config, key };
  const app = buildApp(ctx, {
    ensureMachine: async () => {},
    prepareEndpoint: async () => ({ host: "127.0.0.1", port: 9, token: "t" }),
  });
  await app.ready();
  const alice = createSession(db, key, "user-a", "refresh-a", new Date());
  return { app, db, alice };
}

function headers(session: { token: string; csrf: string }, json = false) {
  return { cookie: `vb_session=${session.token}`, "x-vb-csrf": session.csrf, ...(json ? { "content-type": "application/json" } : {}) };
}

describe("feed card actions", () => {
  it("keeps a decided approval off the feed and the queue", async () => {
    const { app, db, alice } = await boot();
    const scope = userScope("user-a");
    const bot = botRepository(db).insert(scope, { id: "bot-a", name: "甲", model: "fake", instructions: "" });
    const conversation = chatRepository(db).insertConversation(scope, { id: "conv-a", botId: bot.id, title: "甲" });
    if (!conversation) throw new Error("conversation");
    const task = chatRepository(db).insertTask(scope, { id: "task-a", botId: bot.id, conversationId: conversation.id });
    if (!task) throw new Error("task");
    chatRepository(db).updateTask(scope, task.id, { state: "waiting_approval", startedAt: new Date().toISOString() });
    db.$client.prepare("insert into approvals (id,task_id,tool,summary,args_json,state,created_at) values (?,?,?,?,?,?,?)").run(
      "apr-1",
      task.id,
      "shell_exec",
      "执行这条命令",
      JSON.stringify({ cmd: "echo hi" }),
      "pending",
      new Date().toISOString(),
    );
    const before = await app.inject({ method: "GET", url: "/api/feed", headers: headers(alice) });
    expect(JSON.stringify(before.json())).toContain("apr-1");
    expect(JSON.stringify(before.json())).toContain("echo hi");
    const queue = await app.inject({ method: "GET", url: "/api/approvals", headers: headers(alice) });
    expect(queue.json().approvals).toHaveLength(1);
    const decided = await app.inject({
      method: "POST",
      url: "/api/approvals/apr-1/decide",
      headers: headers(alice, true),
      payload: { decision: "deny" },
    });
    expect(decided.statusCode).toBe(200);
    const after = await app.inject({ method: "GET", url: "/api/feed", headers: headers(alice) });
    expect(JSON.stringify(after.json())).not.toContain("apr-1");
    expect((await app.inject({ method: "GET", url: "/api/approvals", headers: headers(alice) })).json().approvals).toEqual([]);
    await chatService(app).idle();
    await app.close();
  });

  it("retries a failed user task, blocks an unconfirmed remote and a bot message, and reruns a routine", async () => {
    const { app, db, alice } = await boot();
    const scope = userScope("user-a");
    const bot = botRepository(db).insert(scope, { id: "bot-a", name: "甲", model: "fake", instructions: "" });
    const conversation = chatRepository(db).insertConversation(scope, { id: "conv-a", botId: bot.id, title: "甲" });
    if (!conversation) throw new Error("conversation");
    const failed = chatRepository(db).insertTask(scope, { id: "task-fail", botId: bot.id, conversationId: conversation.id });
    if (!failed) throw new Error("task");
    chatRepository(db).updateTask(scope, failed.id, { state: "failed", endedAt: new Date().toISOString(), error: "模型不可用" });
    db.$client.prepare("insert into messages (id,conversation_id,role,content_json,task_id,created_at) values (?,?,?,?,?,?)").run(
      "msg-user",
      conversation.id,
      "user",
      JSON.stringify({ text: "请再试一次原来的请求" }),
      failed.id,
      new Date().toISOString(),
    );
    const retried = await app.inject({ method: "POST", url: `/api/tasks/${failed.id}/retry`, headers: headers(alice) });
    expect(retried.statusCode).toBe(202);
    expect(retried.json().taskId).not.toBe(failed.id);
    const copied = db.$client.prepare("select content_json as contentJson from messages where task_id=?").get(retried.json().taskId) as { contentJson: string };
    expect(copied.contentJson).toContain("请再试一次原来的请求");
    await chatService(app).idle();

    const busy = chatRepository(db).insertTask(scope, { id: "task-busy", botId: bot.id, conversationId: conversation.id });
    if (!busy) throw new Error("busy");
    chatRepository(db).updateTask(scope, busy.id, { state: "failed", error: "再次失败" });
    db.$client.prepare("insert into messages (id,conversation_id,role,content_json,task_id,created_at) values (?,?,?,?,?,?)").run(
      "msg-busy",
      conversation.id,
      "user",
      JSON.stringify({ text: "第二次" }),
      busy.id,
      new Date().toISOString(),
    );
    db.$client.prepare("update tasks set state='running' where id=?").run(retried.json().taskId);
    const conflict = await app.inject({ method: "POST", url: `/api/tasks/${busy.id}/retry`, headers: headers(alice) });
    expect(conflict.statusCode).toBe(409);
    db.$client.prepare("update tasks set state='failed' where id=?").run(retried.json().taskId);

    const remote = chatRepository(db).insertTask(scope, { id: "task-remote", botId: bot.id, conversationId: conversation.id });
    if (!remote) throw new Error("remote");
    chatRepository(db).updateTask(scope, remote.id, { state: "interrupted", error: "remote_unconfirmed" });
    markRemoteUncertain(db, { userId: "user-a", botId: bot.id, taskId: remote.id });
    db.$client.prepare("insert into messages (id,conversation_id,role,content_json,task_id,created_at) values (?,?,?,?,?,?)").run(
      "msg-remote",
      conversation.id,
      "user",
      JSON.stringify({ text: "远端那次" }),
      remote.id,
      new Date().toISOString(),
    );
    expect((await app.inject({ method: "POST", url: `/api/tasks/${remote.id}/retry`, headers: headers(alice) })).statusCode).toBe(409);
    expect(acceptRemoteRisk(db, "user-a", remote.id)).toBe(true);
    const afterRisk = await app.inject({ method: "POST", url: `/api/tasks/${remote.id}/retry`, headers: headers(alice) });
    expect(afterRisk.statusCode).toBe(202);
    await chatService(app).idle();

    const incoming = chatRepository(db).insertTask(scope, { id: "task-peer", botId: bot.id, conversationId: conversation.id, trigger: "bot_message" });
    if (!incoming) throw new Error("peer");
    chatRepository(db).updateTask(scope, incoming.id, { state: "failed", error: "对方失败" });
    expect((await app.inject({ method: "POST", url: `/api/tasks/${incoming.id}/retry`, headers: headers(alice) })).json().error).toBe("不能重发别人发起的消息");

    db.$client.prepare("insert into routines (id,bot_id,cron,timezone,prompt,enabled,state,created_at) values (?,?,?,?,?,?,?,?)").run(
      "routine-1",
      bot.id,
      "0 * * * *",
      "UTC",
      "例行提示",
      1,
      "active",
      new Date().toISOString(),
    );
    const routineTask = chatRepository(db).insertTask(scope, { id: "task-routine", botId: bot.id, conversationId: conversation.id, trigger: "routine", routineRunId: "run-old" });
    if (!routineTask) throw new Error("routine task");
    chatRepository(db).updateTask(scope, routineTask.id, { state: "failed", error: "例行失败" });
    db.$client.prepare("insert into routine_runs (id,routine_id,task_id,scheduled_at,state,source) values (?,?,?,?,?,?)").run(
      "run-old",
      "routine-1",
      routineTask.id,
      "2026-12-14T00:00:00.000Z",
      "failed",
      "schedule",
    );
    const routine = await app.inject({ method: "POST", url: `/api/tasks/${routineTask.id}/retry`, headers: headers(alice) });
    expect(routine.statusCode).toBe(202);
    const manual = db.$client.prepare("select source from routine_runs where task_id=?").get(routine.json().taskId) as { source: string };
    expect(manual.source).toBe("manual");
    await chatService(app).idle();
    await app.close();
  });
});
