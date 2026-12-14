import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp, type ControlContext } from "../app.js";
import { loadConfig } from "../config.js";
import { encrypt, loadOrCreateKey } from "../crypto.js";
import { botRepository } from "../db/bots.js";
import { chatRepository } from "../db/chat.js";
import { openDatabase } from "../db/index.js";
import { machineRepository, type MachineRecord } from "../db/machines.js";
import { memoryRepository } from "../db/memories.js";
import { quotaRepository } from "../db/quotas.js";
import { secretRepository } from "../db/secrets.js";
import { usageRepository } from "../db/usage.js";
import { userRepository } from "../db/users.js";
import { ulid } from "../id.js";
import { createSession } from "../session.js";
import { adminScope, userScope } from "../scope.js";
import type { MachineControl } from "../admin/service.js";
import { clusterMembers } from "./report.js";

const dirs: string[] = [];
const now = new Date("2026-06-15T12:00:00.000Z");
const LEAKS = ["leak-memory-正文-9f3a", "leak-conversation-正文-9f3a", "leak-secret-value-9f3a", "leak-task-error-正文-9f3a"] as const;

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "vb-cluster-"));
  dirs.push(dir);
  const db = openDatabase(join(dir, "viate-bot.sqlite"));
  migrate(db, { migrationsFolder: fileURLToPath(new URL("../../drizzle", import.meta.url)) });
  const key = loadOrCreateKey(join(dir, "secret.key"));
  const config = loadConfig({
    VB_DATA_DIR: dir,
    VB_MODEL_API_KEY: "shared",
    VB_MODELS: "fake",
    VB_PUBLIC_URL: "http://127.0.0.1:4418",
    VB_TASK_TOKEN_BUDGET: "2000000",
  });
  userRepository(db).insert({ id: "admin-1", email: "admin@example.com", name: "Admin", status: "active", isAdmin: true });
  userRepository(db).insert({ id: "ada", email: "ada@example.com", name: "Ada", status: "active", isAdmin: false });
  userRepository(db).insert({ id: "bea", email: "bea@example.com", name: "Bea", status: "active", isAdmin: false });
  userRepository(db).insert({ id: "cy", email: "cy@example.com", name: "Cy", status: "active", isAdmin: false });
  const spec = { cpu: 1, memMb: 1024, diskGb: 10 };
  quotaRepository(db).insert(adminScope("admin-1"), "ada", { maxBots: 2, spec, maxConcurrentTasks: 1, maxRoutines: 0, taskTokenBudget: 0 });
  quotaRepository(db).insert(adminScope("admin-1"), "bea", { maxBots: 1, spec, maxConcurrentTasks: 1, maxRoutines: 0 });
  const ada = userScope("ada");
  const bot = botRepository(db).insert(ada, { id: "bot-ada", name: "Ada Bot", model: "fake" });
  const conversation = chatRepository(db).insertConversation(ada, { id: "conv-ada", botId: bot.id, title: "标题" });
  if (!conversation) throw new Error("conversation");
  chatRepository(db).insertMessage(ada, {
    id: "msg-ada",
    conversationId: conversation.id,
    role: "user",
    contentJson: JSON.stringify({ text: LEAKS[1] }),
    taskId: null,
  });
  memoryRepository(db).save(ada, bot.id, { id: "mem-ada", content: LEAKS[0], sourceTaskId: null });
  secretRepository(db).upsert(ada, { id: ulid(), name: "token", valueEnc: encrypt(key, LEAKS[2]), scope: "browser" });
  const machine: MachineRecord = {
    id: "machine-ada",
    userId: "ada",
    state: "running",
    containerId: "c",
    networkId: "n",
    volumeName: "vb-home-ada",
    imageVersion: "viate-bot/machine:dev",
    spec,
    tokenEnc: "enc-token-not-for-admin",
  };
  machineRepository(db).insert(ada, machine);
  machineRepository(db).update(ada, { lastHeartbeatAt: "2026-06-15T10:00:00.000Z" });
  db.$client.prepare("insert into machine_samples (machine_id, ts, cpu_pct, mem_mb, disk_mb, net_rx, net_tx) values (?, ?, 1, 1, 20000, 0, 0)").run("machine-ada", now.toISOString());
  const chat = chatRepository(db);
  const task = (id: string, state: string, error: string | null, endedAt: string | null) => {
    const row = chat.insertTask(ada, { id, botId: bot.id, conversationId: conversation.id });
    if (!row) throw new Error(id);
    chat.updateTask(ada, id, { state, error, startedAt: endedAt ?? now.toISOString(), endedAt });
  };
  task("wait-approval", "waiting_approval", null, null);
  task("wait-input", "waiting_input", null, null);
  task("queued", "queued", null, null);
  task("budget", "failed", "已达到单任务 token 预算（已用 3 / 上限 3）", "2026-06-15T11:00:00.000Z");
  task("leaked", "failed", LEAKS[3], "2026-06-15T11:30:00.000Z");
  task("old-fail", "failed", "已达到单任务 token 预算（已用 9 / 上限 9）", "2026-06-01T00:00:00.000Z");
  usageRepository(db).add({
    botId: bot.id,
    userId: "ada",
    model: "fake",
    hour: "2026-06-15T11",
    requests: 2,
    inputTokens: 10,
    outputTokens: 4,
    cacheReadTokens: 1,
    cacheWriteTokens: 1,
    costUsd: null,
    costSource: "local",
  });
  usageRepository(db).add({
    botId: bot.id,
    userId: "ada",
    model: "fake",
    hour: "2026-06-10T00",
    requests: 5,
    inputTokens: 20,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: "1.5",
    costSource: "upstream",
  });
  const bea = userScope("bea");
  const beaBot = botRepository(db).insert(bea, { id: "bot-bea", name: "Bea Bot", model: "fake" });
  usageRepository(db).add({
    botId: beaBot.id,
    userId: "bea",
    model: "fake",
    hour: "2026-06-15T11",
    requests: 1,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: "0",
    costSource: "upstream",
  });
  return { db, key, config };
}

