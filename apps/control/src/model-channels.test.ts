import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp, chatService, type ControlContext } from "./app.js";
import { createBot, switchBotModel } from "./bot-service.js";
import { loadConfig } from "./config.js";
import { decrypt, loadOrCreateKey } from "./crypto.js";
import { auditRepository } from "./db/audit.js";
import { botRepository } from "./db/bots.js";
import { credentialRepository } from "./db/credentials.js";
import { openDatabase } from "./db/index.js";
import { settingsRepository, GENERAL_TEMPLATE, type BotTemplate } from "./db/settings.js";
import { ensureDevUser, userRepository } from "./db/users.js";
import { adminScope, userScope } from "./scope.js";
import { createSession } from "./session.js";
import { checkChannelModelSelection, createModelChannel, deleteModelChannel, fetchUpstreamModelIds, localChannelRuntime, modelChannelRepository } from "./model-channels.js";
import { saveModelLimit } from "./model-limits.js";
import type { CredentialProvider, IssuedCredential, ModelPolicy } from "./providers.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface Captured {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
  body: string;
}

function listen(handler: (req: IncomingMessage, res: ServerResponse, body: string) => void | Promise<void>) {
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
  return new Promise<{ url: string; port: number }>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      cleanups.push(() => new Promise((done) => server.close(() => done())));
      const port = (server.address() as AddressInfo).port;
      resolve({ url: `http://127.0.0.1:${port}`, port });
    });
  });
}

function textSse(text: string): string {
  return `data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 2 } })}\n\ndata: [DONE]\n\n`;
}

function responsesSse(text: string): string {
  return [
    `data: ${JSON.stringify({ type: "response.output_text.delta", delta: text })}`,
    `data: ${JSON.stringify({ type: "response.completed", response: { status: "completed", usage: { input_tokens: 3, output_tokens: 2 } } })}`,
    "",
  ].join("\n\n");
}

interface BootOptions {
  env?: Record<string, string>;
  machinePort?: number;
}

async function boot(options: BootOptions = {}) {
  const dir = mkdtempSync(join(tmpdir(), "vb-channels-"));
  cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));
  const config = loadConfig({
    VB_DATA_DIR: dir,
    VB_PUBLIC_URL: "http://127.0.0.1:4418",
    VB_MODEL_API_KEY: "env-shared-key",
    VB_OIDC_ISSUER: "http://127.0.0.1:9",
    VB_OIDC_CLIENT_ID: "bot",
    VB_OIDC_CLIENT_SECRET: "secret",
    VB_MODEL_RATE_USER: "0",
    VB_MODEL_RATE_BOT: "0",
    ...options.env,
  });
  const db = openDatabase(config.databasePath);
  migrate(db, { migrationsFolder: fileURLToPath(new URL("../drizzle", import.meta.url)) });
  const key = loadOrCreateKey(config.secretKeyPath);
  const ctx: ControlContext = { db, config, key, driver: {} as never };
  ensureDevUser(db, "user-a", { maxBots: 10, maxConcurrentTasks: 5 });
  ensureDevUser(db, "user-b", { maxBots: 5, maxConcurrentTasks: 2 });
  userRepository(db).insert({ id: "admin-1", email: "admin@example.com", name: "Admin", status: "active", isAdmin: true });
  const prepared: string[] = [];
  const app = buildApp(ctx, {
    retryDelays: [0, 0],
    ensureMachine: async () => {},
    waitHealthy: async () => {},
    deleteMachine: async () => {},
    prepareEndpoint: async (userId, onPhase) => {
      prepared.push(userId);
      onPhase("ready");
      return { host: "127.0.0.1", port: options.machinePort ?? 9, token: "t" };
    },
  });
  await app.ready();
  cleanups.push(async () => {
    await app.close();
    db.$client.close();
  });
  const now = new Date();
  const admin = createSession(db, key, "admin-1", "refresh-admin", now);
  const alice = createSession(db, key, "user-a", "refresh-a", now);
  return { dir, db, key, config, ctx, app, admin, alice, prepared };
}

function auth(session: { token: string; csrf: string }, write = false): Record<string, string> {
  return {
    cookie: `vb_session=${session.token}`,
    ...(write ? { "x-vb-csrf": session.csrf, "content-type": "application/json" } : {}),
  };
}

function csrfOnly(session: { token: string; csrf: string }): Record<string, string> {
  return { cookie: `vb_session=${session.token}`, "x-vb-csrf": session.csrf };
}

async function createChannel(
  app: Awaited<ReturnType<typeof boot>>["app"],
  admin: { token: string; csrf: string },
  payload: Record<string, unknown>,
) {
  const response = await app.inject({ method: "POST", url: "/api/admin/model-channels", headers: auth(admin, true), payload });
  expect(response.statusCode, response.body).toBe(201);
  return response.json().channel as {
    id: string;
    name: string;
    baseUrl: string;
    apiType: string;
    hasApiKey: boolean;
    models: Array<{ id: string; label: string; vision: boolean; contextTokens?: number; maxTokens?: number; enabled: boolean }>;
    allowCustomModels: boolean;
    enabled: boolean;
    isDefault: boolean;
  };
}

