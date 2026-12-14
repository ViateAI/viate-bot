import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { BeforeToolCallContext } from "@earendil-works/pi-agent-core";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { authenticated } from "../auth.js";
import { chatRepository } from "../db/chat.js";
import { openDatabase, type AppDatabase } from "../db/index.js";
import { userScope } from "../scope.js";
import { createApprovalGate } from "./gate.js";
import { registerApprovalRoutes } from "./routes.js";
import { revokeTaskGrants, setTaskApprovalGloballyEnabled } from "./task-grants.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "vb-task-grant-"));
  const db = openDatabase(join(dir, "test.sqlite"));
  migrate(db, { migrationsFolder: fileURLToPath(new URL("../../drizzle", import.meta.url)) });
  cleanups.push(() => { db.$client.close(); rmSync(dir, { recursive: true, force: true }); });
  db.$client.exec(`insert into users(id,email,name,status,created_at) values ('a','a','a','active','now');
    insert into bots(id,user_id,name,model,created_at,updated_at) values ('bot','a','bot','model','now','now');
    insert into tasks(id,bot_id,state,trigger) values ('task','bot','running','user');`);
  return { db };
}

function context(name: string, args: unknown): BeforeToolCallContext {
  return { toolCall: { name }, args } as BeforeToolCallContext;
}

function pending(db: AppDatabase) {
  return db.$client.prepare("select id from approvals where state='pending' order by rowid desc limit 1").get() as { id: string };
}

function routes(db: AppDatabase, gate: ReturnType<typeof createApprovalGate>) {
  const app = Fastify();
  app.addHook("preHandler", async (request) => {
    authenticated.set(request, { user: { id: String(request.headers["x-test-user"] ?? "a") } } as never);
  });
  registerApprovalRoutes(app, { db, gate });
  cleanups.push(() => app.close());
  return app;
}

