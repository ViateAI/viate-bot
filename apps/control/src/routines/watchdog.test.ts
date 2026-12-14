import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { afterEach, describe, expect, it } from "vitest";
import { loadOrCreateKey } from "../crypto.js";
import { openDatabase, type AppDatabase } from "../db/index.js";
import { settingsRepository } from "../db/settings.js";
import { DIGEST_PREFIX } from "./digest.js";
import { MISSED_STALL } from "./ledger.js";
import { ROUTINE_LOOP_SEEN_KEY } from "./punctuality.js";
import { postAlertWebhook, readAlertSettings, saveAlertSettings } from "./alerts.js";
import { evaluateRoutineWatchdog } from "./watchdog.js";
import { assertPublicHttpsUrl, isBlockedAddress, WebhookUrlError } from "./webhook-url.js";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function fixture(): { db: AppDatabase; key: Buffer } {
  const dir = mkdtempSync(join(tmpdir(), "vb-watchdog-"));
  dirs.push(dir);
  const db = openDatabase(join(dir, "test.sqlite"));
  migrate(db, { migrationsFolder: fileURLToPath(new URL("../../drizzle", import.meta.url)) });
  db.$client.exec(`insert into users (id,email,name,status,created_at) values ('u','u@example.com','U','active','2025-01-01');
    insert into bots (id,user_id,name,model,created_at,updated_at) values ('b','u','B','m','2025-01-01','2025-01-01');
    insert into quotas (user_id,max_bots,spec_json,max_concurrent_tasks,max_routines) values ('u',1,'{}',1,4);
    insert into routines (id,bot_id,cron,timezone,prompt,enabled,state,next_run_at,created_at)
      values ('r','b','* * * * *','UTC','secret-prompt-value',1,'active','2025-01-01T00:00:00.000Z','2025-01-01');`);
  return { db, key: loadOrCreateKey(join(dir, "secret.key")) };
}