describe("model channel administration", () => {
  it("validates, encrypts keys, never returns secrets, fetches upstream models, and audits safely", async () => {
    const upstream = await listen((req, res, body) => {
      if (req.url === "/v1/models") {
        if (req.headers.authorization !== "Bearer fixture-fetch-key") {
          res.writeHead(401, { "content-type": "text/plain" });
          res.end("unauthorized fixture-fetch-key");
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "pulled-a" }, { id: "pulled-b" }, { id: "pulled-a" }] }));
        return;
      }
      void body;
      res.writeHead(404).end();
    });
    const { app, db, key, admin, alice } = await boot();
    const forbidden = await app.inject({ method: "GET", url: "/api/admin/model-channels", headers: auth(alice) });
    expect(forbidden.statusCode).toBe(404);
    const forbiddenCreate = await app.inject({ method: "POST", url: "/api/admin/model-channels", headers: auth(alice, true), payload: { name: "x" } });
    expect(forbiddenCreate.statusCode).toBe(404);

    const cases = [
      { name: "bad-url", baseUrl: "ftp://example.test/v1", apiType: "openai-completions", models: [] },
      { name: "credentials-url", baseUrl: "http://user:pass@example.test/v1", apiType: "openai-completions", models: [] },
      { name: "bad-api", baseUrl: "http://127.0.0.1:9/v1", apiType: "text-completions", models: [] },
      { name: "bad-limits", baseUrl: "http://127.0.0.1:9/v1", apiType: "openai-completions", models: [{ id: "m", contextTokens: 1000, maxTokens: 2000 }] },
      { name: "bad-model", baseUrl: "http://127.0.0.1:9/v1", apiType: "openai-completions", models: [{ id: "" }] },
      { name: "", baseUrl: "http://127.0.0.1:9/v1", apiType: "openai-completions", models: [] },
    ];
    for (const payload of cases) {
      const response = await app.inject({ method: "POST", url: "/api/admin/model-channels", headers: auth(admin, true), payload });
      expect(response.statusCode, JSON.stringify(payload)).toBe(400);
    }

    const secretOne = "fixture-key-one";
    const created = await createChannel(app, admin, {
      name: "主渠道",
      baseUrl: "http://127.0.0.1:9/v1/",
      apiType: "openai-completions",
      apiKey: secretOne,
      models: [
        { id: "vision-a", label: "看图模型", vision: true, contextTokens: 32000, maxTokens: 1000 },
        { id: "plain-a" },
        { id: "disabled-a", enabled: false },
      ],
      allowCustomModels: false,
    });
    expect(created.baseUrl).toBe("http://127.0.0.1:9/v1");
    expect(created.hasApiKey).toBe(true);
    expect(created.isDefault).toBe(true);
    expect(JSON.stringify(created)).not.toContain(secretOne);
    expect(JSON.stringify(created)).not.toContain("apiKey");
    const stored = modelChannelRepository(db).findById(created.id)!;
    expect(stored.apiKeyEnc).not.toContain(secretOne);
    expect(decrypt(key, stored.apiKeyEnc)).toBe(secretOne);

    const duplicate = await app.inject({ method: "POST", url: "/api/admin/model-channels", headers: auth(admin, true), payload: { name: "主渠道", baseUrl: "http://127.0.0.1:9/v1", models: [] } });
    expect(duplicate.statusCode).toBe(409);

    const keepKey = await app.inject({
      method: "PATCH",
      url: `/api/admin/model-channels/${created.id}`,
      headers: auth(admin, true),
      payload: { name: "主渠道改", apiKey: "", models: [{ id: "vision-a", label: "看图模型", vision: true, contextTokens: 32000, maxTokens: 1000 }, { id: "plain-a" }, { id: "disabled-a", enabled: false }] },
    });
    expect(keepKey.statusCode).toBe(200);
    expect(JSON.stringify(keepKey.json())).not.toContain("apiKey");
    expect(decrypt(key, modelChannelRepository(db).findById(created.id)!.apiKeyEnc)).toBe(secretOne);

    const rotated = "fixture-key-two";
    const rotate = await app.inject({ method: "PATCH", url: `/api/admin/model-channels/${created.id}`, headers: auth(admin, true), payload: { apiKey: rotated } });
    expect(rotate.statusCode).toBe(200);
    expect(decrypt(key, modelChannelRepository(db).findById(created.id)!.apiKeyEnc)).toBe(rotated);
    expect(JSON.stringify(rotate.json())).not.toContain(rotated);

    const disabled = await app.inject({ method: "PATCH", url: `/api/admin/model-channels/${created.id}`, headers: auth(admin, true), payload: { enabled: false } });
    expect(disabled.statusCode).toBe(200);
    expect(disabled.json().channel.enabled).toBe(false);
    expect(disabled.json().channel.isDefault).toBe(false);
    const enabled = await app.inject({ method: "PATCH", url: `/api/admin/model-channels/${created.id}`, headers: auth(admin, true), payload: { enabled: true } });
    expect(enabled.statusCode).toBe(200);
    const setDefault = await app.inject({ method: "POST", url: `/api/admin/model-channels/${created.id}/default`, headers: csrfOnly(admin) });
    expect(setDefault.statusCode).toBe(200);
    expect(setDefault.json().channel.isDefault).toBe(true);

    // 拉取上游模型只对管理员可用，错误文本不回显密钥。
    const fetchSecret = "fixture-fetch-key";
    const fetchedChannel = await createChannel(app, admin, {
      name: "拉取渠道",
      baseUrl: `${upstream.url}/v1`,
      apiKey: fetchSecret,
      models: [],
    });
    const fetched = await app.inject({ method: "POST", url: "/api/admin/model-channels/fetch-models", headers: auth(admin, true), payload: { channelId: fetchedChannel.id } });
    expect(fetched.statusCode).toBe(200);
    expect(fetched.json()).toEqual({ models: ["pulled-a", "pulled-b"] });
    const nonAdminFetch = await app.inject({ method: "POST", url: "/api/admin/model-channels/fetch-models", headers: auth(alice, true), payload: { channelId: fetchedChannel.id } });
    expect(nonAdminFetch.statusCode).toBe(404);
    const leaked = await app.inject({
      method: "POST",
      url: "/api/admin/model-channels/fetch-models",
      headers: auth(admin, true),
      payload: { baseUrl: `${upstream.url}/v1`, apiKey: "fixture-wrong-key" },
    });
    expect(leaked.statusCode).toBe(502);
    expect(JSON.stringify(leaked.json())).not.toContain("fixture-wrong-key");

    const audit = auditRepository(db).list(adminScope("admin-1"), 100);
    const actions = audit.map((row) => row.action);
    expect(actions).toEqual(expect.arrayContaining(["channel.create", "channel.default", "channel.update", "channel.enable", "channel.disable"]));
    expect(JSON.stringify(audit)).not.toContain(secretOne);
    expect(JSON.stringify(audit)).not.toContain(rotated);

    const userModels = await app.inject({ method: "GET", url: "/api/models", headers: auth(alice) });
    expect(userModels.statusCode).toBe(200);
    const body = userModels.json();
    expect(body.channels).toEqual([
      expect.objectContaining({
        id: created.id,
        name: "主渠道改",
        isDefault: true,
        allowCustomModels: false,
        models: [
          { id: "vision-a", label: "看图模型", vision: true },
          { id: "plain-a", label: "plain-a", vision: false },
        ],
      }),
      expect.objectContaining({ id: fetchedChannel.id, name: "拉取渠道" }),
    ]);
    const raw = JSON.stringify(body);
    expect(raw).not.toContain("127.0.0.1");
    expect(raw).not.toContain("fixture-key");
    expect(raw).not.toContain("apiKey");
    expect(raw).not.toContain("baseUrl");
  });

  it("checks runtime selection errors and upstream fetch input", async () => {
    const { db, key, config } = await boot();
    const channel = createModelChannel(db, adminScope("admin-1"), key, config, {
      name: "检查渠道",
      baseUrl: "http://127.0.0.1:9/v1",
      apiKey: "fixture-key",
      models: [{ id: "on", enabled: true }, { id: "off", enabled: false }],
    });
    expect(checkChannelModelSelection(channel, "on")?.id).toBe("on");
    expect(() => checkChannelModelSelection(channel, "off")).toThrow("模型 off 已停用");
    expect(() => checkChannelModelSelection(channel, "missing")).toThrow("不在渠道");
    expect(() => checkChannelModelSelection(channel, "missing", "runtime")).toThrow(/已停用|不在渠道|请切换/);
    const runtime = localChannelRuntime(db, key, config, channel.id, "on");
    expect(runtime.secret).toBe("fixture-key");
    expect(runtime.vision).toBe(false);
    // model_limits 覆盖环境默认，渠道模型配置优先。
    saveModelLimit(db, "on", { contextTokens: 5000, maxTokens: 1000 });
    const fromLimits = localChannelRuntime(db, key, config, channel.id, "on");
    expect(fromLimits.contextTokens).toBe(5000);
    expect(fromLimits.maxTokens).toBe(1000);
    const withChannelLimit = createModelChannel(db, adminScope("admin-1"), key, config, {
      name: "限额渠道",
      baseUrl: "http://127.0.0.1:9/v1",
      models: [{ id: "limited", contextTokens: 1234, maxTokens: 234 }],
    });
    const limited = localChannelRuntime(db, key, config, withChannelLimit.id, "limited");
    expect(limited.contextTokens).toBe(1234);
    expect(limited.maxTokens).toBe(234);
    const disabled = createModelChannel(db, adminScope("admin-1"), key, config, { name: "停用渠道", baseUrl: "http://127.0.0.1:9/v1", enabled: false });
    expect(() => checkChannelModelSelection(disabled, "on", "runtime")).toThrow(/已停用，请切换渠道或模型/);
    await expect(fetchUpstreamModelIds({ baseUrl: "not-a-url" })).rejects.toThrow(/URL/);
  });
});