describe("task approval grants", () => {
  it("auto-approves the same reversible scope and stops on a different one", async () => {
    const { db } = fixture();
    const seen: string[] = [];
    const gate = createApprovalGate({
      db,
      waitMs: 5000,
      onApprovalMeta(_taskId, meta) { seen.push(meta.label); },
    });
    const hook = gate.bind("task").beforeToolCall!;
    const first = hook(context("shell_exec", { cmd: "pnpm test" }));
    expect(gate.decide("a", pending(db).id, "allow", { scope: "task" })).toBe("ok");
    expect(await first).toBeUndefined();
    expect(seen).toContain("已批准");
    seen.length = 0;
    expect(await hook(context("shell_exec", { cmd: "pnpm test --watch" }))).toBeUndefined();
    expect(seen).toEqual(["自动放行 · 本任务授权"]);
    expect(db.$client.prepare("select hit_count as hitCount from task_approval_grants").get()).toEqual({ hitCount: 1 });
    expect(db.$client.prepare("select count(*) from approvals").pluck().get()).toBe(1);

    const otherDir = hook(context("shell_exec", { cmd: "pnpm test", cwd: "/home/bot/proj" }));
    expect(pending(db).id).not.toBe("");
    gate.decide("a", pending(db).id, "deny");
    expect((await otherDir)?.block).toBe(true);

    const otherCmd = hook(context("shell_exec", { cmd: "pnpm build" }));
    gate.decide("a", pending(db).id, "deny");
    expect((await otherCmd)?.block).toBe(true);

    const script = hook(context("shell_exec", { cmd: "echo hi; true" }));
    gate.decide("a", pending(db).id, "deny");
    expect((await script)?.block).toBe(true);
  });

  it("refuses task scope and batch allow for high-consequence and bot-triggered work", async () => {
    const { db } = fixture();
    const gate = createApprovalGate({ db, waitMs: 5000 });
    const app = routes(db, gate);
    const hook = gate.bind("task").beforeToolCall!;
    const dangerous = hook(context("shell_exec", { cmd: "rm /home/bot/a" }));
    const id = pending(db).id;
    const denied = await app.inject({ method: "POST", url: `/api/approvals/${id}/decide`, headers: { "x-test-user": "a" }, payload: { decision: "allow", scope: "task" } });
    expect(denied.statusCode).toBe(403);
    expect(db.$client.prepare("select state from approvals where id=?").pluck().get(id)).toBe("pending");
    const batched = await app.inject({ method: "POST", url: "/api/approvals/batch-decide", headers: { "x-test-user": "a" }, payload: { ids: [id], decision: "allow" } });
    expect(batched.statusCode).toBe(200);
    expect(batched.json().results).toEqual([{ id, ok: false, error: "高后果操作必须逐次确认" }]);
    gate.decide("a", id, "deny");
    expect((await dangerous)?.block).toBe(true);

    db.$client.prepare("update tasks set trigger='bot_message' where id='task'").run();
    const fromBot = hook(context("shell_exec", { cmd: "echo hi" }));
    const botId = pending(db).id;
    const botDenied = await app.inject({ method: "POST", url: `/api/approvals/${botId}/decide`, headers: { "x-test-user": "a" }, payload: { decision: "allow", scope: "task" } });
    expect(botDenied.statusCode).toBe(403);
    const botBatch = await app.inject({ method: "POST", url: "/api/approvals/batch-decide", headers: { "x-test-user": "a" }, payload: { ids: [botId], decision: "allow" } });
    expect(botBatch.json().results[0]).toMatchObject({ ok: false });
    gate.decide("a", botId, "deny");
    await fromBot;
  });

  it("drops a grant when the task ends or the user restores strict approval", async () => {
    const { db } = fixture();
    const gate = createApprovalGate({ db, waitMs: 5000 });
    const app = routes(db, gate);
    const hook = gate.bind("task").beforeToolCall!;
    const first = hook(context("fs_write", { path: "/home/bot/proj/a.ts" }));
    expect(gate.decide("a", pending(db).id, "allow", { scope: "task", ttlSec: 9000 })).toBe("ok");
    await first;
    const grant = db.$client.prepare("select id, expires_at as expiresAt from task_approval_grants").get() as { id: string; expiresAt: string };
    expect(Date.parse(grant.expiresAt) - Date.now()).toBeGreaterThan(7000 * 1000);
    expect(Date.parse(grant.expiresAt) - Date.now()).toBeLessThanOrEqual(7200 * 1000 + 2000);
    expect(await hook(context("fs_write", { path: "/home/bot/proj/b.ts" }))).toBeUndefined();

    const revoked = await app.inject({ method: "DELETE", url: "/api/tasks/task/approval-grants", headers: { "x-test-user": "a" } });
    expect(revoked.statusCode).toBe(200);
    const again = hook(context("fs_write", { path: "/home/bot/proj/c.ts" }));
    expect(db.$client.prepare("select count(*) from approvals where state='pending'").pluck().get()).toBe(1);
    gate.decide("a", pending(db).id, "allow", { scope: "task" });
    await again;

    db.$client.prepare("insert into tasks(id,bot_id,state,trigger) values ('other','bot','running','user')").run();
    const other = gate.bind("other").beforeToolCall!(context("fs_write", { path: "/home/bot/proj/d.ts" }));
    expect(db.$client.prepare("select task_id from approvals where state='pending'").pluck().get()).toBe("other");
    gate.decide("a", pending(db).id, "deny");
    await other;

    revokeTaskGrants(db, "task", "task_ended", new Date());
    db.$client.prepare("update tasks set state='running', ended_at=null where id='task'").run();
    const afterEnd = hook(context("fs_write", { path: "/home/bot/proj/e.ts" }));
    expect(db.$client.prepare("select count(*) from approvals where state='pending'").pluck().get()).toBe(1);
    gate.decide("a", pending(db).id, "deny");
    await afterEnd;
  });

  it("reminds once, including after a restart, and hides task grants when the switch is off", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    const { db } = fixture();
    const gate = createApprovalGate({ db, waitMs: 60_000, remindMs: 5_000, now: () => new Date() });
    const waiting = gate.bind("task").beforeToolCall!(context("shell_exec", { cmd: "echo hi" }));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(db.$client.prepare("select kind from notifications").all()).toEqual([{ kind: "approval_overdue" }]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(db.$client.prepare("select count(*) from notifications").pluck().get()).toBe(1);
    const views = await gate.listPending("a");
    expect(views[0]).toMatchObject({ overdue: true, allowTaskGrant: true, consequence: "reversible_write" });
    gate.decide("a", pending(db).id, "deny");
    await waiting;

    db.$client.prepare("delete from notifications").run();
    db.$client.prepare("delete from approvals").run();
    db.$client.prepare("insert into approvals (id,task_id,tool,summary,args_json,state,args_hash,created_at) values ('old','task','shell_exec','shell','{}','pending','hash','2026-01-01T00:00:06.000Z')").run();
    db.$client.prepare("update tasks set state='waiting_approval' where id='task'").run();
    vi.setSystemTime(new Date("2026-01-01T00:00:10.000Z"));
    const restarted = createApprovalGate({ db, waitMs: 60_000, remindMs: 5_000, now: () => new Date() });
    restarted.arm();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(db.$client.prepare("select count(*) from notifications where kind='approval_overdue'").pluck().get()).toBe(1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(db.$client.prepare("select count(*) from notifications where kind='approval_overdue'").pluck().get()).toBe(1);

    setTaskApprovalGloballyEnabled(db, false);
    db.$client.prepare("update tasks set state='running' where id='task'").run();
    db.$client.prepare("update approvals set state='denied' where id='old'").run();
    const fresh = createApprovalGate({ db, waitMs: 60_000, remindMs: 0, now: () => new Date() });
    const off = fresh.bind("task").beforeToolCall!(context("shell_exec", { cmd: "echo hi" }));
    const offId = pending(db).id;
    expect(fresh.decide("a", offId, "allow", { scope: "task" })).toBe("forbidden");
    vi.useRealTimers();
    const app = routes(db, fresh);
    expect((await app.inject({ method: "POST", url: "/api/approvals/batch-decide", payload: { ids: [offId], decision: "allow" } })).statusCode).toBe(403);
    fresh.decide("a", offId, "allow");
    expect(await off).toBeUndefined();
    expect(db.$client.prepare("select count(*) from task_approval_grants where revoked_at is null").pluck().get()).toBe(0);
  });

  it("deletes grants with the conversation", () => {
    const { db } = fixture();
    const now = new Date().toISOString();
    db.$client.exec(`insert into conversations(id,bot_id,title,created_at,updated_at) values ('conv','bot','c','${now}','${now}');
      update tasks set conversation_id='conv', state='succeeded', ended_at='${now}' where id='task';
      insert into task_approval_grants(id,task_id,user_id,bot_id,tool,category,consequence,scope_json,scope_summary,expires_at,hit_count,created_at)
      values ('g','task','a','bot','shell_exec','shell','reversible_write','{}','命令 echo','2099-01-01T00:00:00.000Z',0,'${now}');`);
    expect(chatRepository(db).deleteConversation(userScope("a"), "conv")).toEqual([]);
    expect(db.$client.prepare("select count(*) from task_approval_grants").pluck().get()).toBe(0);
  });
});
