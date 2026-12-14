import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp, type ControlContext } from "../app.js";
import { loadConfig } from "../config.js";
import { loadOrCreateKey } from "../crypto.js";
import { openDatabase, type AppDatabase } from "../db/index.js";
import { acceptInboundWebhook, createWebhook, readLimitedBody, WEBHOOK_BODY_LIMIT, WEBHOOK_RATE_PER_MINUTE } from "./inbound.js";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function fixture(): { db: AppDatabase; key: Buffer } {
  const dir = mkdtempSync(join(tmpdir(), "vb-webhook-"));
  dirs.push(dir);
  const db = openDatabase(join(dir, "test.sqlite"));
  migrate(db, { migrationsFolder: fileURLToPath(new URL("../../drizzle", import.meta.url)) });
  db.$client.exec(`insert into users (id,email,name,status,created_at) values ('u','u@example.com','U','active','2025-01-01');
    insert into bots (id,user_id,name,model,created_at,updated_at) values ('b','u','B','m','2025-01-01','2025-01-01');
    insert into quotas (user_id,max_bots,spec_json,max_concurrent_tasks,max_routines) values ('u',1,'{}',1,4);`);
  return { db, key: loadOrCreateKey(join(dir, "secret.key")) };
}

function sign(secret: string, timestamp: string, raw: Buffer): string {
  return createHmac("sha256", secret).update(`${timestamp}.`).update(raw).digest("hex");
}

