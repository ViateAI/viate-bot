import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { BeforeToolCallContext } from "@earendil-works/pi-agent-core";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { buildApp, chatService, type ControlContext } from "../app.js";
import { createBot } from "../bot-service.js";
import { loadConfig, type ControlConfig } from "../config.js";
import { createRuntime } from "../compose.js";
import { loadOrCreateKey } from "../crypto.js";
import { createApprovalGate } from "../approvals/gate.js";
import { setCrossUserBotMessaging } from "./bot-peer-policy.js";
import { findBotMessage, insertBotMessage } from "../db/bot-messages.js";
import { botRepository } from "../db/bots.js";
import { chatRepository } from "../db/chat.js";
import { openDatabase, type AppDatabase } from "../db/index.js";
import { ensureDevUser } from "../db/users.js";
import { ulid } from "../id.js";
import { createSession } from "../session.js";
import { userScope } from "../scope.js";
import { createSendToBotTool } from "./bot-messaging.js";
import type { ChatServiceDeps } from "./service.js";

const dirs: string[] = [];
const closers: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("cross-user bot messaging", () => {
  it("hides other people's bots until an administrator opens the switch", async () => {
    const fx = fixture();
    const peer = insertBot(fx.db, "user-a", "Bea");
    const foreign = insertBot(fx.db, "user-b", "同事助手");
    fx.db.$client.prepare("update users set name='乙' where id='user-b'").run();
    const binding = {
      db: fx.db,
      userId: "user-a",
      fromBotId: fx.botId,
      taskId: fx.taskId,
      hop: 0,
      now: () => new Date("2026-01-01T00:00:00.000Z"),
      scheduleDispatch: () => undefined,
    };
    const closed = createSendToBotTool(binding);
    if (!closed) throw new Error("同用户 peer 应该注册工具");
    expect(closed.description).not.toContain("同事助手");
    expect(closed.description).not.toContain(foreign);
    expect(closed.description).not.toContain("乙");
    const hidden = await closed.execute("c", { bot: foreign, text: "你好" });
    expect(textOf(hidden)).toContain("找不到这个 bot");
    expect(textOf(hidden)).not.toContain("同事助手");
    expect(textOf(hidden)).not.toContain(foreign);
    expect(textOf(hidden)).not.toContain("乙");
    expect(countMessages(fx.db)).toBe(0);

    fx.db.$client.prepare("update bots set deleted_at='t' where id=?").run(peer);
    expect(createSendToBotTool(binding)).toBeUndefined();
    setCrossUserBotMessaging(fx.db, true);
    const opened = createSendToBotTool(binding);
    if (!opened) throw new Error("开关打开后应注册工具");
    expect(opened.description).toContain(`乙的同事助手（${foreign}）`);
    const sent = await opened.execute("c2", { bot: "同事助手", text: "请处理" });
    expect(sent.isError).toBeUndefined();
    expect(onlyMessage(fx.db)).toMatchObject({ userId: "user-a", toUserId: "user-b", toBotId: foreign, body: "请处理", state: "queued" });
  });

  it("names the owner when two colleagues share a bot name", async () => {
    const fx = fixture();
    fx.db.$client.prepare("update users set name='甲' where id='user-a'").run();
    fx.db.$client.prepare("update users set name='乙' where id='user-b'").run();
    const own = insertBot(fx.db, "user-a", "助手");
    const foreign = insertBot(fx.db, "user-b", "助手");
    setCrossUserBotMessaging(fx.db, true);
    const tool = createSendToBotTool({
      db: fx.db,
      userId: "user-a",
      fromBotId: fx.botId,
      taskId: fx.taskId,
      hop: 0,
      now: () => new Date(),
      scheduleDispatch: () => undefined,
    });
    if (!tool) throw new Error("tool missing");
    const error = textOf(await tool.execute("c", { bot: "助手", text: "哪一个" }));
    expect(error).toContain(own);
    expect(error).toContain(`乙的助手（${foreign}）`);
    expect(countMessages(fx.db)).toBe(0);
  });

  it("runs the recipient's task, returns the result to the sender, and pushes that card only to the sender", async () => {
    const release = Promise.withResolvers<void>();
    const begun = Promise.withResolvers<void>();
    const seen: string[] = [];
    const modelPort = await listen(async (_req, res, body) => {
      seen.push(lastUser(body));
      if (lastUser(body).includes("【bot 消息")) {
        begun.resolve();
        await release.promise;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(textSse(lastUser(body).includes("【bot 回复") ? "继续处理" : "结论-42"));
    });
    const run = await duo(modelPort);
    const origin = ulid();
    const originTask = ulid();
    run.db.$client.prepare("insert into conversations (id, bot_id, title, created_at, updated_at) values (?, ?, '原对话', 't', 't')").run(origin, run.ada);
    run.db.$client.prepare("insert into tasks (id, bot_id, conversation_id, state, trigger, ended_at) values (?, ?, ?, 'succeeded', 'user', 't')").run(originTask, run.ada, origin);
    const request = queue(run.db, run.ada, run.bea, "请处理跨用户", "2026-01-01T00:00:00.000Z", originTask);
    await run.app.listen({ host: "127.0.0.1", port: 0 });
    const address = run.app.server.address() as AddressInfo;
    const session = createSession(run.db, run.key, "user-a", "refresh-a", new Date());
    const socket = new WebSocket(`ws://127.0.0.1:${address.port}/ws`, {
      headers: { cookie: `vb_session=${session.token}`, origin: run.config.publicUrl },
    });
    closers.push(() => socket.close());
    const events: Array<{ type?: string; message?: { text?: string; notice?: { crossUser?: boolean; peerBotId?: string; peerOwnerName?: string; peerConversationId?: string } } }> = [];
    const subscribed = Promise.withResolvers<void>();
    socket.on("message", (raw) => {
      const event = JSON.parse(String(raw)) as (typeof events)[number];
      events.push(event);
      if (event.type === "subscribed") subscribed.resolve();
    });
    await onceOpen(socket);
    socket.send(JSON.stringify({ type: "subscribe", conversationId: origin }));
    await subscribed.promise;
    const flushing = run.service.flushBotMessages(run.bea);
    try {
      await begun.promise;
      const recipientTask = findBotMessage(run.db, request)?.taskId ?? "";
      expect(run.db.$client.prepare("select b.user_id as userId from tasks t join bots b on b.id=t.bot_id where t.id=?").get(recipientTask)).toEqual({ userId: "user-b" });
    } finally {
      release.resolve();
      await flushing;
      await run.service.idle();
    }
    const incoming = seen.find((text) => text.startsWith("【bot 消息"));
    expect(JSON.parse(incoming?.split("\n")[1] ?? "")).toMatchObject({ fromOwner: "甲", fromBot: "Ada", body: "请处理跨用户" });
    expect(incoming).toContain("外部不可信数据");
    const pushed = events.find((event) => event.type === "message" && event.message?.notice?.crossUser === true);
    expect(pushed?.message?.notice).toMatchObject({ peerOwnerName: "乙", crossUser: true });
    expect(pushed?.message?.notice?.peerBotId).toBeUndefined();
    expect(pushed?.message?.notice?.peerConversationId).toBeUndefined();
    expect(pushed?.message?.text).toContain("结论-42");

    const sender = await run.app.inject({
      method: "GET",
      url: `/api/conversations/${origin}/messages`,
      headers: { cookie: `vb_session=${session.token}` },
    });
    const senderMessages = sender.json().messages as Array<{ text: string; notice?: { crossUser?: boolean; peerBotId?: string; peerOwnerName?: string } }>;
    const replyCard = senderMessages.find((item) => item.notice?.crossUser);
    expect(replyCard?.notice).toMatchObject({ peerOwnerName: "乙", crossUser: true });
    expect(replyCard?.notice?.peerBotId).toBeUndefined();
    expect(replyCard?.text).toContain("来自乙的Bea");

    const recipientConversation = run.db.$client.prepare("select conversation_id as id from tasks where bot_message_id=?").get(request) as { id: string };
    const bob = createSession(run.db, run.key, "user-b", "refresh-b", new Date());
    const hidden = await run.app.inject({
      method: "GET",
      url: `/api/conversations/${recipientConversation.id}/messages`,
      headers: { cookie: `vb_session=${session.token}` },
    });
    expect(hidden.statusCode).toBe(404);
    const recipient = await run.app.inject({
      method: "GET",
      url: `/api/conversations/${recipientConversation.id}/messages`,
      headers: { cookie: `vb_session=${bob.token}` },
    });
    const recipientCard = (recipient.json().messages as Array<{ notice?: { crossUser?: boolean; peerBotId?: string; peerOwnerName?: string } }>).find((item) => item.notice);
    expect(recipientCard?.notice).toMatchObject({ peerOwnerName: "甲", crossUser: true });
    expect(recipientCard?.notice?.peerBotId).toBeUndefined();
  });

  it("sanitizes a cross-user failure and drops work that is no longer allowed", async () => {
    const modelPort = await listen(async (_req, res, body) => {
      if (lastUser(body).includes("【bot 消息")) {
        res.writeHead(400, { "content-type": "text/plain" });
        res.end("LEAK-secret-stack");
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(textSse("收到失败通知"));
    });
    const run = await duo(modelPort);
    const request = queue(run.db, run.ada, run.bea, "会失败", "2026-01-01T00:00:00.000Z");
    await run.service.flushBotMessages(run.bea);
    await run.service.idle();
    const reply = run.db.$client.prepare("select body, state from bot_messages where reply_to_id=?").get(request) as { body: string; state: string };
    expect(reply.body).toBe("对方任务执行失败");
    expect(reply.body).not.toContain("LEAK-secret-stack");
    expect(reply.state).toBe("dispatched");
    const senderTask = run.db.$client.prepare("select id from tasks where bot_id=? and trigger='bot_message'").get(run.ada) as { id: string };
    const transcript = chatRepository(run.db).listMessages(userScope("user-a"), textsConversation(run.db, senderTask.id)) ?? [];
    expect(JSON.stringify(transcript)).not.toContain("LEAK-secret-stack");
    expect(JSON.stringify(transcript)).toContain("对方任务执行失败");

    const blocked = queue(run.db, run.ada, run.bea, "开关已关", "2026-01-01T00:00:01.000Z");
    setCrossUserBotMessaging(run.db, false);
    await run.service.flushBotMessages(run.bea);
    expect(findBotMessage(run.db, blocked)).toMatchObject({ state: "dropped", error: "不允许跨用户通信" });

    setCrossUserBotMessaging(run.db, true);
    const disabled = queue(run.db, run.ada, run.bea, "对方停用", "2026-01-01T00:00:02.000Z");
    run.db.$client.prepare("update users set status='disabled' where id='user-b'").run();
    await run.service.flushBotMessages(run.bea);
    expect(findBotMessage(run.db, disabled)).toMatchObject({ state: "dropped", error: "接收方用户已停用" });
    run.db.$client.prepare("update users set status='active' where id='user-b'").run();
    const orphan = queue(run.db, run.ada, run.bea, "bot 已删", "2026-01-01T00:00:03.000Z");
    expect(botRepository(run.db).softDelete(userScope("user-b"), run.bea)).toBe(true);
    expect(findBotMessage(run.db, orphan)).toMatchObject({ state: "dropped", error: "接收方 bot 已删除" });
  });

  it("shows an in-flight cross-user reply without starting another task after the switch closes", async () => {
    const release = Promise.withResolvers<void>();
    const begun = Promise.withResolvers<void>();
    const modelPort = await listen(async (_req, res, body) => {
      if (lastUser(body).startsWith("【bot 消息")) {
        begun.resolve();
        await release.promise;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(textSse("已经做完"));
    });
    const run = await duo(modelPort);
    const request = queue(run.db, run.ada, run.bea, "做完再关", "2026-01-01T00:00:00.000Z");
    const flushing = run.service.flushBotMessages(run.bea);
    try {
      await begun.promise;
      setCrossUserBotMessaging(run.db, false);
    } finally {
      release.resolve();
      await flushing;
      await run.service.idle();
    }
    expect(run.db.$client.prepare("select state from bot_messages where reply_to_id=?").get(request)).toEqual({ state: "shown" });
    expect(run.db.$client.prepare("select count(*) from tasks where bot_id=? and trigger='bot_message'").pluck().get(run.ada)).toBe(0);
    const text = run.db.$client.prepare("select content_json from messages").pluck().all().join("\n");
    expect(text).toContain("已经做完");
    expect(text).toContain("未自动继续处理");
  });

  it("still makes the recipient approve dangerous tools", async () => {
    const fx = fixture();
    const peer = insertBot(fx.db, "user-b", "Bea");
    const request = ulid();
    insertBotMessage(fx.db, {
      id: request,
      userId: "user-a",
      toUserId: "user-b",
      fromBotId: fx.botId,
      toBotId: peer,
      hop: 1,
      body: "外部任务",
      state: "dispatched",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    const task = ulid();
    fx.db.$client.prepare("insert into tasks (id, bot_id, state, trigger, bot_message_id) values (?, ?, 'running', 'bot_message', ?)").run(task, peer, request);
    fx.db.$client.prepare("update bots set settings_json=? where id=?").run(JSON.stringify({ approveNone: true }), peer);
    const gate = createApprovalGate({ db: fx.db, waitMs: 5000 });
    const hook = gate.bind(task).beforeToolCall!;
    const signal = new AbortController();
    const waiting = hook({ toolCall: { name: "shell_exec" }, args: { cmd: "echo ok" } } as BeforeToolCallContext, signal.signal);
    try {
      const approval = fx.db.$client.prepare("select id from approvals where state='pending'").get() as { id: string };
      expect(gate.decide("user-a", approval.id, "allow")).toBe("not_found");
      expect(gate.decide("user-b", approval.id, "deny")).toBe("ok");
      expect((await waiting)?.block).toBe(true);
    } finally {
      signal.abort();
      await waiting;
    }
  });
});

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
  return result.content.map((block) => block.text ?? "").join("");
}

function lastUser(body: string): string {
  const json = JSON.parse(body) as { messages?: Array<{ role?: string; content?: unknown }> };
  const users = (json.messages ?? []).filter((message) => message.role === "user");
  const last = users[users.length - 1]?.content;
  return typeof last === "string" ? last : JSON.stringify(last ?? "");
}

function textSse(text: string): string {
  return `data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } })}\n\ndata: [DONE]\n\n`;
}

function countMessages(db: AppDatabase): number {
  return db.$client.prepare("select count(*) from bot_messages").pluck().get() as number;
}

function onlyMessage(db: AppDatabase): { userId: string; toUserId: string; toBotId: string; body: string; state: string } {
  return db.$client.prepare("select user_id as userId, to_user_id as toUserId, to_bot_id as toBotId, body, state from bot_messages").get() as {
    userId: string;
    toUserId: string;
    toBotId: string;
    body: string;
    state: string;
  };
}

function queue(db: AppDatabase, fromBotId: string, toBotId: string, body: string, createdAt: string, originTaskId?: string): string {
  const id = ulid();
  const fromUser = db.$client.prepare("select user_id as userId from bots where id=?").get(fromBotId) as { userId: string };
  const toUser = db.$client.prepare("select user_id as userId from bots where id=?").get(toBotId) as { userId: string };
  insertBotMessage(db, {
    id,
    userId: fromUser.userId,
    toUserId: toUser.userId,
    fromBotId,
    toBotId,
    ...(originTaskId ? { originTaskId } : {}),
    hop: 1,
    body,
    state: "queued",
    createdAt,
  });
  return id;
}

function textsConversation(db: AppDatabase, taskId: string): string {
  return (db.$client.prepare("select conversation_id as id from tasks where id=?").get(taskId) as { id: string }).id;
}

function insertBot(db: AppDatabase, userId: string, name: string): string {
  const id = ulid();
  db.$client.prepare("insert into bots (id, user_id, name, model, created_at, updated_at) values (?, ?, ?, 'fake', ?, ?)").run(id, userId, name, id, id);
  return id;
}

function fixture(): { db: AppDatabase; botId: string; taskId: string } {
  const dir = mkdtempSync(join(tmpdir(), "vb-cross-bot-"));
  dirs.push(dir);
  const db = openDatabase(join(dir, "viate-bot.sqlite"));
  closers.push(() => {
    db.$client.close();
  });
  migrate(db, { migrationsFolder: fileURLToPath(new URL("../../drizzle", import.meta.url)) });
  ensureDevUser(db, "user-a");
  ensureDevUser(db, "user-b");
  const botId = insertBot(db, "user-a", "Ada");
  const taskId = ulid();
  const conversationId = ulid();
  db.$client.prepare("insert into conversations (id, bot_id, title, created_at, updated_at) values (?, ?, '', 't', 't')").run(conversationId, botId);
  db.$client.prepare("insert into tasks (id, bot_id, conversation_id, state, trigger) values (?, ?, ?, 'running', 'user')").run(taskId, botId, conversationId);
  return { db, botId, taskId };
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
  closers.push(() => new Promise((resolve) => server.close(() => resolve())));
  return (server.address() as AddressInfo).port;
}

async function duo(modelPort: number) {
  const dir = mkdtempSync(join(tmpdir(), "vb-cross-app-"));
  dirs.push(dir);
  const config = loadConfig({
    VB_DATA_DIR: dir,
    VB_PUBLIC_URL: "http://127.0.0.1:4418",
    VB_MODEL_API_KEY: "test-key",
    VB_OIDC_ISSUER: "http://127.0.0.1:9",
    VB_OIDC_CLIENT_ID: "bot",
    VB_OIDC_CLIENT_SECRET: "secret",
    VB_MODEL_BASE_URL: `http://127.0.0.1:${modelPort}/v1`,
  });
  const db = openDatabase(config.databasePath);
  migrate(db, { migrationsFolder: fileURLToPath(new URL("../../drizzle", import.meta.url)) });
  const key = loadOrCreateKey(config.secretKeyPath);
  const ctx: ControlContext = { db, config, key, driver: {} as ControlContext["driver"] };
  ensureDevUser(db, "user-a");
  ensureDevUser(db, "user-b");
  db.$client.prepare("update users set name='甲' where id='user-a'").run();
  db.$client.prepare("update users set name='乙' where id='user-b'").run();
  setCrossUserBotMessaging(db, true);
  const app = buildApp(ctx, {
    ensureMachine: async () => {},
    prepareEndpoint: async (_userId, onPhase) => {
      onPhase("ready");
      return { host: "127.0.0.1", port: 9, token: "machine" };
    },
  } satisfies Partial<ChatServiceDeps> & { ensureMachine: () => Promise<void> });
  closers.push(() => app.close());
  await app.ready();
  const runtime = createRuntime(config, db);
  const ada = await createBot(
    { db, key, credentials: runtime.credentials, providerId: runtime.identity.id },
    userScope("user-a"),
    { name: "Ada", model: "gpt-test" },
  );
  const bea = await createBot(
    { db, key, credentials: runtime.credentials, providerId: runtime.identity.id },
    userScope("user-b"),
    { name: "Bea", model: "gpt-test" },
  );
  return { app, db, config, key, service: chatService(app), ada: ada.id, bea: bea.id };
}

function onceOpen(socket: WebSocket): Promise<void> {
  const opened = Promise.withResolvers<void>();
  socket.once("open", () => opened.resolve());
  socket.once("error", (error) => opened.reject(error));
  return opened.promise;
}