describe("model channel runtime", () => {
  it("routes bots to independent upstream channels with protocol, vision, limits and switching", async () => {
    const capturedA: Captured[] = [];
    const capturedB: Captured[] = [];
    const { promise: holdEntered, resolve: markHoldEntered } = Promise.withResolvers<void>();
    const { promise: holdReleased, resolve: releaseHold } = Promise.withResolvers<void>();
    const upstreamA = await listen(async (req, res, body) => {
      capturedA.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body });
      if (body.includes("hold-inflight")) {
        markHoldEntered();
        await holdReleased;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(textSse("reply-a"));
    });
    const upstreamB = await listen(async (req, res, body) => {
      capturedB.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body });
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(responsesSse("reply-b"));
    });
    const envCaptured: Captured[] = [];
    const envUpstream = await listen(async (req, res, body) => {
      envCaptured.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body });
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(textSse("reply-env"));
    });
    const { app, db, admin, alice, prepared } = await boot({
      env: {
        VB_MODEL_BASE_URL: `${envUpstream.url}/v1`,
        VB_MODELS: "env-model",
        VB_VISION_MODELS: "env-model",
      },
    });
    const channelA = await createChannel(app, admin, {
      name: "渠道 A",
      baseUrl: `${upstreamA.url}/v1`,
      apiType: "openai-completions",
      apiKey: "fixture-key-a",
      models: [{ id: "alpha", label: "Alpha", vision: true, contextTokens: 32000, maxTokens: 300 }],
      allowCustomModels: false,
    });
    const channelB = await createChannel(app, admin, {
      name: "渠道 B",
      baseUrl: `${upstreamB.url}/v1`,
      apiType: "openai-responses",
      apiKey: "fixture-key-b",
      models: [{ id: "beta", label: "Beta", vision: false, contextTokens: 64000, maxTokens: 500 }],
      allowCustomModels: true,
    });
    expect((await app.inject({ method: "POST", url: `/api/admin/model-channels/${channelB.id}/default`, headers: csrfOnly(admin) })).statusCode).toBe(200);

    const createBotA = await app.inject({
      method: "POST",
      url: "/api/bots",
      headers: auth(alice, true),
      payload: { name: "伙伴甲", model: "alpha", channelId: channelA.id },
    });
    expect(createBotA.statusCode, createBotA.body).toBe(201);
    const botA = createBotA.json().bot as { id: string; modelChannelId: string | null; model: string };
    expect(botA.modelChannelId).toBe(channelA.id);
    expect(JSON.stringify(createBotA.json())).not.toContain("fixture-key-a");
    expect(JSON.stringify(createBotA.json())).not.toContain(upstreamA.url);
    expect(botRepository(db).findById(userScope("user-a"), botA.id)?.modelCredentialId).toBeNull();
    expect(db.$client.prepare("select count(*) as n from model_credentials where bot_id = ?").get(botA.id)).toEqual({ n: 0 });

    const customBot = await app.inject({
      method: "POST",
      url: "/api/bots",
      headers: auth(alice, true),
      payload: { name: "伙伴乙", model: "custom-beta", channelId: channelB.id },
    });
    expect(customBot.statusCode, customBot.body).toBe(201);
    const listedBot = await app.inject({
      method: "POST",
      url: "/api/bots",
      headers: auth(alice, true),
      payload: { name: "伙伴乙二", model: "beta", channelId: channelB.id },
    });
    expect(listedBot.statusCode, listedBot.body).toBe(201);
    const botB = listedBot.json().bot as { id: string };
    const rejectedModel = await app.inject({
      method: "POST",
      url: "/api/bots",
      headers: auth(alice, true),
      payload: { name: "坏伙伴", model: "missing-model", channelId: channelA.id },
    });
    expect(rejectedModel.statusCode).toBe(400);
    expect(rejectedModel.json().error).toContain("不在渠道");

    // 渠道 A：Completions、看图、输出上限。
    const sentA = await app.inject({ method: "POST", url: `/api/bots/${botA.id}/messages`, headers: auth(alice, true), payload: { text: "hello alpha" } });
    expect(sentA.statusCode).toBe(202);
    await chatService(app).idle();
    expect(capturedA).toHaveLength(1);
    expect(capturedB).toHaveLength(0);
    expect(capturedA[0]?.url).toBe("/v1/chat/completions");
    expect(capturedA[0]?.headers.authorization).toBe("Bearer fixture-key-a");
    const bodyA = JSON.parse(capturedA[0]!.body) as { model: string; max_tokens: number; tools?: Array<{ function: { name: string } }> };
    expect(bodyA.model).toBe("alpha");
    expect(bodyA.max_tokens).toBe(300);
    expect(bodyA.tools?.map((tool) => tool.function.name)).toContain("browser_screenshot");
    const taskA = await app.inject({ method: "GET", url: `/api/tasks/${sentA.json().taskId}`, headers: auth(alice) });
    expect(taskA.json().task.state).toBe("succeeded");

    // 渠道 B：Responses、无看图、自定义模型、输出上限。
    const sentB = await app.inject({ method: "POST", url: `/api/bots/${botB.id}/messages`, headers: auth(alice, true), payload: { text: "hello beta" } });
    expect(sentB.statusCode).toBe(202);
    await chatService(app).idle();
    expect(capturedB).toHaveLength(1);
    expect(capturedB[0]?.url).toBe("/v1/responses");
    expect(capturedB[0]?.headers.authorization).toBe("Bearer fixture-key-b");
    const bodyB = JSON.parse(capturedB[0]!.body) as { model: string; max_output_tokens: number; instructions: string; tools?: Array<{ name: string }> };
    expect(bodyB.model).toBe("beta");
    expect(bodyB.max_output_tokens).toBe(500);
    expect(bodyB.instructions.length).toBeGreaterThan(0);
    expect(bodyB.tools?.map((tool) => tool.name) ?? []).not.toContain("browser_screenshot");
    const taskB = await app.inject({ method: "GET", url: `/api/tasks/${sentB.json().taskId}`, headers: auth(alice) });
    expect(taskB.json().task.state).toBe("succeeded");

    // 切换在途不中断，下一次新任务生效。
    const sentHold = await app.inject({ method: "POST", url: `/api/bots/${botA.id}/messages`, headers: auth(alice, true), payload: { text: "hold-inflight please" } });
    expect(sentHold.statusCode).toBe(202);
    await holdEntered;
    const during = await app.inject({ method: "PATCH", url: `/api/bots/${botA.id}`, headers: auth(alice, true), payload: { channelId: channelB.id, model: "beta" } });
    expect(during.statusCode, during.body).toBe(200);
    expect(during.json().bot.modelChannelId).toBe(channelB.id);
    releaseHold();
    await chatService(app).idle();
    const heldTask = await app.inject({ method: "GET", url: `/api/tasks/${sentHold.json().taskId}`, headers: auth(alice) });
    expect(heldTask.json().task.state).toBe("succeeded");
    expect(capturedA).toHaveLength(2);
    expect(capturedB).toHaveLength(1);
    const afterSwitch = await app.inject({ method: "POST", url: `/api/bots/${botA.id}/messages`, headers: auth(alice, true), payload: { text: "next task beta" } });
    expect(afterSwitch.statusCode).toBe(202);
    await chatService(app).idle();
    expect(capturedA).toHaveLength(2);
    expect(capturedB).toHaveLength(2);
    const switchAudit = auditRepository(db).list(adminScope("admin-1"), 20);
    expect(switchAudit.some((row) => row.action === "bot.model_switch" && JSON.stringify(row.attrs).includes(channelB.id))).toBe(true);
    expect(JSON.stringify(switchAudit)).not.toContain("fixture-key");

    // 取消本地渠道后回到环境兜底。
    const backEnv = await app.inject({ method: "PATCH", url: `/api/bots/${botA.id}`, headers: auth(alice, true), payload: { channelId: null, model: "env-model" } });
    expect(backEnv.statusCode, backEnv.body).toBe(200);
    expect(backEnv.json().bot.modelChannelId).toBeNull();
    const sentEnv = await app.inject({ method: "POST", url: `/api/bots/${botA.id}/messages`, headers: auth(alice, true), payload: { text: "env task" } });
    expect(sentEnv.statusCode).toBe(202);
    await chatService(app).idle();
    expect(envCaptured).toHaveLength(1);
    expect(envCaptured[0]?.headers.authorization).toBe("Bearer env-shared-key");
    expect(JSON.parse(envCaptured[0]!.body).model).toBe("env-model");

    // 停用渠道 / 模型后，新任务在准备机器前明确拒绝，不静默回落。
    const blockedBot = await app.inject({ method: "POST", url: "/api/bots", headers: auth(alice, true), payload: { name: "伙伴丙", model: "alpha", channelId: channelA.id } });
    expect(blockedBot.statusCode).toBe(201);
    const blockedId = blockedBot.json().bot.id as string;
    const disableChannel = await app.inject({ method: "PATCH", url: `/api/admin/model-channels/${channelA.id}`, headers: auth(admin, true), payload: { enabled: false } });
    expect(disableChannel.statusCode).toBe(200);
    const preparedBefore = prepared.length;
    const capturedBefore = capturedA.length;
    const sentDisabledChannel = await app.inject({ method: "POST", url: `/api/bots/${blockedId}/messages`, headers: auth(alice, true), payload: { text: "should fail" } });
    expect(sentDisabledChannel.statusCode).toBe(202);
    await chatService(app).idle();
    const failedChannel = await app.inject({ method: "GET", url: `/api/tasks/${sentDisabledChannel.json().taskId}`, headers: auth(alice) });
    expect(failedChannel.json().task.state).toBe("failed");
    expect(failedChannel.json().task.error).toContain("已停用");
    expect(failedChannel.json().task.error).toContain("请切换渠道或模型");
    expect(prepared.length).toBe(preparedBefore);
    expect(capturedA.length).toBe(capturedBefore);
    const switchDisabled = await app.inject({ method: "PATCH", url: `/api/bots/${botB.id}`, headers: auth(alice, true), payload: { channelId: channelA.id, model: "alpha" } });
    expect(switchDisabled.statusCode).toBe(400);
    expect(switchDisabled.json().error).toContain("已停用");
    expect((await app.inject({ method: "PATCH", url: `/api/admin/model-channels/${channelA.id}`, headers: auth(admin, true), payload: { enabled: true } })).statusCode).toBe(200);
    const disableModel = await app.inject({
      method: "PATCH",
      url: `/api/admin/model-channels/${channelA.id}`,
      headers: auth(admin, true),
      payload: { models: [{ id: "alpha", label: "Alpha", vision: true, contextTokens: 32000, maxTokens: 300, enabled: false }, { id: "plain", enabled: true }] },
    });
    expect(disableModel.statusCode).toBe(200);
    const sentDisabledModel = await app.inject({ method: "POST", url: `/api/bots/${blockedId}/messages`, headers: auth(alice, true), payload: { text: "should fail model" } });
    expect(sentDisabledModel.statusCode).toBe(202);
    await chatService(app).idle();
    const failedModel = await app.inject({ method: "GET", url: `/api/tasks/${sentDisabledModel.json().taskId}`, headers: auth(alice) });
    expect(failedModel.json().task.state).toBe("failed");
    expect(failedModel.json().task.error).toContain("模型 alpha 已停用");
    expect(capturedA.length).toBe(capturedBefore);
    expect((await app.inject({ method: "PATCH", url: `/api/admin/model-channels/${channelA.id}`, headers: auth(admin, true), payload: { models: [{ id: "plain", enabled: true }] } })).statusCode).toBe(200);
    const sentRemovedModel = await app.inject({ method: "POST", url: `/api/bots/${blockedId}/messages`, headers: auth(alice, true), payload: { text: "should fail removed" } });
    expect(sentRemovedModel.statusCode).toBe(202);
    await chatService(app).idle();
    const failedRemoved = await app.inject({ method: "GET", url: `/api/tasks/${sentRemovedModel.json().taskId}`, headers: auth(alice) });
    expect(failedRemoved.json().task.state).toBe("failed");
    expect(failedRemoved.json().task.error).toContain("不在渠道");
    expect(capturedA.length).toBe(capturedBefore);
    expect((await app.inject({ method: "PATCH", url: `/api/admin/model-channels/${channelA.id}`, headers: auth(admin, true), payload: { models: [{ id: "alpha", label: "Alpha", vision: true, contextTokens: 32000, maxTokens: 300, enabled: true }] } })).statusCode).toBe(200);

    // 删除保护：活跃伙伴阻止删除；软删伙伴释放引用后可删。
    const tempChannel = await createChannel(app, admin, {
      name: "临时渠道",
      baseUrl: `${upstreamA.url}/v1`,
      apiKey: "fixture-key-temp",
      models: [{ id: "temp-model" }],
    });
    const tempBot = await app.inject({ method: "POST", url: "/api/bots", headers: auth(alice, true), payload: { name: "临时伙伴", model: "temp-model", channelId: tempChannel.id } });
    expect(tempBot.statusCode).toBe(201);
    const blockedDelete = await app.inject({ method: "DELETE", url: `/api/admin/model-channels/${tempChannel.id}`, headers: csrfOnly(admin) });
    expect(blockedDelete.statusCode).toBe(409);
    expect(blockedDelete.json().error).toContain("伙伴");
    const removeBot = await app.inject({ method: "DELETE", url: `/api/bots/${tempBot.json().bot.id}`, headers: csrfOnly(alice) });
    expect(removeBot.statusCode).toBe(200);
    const deleted = await app.inject({ method: "DELETE", url: `/api/admin/model-channels/${tempChannel.id}`, headers: csrfOnly(admin) });
    expect(deleted.statusCode).toBe(200);
    expect(modelChannelRepository(db).findById(tempChannel.id)).toBeUndefined();
    expect(db.$client.prepare("select model_channel_id as channelId from bots where id = ?").get(tempBot.json().bot.id)).toEqual({ channelId: null });
    expect(auditRepository(db).list(adminScope("admin-1"), 200).some((row) => row.action === "channel.delete" && row.target === tempChannel.id)).toBe(true);
  });

  it("resolves provisioning by request, template, global default, then environment fallback", async () => {
    const { app, db, key, admin, config } = await boot({ env: { VB_MODELS: "env-model", VB_ALLOW_SELF_SERVE: "true" } });
    const channelA = await createChannel(app, admin, {
      name: "默认渠道",
      baseUrl: "http://127.0.0.1:9/v1",
      apiKey: "fixture-key-a",
      models: [{ id: "a1" }, { id: "a2" }],
    });
    const channelC = await createChannel(app, admin, {
      name: "模板渠道",
      baseUrl: "http://127.0.0.1:9/v1",
      apiKey: "fixture-key-c",
      models: [{ id: "c1" }],
    });
    const templateResponse = await app.inject({
      method: "POST",
      url: "/api/admin/templates",
      headers: auth(admin, true),
      payload: { name: "渠道模板", instructions: "hi", defaultChannelId: channelC.id, defaultModel: "c1", welcome: "欢迎" },
    });
    expect(templateResponse.statusCode, templateResponse.body).toBe(201);
    const templateId = templateResponse.json().template.id as string;
    const channelTemplate = templateResponse.json().template as BotTemplate;
    const invalidTemplate = await app.inject({
      method: "POST",
      url: "/api/admin/templates",
      headers: auth(admin, true),
      payload: { name: "坏模板", defaultChannelId: "missing", defaultModel: "x" },
    });
    expect(invalidTemplate.statusCode).toBe(400);

    const open = async (email: string, body: Record<string, unknown>) => {
      const response = await app.inject({
        method: "POST",
        url: "/api/admin/users/provision",
        headers: auth(admin, true),
        payload: { email, name: email, ...body },
      });
      expect(response.statusCode, response.body).toBe(201);
      return response.json() as { userId: string; botId: string; model: string; channelId?: string };
    };
    const fromTemplate = await open("template@example.com", { templateId });
    expect(fromTemplate).toMatchObject({ model: "c1", channelId: channelC.id });
    const botTemplate = botRepository(db).findById(userScope(fromTemplate.userId), fromTemplate.botId)!;
    expect(botTemplate.modelChannelId).toBe(channelC.id);
    expect(botTemplate.modelCredentialId).toBeNull();

    const requested = await open("request@example.com", { templateId, channelId: channelA.id, model: "a2" });
    expect(requested).toMatchObject({ model: "a2", channelId: channelA.id });

    const globalTemplate = await app.inject({
      method: "POST",
      url: "/api/admin/templates",
      headers: auth(admin, true),
      payload: { name: "全局模板", defaultModel: "a1" },
    });
    expect(globalTemplate.statusCode).toBe(201);
    const fromGlobal = await open("global@example.com", { templateId: globalTemplate.json().template.id });
    expect(fromGlobal).toMatchObject({ model: "a1", channelId: channelA.id });

    // 自助开通沿用默认模板（general）里的渠道与模型。
    settingsRepository(db).saveTemplates([
      { ...GENERAL_TEMPLATE, defaultChannelId: channelC.id, defaultModel: "c1" },
      channelTemplate,
    ]);
    userRepository(db).insert({ id: "self-1", email: "self@example.com", name: "Self", status: "active", isAdmin: false });
    const selfSession = createSession(db, key, "self-1", "refresh-self", new Date());
    const selfServe = await app.inject({ method: "POST", url: "/api/me/provision", headers: csrfOnly(selfSession) });
    expect(selfServe.statusCode, selfServe.body).toBe(201);
    const selfBot = botRepository(db).findById(userScope("self-1"), selfServe.json().botId)!;
    expect(selfBot.modelChannelId).toBe(channelC.id);
    expect(selfBot.model).toBe("c1");

    // 渠道或模型停用后不能再被开通。
    expect((await app.inject({ method: "PATCH", url: `/api/admin/model-channels/${channelC.id}`, headers: auth(admin, true), payload: { enabled: false } })).statusCode).toBe(200);
    const disabledProvision = await app.inject({
      method: "POST",
      url: "/api/admin/users/provision",
      headers: auth(admin, true),
      payload: { email: "disabled@example.com", name: "D", templateId },
    });
    expect(disabledProvision.statusCode).toBe(400);
    expect(disabledProvision.json().error).toContain("已停用");
    expect((await app.inject({ method: "PATCH", url: `/api/admin/model-channels/${channelC.id}`, headers: auth(admin, true), payload: { enabled: true } })).statusCode).toBe(200);
    expect((await app.inject({ method: "PATCH", url: `/api/admin/model-channels/${channelC.id}`, headers: auth(admin, true), payload: { models: [{ id: "c1", enabled: false }] } })).statusCode).toBe(200);
    const disabledModelProvision = await app.inject({
      method: "POST",
      url: "/api/admin/users/provision",
      headers: auth(admin, true),
      payload: { email: "disabled-model@example.com", name: "D2", templateId },
    });
    expect(disabledModelProvision.statusCode).toBe(400);
    expect(disabledModelProvision.json().error).toContain("模型 c1 已停用");

    // 没有可用的本地默认渠道时回到启动环境变量兜底。
    expect((await app.inject({ method: "PATCH", url: `/api/admin/model-channels/${channelC.id}`, headers: auth(admin, true), payload: { enabled: false } })).statusCode).toBe(200);
    expect((await app.inject({ method: "PATCH", url: `/api/admin/model-channels/${channelA.id}`, headers: auth(admin, true), payload: { enabled: false } })).statusCode).toBe(200);
    const envTemplate = await app.inject({
      method: "POST",
      url: "/api/admin/templates",
      headers: auth(admin, true),
      payload: { name: "环境模板", instructions: "env" },
    });
    expect(envTemplate.statusCode).toBe(201);
    const envOpened = await open("env@example.com", { templateId: envTemplate.json().template.id });
    expect(envOpened.model).toBe("env-model");
    expect(envOpened.channelId).toBeUndefined();
    expect(botRepository(db).findById(userScope(envOpened.userId), envOpened.botId)?.modelChannelId).toBeNull();
  });

  it("only sends images and screenshot tools to channels whose model enables vision", async () => {
    const visionBodies: Captured[] = [];
    const blindBodies: Captured[] = [];
    const visionUpstream = await listen(async (req, res, body) => {
      visionBodies.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body });
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(textSse("看到图了"));
    });
    const blindUpstream = await listen(async (req, res, body) => {
      blindBodies.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body });
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(textSse("没看图"));
    });
    const machine = await listen((req, res) => {
      if (req.url?.startsWith("/fs/upload")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ path: "/home/bot/uploads/x", bytes: 1, sha256: "a" }));
        return;
      }
      if (req.method === "GET" && req.url === "/skills") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ skills: [] }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
    const { app, admin, alice } = await boot({ machinePort: machine.port });
    const visionChannel = await createChannel(app, admin, {
      name: "看图渠道",
      baseUrl: `${visionUpstream.url}/v1`,
      apiKey: "fixture-vision-key",
      models: [{ id: "seer", vision: true, contextTokens: 64000, maxTokens: 500 }],
    });
    const blindChannel = await createChannel(app, admin, {
      name: "纯文本渠道",
      baseUrl: `${blindUpstream.url}/v1`,
      apiKey: "fixture-blind-key",
      models: [{ id: "blind", vision: false, contextTokens: 64000, maxTokens: 500 }],
    });
    const visionBot = await app.inject({ method: "POST", url: "/api/bots", headers: auth(alice, true), payload: { name: "看图", model: "seer", channelId: visionChannel.id } });
    const blindBot = await app.inject({ method: "POST", url: "/api/bots", headers: auth(alice, true), payload: { name: "纯文本", model: "blind", channelId: blindChannel.id } });
    expect(visionBot.statusCode).toBe(201);
    expect(blindBot.statusCode).toBe(201);
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
    const upload = async (): Promise<string> => {
      const boundary = "vbupload";
      const body = Buffer.concat([
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="shot.png"\r\nContent-Type: image/png\r\n\r\n`),
        png,
        Buffer.from(`\r\n--${boundary}--\r\n`),
      ]);
      const response = await app.inject({
        method: "POST",
        url: "/api/uploads",
        headers: { cookie: `vb_session=${alice.token}`, "x-vb-csrf": alice.csrf, "content-type": `multipart/form-data; boundary=${boundary}` },
        payload: body,
      });
      expect(response.statusCode).toBe(201);
      return response.json().upload.id as string;
    };
    const uploadIdVision = await upload();
    const sentVision = await app.inject({
      method: "POST",
      url: `/api/bots/${visionBot.json().bot.id}/messages`,
      headers: auth(alice, true),
      payload: { text: "看看这张图", uploadIds: [uploadIdVision] },
    });
    expect(sentVision.statusCode, sentVision.body).toBe(202);
    await chatService(app).idle();
    const uploadIdBlind = await upload();
    const sentBlind = await app.inject({
      method: "POST",
      url: `/api/bots/${blindBot.json().bot.id}/messages`,
      headers: auth(alice, true),
      payload: { text: "看看这张图", uploadIds: [uploadIdBlind] },
    });
    expect(sentBlind.statusCode, sentBlind.body).toBe(202);
    await chatService(app).idle();
    expect(visionBodies).toHaveLength(1);
    expect(blindBodies).toHaveLength(1);
    const visionBody = JSON.parse(visionBodies[0]!.body) as { messages: Array<{ role: string; content: unknown }>; tools?: Array<{ function: { name: string } }> };
    const blindBody = JSON.parse(blindBodies[0]!.body) as { messages: Array<{ role: string; content: unknown }>; tools?: Array<{ function: { name: string } }> };
    const userHasImage = (body: { messages: Array<{ role: string; content: unknown }> }) =>
      body.messages.some((message) => message.role === "user" && Array.isArray(message.content) && message.content.some((part) => (part as { type?: string }).type === "image_url"));
    expect(userHasImage(visionBody)).toBe(true);
    expect(userHasImage(blindBody)).toBe(false);
    expect(JSON.stringify(blindBody)).not.toContain("image_url");
    expect(visionBody.tools?.map((tool) => tool.function.name)).toContain("browser_screenshot");
    expect(blindBody.tools?.map((tool) => tool.function.name) ?? []).not.toContain("browser_screenshot");
    const visionTask = await app.inject({ method: "GET", url: `/api/tasks/${sentVision.json().taskId}`, headers: auth(alice) });
    const blindTask = await app.inject({ method: "GET", url: `/api/tasks/${sentBlind.json().taskId}`, headers: auth(alice) });
    expect(visionTask.json().task.state).toBe("succeeded");
    expect(blindTask.json().task.state).toBe("succeeded");
  });

  it("coexists with Viate policy channels and revokes or issues credentials on switch", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vb-coexist-"));
    cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));
    const db = openDatabase(join(dir, "viate-bot.sqlite"));
    migrate(db, { migrationsFolder: fileURLToPath(new URL("../drizzle", import.meta.url)) });
    cleanups.push(async () => { db.$client.close(); });
    const key = loadOrCreateKey(join(dir, "secret.key"));
    ensureDevUser(db, "user-a");
    const config = loadConfig({ VB_DATA_DIR: dir, VB_MODEL_API_KEY: "shared" });
    const local = createModelChannel(db, adminScope("admin-1"), key, config, {
      name: "本地渠道",
      baseUrl: "http://127.0.0.1:9/v1",
      apiKey: "fixture-local-key",
      models: [{ id: "alpha" }],
    });
    const policies: ModelPolicy[] = [{ id: "policy-1", name: "Viate 渠道一" }, { id: "policy-2", name: "Viate 渠道二" }];
    const issued: string[] = [];
    const revoked: string[] = [];
    let issueSeq = 0;
    const credentials: CredentialProvider = {
      async issue(bot, policyRef): Promise<IssuedCredential> {
        issueSeq += 1;
        issued.push(bot.id);
        return { provider: "viate", externalId: `ext-${issueSeq}`, secret: `secret-${issueSeq}`, policyRef: policyRef ?? policies[0]!.id, shared: false };
      },
      async revoke(credential) {
        if (credential.externalId) revoked.push(credential.externalId);
      },
      async listPolicies() {
        return policies;
      },
    };
    const deps = { db, key, credentials, providerId: "viate" };
    const scope = userScope("user-a");
    const localBot = await createBot(deps, scope, { name: "本地", model: "alpha", channelId: local.id });
    expect(issued).toEqual([]);
    expect(localBot.modelChannelId).toBe(local.id);
    expect(localBot.modelCredentialId).toBeNull();

    const viateBot = await createBot(deps, scope, { name: "Viate", model: "m", policyRef: "policy-1" });
    expect(issued).toHaveLength(1);
    expect(viateBot.modelChannelId).toBeNull();
    expect(credentialRepository(db).findById(scope, viateBot.modelCredentialId!)?.policyRef).toBe("policy-1");

    // 本地渠道切到 Viate 签发渠道：签发新凭据，不吊销（原无凭据）。
    const toViate = await switchBotModel(deps, scope, localBot.id, { channelId: "policy-2", model: "m2" });
    expect(toViate.modelChannelId).toBeNull();
    expect(issued).toHaveLength(2);
    expect(credentialRepository(db).findById(scope, toViate.modelCredentialId!)?.policyRef).toBe("policy-2");
    expect(revoked).toEqual([]);

    // Viate 凭据切回本地渠道：吊销旧凭据。
    const toLocal = await switchBotModel(deps, scope, viateBot.id, { channelId: local.id, model: "alpha" });
    expect(toLocal.modelChannelId).toBe(local.id);
    expect(toLocal.modelCredentialId).toBeNull();
    expect(revoked).toEqual(["ext-1"]);

    // 有运行中任务时，涉及吊销旧 Viate 凭据的切换返回 409。
    const activeBot = await createBot(deps, scope, { name: "忙碌", model: "m", policyRef: "policy-1" });
    db.$client.prepare("insert into conversations (id,bot_id,title,created_at,updated_at) values ('c1',?,'','now','now')").run(activeBot.id);
    db.$client.prepare("insert into tasks (id,bot_id,conversation_id,state,trigger) values ('t1',?,'c1','running','user')").run(activeBot.id);
    await expect(switchBotModel(deps, scope, activeBot.id, { channelId: local.id, model: "alpha" })).rejects.toMatchObject({ statusCode: 409 });
    expect(revoked).toEqual(["ext-1"]);
    expect(botRepository(db).findById(scope, activeBot.id)?.modelChannelId).toBeNull();

    // 两个 Viate 渠道之间切换也会回收旧凭据。
    db.$client.prepare("update tasks set state = 'succeeded' where id = 't1'").run();
    const policySwitch = await switchBotModel(deps, scope, activeBot.id, { channelId: "policy-2", model: "m" });
    expect(credentialRepository(db).findById(scope, policySwitch.modelCredentialId!)?.policyRef).toBe("policy-2");
    expect(revoked).toContain("ext-3");

    // 删除本地渠道不影响 Viate 伙伴。
    const tempLocal = createModelChannel(db, adminScope("admin-1"), key, config, {
      name: "空闲渠道",
      baseUrl: "http://127.0.0.1:9/v1",
      models: [{ id: "free" }],
    });
    deleteModelChannel(db, adminScope("admin-1"), tempLocal.id);
    expect(modelChannelRepository(db).findById(tempLocal.id)).toBeUndefined();
  });
});