describe("inbound webhooks", () => {
  it("accepts one signed delivery, dedupes the same key, and rejects a bad signature or a stale timestamp", () => {
    const { db, key } = fixture();
    const now = new Date("2025-01-01T00:00:00.000Z");
    const created = createWebhook(db, key, "u", "b", { name: "build", promptTemplate: "处理下面的事件" }, now);
    const raw = Buffer.from("{\"event\":\"ping\"}");
    const timestamp = String(Math.floor(now.getTime() / 1000));
    const calls: string[] = [];
    let createdTasks = 0;
    const enqueue = (input: { template: string; payload: string }) => {
      calls.push(`${input.template}\n${input.payload}`);
      const id = `task-${createdTasks}`;
      createdTasks += 1;
      db.$client.prepare("insert into tasks (id,bot_id,state,trigger) values (?,?, 'queued','webhook')").run(id, "b");
      return id;
    };
    const ok = acceptInboundWebhook(db, key, {
      webhookId: created.id, raw, timestamp, signature: `sha256=${sign(created.secret, timestamp, raw)}`,
      deliveryKey: "delivery-1", now, enqueue,
    });
    expect(ok).toEqual({ status: 202, body: { ok: true, deduplicated: false, deliveryId: expect.any(String), taskId: "task-0" } });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain("处理下面的事件");
    expect(calls[0]).toContain("{\"event\":\"ping\"}");
    const again = acceptInboundWebhook(db, key, {
      webhookId: created.id, raw, timestamp, signature: `sha256=${sign(created.secret, timestamp, raw)}`,
      deliveryKey: "delivery-1", now, enqueue,
    });
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ ok: true, deduplicated: true, taskId: "task-0" });
    expect(calls).toHaveLength(1);
    const forged = acceptInboundWebhook(db, key, {
      webhookId: created.id, raw, timestamp, signature: `sha256=${"ab".repeat(32)}`, deliveryKey: "delivery-2", now, enqueue,
    });
    expect(forged).toEqual({ status: 401, body: { error: "签名无效" } });
    const stale = acceptInboundWebhook(db, key, {
      webhookId: created.id, raw, timestamp: String(Math.floor(now.getTime() / 1000) - 301),
      signature: `sha256=${sign(created.secret, String(Math.floor(now.getTime() / 1000) - 301), raw)}`,
      deliveryKey: "delivery-3", now, enqueue,
    });
    expect(stale.status).toBe(401);
    const missing = acceptInboundWebhook(db, key, {
      webhookId: "missing", raw, timestamp, signature: `sha256=${sign(created.secret, timestamp, raw)}`, deliveryKey: "delivery-4", now, enqueue,
    });
    expect(missing).toEqual(forged);
    const sameBody = acceptInboundWebhook(db, key, {
      webhookId: created.id, raw, timestamp, signature: `sha256=${sign(created.secret, timestamp, raw)}`, deliveryKey: undefined, now, enqueue,
    });
    expect(sameBody.status).toBe(202);
    const sameBodyAgain = acceptInboundWebhook(db, key, {
      webhookId: created.id, raw, timestamp, signature: `sha256=${sign(created.secret, timestamp, raw)}`, deliveryKey: undefined, now, enqueue,
    });
    expect(sameBodyAgain.status).toBe(200);
    expect(sameBodyAgain.body).toMatchObject({ deduplicated: true });
    expect(calls).toHaveLength(2);
    db.$client.close();
  });

  it("stops reading an inbound body as soon as it passes 64 KiB", async () => {
    let pulls = 0;
    let destroyed = false;
    const payload = {
      destroy() { destroyed = true; },
      async *[Symbol.asyncIterator]() {
        for (let i = 0; i < 8; i += 1) {
          pulls += 1;
          yield Buffer.alloc(16 * 1024, 1);
        }
      },
    };
    await expect(readLimitedBody(payload, WEBHOOK_BODY_LIMIT)).rejects.toMatchObject({ statusCode: 413 });
    expect(pulls).toBe(5);
    expect(destroyed).toBe(true);
  });

  it("stops at the per-webhook rate and does not keep a dedupe row for the rejected attempt", () => {
    const { db, key } = fixture();
    const now = new Date("2025-01-01T00:00:00.000Z");
    const created = createWebhook(db, key, "u", "b", { name: "build", promptTemplate: "处理" }, now);
    const timestamp = String(Math.floor(now.getTime() / 1000));
    let n = 0;
    const enqueue = () => {
      const id = `task-${n}`;
      db.$client.prepare("insert into tasks (id,bot_id,state,trigger) values (?,?, 'queued','webhook')").run(id, "b");
      n += 1;
      return id;
    };
    for (let i = 0; i < WEBHOOK_RATE_PER_MINUTE; i += 1) {
      const raw = Buffer.from(String(i));
      const result = acceptInboundWebhook(db, key, {
        webhookId: created.id, raw, timestamp, signature: `sha256=${sign(created.secret, timestamp, raw)}`,
        deliveryKey: `k-${i}`, now, enqueue,
      });
      expect(result.status).toBe(202);
    }
    const raw = Buffer.from("overflow");
    const blocked = acceptInboundWebhook(db, key, {
      webhookId: created.id, raw, timestamp, signature: `sha256=${sign(created.secret, timestamp, raw)}`,
      deliveryKey: "overflow", now, enqueue,
    });
    expect(blocked.status).toBe(429);
    expect(n).toBe(WEBHOOK_RATE_PER_MINUTE);
    expect(db.$client.prepare("select count(*) as n from webhook_deliveries where dedupe_key='overflow'").get()).toEqual({ n: 0 });
    db.$client.close();
  });

  it("accepts a signed request without a session and still requires a session for the API", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vb-webhook-app-"));
    dirs.push(dir);
    const config = loadConfig({ VB_DATA_DIR: dir, VB_INTEGRATION: "none", VB_MAX_RUNNING_TASKS: "0" });
    const db = openDatabase(config.databasePath);
    migrate(db, { migrationsFolder: fileURLToPath(new URL("../../drizzle", import.meta.url)) });
    const key = loadOrCreateKey(config.secretKeyPath);
    db.$client.exec(`insert into users (id,email,name,status,created_at) values ('u','u@example.com','U','active','2025-01-01');
      insert into bots (id,user_id,name,model,created_at,updated_at) values ('b','u','B','m','2025-01-01','2025-01-01');
      insert into quotas (user_id,max_bots,spec_json,max_concurrent_tasks,max_routines) values ('u',1,'{}',1,4);`);
    const created = createWebhook(db, key, "u", "b", { name: "build", promptTemplate: "处理事件" }, new Date());
    const ctx: ControlContext = { db, config, key, driver: {} as ControlContext["driver"] };
    const app = buildApp(ctx, { prepareEndpoint: async () => { throw new Error("不应唤醒机器"); } });
    const raw = Buffer.from("{\"n\":1}");
    const timestamp = String(Math.floor(Date.now() / 1000));
    try {
      await app.ready();
      const denied = await app.inject({ method: "GET", url: "/api/notifications" });
      expect(denied.statusCode).toBe(401);
      expect(denied.json()).toEqual({ error: "未登录" });
      const bad = await app.inject({
        method: "POST", url: `/webhooks/${created.id}`, payload: raw, headers: { "content-type": "application/json", "x-viate-timestamp": timestamp, "x-viate-signature": "sha256=00", "x-viate-delivery": "once" },
      });
      expect(bad.statusCode).toBe(401);
      expect(bad.json()).toEqual({ error: "签名无效" });
      const ok = await app.inject({
        method: "POST", url: `/webhooks/${created.id}`, payload: raw, headers: {
          "content-type": "application/json", "x-viate-timestamp": timestamp,
          "x-viate-signature": `sha256=${sign(created.secret, timestamp, raw)}`, "x-viate-delivery": "once",
        },
      });
      expect(ok.statusCode).toBe(202);
      const task = db.$client.prepare("select trigger, state from tasks").get() as { trigger: string; state: string };
      expect(task).toEqual({ trigger: "webhook", state: "queued" });
      const message = db.$client.prepare("select content_json as content from messages").get() as { content: string };
      expect(message.content).toContain("外部 Webhook");
      expect(message.content).toContain("不是用户授权");
      const huge = await app.inject({
        method: "POST", url: `/webhooks/${created.id}`, payload: Buffer.alloc(70 * 1024, 1),
        headers: { "content-type": "application/octet-stream", "x-viate-timestamp": timestamp, "x-viate-delivery": "huge" },
      });
      expect(huge.statusCode).toBe(413);
    } finally {
      await app.close();
      db.$client.close();
    }
  });
});

