import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp, chatService, type ControlContext } from "../app.js";
import { loadConfig, type ControlConfig } from "../config.js";
import { loadOrCreateKey } from "../crypto.js";
import { eventRepository } from "../db/events.js";
import { openDatabase } from "../db/index.js";
import { ensureDevUser, userRepository } from "../db/users.js";
import { createSession } from "../session.js";

const SECRET = "super-secret-key";
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function listen(handler: (req: IncomingMessage, res: ServerResponse, body: string) => void | Promise<void>) {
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
  cleanups.push(() => new Promise((resolve) => server.close(() => resolve())));
  return (server.address() as AddressInfo).port;
}

function textSse(text: string): string {
  return `data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 4, completion_tokens: 4 } })}\n\ndata: [DONE]\n\n`;
}

function toolSse(): string {
  const args = JSON.stringify({ cmd: "uname -a && id" });
  return [
    `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", function: { name: "shell_exec", arguments: "" } }] }, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: args } }] }, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 3, completion_tokens: 3 } })}\n\n`,
    "data: [DONE]\n\n",
  ].join("");
}

async function boot(env: Record<string, string>, endpoint: { host: string; port: number; token: string }) {
  const dir = mkdtempSync(join(tmpdir(), "vb-http-"));
  const config = loadConfig({
    VB_DATA_DIR: dir,
    VB_PUBLIC_URL: "http://127.0.0.1:4418",
    VB_MODEL_API_KEY: SECRET,
    VB_OIDC_ISSUER: "http://127.0.0.1:9",
    VB_OIDC_CLIENT_ID: "bot",
    VB_OIDC_CLIENT_SECRET: "secret",
    ...env,
  });
  const ctx = contextFor(config);
  ensureDevUser(ctx.db, "user-a", {
    maxBots: config.defaultMaxBots,
    maxConcurrentTasks: config.defaultMaxConcurrentTasks,
  });
  ensureDevUser(ctx.db, "user-b", {
    maxBots: config.defaultMaxBots,
    maxConcurrentTasks: config.defaultMaxConcurrentTasks,
  });
  const prepared: string[] = [];
  const app = buildApp(ctx, {
    retryDelays: [0, 0],
    ensureMachine: async () => {},
    prepareEndpoint: async (userId, onPhase) => {
      prepared.push(userId);
      onPhase("starting");
      onPhase("ready");
      return endpoint;
    },
  });
  await app.ready();
  cleanups.push(async () => {
    await app.close();
    ctx.db.$client.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const now = new Date();
  const alice = createSession(ctx.db, ctx.key, "user-a", "refresh-a", now);
  const bob = createSession(ctx.db, ctx.key, "user-b", "refresh-b", now);
  return { app, ctx, config, prepared, alice, bob };
}

function cookie(token: string): string {
  return `vb_session=${token}`;
}

describe("chat http and websocket", () => {
  it("runs a tool on the owning user's machine and hides the key", async () => {
    const auths: string[] = [];
    const machinePort = await listen(async (req, res) => {
      auths.push(req.headers.authorization ?? "");
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        `data: ${JSON.stringify({ type: "stdout", data: "Linux test\nuid=1000(bot)\n" })}\n\ndata: ${JSON.stringify({ type: "exit", code: 0, signal: null, timedOut: false })}\n\n`,
      );
    });
    const modelAuths: string[] = [];
    const modelPort = await listen(async (_req, res, body) => {
      modelAuths.push(_req.headers.authorization ?? "");
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(body.includes("exit=") ? textSse("命令结果已经回来了") : toolSse());
    });
    const { app, ctx, alice, bob, prepared } = await boot(
      { VB_MODEL_BASE_URL: `http://127.0.0.1:${modelPort}/v1` },
      { host: "127.0.0.1", port: machinePort, token: "token-a" },
    );
    const created = await app.inject({
      method: "POST",
      url: "/api/bots",
      headers: { cookie: cookie(alice.token), "x-vb-csrf": alice.csrf, "content-type": "application/json" },
      payload: { name: "Ada", model: "gpt-test", instructions: "说中文" },
    });
    expect(created.statusCode).toBe(201);
    const botId = created.json().bot.id as string;
    ctx.db.$client.prepare("update bots set settings_json=? where id=?").run(JSON.stringify({ alwaysAllow: ["shell"] }), botId);
    ctx.db.$client.prepare("update users set show_process=1 where id=?").run("user-a");
    const sent = await app.inject({
      method: "POST",
      url: `/api/bots/${botId}/messages`,
      headers: { cookie: cookie(alice.token), "x-vb-csrf": alice.csrf, "content-type": "application/json" },
      payload: { text: "请运行 uname -a && id" },
    });
    expect(sent.statusCode).toBe(202);
    const body = sent.json() as { conversationId: string; taskId: string; messageId: string };
    await chatService(app).idle();
    const messages = await app.inject({
      method: "GET",
      url: `/api/conversations/${body.conversationId}/messages`,
      headers: { cookie: cookie(alice.token) },
    });
    const steps = await app.inject({
      method: "GET",
      url: `/api/tasks/${body.taskId}/steps`,
      headers: { cookie: cookie(alice.token) },
    });
    const task = await app.inject({
      method: "GET",
      url: `/api/tasks/${body.taskId}`,
      headers: { cookie: cookie(alice.token) },
    });
    expect(task.json().task.state).toBe("succeeded");
    const summary = { action: "执行命令", target: "uname -a && id", outcome: "ok", note: "退出码 0" };
    const tool = messages.json().messages.find((item: { role: string }) => item.role === "toolResult");
    expect(tool).toMatchObject({ toolCallId: "call_1", toolSummary: summary });
    expect(steps.json().steps.find((item: { kind: string }) => item.kind === "tool")?.summary).toEqual(summary);
    const single = await app.inject({ url: `/api/messages/${tool.id}`, headers: { cookie: cookie(alice.token) } });
    expect(single.json().message.toolSummary).toEqual(summary);
    const dumped = JSON.stringify({ messages: messages.json(), steps: steps.json(), task: task.json() });
    expect(dumped).toContain("命令结果已经回来了");
    expect(dumped).toContain("Linux test");
    expect(dumped).not.toContain(SECRET);
    expect(modelAuths[0]).toBe(`Bearer ${SECRET}`);
    expect(auths).toContain("Bearer token-a");
    expect(prepared).toEqual(["user-a"]);
    const events = eventRepository(ctx.db).listByBot(botId).map((event) => event.attrsJson).join("\n");
    expect(events).not.toContain(SECRET);
    ctx.db.$client.prepare("update users set show_process=0 where id=?").run("user-a");
    const hiddenMessages = await app.inject({
      method: "GET",
      url: `/api/conversations/${body.conversationId}/messages`,
      headers: { cookie: cookie(alice.token) },
    });
    const hiddenSteps = await app.inject({
      method: "GET",
      url: `/api/tasks/${body.taskId}/steps`,
      headers: { cookie: cookie(alice.token) },
    });
    const hidden = JSON.stringify({ messages: hiddenMessages.json(), steps: hiddenSteps.json() });
    expect(hidden).toContain("命令结果已经回来了");
    expect(hidden).not.toContain("Linux test");
    const quiet = JSON.stringify({
      messages: (hiddenMessages.json().messages as Array<{ role: string }>).filter((message) => message.role !== "user"),
      steps: hiddenSteps.json(),
    });
    expect(quiet).not.toContain("uname");
    expect(hiddenSteps.json().steps.some((step: { request?: { label?: string } }) => step.request?.label === "正在执行命令")).toBe(true);
    expect(hiddenSteps.json().steps.find((item: { kind: string }) => item.kind === "tool")?.summary).toEqual({ action: "执行命令", outcome: "ok" });
    const hiddenSingle = await app.inject({ url: `/api/messages/${tool.id}`, headers: { cookie: cookie(alice.token) } });
    expect(hiddenSingle.statusCode).toBe(404);
    for (const path of [
      `/api/bots/${botId}`,
      `/api/conversations/${body.conversationId}`,
      `/api/tasks/${body.taskId}`,
      `/api/messages/${body.messageId}`,
    ]) {
      const foreign = await app.inject({ method: "GET", url: path, headers: { cookie: cookie(bob.token) } });
      expect(foreign.statusCode, path).toBe(404);
    }
  });

  it("pairs paged and single tool results with the preceding call from the same task", async () => {
    const { app, ctx, alice } = await boot({}, { host: "127.0.0.1", port: 9, token: "token-a" });
    const headers = { cookie: cookie(alice.token), "x-vb-csrf": alice.csrf };
    const created = await app.inject({ method: "POST", url: "/api/bots", headers, payload: { name: "Ada", model: "gpt-test" } });
    expect(created.statusCode).toBe(201);
    ctx.db.$client.prepare("update users set show_process=1 where id='user-a'").run();
    ctx.db.$client.prepare("insert into conversations (id,bot_id,title,created_at,updated_at) values ('history',?,'历史','2026-01-01','2026-01-01')").run(created.json().bot.id);
    const insert = ctx.db.$client.prepare("insert into messages (id,conversation_id,role,content_json,task_id,created_at) values (?,'history',?,?,?,'2026-01-01')");
    const assistant = (cmd: string) => JSON.stringify({ text: "", pi: { role: "assistant", content: [{ type: "toolCall", id: "reused", name: "shell_exec", arguments: { cmd } }] } });
    const tool = (code: number) => JSON.stringify({ text: `exit=${code}`, pi: { role: "toolResult", toolCallId: "reused", toolName: "shell_exec", isError: false, details: { code } } });
    insert.run("000", "assistant", assistant("first call"), "task");
    insert.run("001", "assistant", assistant("other task"), "other");
    insert.run("002", "toolResult", tool(0), "task");
    insert.run("003", "assistant", assistant("second call"), "task");
    insert.run("004", "toolResult", tool(3), "task");
    for (let index = 5; index <= 501; index += 1) insert.run(String(index).padStart(3, "0"), "user", "后续指令", null);

    const expected = [
      { id: "002", toolSummary: { action: "执行命令", target: "first call", outcome: "ok", note: "退出码 0" } },
      { id: "004", toolSummary: { action: "执行命令", target: "second call", outcome: "failed", note: "退出码 3" } },
    ];
    const list = await app.inject({ url: "/api/conversations/history/messages", headers });
    expect(list.statusCode).toBe(200);
    const messages = list.json().messages as Array<{ id: string; role: string }>;
    expect(messages[0]?.id).toBe("002");
    expect(messages.filter((message) => message.role === "toolResult")).toMatchObject(expected);
    for (const message of expected) {
      const single = await app.inject({ url: `/api/messages/${message.id}`, headers });
      expect(single.statusCode).toBe(200);
      expect(single.json().message).toMatchObject(message);
    }
  });

  it("rejects a missing session, a foreign origin, and a foreign subscription", async () => {
    const modelPort = await listen(async (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(textSse("在"));
    });
    const { app, ctx, config, alice, bob } = await boot(
      { VB_MODEL_BASE_URL: `http://127.0.0.1:${modelPort}/v1` },
      { host: "127.0.0.1", port: 9, token: "token-a" },
    );
    const created = await app.inject({
      method: "POST",
      url: "/api/bots",
      headers: { cookie: cookie(alice.token), "x-vb-csrf": alice.csrf, "content-type": "application/json" },
      payload: { name: "Ada", model: "gpt-test" },
    });
    const botId = created.json().bot.id as string;
    const sent = await app.inject({
      method: "POST",
      url: `/api/bots/${botId}/messages`,
      headers: { cookie: cookie(alice.token), "x-vb-csrf": alice.csrf, "content-type": "application/json" },
      payload: { text: "你好" },
    });
    await chatService(app).idle();
    const conversationId = sent.json().conversationId as string;
    await expect(app.injectWS("/ws", { headers: { origin: config.publicUrl } })).rejects.toThrow(/401/);
    await expect(
      app.injectWS("/ws", { headers: { origin: "http://evil.test", cookie: cookie(alice.token) } }),
    ).rejects.toThrow(/403/);
    const outsider = await app.injectWS("/ws", {
      headers: { origin: config.publicUrl, cookie: cookie(bob.token) },
    });
    outsider.send(JSON.stringify({ type: "subscribe", conversationId }));
    const denied = await onceMessage(outsider);
    expect(denied).toContain("找不到对话");
    const owner = await app.injectWS("/ws", {
      headers: { origin: config.publicUrl, cookie: cookie(alice.token) },
    });
    owner.send(JSON.stringify({ type: "subscribe", conversationId }));
    expect(await onceMessage(owner)).toContain("subscribed");
    const again = app.inject({
      method: "POST",
      url: `/api/bots/${botId}/messages`,
      headers: { cookie: cookie(alice.token), "x-vb-csrf": alice.csrf, "content-type": "application/json" },
      payload: { text: "再来一句", conversationId },
    });
    const pushed = await onceMessage(owner);
    expect(pushed).toContain("再来一句");
    const leaked = await Promise.race([
      onceMessage(outsider).then((text) => text),
      delay(200).then(() => ""),
    ]);
    expect(leaked).toBe("");
    await again;
    await chatService(app).idle();
    userRepository(ctx.db).setStatus("user-a", "disabled");
    const closed = onceClose(owner);
    await app.inject({ method: "GET", url: "/api/me", headers: { cookie: cookie(alice.token) } });
    await closed;
    outsider.close();
  });

  it("enforces the bot quota and the model whitelist", async () => {
    const { app, alice } = await boot({ VB_MODELS: "gpt-test", VB_DEFAULT_MAX_BOTS: "1", VB_MODEL_BASE_URL: "http://127.0.0.1:9/v1" }, {
      host: "127.0.0.1",
      port: 9,
      token: "t",
    });
    const headers = { cookie: cookie(alice.token), "x-vb-csrf": alice.csrf, "content-type": "application/json" };
    const rejected = await app.inject({
      method: "POST",
      url: "/api/bots",
      headers,
      payload: { name: "Nope", model: "other" },
    });
    expect(rejected.statusCode).toBe(400);
    const first = await app.inject({ method: "POST", url: "/api/bots", headers, payload: { name: "Ada", model: "gpt-test" } });
    expect(first.statusCode).toBe(201);
    const second = await app.inject({ method: "POST", url: "/api/bots", headers, payload: { name: "Bob", model: "gpt-test" } });
    expect(second.statusCode).toBe(403);
    const models = await app.inject({ method: "GET", url: "/api/models", headers: { cookie: cookie(alice.token) } });
    expect(models.json()).toEqual({ models: ["gpt-test"], unrestricted: false, channels: [] });
  });

  it("adds an approval headline and risk category without promoting env values", async () => {
    const { app, ctx, alice } = await boot({ VB_MODEL_BASE_URL: "http://127.0.0.1:9/v1" }, { host: "127.0.0.1", port: 9, token: "t" });
    const headers = { cookie: cookie(alice.token), "x-vb-csrf": alice.csrf, "content-type": "application/json" };
    const created = await app.inject({ method: "POST", url: "/api/bots", headers, payload: { name: "Ada", model: "gpt-test" } });
    expect(created.statusCode).toBe(201);
    ctx.db.$client.prepare("insert into tasks (id, bot_id, state, trigger) values ('waiting-task', ?, 'waiting_approval', 'user')").run(created.json().bot.id);
    const args = { cmd: "true", cwd: "/tmp", env: { TOKEN: "fake-env-token" } };
    ctx.db.$client.prepare("insert into approvals (id, task_id, tool, summary, args_json, state) values ('approval-1', 'waiting-task', 'shell_exec', 'shell', ?, 'pending')")
      .run(JSON.stringify(args));
    const listed = await app.inject({ url: "/api/approvals", headers });
    expect(listed.statusCode).toBe(200);
    expect(listed.json().approvals).toMatchObject([{ args, category: "shell", headline: { action: "执行命令", target: "true（在 /tmp）" } }]);
    expect(JSON.stringify(listed.json().approvals[0].headline)).not.toContain("fake-env-token");
  });

  it("returns persisted running time and prioritizes current activity for each owned bot", async () => {
    const { app, ctx, alice, bob } = await boot({ VB_DEFAULT_MAX_BOTS: "12", VB_MODEL_BASE_URL: "http://127.0.0.1:9/v1" }, { host: "127.0.0.1", port: 9, token: "t" });
    const headers = { cookie: cookie(alice.token), "x-vb-csrf": alice.csrf, "content-type": "application/json" };
    const now = new Date().toISOString();
    const addTask = ctx.db.$client.prepare("insert into tasks (id, bot_id, conversation_id, state, trigger, step_count, usage_json, started_at) values (?, ?, ?, ?, 'user', 1, ?, ?)");
    const addStep = ctx.db.$client.prepare("insert into task_steps (id, task_id, seq, kind, request_json, status, started_at) values (?, ?, ?, 'tool', ?, ?, ?)");
    const states = ["waiting_approval", "waiting_input", "waiting_takeover", "queued", "running", "idle"] as const;
    for (const state of states) {
      const created = await app.inject({ method: "POST", url: "/api/bots", headers, payload: { name: state, model: "gpt-test" } });
      expect(created.statusCode).toBe(201);
      if (state === "idle") continue;
      const botId = created.json().bot.id as string;
      const convId = `conv-${state}`;
      ctx.db.$client.prepare("insert into conversations (id, bot_id, title, created_at, updated_at) values (?, ?, ?, ?, ?)").run(convId, botId, state, now, now);
      const usage = JSON.stringify({ activeMs: 133000 });
      addTask.run(`task-${state}`, botId, convId, state, usage, now);
      for (const lower of ({ waiting_approval: ["waiting_input", "running"], waiting_input: ["waiting_takeover"], waiting_takeover: ["running"], running: ["queued", "running"], queued: [] })[state]) {
        addTask.run(`old-${state}-${lower}`, botId, convId, lower, usage, now);
      }
    }
    addStep.run("step-old-task", "old-running-running", 99, '{"name":"fs_read"}', "running", now);
    addStep.run("step-old", "task-running", 1, '{"name":"fs_read"}', "running", now);
    addStep.run("step-current", "task-running", 2, '{"name":"shell_exec","args":{"cmd":"private command"}}', "running", now);
    addStep.run("step-finished", "task-running", 3, '{"name":"fs_read"}', "succeeded", now);
    const tasks = await app.inject({
      method: "GET",
      url: "/api/conversations/conv-running/tasks",
      headers: { cookie: cookie(alice.token) },
    });
    expect(tasks.statusCode).toBe(200);
    expect(tasks.json().tasks[0].elapsedMs).toBe(133000);
    const list = async (token = alice.token) => (await app.inject({ method: "GET", url: "/api/bots", headers: { cookie: cookie(token) } })).json().bots as Array<{ name: string; activity: unknown }>;
    const bots = await list();
    for (const state of states) {
      const bot = bots.find((item) => item.name === state);
      expect(bot?.activity).toEqual(state === "idle" ? null : { state });
      expect(bot).not.toHaveProperty("busy");
    }
    expect((await list(bob.token)).some((bot) => bot.name === "running")).toBe(false);
    ctx.db.$client.prepare("update users set show_process=1 where id=?").run("user-a");
    const activity = async () => (await list()).find((bot) => bot.name === "running")?.activity;
    expect(await activity()).toEqual({ state: "running", label: "正在执行命令" });
    addStep.run("step-unknown-tool", "task-running", 4, '{"name":"unknown_tool"}', "running", now);
    expect(await activity()).toEqual({ state: "running" });
    ctx.db.$client.prepare("update tasks set state='succeeded'").run();
    expect(await activity()).toBeNull();
  });
  it("returns 409 when deleting the primary bot and deletes a later bot", async () => {
    const { app, alice } = await boot({ VB_MODEL_BASE_URL: "http://127.0.0.1:9/v1" }, { host: "127.0.0.1", port: 9, token: "t" });
    const headers = { cookie: cookie(alice.token), "x-vb-csrf": alice.csrf, "content-type": "application/json" };
    const first = await app.inject({ method: "POST", url: "/api/bots", headers, payload: { name: "Ada", model: "gpt-test" } });
    const second = await app.inject({ method: "POST", url: "/api/bots", headers, payload: { name: "Bea", model: "gpt-test" } });
    expect(first.statusCode).toBe(201);
    expect(second.statusCode).toBe(201);
    const del = { cookie: cookie(alice.token), "x-vb-csrf": alice.csrf };
    const blocked = await app.inject({ method: "DELETE", url: `/api/bots/${first.json().bot.id}`, headers: del });
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json()).toEqual({ error: "主 bot 不能删除" });
    const removed = await app.inject({ method: "DELETE", url: `/api/bots/${second.json().bot.id}`, headers: del });
    expect(removed.statusCode).toBe(200);
    const listed = await app.inject({ method: "GET", url: "/api/bots", headers: { cookie: cookie(alice.token) } });
    expect(listed.json().bots).toEqual([
      expect.objectContaining({ id: first.json().bot.id, name: "Ada", primary: true }),
    ]);
  });

  it("returns 409 and leaves a running task when deleting the primary bot", async () => {
    const { promise: gate, resolve: release } = Promise.withResolvers<void>();
    const { promise: started, resolve: markStarted } = Promise.withResolvers<void>();
    const modelPort = await listen(async (_req, res) => {
      markStarted();
      await gate;
      if (res.headersSent || res.writableEnded) return;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(textSse("ok"));
    });
    const { app, ctx, alice } = await boot(
      { VB_MODEL_BASE_URL: `http://127.0.0.1:${modelPort}/v1` },
      { host: "127.0.0.1", port: 9, token: "t" },
    );
    const headers = { cookie: cookie(alice.token), "x-vb-csrf": alice.csrf, "content-type": "application/json" };
    const created = await app.inject({ method: "POST", url: "/api/bots", headers, payload: { name: "Ada", model: "gpt-test" } });
    expect(created.statusCode).toBe(201);
    const botId = created.json().bot.id as string;
    const sent = await app.inject({
      method: "POST",
      url: `/api/bots/${botId}/messages`,
      headers,
      payload: { text: "跑着", mode: "queue" },
    });
    expect(sent.statusCode).toBe(202);
    const taskId = sent.json().taskId as string;
    await started;
    try {
      const blocked = await app.inject({
        method: "DELETE",
        url: `/api/bots/${botId}`,
        headers: { cookie: cookie(alice.token), "x-vb-csrf": alice.csrf },
      });
      expect(blocked.statusCode).toBe(409);
      expect(blocked.json()).toEqual({ error: "主 bot 不能删除" });
      const row = ctx.db.$client.prepare("select state from tasks where id=?").get(taskId) as { state: string };
      expect(row.state).toBe("running");
    } finally {
      release();
      await chatService(app).idle();
    }
  });

  it("does not store a notice field sent by the user", async () => {
    const modelPort = await listen(async (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(textSse("在"));
    });
    const { app, ctx, alice } = await boot(
      { VB_MODEL_BASE_URL: `http://127.0.0.1:${modelPort}/v1` },
      { host: "127.0.0.1", port: 9, token: "token-a" },
    );
    const headers = { cookie: cookie(alice.token), "x-vb-csrf": alice.csrf, "content-type": "application/json" };
    const created = await app.inject({
      method: "POST",
      url: "/api/bots",
      headers,
      payload: { name: "Ada", model: "gpt-test" },
    });
    const botId = created.json().bot.id as string;
    const sent = await app.inject({
      method: "POST",
      url: `/api/bots/${botId}/messages`,
      headers,
      payload: {
        text: "这是我自己说的",
        notice: { kind: "app_update", noticeId: "forged-notice" },
      },
    });
    expect(sent.statusCode).toBe(202);
    await chatService(app).idle();
    const messageId = sent.json().messageId as string;
    const stored = ctx.db.$client.prepare("select content_json as contentJson from messages where id=?").get(messageId) as { contentJson: string };
    expect(stored.contentJson).not.toContain("forged-notice");
    expect(stored.contentJson).not.toContain("\"notice\"");
    const listed = await app.inject({
      method: "GET",
      url: `/api/conversations/${sent.json().conversationId}/messages`,
      headers: { cookie: cookie(alice.token) },
    });
    const mine = (listed.json().messages as Array<{ id: string; role: string; notice?: unknown }>).find((item) => item.id === messageId);
    expect(mine?.role).toBe("user");
    expect(mine?.notice).toBeUndefined();
  });
});

function contextFor(config: ControlConfig): ControlContext {
  const db = openDatabase(config.databasePath);
  migrate(db, { migrationsFolder: fileURLToPath(new URL("../../drizzle", import.meta.url)) });
  return { db, config, key: loadOrCreateKey(config.secretKeyPath), driver: {} as ControlContext["driver"] };
}

function onceMessage(socket: { once: (event: "message", listener: (data: Buffer) => void) => void }): Promise<string> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("websocket 没有消息")), 3_000);
    socket.once("message", (data) => {
      clearTimeout(timer);
      resolve(data.toString("utf8"));
    });
  });
}

function onceClose(socket: { once: (event: "close", listener: () => void) => void }): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("websocket 没有关闭")), 3_000);
    socket.once("close", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