describe("cluster members", () => {
  it("ranks stuck work, splits the two windows, and omits private text", () => {
    const { db, config } = setup();
    const day = clusterMembers(db, now, "24h", config.taskTokenBudget);
    const week = clusterMembers(db, now, "7d", config.taskTokenBudget);
    const ada = day.find((item) => item.userId === "ada");
    const bea = day.find((item) => item.userId === "bea");
    expect(day.map((item) => item.userId)).toEqual(["ada", "bea"]);
    expect(ada).toMatchObject({
      email: "ada@example.com",
      machineState: "running",
      machineAnomalies: ["heartbeat", "disk"],
      botCount: 1,
      activity: "waiting_approval",
      waitingApprovalCount: 1,
      waitingInputCount: 1,
      queuedCount: 1,
      runningCount: 0,
      failedTasks: 2,
      budgetExceededCount: 1,
      stuck: true,
      requests: 2,
      inputTokens: 10,
      outputTokens: 4,
      totalTokens: 16,
      costUsd: null,
      taskTokenBudget: 0,
    });
    expect(ada?.stuckReasons).toEqual(["heartbeat", "disk", "waiting_approval", "waiting_input", "failed", "budget"]);
    expect(bea).toMatchObject({
      machineState: null,
      activity: "idle",
      stuck: false,
      requests: 1,
      costUsd: 0,
      taskTokenBudget: 2_000_000,
    });
    expect(week.find((item) => item.userId === "ada")).toMatchObject({
      requests: 7,
      inputTokens: 30,
      failedTasks: 2,
      budgetExceededCount: 1,
      costUsd: 1.5,
    });
    const body = JSON.stringify({ day, week });
    for (const leak of LEAKS) expect(body).not.toContain(leak);
    expect(body).not.toContain("enc-token");
    db.$client.close();
  });

  it("requires an admin and a known window", async () => {
    const { db, key, config } = setup();
    userRepository(db).insert({ id: "user-1", email: "user@example.com", name: "User", status: "active", isAdmin: false });
    const control: MachineControl = {
      async start() {},
      async stop() {},
      async restart() {},
      async rebuild() {},
      async remove() {},
      async stats() {
        return { cpuPct: 0, memMb: 0 };
      },
    };
    const app = buildApp({ db, driver: {} as ControlContext["driver"], config, key }, {
      ensureMachine: async () => {},
      waitHealthy: async () => {},
      deleteMachine: async () => {},
      machineControl: control,
      prepareEndpoint: async () => ({ host: "127.0.0.1", port: 9, token: "t" }),
      now: () => now,
    });
    await app.ready();
    const admin = createSession(db, key, "admin-1", "refresh-a", now);
    const user = createSession(db, key, "user-1", "refresh-u", now);
    const headers = (session: { token: string; csrf: string }) => ({ cookie: `vb_session=${session.token}`, "x-vb-csrf": session.csrf });
    expect((await app.inject({ method: "GET", url: "/api/admin/cluster/members", headers: headers(user) })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: "/api/admin/cluster/members?window=1y", headers: headers(admin) })).statusCode).toBe(400);
    const body = await app.inject({ method: "GET", url: "/api/admin/cluster/members?window=24h", headers: headers(admin) });
    expect(body.statusCode).toBe(200);
    const text = body.body;
    for (const leak of LEAKS) expect(text).not.toContain(leak);
    expect(body.json().members).toHaveLength(2);
    await app.close();
    db.$client.close();
  });
});