describe("routine watchdog", () => {
  it("records an overdue miss without the scheduler heartbeat and stays quiet while alerts are off", async () => {
    const { db } = fixture();
    const now = new Date("2025-01-01T00:10:00.000Z");
    const seen = settingsRepository(db).getJson(ROUTINE_LOOP_SEEN_KEY);
    const first = await evaluateRoutineWatchdog(db, now, { busy: () => true });
    expect(first.missed).toBeGreaterThan(0);
    expect(first.alerts).toBe(0);
    expect(settingsRepository(db).getJson(ROUTINE_LOOP_SEEN_KEY)).toBe(seen);
    const runs = db.$client.prepare("select state, error from routine_runs").all() as Array<{ state: string; error: string }>;
    expect(runs.every((row) => row.state === "missed" && row.error === MISSED_STALL)).toBe(true);
    expect(db.$client.prepare("select count(*) as n from notifications").get()).toEqual({ n: 0 });
    expect(JSON.stringify(db.$client.prepare("select * from routine_runs").all())).not.toContain("secret-prompt-value");
    const again = await evaluateRoutineWatchdog(db, now, { busy: () => true });
    expect(again.missed).toBe(0);
    expect(db.$client.prepare("select count(*) as n from tasks").get()).toEqual({ n: 0 });
    db.$client.close();
  });

  it("alerts once for the same miss, posts a public webhook, and refuses private targets", async () => {
    const { db, key } = fixture();
    const calls: string[] = [];
    await saveAlertSettings(db, key, "u", {
      enabled: true,
      webhookEnabled: true,
      webhookUrl: "https://alerts.example/hook",
      webhookSecret: "test-webhook-secret",
      morningDigestEnabled: false,
    }, new Date("2025-01-01T00:09:00.000Z"), { resolve: async () => ["93.184.216.34"], allowPrivate: false });
    const fetchImpl: typeof fetch = async (_input, init) => {
      calls.push(String(init?.body));
      return new Response("ok", { status: 204 });
    };
    const now = new Date("2025-01-01T00:10:00.000Z");
    const first = await evaluateRoutineWatchdog(db, now, { key, fetch: fetchImpl, resolve: async () => ["93.184.216.34"], allowPrivate: false, busy: () => false });
    expect(first.alerts).toBeGreaterThan(0);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.join("\n")).not.toContain("secret-prompt-value");
    const notes = db.$client.prepare("select kind, summary from notifications").all() as Array<{ kind: string; summary: string }>;
    expect(notes.some((row) => row.kind === "routine_missed" || row.kind === "routine_watchdog")).toBe(true);
    expect(JSON.stringify(notes)).not.toContain("secret-prompt-value");
    const second = await evaluateRoutineWatchdog(db, now, { key, fetch: fetchImpl, resolve: async () => ["93.184.216.34"], busy: () => false });
    expect(second.alerts).toBe(0);
    expect(calls.length).toBe(first.alerts);
    await expect(assertPublicHttpsUrl("https://127.0.0.1/hook", { allowPrivate: false })).rejects.toBeInstanceOf(WebhookUrlError);
    await expect(assertPublicHttpsUrl("https://169.254.169.254/latest", { allowPrivate: false })).rejects.toBeInstanceOf(WebhookUrlError);
    await expect(assertPublicHttpsUrl("https://10.0.0.1/hook", { allowPrivate: false })).rejects.toBeInstanceOf(WebhookUrlError);
    await expect(assertPublicHttpsUrl("http://alerts.example/hook", { resolve: async () => ["93.184.216.34"] })).rejects.toBeInstanceOf(WebhookUrlError);
    await expect(assertPublicHttpsUrl("https://user:pass@alerts.example/hook", { resolve: async () => ["93.184.216.34"] })).rejects.toBeInstanceOf(WebhookUrlError);
    await expect(assertPublicHttpsUrl("https://alerts.example/hook", { resolve: async () => ["10.1.1.1"] })).rejects.toBeInstanceOf(WebhookUrlError);
    await expect(assertPublicHttpsUrl("https://[::ffff:127.0.0.1]/hook")).rejects.toBeInstanceOf(WebhookUrlError);
    await expect(assertPublicHttpsUrl("https://[::ffff:a9fe:a9fe]/latest/meta-data")).rejects.toBeInstanceOf(WebhookUrlError);
    await expect(assertPublicHttpsUrl("https://[::ffff:a00:1]/hook")).rejects.toBeInstanceOf(WebhookUrlError);
    await expect(assertPublicHttpsUrl("https://[::ffff:c0a8:1]/hook")).rejects.toBeInstanceOf(WebhookUrlError);
    await expect(assertPublicHttpsUrl("https://[::]/hook")).rejects.toBeInstanceOf(WebhookUrlError);
    expect(isBlockedAddress("::")).toBe(true);
    let lookups = 0;
    const sent: string[] = [];
    await postAlertWebhook(db, key, "u", {
      kind: "routine_watchdog", routineId: null, runId: null, summary: "再次确认", at: now.toISOString(),
    }, {
      resolve: async () => {
        lookups += 1;
        return lookups === 1 ? ["93.184.216.34"] : ["169.254.169.254"];
      },
      fetch: async () => { sent.push("sent"); return new Response(null, { status: 204 }); },
    });
    expect(sent).toEqual([]);
    expect(lookups).toBe(2);
    expect(readAlertSettings(db, "u").lastDeliveryError).toBeTruthy();
    const blocked = calls.length;
    await saveAlertSettings(db, key, "u", { webhookUrl: "https://metadata.example/hook" }, now, { resolve: async () => ["169.254.169.254"] }).catch(() => undefined);
    expect(calls.length).toBe(blocked);
    db.$client.close();
  });

  it("does not drop a busy bot's slot while the scheduler is alive, and does not repeat an alert after the cooldown", async () => {
    const { db, key } = fixture();
    const now = new Date("2025-01-01T00:10:00.000Z");
    settingsRepository(db).setJson(ROUTINE_LOOP_SEEN_KEY, now.toISOString());
    await evaluateRoutineWatchdog(db, now, { busy: () => true });
    expect(db.$client.prepare("select next_run_at as nextRunAt from routines where id='r'").get()).toEqual({ nextRunAt: "2025-01-01T00:00:00.000Z" });
    expect(db.$client.prepare("select count(*) as n from routine_runs").get()).toEqual({ n: 0 });
    db.$client.prepare("delete from settings where key=?").run(ROUTINE_LOOP_SEEN_KEY);
    await saveAlertSettings(db, key, "u", { enabled: true, cooldownMinutes: 30 }, now, { resolve: async () => ["93.184.216.34"] });
    const first = await evaluateRoutineWatchdog(db, now, { busy: () => false, resolve: async () => ["93.184.216.34"] });
    expect(first.alerts).toBeGreaterThan(0);
    const counted = db.$client.prepare("select count(*) as n from notifications").get() as { n: number };
    const notes = Number(counted.n);
    db.$client.prepare("update routines set next_run_at='2025-01-03T00:00:00.000Z' where id='r'").run();
    const later = new Date(now.getTime() + 31 * 60 * 1000);
    settingsRepository(db).setJson(ROUTINE_LOOP_SEEN_KEY, later.toISOString());
    expect((await evaluateRoutineWatchdog(db, later, { busy: () => false, resolve: async () => ["93.184.216.34"] })).alerts).toBe(0);
    expect(db.$client.prepare("select count(*) as n from notifications").get()).toEqual({ n: notes });
    db.$client.close();
  });

  it("drops a morning digest into the primary bot without starting a task, and skips it when disabled", async () => {
    const { db, key } = fixture();
    db.$client.prepare("update routines set next_run_at='2025-01-02T00:00:00.000Z' where id='r'").run();
    db.$client.exec(`insert into routine_runs (id,routine_id,scheduled_at,state,source,tokens_used,error) values ('ok','r','2025-01-01T08:00:00.000Z','succeeded','schedule',42,null);`);
    settingsRepository(db).setJson(ROUTINE_LOOP_SEEN_KEY, "2025-01-01T12:00:00.000Z");
    const now = new Date("2025-01-01T12:05:00.000Z");
    expect((await evaluateRoutineWatchdog(db, now)).digests).toBe(0);
    expect(db.$client.prepare("select count(*) as n from system_notices").get()).toEqual({ n: 0 });
    await saveAlertSettings(db, key, "u", { morningDigestEnabled: true, morningDigestHour: 8, morningDigestTimezone: "UTC" }, now);
    const tasksBefore = db.$client.prepare("select count(*) as n from tasks").get();
    const sent = await evaluateRoutineWatchdog(db, now);
    expect(sent.digests).toBe(1);
    expect(db.$client.prepare("select count(*) as n from tasks").get()).toEqual(tasksBefore);
    const text = db.$client.prepare("select content_json as content from messages").get() as { content: string };
    expect(text.content).toContain(DIGEST_PREFIX);
    expect(text.content).toContain("成功 1");
    expect(text.content).toContain("42");
    expect(text.content).not.toContain("secret-prompt-value");
    expect((await evaluateRoutineWatchdog(db, new Date(now.getTime() + 60_000))).digests).toBe(0);
    expect(db.$client.prepare("select count(*) as n from messages").get()).toEqual({ n: 1 });
    db.$client.close();
  });

  it("flags a stuck routine task and a machine failure without repeating them inside the cooldown", async () => {
    const { db, key } = fixture();
    db.$client.prepare("update routines set next_run_at='2025-01-02T00:00:00.000Z' where id='r'").run();
    settingsRepository(db).setJson(ROUTINE_LOOP_SEEN_KEY, "2025-01-01T12:00:00.000Z");
    db.$client.exec(`insert into tasks (id,bot_id,state,trigger,started_at) values ('stuck','b','running','routine','2025-01-01T10:00:00.000Z');
      insert into routine_runs (id,routine_id,task_id,scheduled_at,state,source,error) values
        ('stuck-run','r','stuck','2025-01-01T10:00:00.000Z','succeeded','schedule',null),
        ('bad','r',null,'2025-01-01T11:00:00.000Z','failed','schedule','机器没有在 90 秒内就绪');`);
    await saveAlertSettings(db, key, "u", { enabled: true, stuckMinutes: 30, consecutiveFailureThreshold: 2 }, new Date("2025-01-01T12:00:00.000Z"));
    const now = new Date("2025-01-01T12:00:00.000Z");
    const report = await evaluateRoutineWatchdog(db, now, { busy: () => false });
    expect(report.alerts).toBeGreaterThanOrEqual(2);
    const kinds = (db.$client.prepare("select kind, summary from notifications").all() as Array<{ kind: string; summary: string }>).map((row) => row.kind);
    expect(kinds).toContain("routine_stuck");
    expect(kinds).toContain("routine_failed");
    expect(JSON.stringify(db.$client.prepare("select summary from notifications").all())).not.toContain("secret-prompt-value");
    expect((await evaluateRoutineWatchdog(db, now)).alerts).toBe(0);
    db.$client.close();
  });
});
