import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { afterEach, describe, expect, it } from "vitest";
import { chatRepository } from "../db/chat.js";
import { openDatabase, type AppDatabase } from "../db/index.js";
import { routineRunRepository } from "../db/routines.js";
import { userScope } from "../scope.js";
import { recoverInterruptedTasks } from "../agent/service.js";
import { ledgerErrorText, noteRoutineSettled, noteRoutineStarted, STOPPED_ERROR } from "./ledger.js";
import { routineService } from "./service.js";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function fixture(): AppDatabase {
  const dir = mkdtempSync(join(tmpdir(), "vb-ledger-"));
  dirs.push(dir);
  const db = openDatabase(join(dir, "test.sqlite"));
  migrate(db, { migrationsFolder: fileURLToPath(new URL("../../drizzle", import.meta.url)) });
  db.$client.exec(`insert into users (id,email,name,status,created_at) values ('u','u@example.com','U','active','2025-01-01');
    insert into bots (id,user_id,name,model,created_at,updated_at) values ('b','u','B','m','2025-01-01','2025-01-01');
    insert into quotas (user_id,max_bots,spec_json,max_concurrent_tasks,max_routines) values ('u',1,'{}',1,4);
    insert into routines (id,bot_id,cron,timezone,prompt,enabled,state,next_run_at,created_at) values ('r','b','0 9 * * *','UTC','secret-prompt-value',1,'active','2025-01-02T09:00:00.000Z','2025-01-01');`);
  return db;
}

describe("routine run ledger", () => {
  it("snapshots budget tokens, duration and the machine timeout, then keeps them after the conversation is deleted", () => {
    const db = fixture();
    db.$client.exec(`insert into conversations (id,bot_id,title,created_at,updated_at) values ('c','b','对话','2025-01-01T09:00:00.000Z','2025-01-01T09:00:00.000Z');
      insert into tasks (id,bot_id,conversation_id,state,trigger,routine_run_id,started_at) values ('t','b','c','running','routine','run','2025-01-01T09:00:02.000Z');
      insert into routine_runs (id,routine_id,task_id,scheduled_at,state,source) values ('run','r','t','2025-01-01T09:00:00.000Z','claimed','schedule');`);
    noteRoutineStarted(db, "t", "2025-01-01T09:00:02.000Z");
    const usage = JSON.stringify({
      inputTokens: 100, outputTokens: 40, cacheReadTokens: 30, cacheWriteTokens: 10,
      totalTokens: 100, tokenBudget: 500, activeMs: 1500,
    });
    noteRoutineSettled(db, "t", {
      state: "failed",
      error: "机器没有在 90 秒内就绪",
      endedAt: "2025-01-01T09:01:32.000Z",
      usageJson: usage,
    });
    db.$client.prepare("update tasks set state='failed', ended_at='2025-01-01T09:01:32.000Z' where id='t'").run();
    const before = routineService(db).ledger("u", "r", 10) as Array<Record<string, unknown>>;
    expect(before[0]).toMatchObject({
      id: "run",
      taskId: "t",
      scheduledAt: "2025-01-01T09:00:00.000Z",
      startedAt: "2025-01-01T09:00:02.000Z",
      endedAt: "2025-01-01T09:01:32.000Z",
      durationMs: 1500,
      state: "failed",
      error: "机器没有在 90 秒内就绪",
      source: "schedule",
      tokensUsed: 100,
      inputTokens: 100,
      outputTokens: 40,
      cacheReadTokens: 30,
      cacheWriteTokens: 10,
      tokenBudget: 500,
      taskState: "failed",
      conversationId: "c",
    });
    expect(JSON.stringify(before)).not.toContain("secret-prompt-value");
    expect(chatRepository(db).deleteConversation(userScope("u"), "c")?.length).toBe(0);
    const after = routineService(db).ledger("u", "r", 10) as Array<Record<string, unknown>>;
    expect(after[0]).toMatchObject({
      taskId: null,
      conversationId: null,
      tokensUsed: 100,
      durationMs: 1500,
      error: "机器没有在 90 秒内就绪",
      state: "failed",
    });
    const stats = routineRunRepository(db).punctuality(userScope("u"), new Date("2025-01-02T00:00:00.000Z"));
    expect(stats).toMatchObject({ planned: 1, onTime: 1, late: 0, missed: 0 });
    db.$client.close();
  });

  it("records a stop without a model error and ignores cache hits when totalTokens is absent", () => {
    const db = fixture();
    db.$client.exec(`insert into tasks (id,bot_id,state,trigger,routine_run_id,started_at) values ('t','b','running','routine','run','2025-01-01T09:00:00.000Z');
      insert into routine_runs (id,routine_id,scheduled_at,state,source) values ('run','r','2025-01-01T09:00:00.000Z','claimed','schedule');`);
    noteRoutineSettled(db, "t", {
      state: "cancelled",
      error: null,
      endedAt: "2025-01-01T09:00:05.000Z",
      usageJson: JSON.stringify({ inputTokens: 80, outputTokens: 20, cacheReadTokens: 50, cacheWriteTokens: 0, activeMs: 0 }),
    });
    const row = db.$client.prepare("select state, error, tokens_used as tokensUsed, duration_ms as durationMs from routine_runs where id='run'").get();
    expect(row).toEqual({ state: "failed", error: STOPPED_ERROR, tokensUsed: 50, durationMs: 5000 });
    expect(ledgerErrorText("interrupted", "原始错误")).toBe(STOPPED_ERROR);
    db.$client.close();
  });

  it("settles a routine when the process restarts or the user stops it, and deleting the conversation keeps the webhook delivery", () => {
    const db = fixture();
    const started = "2025-01-01T09:00:00.000Z";
    db.$client.exec(`insert into conversations (id,bot_id,title,created_at,updated_at) values ('c','b','对话','${started}','${started}');
      insert into tasks (id,bot_id,conversation_id,state,trigger,routine_run_id,started_at,usage_json) values
        ('running','b','c','running','routine','run-running','${started}','{"activeMs":0,"totalTokens":12}');
      insert into routine_runs (id,routine_id,task_id,scheduled_at,state,source) values
        ('run-running','r','running','2025-01-01T09:00:00.000Z','claimed','schedule');
      insert into webhooks (id,user_id,bot_id,name,prompt_template,secret_enc,created_at,updated_at) values
        ('hook','u','b','build','处理','enc','${started}','${started}');
      insert into tasks (id,bot_id,conversation_id,state,trigger) values ('hook-task','b','c','succeeded','webhook');
      insert into webhook_deliveries (id,webhook_id,dedupe_key,task_id,status,received_at) values
        ('del','hook','k1','hook-task','accepted','${started}');`);
    expect(recoverInterruptedTasks(db, new Date("2025-01-01T09:00:08.000Z"))).toBe(1);
    expect(db.$client.prepare("select state, error, ended_at as endedAt, duration_ms as durationMs, tokens_used as tokensUsed from routine_runs where id='run-running'").get()).toEqual({
      state: "failed",
      error: STOPPED_ERROR,
      endedAt: "2025-01-01T09:00:08.000Z",
      durationMs: 8000,
      tokensUsed: 12,
    });
    expect(chatRepository(db).deleteConversation(userScope("u"), "c")).toEqual([]);
    expect(db.$client.prepare("select count(*) as n from tasks").get()).toEqual({ n: 0 });
    expect(db.$client.prepare("select task_id as taskId, status from webhook_deliveries where id='del'").get()).toEqual({ taskId: null, status: "accepted" });
    db.$client.close();
  });
});
